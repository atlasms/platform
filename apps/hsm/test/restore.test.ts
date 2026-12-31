// Restore (EP-36.1): how an ETA is worked out, what a target may say about its speed, and the routes.
// What a restore DOES to files, on both stores, is the conformance suite's (store-conformance.ts).

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { ulid } from '@atlas/contracts';
import { compile } from '@atlas/policy';
import {
  buildHsmApp,
  driverFactory,
  HsmService,
  INTERNAL_HEADERS,
  parseTargetInput,
  restoreEtaSeconds,
  sqliteHsmStore,
  type RestoreRequest,
} from '../src/index.ts';

const MB = 1_000_000;

test('ETA: a target’s delay, then its queue and these bytes at its rate; the slowest target decides', () => {
  const targets = new Map([
    ['near', { tier: 'near-line' as const, restore: { delaySec: 0, mbPerSec: 200 } }],
    ['tape', { tier: 'offline' as const, restore: { delaySec: 120, mbPerSec: 50 } }],
  ]);
  const one = (fromTargetId: string, sizeBytes: number) => ({ fromTargetId, sizeBytes });
  assert.equal(restoreEtaSeconds([one('near', 1000 * MB)], targets, new Map()), 5);
  assert.equal(restoreEtaSeconds([one('tape', 1000 * MB)], targets, new Map()), 140);
  assert.equal(
    restoreEtaSeconds([one('tape', 1000 * MB), one('near', 100 * MB)], targets, new Map()),
    140,
    'read side by side',
  );
  assert.equal(
    restoreEtaSeconds([one('near', 1000 * MB)], targets, new Map([['near', 3000 * MB]])),
    20,
    'behind what is already waiting there',
  );
  // A target that says nothing: the documented defaults.
  const silent = new Map([
    ['n', { tier: 'near-line' as const }],
    ['o', { tier: 'offline' as const }],
  ]);
  assert.equal(restoreEtaSeconds([one('n', 100 * MB)], silent, new Map()), 1);
  assert.equal(restoreEtaSeconds([one('o', 100 * MB)], silent, new Map()), 301);
});

test('a target’s restore speed: near-line and offline only, both numbers, within bounds', () => {
  const body = (over: object) => ({
    name: 'tape',
    tier: 'offline',
    kind: 'fs',
    root: '/storage/tape',
    ...over,
  });
  const parse = (over: object) => parseTargetInput(body(over), '/storage');
  assert.deepEqual(parse({ restore: { delaySec: 90, mbPerSec: 160 } }).restore, {
    delaySec: 90,
    mbPerSec: 160,
  });
  assert.equal(parse({}).restore, undefined);
  for (const [restore, message] of [
    [{ delaySec: 1.5, mbPerSec: 10 }, /whole seconds/],
    [{ delaySec: 0, mbPerSec: 0 }, /mbPerSec must be above 0/],
    [{ delaySec: 0 }, /mbPerSec/],
    [{ delaySec: 0, mbPerSec: 1, drives: 2 }, /restore\.drives is not/],
    ['fast', /must be an object/],
  ] as const) {
    assert.throws(() => parse({ restore }), message);
  }
  assert.throws(
    () => parse({ tier: 'online', restore: { delaySec: 0, mbPerSec: 1 } }),
    /near-line or offline/,
  );
});

test('the routes: 202 with the ETA, the request to poll, 200 when online; bad input is a 422', async () => {
  const base = await mkdtemp(join(tmpdir(), 'hsm-restore-'));
  const service = new HsmService({
    store: sqliteHsmStore(),
    drivers: driverFactory({ credentialsDir: base }),
    fsBase: base,
  });
  const app = await buildHsmApp({
    service,
    policyFor: (userId) =>
      compile({
        subjectId: userId,
        permVersion: 1,
        rules: [
          {
            id: 'r',
            permissions:
              userId === 'librarian'
                ? ['asset:read', 'asset:restore', 'storage:admin']
                : ['asset:read'],
          },
        ],
        roles: [],
        groups: [],
      }),
    fsBase: base,
  });
  const call = (method: 'GET' | 'POST', url: string, user = 'librarian', payload?: object) =>
    app.inject({
      method,
      url: `/api/v1${url}`,
      headers: { [INTERNAL_HEADERS.user]: user, [INTERNAL_HEADERS.channel]: 'ch12' },
      ...(payload !== undefined ? { payload } : {}),
    });
  try {
    await mkdir(join(base, 'online'));
    await mkdir(join(base, 'near'));
    await service.bootstrapTarget(join(base, 'online'));
    const near = await call('POST', '/storage-targets', 'librarian', {
      name: 'near',
      tier: 'near-line',
      kind: 'fs',
      root: join(base, 'near'),
      isDefault: true,
      restore: { delaySec: 60, mbPerSec: 100 },
    });
    assert.equal(near.statusCode, 201, near.body);
    const assetId = ulid();
    const { file } = await service.place(
      { channelId: 'ch12', assetId, kind: 'original', producedBy: 'ingest' },
      Readable.from([Buffer.from('the master')]),
      () => true,
    );

    const nothing = await call('POST', `/assets/${assetId}/restore`);
    assert.equal(nothing.statusCode, 200);
    assert.deepEqual(nothing.json(), { etaSeconds: 0, files: [] });

    await service.requestOperation(
      { kind: 'move', fileId: file.id, toTargetId: near.json<{ id: string }>().id },
      'test',
    );
    await service.work('w', 5);

    assert.equal((await call('POST', `/assets/${assetId}/restore`, 'reader')).statusCode, 403);
    assert.equal((await call('POST', `/assets/${ulid()}/restore`)).statusCode, 404);
    for (const bad of [{ kinds: [] }, { kinds: ['master'] }, { files: ['x'] }]) {
      const res = await call('POST', `/assets/${assetId}/restore`, 'librarian', bad);
      assert.equal(res.statusCode, 422, JSON.stringify(bad));
    }

    const accepted = await call('POST', `/assets/${assetId}/restore`, 'librarian', {
      kinds: ['original'],
    });
    assert.equal(accepted.statusCode, 202, accepted.body);
    const { restoreRequestId, etaSeconds } = accepted.json<{
      restoreRequestId: string;
      etaSeconds: number;
    }>();
    assert.ok(etaSeconds > 55 && etaSeconds <= 61, `the target's delay: ${etaSeconds}`);

    await service.work('w', 5, 'restore');
    await service.settleRestores();
    const one = await call('GET', `/restores/${restoreRequestId}`, 'reader');
    assert.equal(one.json<RestoreRequest>().state, 'completed');
    assert.equal('correlationId' in one.json<object>(), false);
    const list = await call('GET', '/restores?state=completed&limit=5', 'reader');
    assert.deepEqual(
      list.json<RestoreRequest[]>().map((r) => r.id),
      [restoreRequestId],
    );
    assert.equal((await call('GET', '/restores?state=done')).statusCode, 422);
    assert.equal((await call('GET', '/restores?limit=0')).statusCode, 422);
    assert.equal((await call('GET', `/restores/${ulid()}`)).statusCode, 404);
  } finally {
    await app.close();
    await rm(base, { recursive: true, force: true });
  }
});

test('restore.concurrency: two at once until an operator says otherwise', async () => {
  const service = new HsmService({
    store: sqliteHsmStore(),
    drivers: () => Promise.reject(new Error('no storage here')),
  });
  assert.equal(await service.restoreConcurrency(), 2);
  const operator = {
    userId: 'op',
    channelId: 'ch12',
    policy: compile({
      subjectId: 'op',
      permVersion: 1,
      rules: [{ id: 'c', permissions: ['config:admin'] }],
      roles: [],
      groups: [],
    }),
  };
  const set = (value: number) =>
    service.putSetting(operator, 'restore.concurrency', { level: 'deployment', value }, undefined);
  await assert.rejects(set(0));
  await assert.rejects(set(17));
  await set(1);
  assert.equal(await service.restoreConcurrency(), 1);
});

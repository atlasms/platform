// EP-31.10 — the control-room export allow-list: a deployment setting (`export.destinations`),
// written only by an unscoped config:admin, each root checked against HSM's storage mount at the
// write, and served to a signed reader as names and channels only — never the root.

import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { compile } from '@atlas/policy';
import { signInternal } from '@atlas/service-kit';
import {
  buildHsmApp,
  driverFactory,
  HsmService,
  parseExportDestinations,
  sqliteHsmStore,
} from '../src/index.ts';

const KEY = 'k'.repeat(40);
const READ_KEY = 'r'.repeat(40);
const PATH = '/internal/v1/export-destinations';

test('the allow-list is parsed strictly: a line each, roots under the mount, channels by id', () => {
  assert.deepEqual(parseExportDestinations('', '/storage'), []);
  assert.deepEqual(
    parseExportDestinations(
      '\n  mcr-a   /storage/export/mcr-a/  ch12,ch12,ch13 \r\nmcr-b\t/storage/x\tch99\n',
      '/storage/',
    ),
    [
      { name: 'mcr-a', root: '/storage/export/mcr-a', channels: ['ch12', 'ch13'] },
      { name: 'mcr-b', root: '/storage/x', channels: ['ch99'] },
    ],
  );
  const refused = (text: string, reason: RegExp) =>
    assert.throws(() => parseExportDestinations(text, '/storage'), reason);
  refused('mcr-a /storage/x', /line 1: a destination is/);
  refused('ok /storage/x ch1\nMCR /storage/y ch12', /line 2: MCR/);
  refused('a storage/x ch12', /absolute path/);
  // Outside the mount, including by `..` and by a sibling that only shares the prefix.
  refused('a /etc ch12', /under \/storage/);
  refused('a /storage/../etc ch12', /under \/storage/);
  refused('a /storage-other/x ch12', /under \/storage/);
  refused('a /storage ch12', /under \/storage/);
  refused('a /storage/x ch12,', /channels are ids/);
  refused('a /storage/x ch12\na /storage/y ch13', /named twice/);
});

async function harness() {
  const base = await mkdtemp(join(tmpdir(), 'hsm-exports-'));
  const store = sqliteHsmStore();
  // A container's mount, not this machine's: nothing here touches the disk under it.
  const service = new HsmService({
    store,
    drivers: driverFactory({ credentialsDir: base }),
    fsBase: '/storage',
  });
  const operator = (grantChannels?: string[]) => ({
    userId: 'ops',
    channelId: 'ch12',
    policy: compile({
      subjectId: 'ops',
      permVersion: 1,
      rules: [
        {
          id: 'r',
          permissions: ['config:admin', 'config:read'],
          ...(grantChannels ? { scope: { channelIds: grantChannels } } : {}),
        },
      ],
      roles: [],
      groups: [],
    }),
  });
  const app = await buildHsmApp({
    service,
    policyFor: () => operator().policy,
    internalKeys: [KEY],
    readKeys: [READ_KEY],
    fsBase: base,
  });
  return {
    service,
    store,
    app,
    operator,
    close: async () => {
      await app.close();
      await rm(base, { recursive: true, force: true });
    },
  };
}

test('export.destinations: an unscoped config:admin writes it, audited; a root outside the mount is a 422', async () => {
  const h = await harness();
  try {
    assert.deepEqual(await h.service.exportDestinations(), [], 'empty: nothing may be exported');
    const set = (value: string, caller = h.operator(), version?: number) =>
      h.service.putSetting(caller, 'export.destinations', { level: 'deployment', value }, version);

    await assert.rejects(set('mcr-a /etc/passwd ch12'), (err: unknown) => {
      assert.equal((err as { status?: number }).status, 422);
      assert.match((err as Error).message, /under \/storage/);
      return true;
    });
    await assert.rejects(set('not a destination line at all'), (err: unknown) => {
      assert.equal((err as { status?: number }).status, 422);
      return true;
    });
    // A config:admin narrowed to one channel cannot write the deployment's list.
    await assert.rejects(set('mcr-a /storage/export/mcr-a ch12', h.operator(['ch12'])), (err) => {
      assert.equal((err as { status?: number }).status, 403);
      return true;
    });

    const view = await set('mcr-a /storage/export/mcr-a ch12');
    assert.equal(view.key, 'export.destinations');
    assert.deepEqual(await h.service.exportDestinations(), [
      { name: 'mcr-a', root: '/storage/export/mcr-a', channels: ['ch12'] },
    ]);
  } finally {
    await h.close();
  }
});

test('export.destinations: a channel sees that the list is set, and none of what is on it', async () => {
  const h = await harness();
  try {
    const value = 'mcr-a /storage/export/mcr-a ch12\nmcr-b /storage/export/mcr-b ch99';
    await h.service.putSetting(
      h.operator(),
      'export.destinations',
      { level: 'deployment', value },
      undefined,
    );
    const list = async (caller: ReturnType<typeof h.operator>) =>
      (await h.service.settingsView(caller)).settings.find((s) => s.key === 'export.destinations')!;

    const channel = await list(h.operator(['ch12']));
    assert.equal(channel.resolved.redacted, true);
    assert.equal(channel.levels.deployment?.redacted, true);
    assert.deepEqual(channel.writable, []);
    assert.doesNotMatch(
      JSON.stringify({ resolved: channel.resolved, levels: channel.levels }),
      /mcr-|storage/,
    );

    const platform = await list(h.operator());
    assert.equal(platform.resolved.value, value);
    assert.equal(platform.levels.deployment?.value, value);
  } finally {
    await h.close();
  }
});

test('GET /internal/v1/export-destinations: a reader key sees names and channels, never a root', async () => {
  const h = await harness();
  try {
    await h.service.putSetting(
      h.operator(),
      'export.destinations',
      { level: 'deployment', value: 'mcr-a /storage/export/mcr-a ch12' },
      undefined,
    );
    const get = (key?: string) =>
      h.app.inject({
        method: 'GET',
        url: PATH,
        headers: key
          ? { 'x-atlas-internal': signInternal(key, { method: 'GET', path: PATH, body: '' }) }
          : {},
      });
    const read = await get(READ_KEY);
    assert.equal(read.statusCode, 200, read.body);
    assert.deepEqual(read.json(), { destinations: [{ name: 'mcr-a', channels: ['ch12'] }] });
    assert.doesNotMatch(read.body, /\/storage/, 'the root stays in HSM');
    assert.equal((await get(KEY)).statusCode, 200, 'a producer key reads it too');
    assert.equal((await get()).statusCode, 401, 'unsigned');
    assert.equal((await get('x'.repeat(40))).statusCode, 401, 'an unknown key');
  } finally {
    await h.close();
  }
});

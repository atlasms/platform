// EP-30.7 — a person's Studio workspace, server-side per channel (FR-UI-3). The caller's own,
// always: keyed by the token's subject and channel, no permission, nobody else's. Compare-and-set on
// its version; bounded in size; not audited (decided 2026-12-05) — nothing reaches the outbox.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  buildIamApp,
  IamService,
  KeyRing,
  sqliteIamStore,
  WORKSPACE_MAX_BYTES,
} from '../src/index.ts';

async function iam() {
  const keyRing = await KeyRing.create('k1');
  const store = sqliteIamStore();
  const service = new IamService({ keyRing, store });
  const jo = await service.createUser({
    username: 'jo',
    password: 'pw-pw-pw-pw',
    channelId: 'ch12',
  });
  const al = await service.createUser({
    username: 'al',
    password: 'pw-pw-pw-pw',
    channelId: 'ch12',
  });
  const app = await buildIamApp({ service, keyRing });
  const as = (userId: string, channelId = 'ch12') => ({
    'x-atlas-user': userId,
    'x-atlas-channel': channelId,
  });
  const outboxCount = () =>
    Number((store.db.prepare('SELECT COUNT(*) AS n FROM outbox').get() as { n: number }).n);
  return { app, jo, al, as, outboxCount };
}

const layout = { v: 1, editors: { groups: [], activeGroupId: null }, sideBar: { width: 300 } };

test('a first read is empty at version 0; a save restores; the next save names its version', async () => {
  const { app, jo, as, outboxCount } = await iam();
  try {
    const url = '/api/v1/users/me/workspace';
    const empty = await app.inject({ method: 'GET', url, headers: as(jo.id) });
    assert.equal(empty.statusCode, 200, empty.body);
    assert.deepEqual(empty.json(), { layout: null, version: 0 });

    const before = outboxCount();
    const saved = await app.inject({
      method: 'PUT',
      url: `${url}?version=0`,
      headers: as(jo.id),
      payload: { layout },
    });
    assert.equal(saved.statusCode, 200, saved.body);
    assert.equal(saved.json<{ version: number }>().version, 1);
    assert.equal(outboxCount(), before, 'presentation state: no audit, no event');

    const back = await app.inject({ method: 'GET', url, headers: as(jo.id) });
    assert.deepEqual(back.json<{ layout: unknown }>().layout, layout);

    // Another tab saved meanwhile: a stale version is a 409 that says which version is current.
    const stale = await app.inject({
      method: 'PUT',
      url: `${url}?version=0`,
      headers: as(jo.id),
      payload: { layout },
    });
    assert.equal(stale.statusCode, 409);
    assert.equal(stale.json<{ details: { version: number } }>().details.version, 1);
    const next = await app.inject({
      method: 'PUT',
      url: `${url}?version=1`,
      headers: as(jo.id),
      payload: { layout: { ...layout, sideBar: { width: 320 } } },
    });
    assert.equal(next.json<{ version: number }>().version, 2);
  } finally {
    await app.close();
  }
});

test("one per person per channel — another person's, or another channel's, is never reached", async () => {
  const { app, jo, al, as } = await iam();
  try {
    const url = '/api/v1/users/me/workspace';
    await app.inject({
      method: 'PUT',
      url: `${url}?version=0`,
      headers: as(jo.id),
      payload: { layout },
    });
    const other = await app.inject({ method: 'GET', url, headers: as(al.id) });
    assert.deepEqual(other.json(), { layout: null, version: 0 });
    const elsewhere = await app.inject({ method: 'GET', url, headers: as(jo.id, 'ch99') });
    assert.deepEqual(elsewhere.json(), { layout: null, version: 0 });
    const anonymous = await app.inject({ method: 'GET', url });
    assert.equal(anonymous.statusCode, 401);
  } finally {
    await app.close();
  }
});

test('a malformed save is a 422: no version, no object, too large', async () => {
  const { app, jo, as } = await iam();
  try {
    const url = '/api/v1/users/me/workspace';
    const put = (query: string, payload: unknown) =>
      app.inject({
        method: 'PUT',
        url: `${url}${query}`,
        headers: as(jo.id),
        payload: payload as object,
      });
    assert.equal((await put('', { layout })).statusCode, 422);
    assert.equal((await put('?version=-1', { layout })).statusCode, 422);
    assert.equal((await put('?version=0', { layout: [1, 2] })).statusCode, 422);
    assert.equal((await put('?version=0', { nope: true })).statusCode, 422);
    const huge = { v: 1, blob: 'x'.repeat(WORKSPACE_MAX_BYTES) };
    assert.equal((await put('?version=0', { layout: huge })).statusCode, 422);
  } finally {
    await app.close();
  }
});

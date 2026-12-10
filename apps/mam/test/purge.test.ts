// EP-24.6 ◆ — the purge sweep (FR-APP-8; decided with the product owner 2026-12-10): a rejected asset
// whose `retainUntil` has passed is PURGED — a tombstone, `purged`, with `asset.deleted`
// (`rejected-retention`) that HSM acts on by deleting every file of the asset. Once, whoever sweeps,
// in every channel, the longest-overdue first; the record and its verdicts stay readable, and
// nothing writes to it again.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { validatePayload, type Envelope, type EventPayloads } from '@atlas/contracts';
import { SqliteOutboxStore } from '@atlas/data';
import { InMemoryBroker, OutboxRelay } from '@atlas/messaging';
import { compile } from '@atlas/policy';
import { MamService, type Caller } from '../src/index.ts';
import { seededStore } from './categories.fixture.ts';

const T0 = Date.parse('2026-08-05T12:00:00.000Z');

function harness() {
  const store = seededStore();
  let clock = T0;
  const service = new MamService({ store, now: () => new Date(clock) });
  const broker = new InMemoryBroker();
  const relay = new OutboxRelay(new SqliteOutboxStore(store.db), broker);
  const caller = (userId = 'ana', channelId = 'ch12'): Caller => ({
    userId,
    channelId,
    policy: compile({
      subjectId: userId,
      permVersion: 1,
      rules: [
        {
          id: 'r',
          permissions: ['asset:read', 'asset:write', 'asset:approve'],
          scope: { channelIds: [channelId] },
        },
      ],
    }),
  });
  const rejected = async (retainUntil: string | undefined, who = caller()) => {
    const a = await service.create(who, {
      title: 'Clip',
      mediaType: 'video',
      fileType: 'mxf',
      categoryId: who.channelId === 'ch12' ? 'cat-1' : `cat-1@${who.channelId}`,
    });
    await service.attachRenditions(who, a.id);
    await service.transition(who, a.id, 'startProcessing');
    await service.transition(who, a.id, 'markReady');
    return service.transition(who, a.id, 'reject', {
      reason: 'off-brand',
      ...(retainUntil !== undefined ? { retainUntil } : {}),
    });
  };
  const deleted = async () => {
    await relay.drain();
    return broker.published
      .map((m) => m.body as Envelope)
      .filter((e) => e.type === 'asset.deleted');
  };
  return {
    service,
    caller,
    rejected,
    deleted,
    at: (ms: number) => {
      clock = T0 + ms;
    },
  };
}

test('a reject past retainUntil is purged once — a tombstone, asset.deleted for HSM, audited', async () => {
  const h = harness();
  const soon = await h.rejected('2026-08-05T12:00:30.000Z');
  const later = await h.rejected('2026-08-05T13:00:00.000Z');
  const kept = await h.rejected(undefined); // no retention set: never purged

  assert.equal(await h.service.purgeRetained(), 0, 'nothing is due yet');
  h.at(60_000);
  assert.equal(await h.service.purgeRetained(), 1);
  assert.equal(await h.service.purgeRetained(), 0, 'a second sweep finds nothing — idempotent');

  const read = async (id: string) => (await h.service.get(h.caller(), id)).state;
  assert.deepEqual(
    [await read(soon.id), await read(later.id), await read(kept.id)],
    ['purged', 'rejected', 'rejected'],
  );

  const [event, ...more] = await h.deleted();
  assert.deepEqual(more, []);
  assert.ok(validatePayload('asset.deleted', event!.payload).valid);
  const payload = event!.payload as unknown as EventPayloads['asset.deleted'];
  assert.deepEqual(
    [payload.assetId, payload.reason, payload.deletedBy, event!.actor],
    [soon.id, 'rejected-retention', undefined, { kind: 'service', id: 'mam' }],
  );
  assert.equal(event!.channelId, 'ch12');
});

test('the tombstone: read as ever, its verdicts kept — written never', async () => {
  const h = harness();
  const a = await h.rejected('2026-08-05T12:00:30.000Z');
  h.at(60_000);
  await h.service.purgeRetained();

  const tomb = await h.service.get(h.caller(), a.id);
  assert.equal(tomb.title, 'Clip', 'the record is kept');
  const verdicts = await h.service.verdicts(h.caller(), a.id);
  assert.deepEqual(
    verdicts.map((v) => [v.verdict, v.reason]),
    [['rejected', 'off-brand']],
    'the history outlives the media',
  );
  for (const action of ['approve', 'reject', 'startProcessing'] as const) {
    await assert.rejects(h.service.transition(h.caller(), a.id, action), /was purged/);
  }
  await assert.rejects(h.service.update(h.caller(), a.id, { title: 'x' }), /purged/);
});

test('a list hides tombstones unless asked for them', async () => {
  const h = harness();
  const gone = await h.rejected('2026-08-05T12:00:30.000Z');
  const kept = await h.rejected(undefined);
  h.at(60_000);
  await h.service.purgeRetained();
  const ids = (page: { items: { id: string }[] }) => page.items.map((i) => i.id);
  assert.deepEqual(ids(await h.service.list(h.caller())), [kept.id]);
  assert.deepEqual(ids(await h.service.list(h.caller(), { states: ['purged'] })), [gone.id]);
});

test('every channel is swept, the longest-overdue first, a batch at a time', async () => {
  const h = harness();
  const newer = await h.rejected('2026-08-05T12:00:40.000Z');
  const older = await h.rejected('2026-08-05T12:00:10.000Z', h.caller('ben', 'ch99'));
  h.at(60_000);
  assert.equal(await h.service.purgeRetained(1), 1);
  assert.equal((await h.service.get(h.caller('ben', 'ch99'), older.id)).state, 'purged');
  assert.equal((await h.service.get(h.caller(), newer.id)).state, 'rejected', 'next batch');
  assert.equal(await h.service.purgeRetained(1), 1);
  assert.equal((await h.service.get(h.caller(), newer.id)).state, 'purged');
});

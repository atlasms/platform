// A behaviour suite every ScheduleStore must pass — sqlite in tests, Postgres in production.
//
// Driven through SchedulingService, because what has to hold on the store actually deployed are
// properties of the unit of work: a reel replaced atomically with its events, ids preserved across
// a save, the aggregate's invariants refused, the thin write path NOT refusing overlaps, and the
// two §3.6 reads answering from the materialized rows.

import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildEnvelope,
  subjectFor,
  ulid,
  validatePayload,
  type Envelope,
  type EventPayloads,
} from '@atlas/contracts';
import { InMemoryBroker, OutboxRelay, type Message, type OutboxStore } from '@atlas/messaging';
import { compile, type EffectivePolicy } from '@atlas/policy';
import type { AvailabilitySource } from './availability.ts';
import { fakeDestinations, type ExportProfileInput } from './export-profiles.ts';
import { fakePlayout, PlayoutRefusal } from './playout.ts';
import { HAND_OVER_LIMIT_MS, type ExportRecord } from './sending.ts';
import { SchedulingService, type Caller, type SchedulingServiceOptions } from './service.ts';
import type { ScheduleItemInput } from './schedule.ts';
import type { ScheduleStore } from './store.ts';

export interface ScheduleStoreHarness {
  /** A clean store, plus the outbox store the relay drains — both on the same database. */
  make: () => Promise<{ store: ScheduleStore; outbox: OutboxStore; cleanup?: () => Promise<void> }>;
}

const CH = 'ch12';
const policy: EffectivePolicy = compile({
  subjectId: 'user-1',
  permVersion: 1,
  rules: [{ id: 'r', permissions: ['schedule:read', 'schedule:write'] }],
  roles: [],
  groups: [],
});
const caller = (channelId = CH): Caller => ({
  userId: 'user-1',
  channelId,
  policy,
  correlationId: ulid(),
});

const T0 = Date.parse('2026-09-12T06:00:00.000Z');
const at = (min: number): string => new Date(T0 + min * 60_000).toISOString();
const media = (
  seq: number,
  startMin: number,
  durationMin: number,
  extra: Partial<ScheduleItemInput> = {},
): ScheduleItemInput => ({
  seq,
  start: at(startMin),
  durationSec: durationMin * 60,
  fixed: false,
  itemType: 'media',
  mediaId: ulid(),
  description: '',
  repeat: false,
  featured: false,
  ...extra,
});

/** A live item: streamed, so no mediaId — the key is absent, not undefined. */
const live = (
  seq: number,
  startMin: number,
  durationMin: number,
  extra: Partial<ScheduleItemInput> = {},
): ScheduleItemInput => {
  const { mediaId: _none, ...rest } = media(seq, startMin, durationMin, extra);
  void _none;
  return { ...rest, itemType: 'live' };
};

/** A MAM lifecycle event as the broker delivers it — a real envelope, at a chosen time. */
function assetEvent(
  type: string,
  payload: Record<string, unknown>,
  occurredAt: string,
  channelId = CH,
): Message {
  const envelope = buildEnvelope({
    type,
    channelId,
    payload,
    actor: { kind: 'user', id: 'u-mam' },
  });
  const body = { ...envelope, occurredAt };
  return { id: envelope.messageId, subject: subjectFor(channelId, type), body };
}
const approved = (assetId: string, at: string, expiresAt?: string): Message =>
  assetEvent(
    'asset.approved',
    { assetId, approver: 'u-2', approvedAt: at, ...(expiresAt ? { expiresAt } : {}) },
    at,
  );

/** A librarian: asset rights read and written (the `rights` field group), plus scheduling. */
const librarian = (channelId = CH): Caller => ({
  userId: 'user-lib',
  channelId,
  correlationId: ulid(),
  policy: compile({
    subjectId: 'user-lib',
    permVersion: 1,
    rules: [
      { id: 'sched', permissions: ['schedule:read', 'schedule:write'] },
      { id: 'read', permissions: ['asset:read'] },
      { id: 'rights', permissions: ['asset:write'], fieldGroups: ['rights'] },
    ],
    roles: [],
    groups: [],
  }),
});

/** The channel's playout admin: export profiles written (EP-31.10). */
const playoutAdmin = (channelId = CH): Caller => ({
  userId: 'user-admin',
  channelId,
  correlationId: ulid(),
  policy: compile({
    subjectId: 'user-admin',
    permVersion: 1,
    rules: [{ id: 'r', permissions: ['schedule:read', 'schedule:admin'] }],
    roles: [],
    groups: [],
  }),
});

/** HSM's allow-list in the suite: mcr-a for ch12, mcr-b for ch99 only. */
const DESTINATIONS = [
  { name: 'mcr-a', channels: [CH] },
  { name: 'mcr-b', channels: ['ch99'] },
];

const profile = (extra: Partial<ExportProfileInput> = {}): ExportProfileInput => ({
  name: 'Main control room',
  format: 'mcrlist',
  destination: 'mcr-a',
  pathRewrite: { playoutRoot: '\\\\PLAYOUT01\\media', pathStyle: 'windows' },
  ...extra,
});

/** Who sends to air: `schedule:send`, which writing a schedule does not include. */
const sender = (channelId = CH): Caller => ({
  userId: 'user-send',
  channelId,
  correlationId: ulid(),
  policy: compile({
    subjectId: 'user-send',
    permVersion: 1,
    rules: [{ id: 'r', permissions: ['schedule:read', 'schedule:send'] }],
    roles: [],
    groups: [],
  }),
});

/** Who says what the channel's playout is (EP-33.2's machinery). */
const configurer = (channelId = CH): Caller => ({
  userId: 'user-config',
  channelId,
  correlationId: ulid(),
  policy: compile({
    subjectId: 'user-config',
    permVersion: 1,
    rules: [{ id: 'r', permissions: ['config:admin'], scope: { channelIds: [channelId] } }],
    roles: [],
    groups: [],
  }),
});

/** HSM with every file where it should be. */
const everythingOnline: AvailabilitySource = {
  async check(queries) {
    return queries.map((q) => ({
      ...q,
      found: true,
      channelId: CH,
      tier: 'online' as const,
      status: 'available' as const,
    }));
  },
};

/** HSM's word on an export, off the bus. */
const exportEnded = (
  record: ExportRecord,
  how: 'completed' | 'failed',
  channelId = CH,
): Message => {
  const what = { scheduleId: record.scheduleId, exportId: record.id, destination: 'mcr-a' };
  return assetEvent(
    `playout.export.${how}`,
    how === 'completed'
      ? { ...what, format: 'mcrlist', fileCount: 2, sizeBytes: 2048, durationSeconds: 3 }
      : { ...what, format: 'mcrlist', reason: 'the share is full' },
    new Date().toISOString(),
    channelId,
  );
};

export function scheduleStoreConformance(name: string, harness: ScheduleStoreHarness): void {
  async function withFixture(
    fn: (f: {
      service: SchedulingService;
      store: ScheduleStore;
      drain: () => Promise<Envelope[]>;
    }) => Promise<void>,
    options: Partial<SchedulingServiceOptions> = {},
  ): Promise<void> {
    const { store, outbox, cleanup } = await harness.make();
    const broker = new InMemoryBroker();
    const relay = new OutboxRelay(outbox, broker);
    const service = new SchedulingService({
      store,
      destinations: fakeDestinations(DESTINATIONS),
      ...options,
    });
    const drain = async (): Promise<Envelope[]> => {
      await relay.drain();
      return broker.published.map((m) => m.body as Envelope);
    };
    try {
      await fn({ service, store, drain });
    } finally {
      await cleanup?.();
      await store.close().catch(() => undefined);
    }
  }

  test(`[${name}] a schedule is one per channel per broadcast day, and channel-scoped on read`, async () => {
    await withFixture(async ({ service }) => {
      const s = await service.create(caller(), {
        broadcastDate: '2026-09-12',
        timezone: 'Europe/London',
      });
      assert.equal(s.state, 'draft');
      assert.equal(s.version, 1);
      await assert.rejects(
        service.create(caller(), { broadcastDate: '2026-09-12', timezone: 'Europe/London' }),
        /already exists/,
      );
      await service.create(caller('ch99'), { broadcastDate: '2026-09-12', timezone: 'UTC' }); // another channel: fine
      await assert.rejects(
        service.get(caller('ch99'), s.id),
        /not found|schedule/i,
        "another channel's schedule is not found, not forbidden",
      );
      assert.deepEqual(
        (await service.list(caller())).items.map((x) => x.id),
        [s.id],
      );
    });
  });

  test(`[${name}] the reel is persisted AS GIVEN — overlaps and gaps are not refused (§3.4)`, async () => {
    await withFixture(async ({ service }) => {
      const s = await service.create(caller(), { broadcastDate: '2026-09-12', timezone: 'UTC' });
      // 0–30, 20–50 (overlap), 90–100 (gap). The editor owns these; /validate reports them.
      const reel = await service.replaceItems(caller(), s.id, [
        media(0, 0, 30),
        media(1, 20, 30),
        media(2, 90, 10),
      ]);
      assert.equal(reel.length, 3);
      assert.deepEqual(
        reel.map((i) => i.seq),
        [0, 1, 2],
      );
      assert.equal(reel[0]?.end, at(30), 'end is computed from the materialized start + duration');
      assert.equal(
        (await service.get(caller(), s.id)).version,
        2,
        'a reel write bumps the schedule version',
      );
    });
  });

  test(`[${name}] a save keeps the ids it is given and mints the ones it is not`, async () => {
    await withFixture(async ({ service }) => {
      const s = await service.create(caller(), { broadcastDate: '2026-09-12', timezone: 'UTC' });
      const keep = ulid();
      const first = await service.replaceItems(caller(), s.id, [
        media(0, 0, 10, { id: keep }),
        media(1, 10, 10),
      ]);
      assert.equal(first[0]?.id, keep);
      const minted = first[1]?.id;
      assert.ok(minted && minted !== keep);
      // Save again with the same rows: the kept id survives, the minted one is sent back and kept too.
      const second = await service.replaceItems(caller(), s.id, [
        media(0, 0, 10, { id: keep, description: 'edited' }),
        media(1, 10, 10, { id: minted }),
      ]);
      assert.deepEqual(
        second.map((i) => i.id),
        [keep, minted],
      );
      assert.equal(second[0]?.description, 'edited');
    });
  });

  test(`[${name}] the aggregate's own invariants ARE refused: duplicate seq, live with media, nesting`, async () => {
    await withFixture(async ({ service }) => {
      const s = await service.create(caller(), { broadcastDate: '2026-09-12', timezone: 'UTC' });
      await assert.rejects(
        service.replaceItems(caller(), s.id, [media(0, 0, 10), media(0, 10, 10)]),
        /seq 0 appears twice/,
      );
      await assert.rejects(
        service.addItem(caller(), s.id, { ...media(0, 0, 10), itemType: 'live' }), // mediaId present
        /live item has no mediaId/,
      );
      const liveId = ulid();
      const child = ulid();
      await assert.rejects(
        service.replaceItems(caller(), s.id, [
          live(0, 0, 60, { id: liveId }),
          media(0, 0, 10, { id: child, parentItemId: liveId }),
          media(0, 10, 10, { parentItemId: child }), // a sub-schedule inside a sub-schedule
        ]),
        /only a live item may have a sub-schedule|cannot be nested/,
      );
      await assert.rejects(
        service.replaceItems(caller(), s.id, [media(0, 0, 10, { parentItemId: ulid() })]),
        /is not in this reel/,
      );
    });
  });

  test(`[${name}] a live item's sub-schedule reads back nested, and is removed with its parent`, async () => {
    await withFixture(async ({ service }) => {
      const s = await service.create(caller(), { broadcastDate: '2026-09-12', timezone: 'UTC' });
      const liveId = ulid();
      await service.replaceItems(caller(), s.id, [
        media(0, 0, 10),
        live(1, 10, 60, { id: liveId }),
        media(1, 30, 10, { parentItemId: liveId }),
        media(0, 10, 20, { parentItemId: liveId }),
        media(2, 70, 10),
      ]);
      const reel = await service.items(caller(), s.id);
      assert.deepEqual(
        reel.map((i) => [i.seq, i.parentItemId === liveId ? 'child' : 'top']),
        [
          [0, 'top'],
          [1, 'top'], // the live item
          [0, 'child'],
          [1, 'child'],
          [2, 'top'],
        ],
        'reel order: each live item followed by its sub-reel, both by seq',
      );
      await service.removeItem(caller(), s.id, liveId);
      assert.deepEqual(
        (await service.items(caller(), s.id)).map((i) => i.seq),
        [0, 2],
        'the sub-schedule went with it',
      );
    });
  });

  test(`[${name}] a header write leaves the reel intact — an upsert, not delete-and-insert`, async () => {
    // Found by this suite: sqlite's INSERT OR REPLACE is DELETE + INSERT, and the items cascade on
    // delete, so a PATCH to the notes wiped the reel on the test double while Postgres kept it.
    await withFixture(async ({ service }) => {
      const s = await service.create(caller(), { broadcastDate: '2026-09-12', timezone: 'UTC' });
      await service.replaceItems(caller(), s.id, [media(0, 0, 10), media(1, 10, 10)]);
      await service.update(caller(), s.id, { notes: 'still here?' });
      assert.equal(
        (await service.items(caller(), s.id)).length,
        2,
        'the reel survived the header write',
      );
      await service.addItem(caller(), s.id, media(2, 20, 10));
      assert.equal(
        (await service.items(caller(), s.id)).length,
        3,
        'and an append keeps the others',
      );
    });
  });

  test(`[${name}] §3.6: "what is on air at T" answers from the materialized rows`, async () => {
    await withFixture(async ({ service, store }) => {
      const s = await service.create(caller(), { broadcastDate: '2026-09-12', timezone: 'UTC' });
      await service.replaceItems(caller(), s.id, [
        media(0, 0, 30),
        media(1, 30, 30),
        media(2, 60, 30),
      ]);
      const onAir = await store.onAir(CH, at(35), at(36));
      assert.deepEqual(
        onAir.map((i) => i.seq),
        [1],
      );
      const across = await store.onAir(CH, at(25), at(65));
      assert.deepEqual(
        across.map((i) => i.seq),
        [0, 1, 2],
      );
      assert.deepEqual(await store.onAir('ch99', at(0), at(90)), [], 'channel-scoped');
    });
  });

  test(`[${name}] every write emits schedule.updated AND audit.recorded, in one transaction, valid`, async () => {
    await withFixture(async ({ service, drain }) => {
      const s = await service.create(caller(), { broadcastDate: '2026-09-12', timezone: 'UTC' });
      await service.replaceItems(caller(), s.id, [media(0, 0, 10)]);
      await service.update(caller(), s.id, { notes: 'evening' });
      await service.update(caller(), s.id, { notes: 'evening' }); // no-op: nothing

      const events = await drain();
      // Per SUBJECT order, not global: the relay pipelines different subjects concurrently
      // (EP-03.7 — "different subjects do overlap, that is the point"), so schedule.updated and
      // audit.recorded may interleave on the wire. Each subject's own sequence is what is promised.
      assert.deepEqual(
        events.filter((e) => e.type === 'schedule.updated').length,
        3,
        'three writes, three schedule.updated — the no-op emitted nothing',
      );
      assert.deepEqual(events.filter((e) => e.type === 'audit.recorded').length, 3);
      for (const e of events) {
        const check = validatePayload(e.type, e.payload);
        assert.equal(check.valid, true, `${e.type}: ${JSON.stringify(check.errors)}`);
      }
      const audits = events
        .filter((e) => e.type === 'audit.recorded')
        .map((e) => e.payload as unknown as EventPayloads['audit.recorded']);
      assert.deepEqual(
        audits.map((a) => [a.action, a.revision]),
        [
          ['schedule.created', 1],
          ['schedule.updated', 2],
          ['schedule.updated', 3],
        ],
      );
      assert.ok(
        audits[1]?.delta['items'],
        'the reel change is in the delta, supplied by the caller',
      );
      assert.deepEqual(audits[2]?.delta, { notes: { after: 'evening' } });
      const updates = events
        .filter((e) => e.type === 'schedule.updated')
        .map((e) => e.payload as unknown as EventPayloads['schedule.updated']);
      assert.deepEqual(
        updates.map((u) => u.itemCount),
        [0, 1, 1],
        'in subject order: created empty, reel of one, header edit',
      );
    });
  });

  test(`[${name}] EP-39.4: schedule.updated carries the version and every top-level LIVE item after the change`, async () => {
    await withFixture(async ({ service, drain }) => {
      const s = await service.create(caller(), { broadcastDate: '2026-09-12', timezone: 'UTC' });
      await drain();
      const show = live(1, 0, 30);
      await service.replaceItems(caller(), s.id, [show, media(2, 30, 30)]);
      const after = (await drain())
        .filter((e) => e.type === 'schedule.updated')
        .map((e) => e.payload as unknown as EventPayloads['schedule.updated']);
      const items = await service.items(caller(), s.id);
      const liveItem = items.find((i) => i.itemType === 'live')!;
      assert.deepEqual(after.at(-1)?.liveItems, [
        { itemId: liveItem.id, start: liveItem.start, end: liveItem.end },
      ]);
      assert.equal(after.at(-1)?.version, 2);
      // A media-only reel: an empty list, which tells a recorder there is nothing live any more.
      await service.replaceItems(caller(), s.id, [media(1, 0, 30)]);
      const cleared = (await drain())
        .filter((e) => e.type === 'schedule.updated')
        .map((e) => e.payload as unknown as EventPayloads['schedule.updated']);
      assert.deepEqual(cleared.at(-1)?.liveItems, []);
    });
  });

  test(`[${name}] EP-37.8: schedule.updated carries the broadcast day and its PROGRAMMES — top-level media and live, in reel order`, async () => {
    await withFixture(async ({ service, drain }) => {
      const s = await service.create(caller(), {
        broadcastDate: '2026-09-12',
        timezone: 'Asia/Tehran',
      });
      await drain();
      const category = ulid();
      await service.replaceItems(caller(), s.id, [
        media(2, 30, 30, { mediaTitle: 'Episode 4', categoryId: category, episode: 4 }),
        live(1, 0, 30, { featured: true }),
        media(3, 60, 1, { itemType: 'break' }),
      ]);
      const updates = (await drain())
        .filter((e) => e.type === 'schedule.updated')
        .map((e) => e.payload as unknown as EventPayloads['schedule.updated']);
      const updated = updates.at(-1);
      const items = await service.items(caller(), s.id);
      const byType = (t: string) => items.find((i) => i.itemType === t)!;
      assert.equal(updated?.broadcastDate, '2026-09-12');
      assert.equal(updated?.timezone, 'Asia/Tehran');
      assert.deepEqual(updated?.items, [
        {
          itemId: byType('live').id,
          start: byType('live').start,
          end: byType('live').end,
          live: true,
          featured: true,
        },
        {
          itemId: byType('media').id,
          start: byType('media').start,
          end: byType('media').end,
          mediaId: byType('media').mediaId,
          mediaTitle: 'Episode 4',
          categoryId: category,
          episode: 4,
        },
      ]);
      // EP-36.3: what AIRS a media is more than the programmes — the break's clip is an airing too.
      assert.deepEqual(
        updated?.media,
        [byType('media'), byType('break')].map((i) => ({
          mediaId: i.mediaId,
          start: i.start,
          end: i.end,
        })),
      );
    });
  });

  test(`[${name}] EP-37.10: an item's web overrides are kept on the item and ride its programme`, async () => {
    await withFixture(async ({ service, drain }) => {
      const s = await service.create(caller(), { broadcastDate: '2026-09-13', timezone: 'UTC' });
      await service.replaceItems(caller(), s.id, [
        media(1, 0, 30, {
          mediaTitle: 'Episode 5',
          webTitle: 'Tonight: the final',
          webSummary: 'Who takes the cup.',
          webDescription: 'Live from the stadium.',
        }),
      ]);
      const [item] = await service.items(caller(), s.id);
      assert.deepEqual(
        [item?.webTitle, item?.webSummary, item?.webDescription],
        ['Tonight: the final', 'Who takes the cup.', 'Live from the stadium.'],
        'kept on the item as written',
      );
      const updated = (await drain())
        .filter((e) => e.type === 'schedule.updated')
        .map((e) => e.payload as unknown as EventPayloads['schedule.updated'])
        .at(-1);
      assert.deepEqual(
        [
          updated?.items?.[0]?.webTitle,
          updated?.items?.[0]?.webSummary,
          updated?.items?.[0]?.webDescription,
        ],
        ['Tonight: the final', 'Who takes the cup.', 'Live from the stadium.'],
      );
    });
  });

  test(`[${name}] ATOMICITY: a refused reel leaves the previous reel, the header and the outbox untouched`, async () => {
    await withFixture(async ({ service, drain }) => {
      const s = await service.create(caller(), { broadcastDate: '2026-09-12', timezone: 'UTC' });
      await service.replaceItems(caller(), s.id, [media(0, 0, 10)]);
      const published = (await drain()).length;
      await assert.rejects(
        service.replaceItems(caller(), s.id, [media(0, 0, 10), media(0, 10, 10)]),
        /twice/,
      );
      assert.equal((await service.items(caller(), s.id)).length, 1);
      assert.equal((await service.get(caller(), s.id)).version, 2);
      assert.equal((await drain()).length, published);
    });
  });

  // --- EP-31: MAM's word on approvals, and the validation that reads it ------------------------------

  test(`[${name}] APPROVALS: each fact lands once, in any order — a stale verdict or expiry never undoes a newer one`, async () => {
    await withFixture(async ({ service, store }) => {
      const a = ulid();
      const first = approved(a, '2026-09-10T10:00:00.000Z', '2026-12-31T00:00:00.000Z');
      assert.equal(await service.applyAssetEvent(first), 'applied');
      assert.equal(await service.applyAssetEvent(first), 'duplicate', 'a redelivery is seen');
      assert.deepEqual(await store.approvals(CH, [a]), [
        {
          assetId: a,
          channelId: CH,
          state: 'approved',
          stateAsOf: '2026-09-10T10:00:00.000Z',
          expiresAt: '2026-12-31T00:00:00.000Z',
          expiryAsOf: '2026-09-10T10:00:00.000Z',
        },
      ]);

      // The expiry moved by an edit at 11:00; then an OLDER approval is redelivered: it sets nothing.
      const edited = assetEvent(
        'asset.updated',
        {
          assetId: a,
          changedFields: ['expiresAt'],
          source: 'user',
          expiresAt: '2026-10-01T00:00:00.000Z',
        },
        '2026-09-10T11:00:00.000Z',
      );
      assert.equal(await service.applyAssetEvent(edited), 'applied');
      const stale = approved(a, '2026-09-09T09:00:00.000Z');
      assert.equal(await service.applyAssetEvent(stale), 'unchanged');
      const [record] = await store.approvals(CH, [a]);
      assert.deepEqual(
        [record?.state, record?.expiresAt],
        ['approved', '2026-10-01T00:00:00.000Z'],
      );

      // An edit that does not touch the expiry, and an event about something else: nothing.
      const renamed = assetEvent(
        'asset.updated',
        { assetId: a, changedFields: ['title'], source: 'user' },
        '2026-09-10T12:00:00.000Z',
      );
      assert.equal(await service.applyAssetEvent(renamed), 'unchanged');
      const created = assetEvent(
        'asset.created',
        { assetId: a, title: 'x', type: 'video', state: 'created' },
        '2026-09-10T12:00:00.000Z',
      );
      assert.equal(await service.applyAssetEvent(created), 'ignored');

      // The expiry edit arriving BEFORE any verdict (two cursors, a redelivery): kept, verdict unknown.
      const b = ulid();
      await service.applyAssetEvent(
        assetEvent(
          'asset.updated',
          { assetId: b, changedFields: ['expiresAt'], source: 'user', expiresAt: null },
          '2026-09-10T11:00:00.000Z',
        ),
      );
      assert.equal((await store.approvals(CH, [b]))[0]?.state, 'unknown');
      await service.applyAssetEvent(
        approved(b, '2026-09-10T10:00:00.000Z', '2026-09-20T00:00:00.000Z'),
      );
      const [late] = await store.approvals(CH, [b]);
      assert.equal(late?.state, 'approved', 'the verdict still lands');
      assert.equal(late?.expiresAt, undefined, 'and the newer "cleared" expiry stands');

      // Rejected later: the verdict follows the latest word.
      await service.applyAssetEvent(
        assetEvent(
          'asset.rejected',
          { assetId: a, reason: 'bad audio' },
          '2026-09-11T08:00:00.000Z',
        ),
      );
      assert.equal((await store.approvals(CH, [a]))[0]?.state, 'rejected');

      // Another channel's record is not visible here, and another channel cannot write this one.
      assert.deepEqual(await store.approvals('ch99', [a, b]), []);
      await assert.rejects(
        service
          .applyAssetEvent(approved(a, '2026-09-12T00:00:00.000Z'))
          .then(() =>
            service.applyAssetEvent(
              assetEvent(
                'asset.expired',
                { assetId: a, expiredAt: '2026-09-12T00:00:00.000Z' },
                '2026-09-12T01:00:00.000Z',
                'ch99',
              ),
            ),
          ),
        /recorded in channel ch12, not ch99/,
      );
      // A body that is not an envelope is refused — to the broker, never skipped.
      await assert.rejects(
        service.applyAssetEvent({
          id: ulid(),
          subject: 'atlas.ch12.asset.approved',
          body: { assetId: a },
        }),
        /not an envelope/,
      );
    });
  });

  test(`[${name}] VALIDATE: every kind named on its item, judged at AIR time — and a failed run changes nothing but says so`, async () => {
    await withFixture(async ({ service, drain }) => {
      const s = await service.create(caller(), {
        broadcastDate: '2026-09-12',
        timezone: 'Europe/London',
      });
      const ok = ulid();
      const lapsing = ulid(); // approved, but only until 06:50 — it airs 06:40–07:00
      const never = ulid();
      await service.applyAssetEvent(approved(ok, '2026-09-01T00:00:00.000Z'));
      await service.applyAssetEvent(approved(lapsing, '2026-09-01T00:00:00.000Z', at(50)));
      const reel = await service.replaceItems(caller(), s.id, [
        media(0, 0, 30, { mediaId: ok, mediaTitle: 'News' }), //        06:00–06:30
        media(1, 20, 10, { mediaId: ok }), //                           06:20–06:30  overlap 10 min
        media(2, 40, 20, { mediaId: lapsing }), //                      06:40–07:00  gap 10 min; expiry
        media(3, 55, 5, { mediaId: never, fixed: true }), //            06:55–07:00  anchor 5 min; approval
        live(4, 60, 30, { description: 'studio' }), //                  07:00–07:30
      ]);
      const liveId = reel.find((i) => i.itemType === 'live')!.id;
      await service.addItem(caller(), s.id, {
        ...media(0, 85, 10, { mediaId: ok, mediaTitle: 'VT' }), //      07:25–07:35  outside its live item
        parentItemId: liveId,
      });
      const before = await service.get(caller(), s.id);
      const seen = (await drain()).length;

      const report = await service.validate(caller(), s.id);
      assert.equal(report.valid, false);
      assert.equal(report.state, 'draft');
      assert.equal(report.version, before.version, 'a failed run on a draft writes nothing');
      assert.deepEqual(report.unchecked, ['availability']);
      const byItem = (seq: number) => reel.find((i) => i.seq === seq && !i.parentItemId)!.id;
      assert.deepEqual(
        report.issues.map((i) => [i.kind, i.severity, i.seconds]),
        [
          ['overlap', 'critical', 600],
          ['gap', 'warning', 600],
          ['anchor', 'critical', 300],
          ['overlap', 'critical', undefined],
          ['expiry', 'critical', undefined],
          ['approval', 'critical', undefined],
        ],
      );
      assert.deepEqual(
        report.issues.slice(0, 3).map((i) => i.itemId),
        [byItem(1), byItem(2), byItem(3)],
      );
      // In the schedule's zone (BST, +1): what the person reading it plans in.
      assert.equal(
        report.issues[0]!.message,
        '“media” starts at 07:20:00, 600 s before “News” ends',
      );
      assert.match(report.issues[2]!.message, /runs 300 s into the fixed start of .* at 07:55:00$/);
      assert.match(
        report.issues[3]!.message,
        /“VT” runs outside its live item “studio” \(08:00:00–08:30:00\)/,
      );
      assert.match(
        report.issues[4]!.message,
        /the approval expires at 2026-09-12T06:50:00.000Z, before it ends$/,
      );
      assert.match(report.issues[5]!.message, /has no approval from MAM yet$/);

      const events = (await drain()).slice(seen);
      assert.deepEqual(
        events.map((e) => e.type),
        ['schedule.validated'],
        'announced, not audited: nothing changed',
      );
      const payload = events[0]!.payload as unknown as EventPayloads['schedule.validated'];
      assert.ok(validatePayload('schedule.validated', payload).valid);
      assert.equal(payload.issues?.length, 6);
    });
  });

  test(`[${name}] VALIDATE: a clean run makes a draft validated (audited); an edit, or a lapse, makes it a draft again`, async () => {
    await withFixture(async ({ service, drain }) => {
      const s = await service.create(caller(), { broadcastDate: '2026-09-12', timezone: 'UTC' });
      const a = ulid();
      await service.applyAssetEvent(approved(a, '2026-09-01T00:00:00.000Z'));
      await service.replaceItems(caller(), s.id, [
        media(0, 0, 30, { mediaId: a }),
        live(1, 30, 30),
      ]);
      await drain();

      const clean = await service.validate(caller(), s.id);
      assert.deepEqual(
        [clean.valid, clean.state, clean.version, clean.issues],
        [true, 'validated', 3, []],
      );
      // The last audit record of the stream — the sqlite outbox orders a transaction's rows by a
      // clock that ties, so position within one commit is not a thing to assert on.
      const lastAudit = (events: Envelope[]) =>
        events.filter((e) => e.type === 'audit.recorded').at(-1)!
          .payload as unknown as EventPayloads['audit.recorded'];
      let events = await drain();
      assert.deepEqual(
        events
          .slice(-3)
          .map((e) => e.type)
          .sort(),
        ['audit.recorded', 'schedule.updated', 'schedule.validated'],
      );
      const audit = lastAudit(events);
      assert.equal(audit.action, 'schedule.validated');
      assert.deepEqual(audit.delta['state'], { before: 'draft', after: 'validated' });

      // Validating again changes nothing: announced, not written.
      const again = await service.validate(caller(), s.id);
      assert.deepEqual([again.state, again.version], ['validated', 3]);

      // Any edit is a draft again (§3.1).
      const edited = await service.update(caller(), s.id, { notes: 'late change' });
      assert.equal(edited.state, 'draft');
      assert.equal((await service.validate(caller(), s.id)).state, 'validated');

      // With no edit at all, MAM rejects the media: the next run takes the schedule back to draft.
      await service.applyAssetEvent(
        assetEvent('asset.rejected', { assetId: a, reason: 'rights' }, '2026-09-11T00:00:00.000Z'),
      );
      const lapsed = await service.validate(caller(), s.id);
      assert.deepEqual([lapsed.valid, lapsed.state], [false, 'draft']);
      assert.match(lapsed.issues[0]!.message, /was rejected in review$/);
      events = await drain();
      assert.deepEqual(lastAudit(events).delta['state'], { before: 'validated', after: 'draft' });
    });
  });

  test(`[${name}] VALIDATE: the state is written only over the version validated — an edit in between is a 409`, async () => {
    await withFixture(async ({ service, store }) => {
      const s = await service.create(caller(), { broadcastDate: '2026-09-12', timezone: 'UTC' });
      const current = await store.get(s.id);
      const moved = { ...current!, state: 'validated' as const, version: current!.version + 1 };
      assert.equal(await store.transaction((tx) => tx.put(moved, current!.version + 5)), false);
      assert.equal(
        (await store.get(s.id))?.state,
        'draft',
        'nothing written over the wrong version',
      );
      assert.equal(await store.transaction((tx) => tx.put(moved, current!.version)), true);
      assert.equal((await store.get(s.id))?.state, 'validated');
    });
  });

  test(`[${name}] VALIDATE is schedule:write, in the caller's channel`, async () => {
    await withFixture(async ({ service }) => {
      const s = await service.create(caller(), { broadcastDate: '2026-09-12', timezone: 'UTC' });
      const reader: Caller = {
        ...caller(),
        policy: compile({
          subjectId: 'user-2',
          permVersion: 1,
          rules: [{ id: 'r', permissions: ['schedule:read'] }],
          roles: [],
          groups: [],
        }),
      };
      await assert.rejects(service.validate(reader, s.id), /schedule:write/);
      await assert.rejects(service.validate(caller('ch99'), s.id), /not found|schedule/i);
    });
  });

  // --- EP-31: rights windows ---------------------------------------------------------------------

  test(`[${name}] RIGHTS WINDOWS: written under the rights group, audited, compare-and-set, channel-scoped`, async () => {
    await withFixture(async ({ service, drain }) => {
      const asset = ulid();
      const w = await service.createRightsWindow(librarian(), {
        assetId: asset,
        validFrom: at(0),
        validTo: at(120),
        territory: 'GB',
      });
      assert.equal(w.version, 1);
      assert.equal(w.channelId, CH);
      assert.deepEqual(
        (await service.listRightsWindows(librarian(), { assetId: asset })).map((x) => x.id),
        [w.id],
      );
      const moved = await service.updateRightsWindow(librarian(), w.id, 1, {
        assetId: asset,
        validFrom: at(0),
        validTo: at(240),
      });
      assert.equal(moved.version, 2);
      assert.equal(moved.territory, undefined, 'a PUT replaces the terms — territory was not sent');
      await assert.rejects(
        service.updateRightsWindow(librarian(), w.id, 1, {
          assetId: asset,
          validFrom: at(0),
          validTo: at(60),
        }),
        /not at version 1/,
      );
      await assert.rejects(service.deleteRightsWindow(librarian(), w.id, 1), /not at version 1/);

      // Another channel's window is not found; the channel's list does not hold another's.
      await assert.rejects(
        service.getRightsWindow(librarian('ch99'), w.id),
        /not found|rights window/i,
      );
      assert.deepEqual(await service.listRightsWindows(librarian('ch99')), []);

      // A scheduler without the rights group reads nothing and writes nothing here.
      await assert.rejects(service.listRightsWindows(caller()), /asset:read/);
      await assert.rejects(
        service.createRightsWindow(caller(), {
          categoryId: 'films',
          validFrom: at(0),
          validTo: at(1),
        }),
        /asset:write/,
      );

      await service.deleteRightsWindow(librarian(), w.id, 2);
      assert.deepEqual(await service.listRightsWindows(librarian()), []);

      const audits = (await drain())
        .filter((e) => e.type === 'audit.recorded')
        .map((e) => e.payload as unknown as EventPayloads['audit.recorded'])
        .filter((a) => a.entityType === 'rights-window');
      assert.deepEqual(
        audits.map((a) => [a.action, a.revision]),
        [
          ['rights-window.created', 1],
          ['rights-window.updated', 2],
          ['rights-window.deleted', 3],
        ],
      );
      assert.deepEqual(audits[1]!.delta['validTo'], { before: at(120), after: at(240) });
      assert.deepEqual(audits[1]!.delta['territory'], { before: 'GB' });
      assert.deepEqual(
        audits[2]!.delta['assetId'],
        { before: asset },
        'a delete records what went',
      );
    });
  });

  // --- EP-31.10: export profiles ------------------------------------------------------------------

  test(`[${name}] EXPORT PROFILES: schedule:admin writes, HSM's allow-list decides the destination, audited, compare-and-set, channel-scoped`, async () => {
    await withFixture(async ({ service, store, drain }) => {
      const p = await service.createExportProfile(playoutAdmin(), profile());
      assert.equal(p.version, 1);
      assert.equal(p.channelId, CH);
      assert.deepEqual(p.pathRewrite, {
        playoutRoot: '\\\\PLAYOUT01\\media',
        pathStyle: 'windows',
      });

      // A name is unique in its channel — and only there.
      await assert.rejects(service.createExportProfile(playoutAdmin(), profile()), /already has/);
      // A destination not on the list, or on it for another channel only, reads the same.
      await assert.rejects(
        service.createExportProfile(playoutAdmin(), profile({ name: 'B', destination: 'nope' })),
        /not an export destination for this channel/,
      );
      await assert.rejects(
        service.createExportProfile(playoutAdmin(), profile({ name: 'B', destination: 'mcr-b' })),
        /not an export destination for this channel/,
      );
      const other = await service.createExportProfile(
        playoutAdmin('ch99'),
        profile({ destination: 'mcr-b' }),
      );

      // Read under schedule:read; another channel's is not found and not listed.
      assert.deepEqual(
        (await service.listExportProfiles(caller())).map((x) => x.id),
        [p.id],
      );
      await assert.rejects(
        service.getExportProfile(caller(), other.id),
        /not found|export profile/i,
      );
      // A scheduler without schedule:admin writes nothing here.
      await assert.rejects(
        service.createExportProfile(caller(), profile({ name: 'C' })),
        /schedule:admin/,
      );

      const moved = await service.updateExportProfile(playoutAdmin(), p.id, 1, {
        ...profile(),
        pathRewrite: { playoutRoot: '/mnt/playout', pathStyle: 'posix' },
      });
      assert.equal(moved.version, 2);
      assert.equal(moved.createdAt, p.createdAt);
      // Renaming to its own name is not a clash; a stale version is a 409.
      await assert.rejects(
        service.updateExportProfile(playoutAdmin(), p.id, 1, profile()),
        /not at version 1/,
      );
      await assert.rejects(
        service.deleteExportProfile(playoutAdmin(), p.id, 1),
        /not at version 1/,
      );
      assert.equal((await store.exportProfile(p.id))?.version, 2, 'nothing written by a 409');

      await service.deleteExportProfile(playoutAdmin(), p.id, 2);
      assert.deepEqual(await service.listExportProfiles(caller()), []);
      // The name is free again once its profile is gone.
      await service.createExportProfile(playoutAdmin(), profile());

      const audits = (await drain())
        .filter((e) => e.type === 'audit.recorded' && e.channelId === CH)
        .map((e) => e.payload as unknown as EventPayloads['audit.recorded'])
        .filter((a) => a.entityType === 'export-profile' && a.entityId === p.id);
      assert.deepEqual(
        audits.map((a) => [a.action, a.revision]),
        [
          ['export-profile.created', 1],
          ['export-profile.updated', 2],
          ['export-profile.deleted', 3],
        ],
      );
      assert.deepEqual(audits[1]!.delta['pathRewrite'], {
        before: { playoutRoot: '\\\\PLAYOUT01\\media', pathStyle: 'windows' },
        after: { playoutRoot: '/mnt/playout', pathStyle: 'posix' },
      });
      assert.deepEqual(
        audits[2]!.delta['destination'],
        { before: 'mcr-a' },
        'a delete records what went',
      );
    });
  });

  test(`[${name}] EXPORT PROFILES: HSM that cannot be asked is a 503 — nothing is saved unchecked`, async () => {
    const { store, cleanup } = await harness.make();
    try {
      const away = new SchedulingService({
        store,
        destinations: { list: () => Promise.reject(new Error('connect ECONNREFUSED')) },
      });
      await assert.rejects(away.createExportProfile(playoutAdmin(), profile()), (err: unknown) => {
        assert.equal((err as { status?: number }).status, 503);
        return true;
      });
      const unconfigured = new SchedulingService({ store });
      await assert.rejects(
        unconfigured.createExportProfile(playoutAdmin(), profile()),
        /HSM is not configured/,
      );
      assert.deepEqual(await store.exportProfiles(CH), []);
    } finally {
      await cleanup?.();
      await store.close().catch(() => undefined);
    }
  });

  test(`[${name}] VALIDATE: rights — the asset's windows govern, else its category's, else none; wholly inside one`, async () => {
    await withFixture(async ({ service }) => {
      const s = await service.create(caller(), { broadcastDate: '2026-09-12', timezone: 'UTC' });
      const [licensed, film, own] = [ulid(), ulid(), ulid()];
      for (const a of [licensed, film, own]) {
        await service.applyAssetEvent(approved(a, '2026-09-01T00:00:00.000Z'));
      }
      // `licensed` may air 06:00–06:45; category `films` 06:00–07:00 — but `licensed` is ALSO in
      // films, and its own window governs, so the category's longer window does not save it.
      await service.createRightsWindow(librarian(), {
        assetId: licensed,
        validFrom: at(0),
        validTo: at(45),
      });
      await service.createRightsWindow(librarian(), {
        categoryId: 'films',
        validFrom: at(0),
        validTo: at(60),
      });
      await service.replaceItems(caller(), s.id, [
        media(0, 0, 30, { mediaId: licensed, categoryId: 'films', mediaTitle: 'Licensed' }), //  inside
        media(1, 30, 30, { mediaId: licensed, categoryId: 'films', mediaTitle: 'Rerun' }), //    ends 07:00 > 06:45
        media(2, 60, 30, { mediaId: film, categoryId: 'films', mediaTitle: 'Film' }), //         after 07:00
        media(3, 90, 30, { mediaId: own, categoryId: 'news', mediaTitle: 'Own' }), //            not managed
      ]);
      const report = await service.validate(caller(), s.id);
      assert.deepEqual(report.unchecked, ['availability']);
      assert.deepEqual(
        report.issues.map((i) => [i.kind, i.severity, i.message.split(':')[0]]),
        [
          ['rights', 'critical', '“Rerun” at 06'],
          ['rights', 'critical', '“Film” at 07'],
        ],
      );
      assert.match(
        report.issues[0]!.message,
        /outside the media's rights windows \(2026-09-12T06:00–2026-09-12T06:45Z\)$/,
      );
      assert.match(report.issues[1]!.message, /outside the category's rights windows/);
      assert.equal(report.valid, false);

      // Another channel's windows are not this channel's licence.
      await service.createRightsWindow(librarian('ch99'), {
        categoryId: 'films',
        validFrom: at(0),
        validTo: at(600),
      });
      assert.equal((await service.validate(caller(), s.id)).issues.length, 2);
    });
  });
  test(`[${name}] REPLACED (EP-27.6): the new version takes the old one's rights windows once, and an item still naming the old one is WARNED, never re-pointed`, async () => {
    await withFixture(async ({ service, store, drain }) => {
      const s = await service.create(caller(), { broadcastDate: '2026-09-12', timezone: 'UTC' });
      const [old, next] = [ulid(), ulid()];
      await service.applyAssetEvent(approved(old, '2026-09-01T00:00:00.000Z'));
      const own = await service.createRightsWindow(librarian(), {
        assetId: old,
        validFrom: at(0),
        validTo: at(45),
        territory: 'GB',
      });
      // A category's window is the category's, not the asset's: it is not copied.
      await service.createRightsWindow(librarian(), {
        categoryId: 'films',
        validFrom: at(0),
        validTo: at(600),
      });
      await service.replaceItems(caller(), s.id, [
        media(0, 0, 30, { mediaId: old, categoryId: 'films', mediaTitle: 'News' }),
      ]);
      const before = (await drain()).length;

      const replaced = assetEvent(
        'asset.replaced',
        { oldId: old, newId: next },
        '2026-09-02T00:00:00.000Z',
      );
      assert.equal(await service.applyAssetEvent(replaced), 'applied');
      assert.equal(await service.applyAssetEvent(replaced), 'duplicate');
      assert.equal(
        (await store.approvals(CH, [old]))[0]?.replacedById,
        next,
        'the old asset is recorded as superseded',
      );
      assert.equal((await store.approvals(CH, [old]))[0]?.state, 'approved', 'its verdict stands');

      const copied = await service.listRightsWindows(librarian(), { assetId: next });
      assert.equal(copied.length, 1, 'copied once, the redelivery a duplicate');
      assert.deepEqual(
        [copied[0]!.validFrom, copied[0]!.validTo, copied[0]!.territory, copied[0]!.version],
        [own.validFrom, own.validTo, 'GB', 1],
      );
      assert.notEqual(copied[0]!.id, own.id);
      assert.equal(
        (await service.listRightsWindows(librarian(), { assetId: old })).length,
        1,
        'the old asset keeps its own',
      );
      const audits = (await drain())
        .slice(before)
        .filter((e) => e.type === 'audit.recorded')
        .map((e) => ({
          actor: e.actor,
          payload: e.payload as unknown as EventPayloads['audit.recorded'],
        }));
      assert.deepEqual(
        audits.map((a) => [a.payload.entityId, a.payload.action, a.actor?.kind, a.actor?.id]),
        [[copied[0]!.id, 'rights-window.copied', 'service', 'scheduling']],
      );

      // The reel still names the old asset — nothing re-pointed it — and says so, as a warning.
      const report = await service.validate(caller(), s.id);
      assert.deepEqual(
        report.issues.map((i) => [i.kind, i.severity]),
        [['superseded', 'warning']],
      );
      assert.match(report.issues[0]!.message, new RegExp(`new version, ${next}`));
      assert.equal(report.valid, true, 'a warning does not make the reel invalid');
      assert.equal((await service.items(caller(), s.id))[0]!.mediaId, old);
    });
  });

  test(`[${name}] a copy (§3.7) is ONE write on the target: the reel, schedule.updated and an audit record saying where it came from`, async () => {
    await withFixture(async ({ service, store, drain }) => {
      const a = await service.create(caller(), { broadcastDate: '2026-09-12', timezone: 'UTC' });
      const b = await service.create(caller(), { broadcastDate: '2026-09-13', timezone: 'UTC' });
      await service.replaceItems(caller(), a.id, [media(0, 0, 30), media(1, 30, 30)]);
      await service.replaceItems(caller(), b.id, [media(0, 1440, 30), media(1, 1500, 30)]);
      const target = await service.get(caller(), b.id);
      await drain();

      const out = await service.copy(caller(), a.id, {
        from: at(0),
        to: at(60),
        targetScheduleId: b.id,
        targetVersion: target.version,
        at: at(1440),
        mode: 'overwrite',
      });
      assert.deepEqual([out.copied, out.removed, out.schedule.version], [2, 1, target.version + 1]);
      const reel = await store.items(b.id);
      assert.deepEqual(
        reel.map((i) => [i.seq, i.start]),
        [
          [0, at(1440)],
          [1, at(1470)],
          [2, at(1500)],
        ],
      );
      const events = (await drain()).slice(-2);
      assert.deepEqual(
        events.map((e) => e.type),
        ['schedule.updated', 'audit.recorded'],
      );
      const audit = events[1]!.payload as unknown as EventPayloads['audit.recorded'];
      assert.equal(audit.action, 'schedule.copied');
      assert.equal(audit.entityId, b.id);
      assert.deepEqual((audit.delta as Record<string, { after?: unknown }>)['copiedFrom']?.after, {
        scheduleId: a.id,
        from: at(0),
        to: at(60),
        at: at(1440),
        mode: 'overwrite',
      });
      assert.ok(validatePayload('audit.recorded', audit).valid);

      // Over a version the target has moved past: refused, and nothing written.
      await assert.rejects(
        service.copy(caller(), a.id, {
          targetScheduleId: b.id,
          targetVersion: target.version,
          at: at(1440),
          mode: 'merge',
        }),
        /reload/,
      );
      assert.equal((await store.items(b.id)).length, 3);
      // Another channel's target is not found, whatever its id.
      await assert.rejects(
        service.copy(caller('ch99'), a.id, {
          targetScheduleId: b.id,
          targetVersion: out.schedule.version,
          at: at(1440),
          mode: 'merge',
        }),
        /not found|schedule/i,
      );
    });
  });

  // --- send-to-air (EP-31.7) ◆ ---------------------------------------------------------------------------

  type Fixture = Parameters<Parameters<typeof withFixture>[0]>[0];

  /** Two approved films, validated, a profile, and a playout whose format is known. */
  async function ready({ service }: Fixture) {
    const [a, b] = [ulid(), ulid()];
    await service.applyAssetEvent(approved(a, '2026-09-01T10:00:00.000Z'));
    await service.applyAssetEvent(approved(b, '2026-09-01T10:00:00.000Z'));
    const s = await service.create(caller(), { broadcastDate: '2026-09-12', timezone: 'UTC' });
    const reel = [
      media(0, 0, 30, { mediaId: a, mediaTitle: 'The First' }),
      media(1, 30, 30, { mediaId: b, mediaTitle: 'The Second' }),
    ];
    await service.replaceItems(caller(), s.id, reel);
    const report = await service.validate(caller(), s.id);
    assert.equal(report.state, 'validated', JSON.stringify(report.issues));
    const p = await service.createExportProfile(playoutAdmin(), profile());
    const format = { level: 'channel', value: '1920x1080 16:9 25i' };
    await service.putSetting(configurer(), 'playout.tvFormat', format, undefined);
    return { id: s.id, version: report.version, profileId: p.id, a, b, reel };
  }

  test(`[${name}] SEND TO AIR: the version validated, stored with what HSM is asked for, handed over, and sent once HSM says so`, async () => {
    const playout = fakePlayout();
    await withFixture(
      async (f) => {
        const { service, store, drain } = f;
        const { id, version, profileId, a, b } = await ready(f);
        const before = (await drain()).length;

        const record = await service.sendToAir(sender(), id, { profileId, version });
        assert.equal(record.state, 'sending');
        assert.ok(record.acceptedAt, 'HSM took it within the request');
        assert.equal(record.destination, 'mcr-a');
        assert.equal(record.playlist, 'ch12-2026-09-12.MCRlist');
        assert.deepEqual([record.itemCount, record.fileCount], [2, 2]);
        assert.equal(record.requestedBy, 'user-send');
        assert.deepEqual(await service.exportsOf(caller(), id), [record]);

        const [asked] = playout.delivered;
        assert.equal(playout.delivered.length, 1);
        assert.equal(asked!.id, record.id, "the record's id is the export's: asked twice is once");
        assert.deepEqual(
          asked!.files.map((file) => file.assetId),
          [a, b],
        );
        for (const file of asked!.files) {
          assert.ok(
            asked!.playlist.text.includes(file.path),
            'the playlist names each file it has',
          );
        }
        assert.equal(await store.exportRequest(record.id), JSON.stringify(asked));

        const sending = await service.get(caller(), id);
        assert.deepEqual([sending.state, sending.version], ['sending', version + 1]);
        const events = (await drain()).slice(before);
        assert.deepEqual(events.map((e) => e.type).sort(), [
          'audit.recorded',
          'schedule.sent-to-air',
          'schedule.updated',
        ]);
        for (const e of events) {
          const check = validatePayload(e.type, e.payload);
          assert.ok(check.valid, `${e.type}: ${JSON.stringify(check.errors)}`);
        }
        const said = events.find((e) => e.type === 'schedule.sent-to-air')!.payload;
        assert.deepEqual(said, {
          scheduleId: id,
          exportId: record.id,
          version,
          destination: 'mcr-a',
          format: 'mcrlist',
        });
        const audit = events.find((e) => e.type === 'audit.recorded')!
          .payload as unknown as EventPayloads['audit.recorded'];
        assert.equal(audit.action, 'schedule.sent-to-air');

        // While it is under way, it is not sent twice.
        await assert.rejects(
          service.sendToAir(sender(), id, { profileId, version: version + 1 }),
          /being sent already/,
        );

        const done = exportEnded(record, 'completed');
        assert.equal(await service.applyPlayoutEvent(done), 'applied');
        assert.equal(await service.applyPlayoutEvent(done), 'duplicate');
        assert.equal(
          await service.applyPlayoutEvent(exportEnded(record, 'completed')),
          'unchanged',
        );
        const late = exportEnded(record, 'failed');
        assert.equal(await service.applyPlayoutEvent(late), 'unchanged', 'a delivery is final');
        const sent = await service.get(caller(), id);
        assert.deepEqual([sent.state, sent.version], ['sent', version + 2]);
        const [ended] = await service.exportsOf(caller(), id);
        assert.equal(ended!.state, 'sent');
        assert.ok(ended!.completedAt);

        // Sent again as it is: another export of the SAME playlist, so the playout replaces it.
        const again = await service.sendToAir(sender(), id, { profileId, version: sent.version });
        assert.notEqual(again.id, record.id);
        assert.equal(playout.delivered[1]!.playlist.text, asked!.playlist.text);
        assert.deepEqual(
          (await service.exportsOf(caller(), id)).map((r) => r.id),
          [again.id, record.id],
          'newest first',
        );
      },
      { playout, availability: everythingOnline },
    );
  });

  test(`[${name}] SEND TO AIR: whatever is not certain is refused, by name, and nothing is written`, async () => {
    const playout = fakePlayout({
      file: ({ assetId }) =>
        missing.has(assetId) ? { found: false } : (untyped.get(assetId) ?? {}),
    });
    const missing = new Set<string>();
    const untyped = new Map<string, object>();
    let online: AvailabilitySource = everythingOnline;
    await withFixture(
      async (f) => {
        const { service, store, drain } = f;
        const { id, version, profileId, a, b, reel } = await ready(f);
        const input = { profileId, version };
        const before = (await drain()).length;
        const refused = async (why: RegExp, who = sender(), what = input): Promise<void> => {
          await assert.rejects(service.sendToAir(who, id, what), why);
        };

        await refused(/schedule:send/, caller()); // writing a schedule is not sending it
        await refused(/not found|schedule/i, sender('ch99'));
        await refused(/is at version/, sender(), { profileId, version: version - 1 });
        await refused(/profile/, sender(), { profileId: ulid(), version });

        missing.add(b);
        await refused(/The Second at .* has no broadcast file to send/);
        missing.clear();
        untyped.set(a, { path: undefined });
        await refused(/The First at .*: the type of its broadcast file was never recorded/);
        untyped.set(a, { technical: { width: 1920 } });
        await refused(/The First at .* transcode it again/);
        untyped.clear();

        online = { check: async () => Promise.reject(new Error('ECONNREFUSED')) };
        await refused(/HSM cannot say where the files are now/);
        online = {
          check: async (queries) =>
            (await everythingOnline.check(queries)).map((q) => ({ ...q, found: q.assetId !== b })),
        };
        await refused(/not ready for air: .*The Second/);
        online = everythingOnline;

        assert.equal(playout.delivered.length, 0, 'HSM was never asked to deliver any of it');
        assert.deepEqual(await service.exportsOf(caller(), id), []);
        assert.equal((await service.get(caller(), id)).version, version);
        assert.equal((await store.playlistGuids(id)).size, 0);
        assert.equal((await drain()).length, before);

        // MAM withdraws an approval after the validation: the send sees it.
        await service.applyAssetEvent(
          assetEvent(
            'asset.rejected',
            { assetId: a, rejectedBy: 'u-2', reason: 'wrong cut' },
            '2026-09-02T10:00:00.000Z',
          ),
        );
        await refused(/The First/);

        // Edited since: a draft, and a draft is not sent.
        await service.replaceItems(caller(), id, reel);
        const draft = await service.get(caller(), id);
        await refused(/validate it/, sender(), { profileId, version: draft.version });
      },
      { playout, availability: { check: (queries) => online.check(queries) } },
    );
  });

  test(`[${name}] SEND TO AIR: an approval withdrawn while HSM is being asked stops it at the air gate`, async () => {
    let withdraw = async (): Promise<unknown> => undefined;
    const playout = fakePlayout();
    const slow = {
      ...playout,
      files: async (request: Parameters<typeof playout.files>[0]) => {
        await withdraw();
        return playout.files(request);
      },
    };
    await withFixture(
      async (f) => {
        const { id, version, profileId, b } = await ready(f);
        withdraw = () =>
          f.service.applyAssetEvent(
            assetEvent(
              'asset.rejected',
              { assetId: b, rejectedBy: 'u-2', reason: 'rights' },
              '2026-09-02T10:00:00.000Z',
            ),
          );
        await assert.rejects(
          f.service.sendToAir(sender(), id, { profileId, version }),
          /may not air: The Second at .* is not approved/,
        );
        assert.equal(playout.delivered.length, 0);
      },
      { playout: slow, availability: everythingOnline },
    );
  });

  test(`[${name}] SEND TO AIR: the playout's format is a channel's setting, without a guess`, async () => {
    await withFixture(
      async (f) => {
        const { service } = f;
        const { id, version, profileId } = await ready(f);
        const row = (await service.settingsView(configurer())).settings.find(
          (v) => v.key === 'playout.tvFormat',
        )!;
        const at1 = row.levels.channel!.version;
        await service.resetSetting(configurer(), 'playout.tvFormat', 'channel', at1);
        await assert.rejects(
          service.sendToAir(sender(), id, { profileId, version }),
          /playout.tvFormat/,
        );
        for (const value of ['1080i', '1920x1080 16:9 30p', '1920x1080 16:9 25i ']) {
          await assert.rejects(
            service.putSetting(
              configurer(),
              'playout.tvFormat',
              { level: 'channel', value },
              undefined,
            ),
            value,
          );
        }
        await assert.rejects(
          service.putSetting(
            sender(),
            'playout.tvFormat',
            { level: 'channel', value: '1920x1080 16:9 50p' },
            undefined,
          ),
          /config:admin/,
        );
      },
      { playout: fakePlayout(), availability: everythingOnline },
    );
  });

  test(`[${name}] SEND TO AIR: HSM away is asked again for ten minutes, a refusal is not; both end in an alert`, async () => {
    let clock = Date.parse('2026-09-11T12:00:00.000Z');
    let answer = (): void => {
      throw new Error('ECONNREFUSED');
    };
    const playout = fakePlayout({ answer: () => answer() });
    const troubles: unknown[] = [];
    await withFixture(
      async (f) => {
        const { service, drain } = f;
        const { id, version, profileId } = await ready(f);

        const first = await service.sendToAir(sender(), id, { profileId, version });
        assert.deepEqual([first.state, first.acceptedAt], ['sending', undefined]);
        assert.equal(troubles.length, 1);
        assert.deepEqual(
          await service.handOverDue(),
          { accepted: 0, failed: 0, waiting: 0 },
          'the request itself had the first half minute',
        );
        clock += 60_000;
        assert.deepEqual(await service.handOverDue(), { accepted: 0, failed: 0, waiting: 1 });
        answer = () => undefined;
        assert.deepEqual(await service.handOverDue(), { accepted: 1, failed: 0, waiting: 0 });
        assert.deepEqual(await service.handOverDue(), { accepted: 0, failed: 0, waiting: 0 });
        assert.equal(playout.delivered.length, 3);
        for (const asked of playout.delivered) assert.deepEqual(asked, playout.delivered[0]);

        // HSM gave up on it: failed, with its reason, and the schedule can be validated and sent.
        assert.equal(await service.applyPlayoutEvent(exportEnded(first, 'failed')), 'applied');
        assert.equal((await service.get(caller(), id)).state, 'failed');
        assert.equal((await service.exportsOf(caller(), id))[0]!.error, 'the share is full');
        const alerts = async (): Promise<EventPayloads['alert.raised'][]> =>
          (await drain())
            .filter((e) => e.type === 'alert.raised')
            .map((e) => e.payload as unknown as EventPayloads['alert.raised']);
        assert.equal((await alerts()).length, 0, 'HSM raised its own');
        const { state, version: v2 } = await service.validate(caller(), id);
        assert.equal(state, 'validated');

        // Refused outright: it would be refused tomorrow.
        answer = () => {
          throw new PlayoutRefusal('mcr-a is not an export destination for channel ch12');
        };
        const second = await service.sendToAir(sender(), id, { profileId, version: v2 });
        assert.equal(second.state, 'failed');
        assert.match(second.error!, /^HSM refused: mcr-a is not/);
        assert.equal((await alerts()).length, 1);

        // Never reached: given up on, and said so.
        answer = () => {
          throw new Error('ECONNREFUSED');
        };
        const { version: v3 } = await service.get(caller(), id);
        const third = await service.sendToAir(sender(), id, { profileId, version: v3 });
        clock += HAND_OVER_LIMIT_MS;
        assert.deepEqual(await service.handOverDue(), { accepted: 0, failed: 1, waiting: 0 });
        assert.equal((await service.get(caller(), id)).state, 'failed');
        const [, last] = await alerts();
        assert.deepEqual(
          [last!.kind, last!.severity, last!.source],
          ['send-to-air-failed', 'critical', 'scheduling'],
        );
        assert.match(last!.message!, /could not be reached for 10 minutes/);

        // It had been: the answer was what was lost. The control room has the list, so it is sent.
        assert.equal(await service.applyPlayoutEvent(exportEnded(third, 'completed')), 'applied');
        assert.equal((await service.get(caller(), id)).state, 'sent');
        const [ended] = await service.exportsOf(caller(), id);
        assert.deepEqual([ended!.state, ended!.error], ['sent', undefined]);
        for (const e of await drain()) {
          const check = validatePayload(e.type, e.payload);
          assert.ok(check.valid, `${e.type}: ${JSON.stringify(check.errors)}`);
        }
      },
      {
        playout,
        availability: everythingOnline,
        now: () => new Date(clock),
        onPlayoutError: (err) => troubles.push(err),
      },
    );
  });

  test(`[${name}] SEND TO AIR: a replica giving up as another gets through does not fail what HSM has`, async () => {
    let clock = Date.parse('2026-09-11T12:00:00.000Z');
    const now = () => new Date(clock);
    let meanwhile = async (): Promise<unknown> => undefined;
    const playout = fakePlayout({
      answer: async () => {
        await meanwhile();
        throw new Error('timed out');
      },
    });
    await withFixture(
      async (f) => {
        const { service, store, drain } = f;
        const { id, version, profileId } = await ready(f);
        await service.sendToAir(sender(), id, { profileId, version });
        clock += HAND_OVER_LIMIT_MS;
        const other = new SchedulingService({ store, playout: fakePlayout(), now });
        meanwhile = () => other.handOverDue();
        assert.deepEqual(await service.handOverDue(), { accepted: 1, failed: 0, waiting: 0 });
        assert.equal((await service.get(caller(), id)).state, 'sending');
        const [record] = await service.exportsOf(caller(), id);
        assert.deepEqual([record!.state, record!.acceptedAt], ['sending', now().toISOString()]);
        assert.equal((await drain()).filter((e) => e.type === 'alert.raised').length, 0);
      },
      { playout, availability: everythingOnline, now },
    );
  });

  test(`[${name}] SEND TO AIR: an edit while it is under way makes a draft, and the sending's end leaves the draft alone`, async () => {
    const playout = fakePlayout();
    await withFixture(
      async (f) => {
        const { service, drain } = f;
        const { id, version, profileId } = await ready(f);
        const record = await service.sendToAir(sender(), id, { profileId, version });
        await service.update(caller(), id, { notes: 'a late change' });
        const edited = await service.get(caller(), id);
        assert.equal(edited.state, 'draft');

        // Said in another channel's name, of an export nobody made, of no export at all.
        const other = exportEnded(record, 'completed', 'ch99');
        assert.equal(await service.applyPlayoutEvent(other), 'ignored');
        const unknown = exportEnded({ ...record, id: ulid() }, 'completed');
        assert.equal(await service.applyPlayoutEvent(unknown), 'ignored');

        const before = (await drain()).length;
        assert.equal(await service.applyPlayoutEvent(exportEnded(record, 'completed')), 'applied');
        assert.deepEqual(await service.get(caller(), id), edited);
        assert.equal((await service.exportsOf(caller(), id))[0]!.state, 'sent');
        const events = (await drain()).slice(before);
        assert.deepEqual(
          events.map((e) => e.type),
          ['audit.recorded'],
          'the record is audited; the schedule did not change',
        );
      },
      { playout, availability: everythingOnline },
    );
  });

  test(`[${name}] SEND TO AIR: edited and sent again, the older sending's end says nothing of the newer`, async () => {
    await withFixture(
      async (f) => {
        const { service } = f;
        const { id, version, profileId } = await ready(f);
        const older = await service.sendToAir(sender(), id, { profileId, version });
        await service.update(caller(), id, { notes: 'a late change' });
        const { version: now } = await service.validate(caller(), id);
        const newer = await service.sendToAir(sender(), id, { profileId, version: now });

        // HSM ends the older export when the newer one takes over its playlist: both are `sending`.
        assert.equal(await service.applyPlayoutEvent(exportEnded(older, 'failed')), 'applied');
        assert.equal((await service.get(caller(), id)).state, 'sending');
        const states = async () => (await service.exportsOf(caller(), id)).map((r) => r.state);
        assert.deepEqual(await states(), ['sending', 'failed']);
        assert.equal(await service.applyPlayoutEvent(exportEnded(newer, 'completed')), 'applied');
        assert.equal((await service.get(caller(), id)).state, 'sent');
        assert.deepEqual(await states(), ['sent', 'failed']);
      },
      { playout: fakePlayout(), availability: everythingOnline },
    );
  });

  test(`[${name}] an edit, and a send, land only over the version they were made from`, async () => {
    await withFixture(
      async (f) => {
        const { service, store } = f;
        const { id, version, profileId, reel } = await ready(f);
        // Every one of them read the same version; one wins, whatever the order.
        const results = await Promise.allSettled([
          service.sendToAir(sender(), id, { profileId, version }),
          service.replaceItems(caller(), id, reel.slice(0, 1)),
          service.update(caller(), id, { notes: 'at the same time' }),
        ]);
        const won = results.filter((r) => r.status === 'fulfilled').length;
        const after = (await store.get(id))!;
        assert.equal(after.version, version + won, 'as many versions as writes that landed');
        for (const r of results) {
          if (r.status === 'rejected') assert.match(String(r.reason), /reload it|is at version/);
        }
        const [record] = await service.exportsOf(caller(), id);
        if (record) assert.equal(record.itemCount, 2, 'what was sent is what was validated');
      },
      { playout: fakePlayout(), availability: everythingOnline },
    );
  });
}

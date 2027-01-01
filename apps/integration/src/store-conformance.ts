// A behaviour suite every IntegrationStore must pass — node:sqlite in tests, Postgres in production.
//
// Driven through IntegrationService, because what has to hold on the store actually deployed are
// properties of the unit of work: a feed and its audit record commit together or not at all, a
// replace is compare-and-set (two administrators from one version: one wins, one is told), a create
// never overwrites, and a channel lists only its own feeds, in the same order on both adapters.

import test from 'node:test';
import assert from 'node:assert/strict';
import { buildEnvelope, ulid, type Envelope, type EventPayloads } from '@atlas/contracts';
import type { OutboxStore } from '@atlas/messaging';
import { compile } from '@atlas/policy';
import { applyEpgEvent, resolveEpg } from './epg.ts';
import type { InboundFeedInput } from './feed.ts';
import type { OutboundFeedInput } from './outbound.ts';
import { IntegrationService, type ServiceCaller } from './service.ts';
import type { DeliveryReceipt } from './receipt.ts';
import type { PushState } from './push.ts';
import type { WebTarget } from './web-target.ts';
import type { WebPublication } from './web.ts';
import type { FeedRun } from './run.ts';
import type { IntegrationStore } from './store.ts';

export interface IntegrationStoreHarness {
  /** A clean store, plus the outbox store the relay drains — both on the same database. */
  make: () => Promise<{
    store: IntegrationStore;
    outbox: OutboxStore;
    cleanup?: () => Promise<void>;
  }>;
}

const caller = (channelId = 'ch12', userId = 'admin-1'): ServiceCaller => ({
  userId,
  channelId,
  policy: compile({
    subjectId: userId,
    permVersion: 1,
    rules: [
      { id: 'r', permissions: ['feed:read', 'feed:admin'], scope: { channelIds: [channelId] } },
    ],
  }),
  correlationId: ulid(),
});

const input = (over: Partial<InboundFeedInput> = {}): InboundFeedInput => ({
  name: 'Wire — Reuters',
  format: 'xml',
  source: { url: 'https://feeds.example/wire.xml' },
  enabled: true,
  ...over,
});

const outInput = (over: Partial<OutboundFeedInput> = {}): OutboundFeedInput => ({
  name: 'EPG — partner',
  slug: 'partner-epg',
  kind: 'epg-xmltv',
  enabled: true,
  ...over,
});

type Audit = EventPayloads['audit.recorded'];

async function audits(outbox: OutboxStore): Promise<Audit[]> {
  return (await outbox.listUnsent(1000))
    .map((r) => r.message.body as Envelope)
    .filter((e) => e.type === 'audit.recorded')
    .map((e) => e.payload as unknown as Audit);
}

export function integrationStoreConformance(name: string, harness: IntegrationStoreHarness): void {
  const run = (
    title: string,
    fn: (h: Awaited<ReturnType<IntegrationStoreHarness['make']>>) => Promise<void>,
  ) =>
    test(`[${name}] ${title}`, async () => {
      const h = await harness.make();
      try {
        await fn(h);
      } finally {
        await h.cleanup?.();
        await h.store.close();
      }
    });

  run('a created feed reads back whole, with its audit record in the same commit', async (h) => {
    const service = new IntegrationService({ store: h.store });
    const feed = await service.createInboundFeed(caller(), input({ description: 'the wire' }));
    assert.deepEqual(await h.store.inboundFeed(feed.id), feed);
    assert.equal(feed.version, 1);
    assert.equal(feed.channelId, 'ch12');
    assert.equal(feed.createdBy, 'admin-1');

    const [audit] = await audits(h.outbox);
    assert.equal(audit?.entityType, 'feed');
    assert.equal(audit?.entityId, feed.id);
    assert.equal(audit?.revision, 1);
    assert.equal(audit?.action, 'feed.created');
    assert.deepEqual(audit?.delta['source'], { after: feed.source });
  });

  run(
    'a channel lists only its own feeds, by name then id — the same order on both adapters',
    async (h) => {
      const service = new IntegrationService({ store: h.store });
      // Upper case sorts before lower in byte order: a locale collation would put "alpha" first.
      const b = await service.createInboundFeed(caller(), input({ name: 'beta' }));
      const a = await service.createInboundFeed(caller(), input({ name: 'Zulu' }));
      const c = await service.createInboundFeed(caller(), input({ name: 'alpha', enabled: false }));
      await service.createInboundFeed(caller('ch99', 'rival'), input({ name: 'AAA rival' }));

      const listed = await service.listInboundFeeds(caller());
      assert.deepEqual(
        listed.map((f) => f.id),
        [a.id, c.id, b.id],
      );
      assert.equal((await service.listInboundFeeds(caller('ch99', 'rival'))).length, 1);
    },
  );

  run(
    'a replace is compare-and-set: from one version, one administrator wins and one gets 409',
    async (h) => {
      const service = new IntegrationService({ store: h.store });
      const feed = await service.createInboundFeed(caller(), input());

      const first = await service.replaceInboundFeed(caller('ch12', 'admin-1'), feed.id, {
        ...input({ name: 'Wire — renamed' }),
        version: 1,
      });
      assert.equal(first.version, 2);
      assert.equal(first.createdAt, feed.createdAt, 'created stays what it was');

      await assert.rejects(
        service.replaceInboundFeed(caller('ch12', 'admin-2'), feed.id, {
          ...input({ enabled: false }),
          version: 1,
        }),
        (e: Error & { status?: number }) =>
          e.status === 409 && /at version 2, not 1/.test(e.message),
      );
      // The loser wrote nothing: the row is the winner's, and no audit record was committed for it.
      assert.deepEqual(await h.store.inboundFeed(feed.id), first);
      const recorded = await audits(h.outbox);
      assert.deepEqual(
        recorded.map((a) => [a.action, a.revision]),
        [
          ['feed.created', 1],
          ['feed.replaced', 2],
        ],
      );
      assert.deepEqual(recorded[1]?.delta['name'], {
        before: 'Wire — Reuters',
        after: 'Wire — renamed',
      });
    },
  );

  run(
    'an insert never overwrites: a second put of the same id without a version is refused',
    async (h) => {
      const service = new IntegrationService({ store: h.store });
      const feed = await service.createInboundFeed(caller(), input());
      const wrote = await h.store.transaction((tx) =>
        tx.putInboundFeed({ ...feed, name: 'overwritten', version: 9 }),
      );
      assert.equal(wrote, false);
      assert.equal((await h.store.inboundFeed(feed.id))?.name, feed.name);
    },
  );

  run('a transaction that throws leaves neither the row nor its audit record', async (h) => {
    const service = new IntegrationService({ store: h.store });
    const feed = await service.createInboundFeed(caller(), input());
    const before = (await h.outbox.listUnsent(1000)).length;
    await assert.rejects(
      h.store.transaction(async (tx) => {
        await tx.putInboundFeed({ ...feed, name: 'half', version: 2 }, 1);
        throw new Error('boom');
      }),
      /boom/,
    );
    assert.equal((await h.store.inboundFeed(feed.id))?.name, feed.name);
    assert.equal((await h.outbox.listUnsent(1000)).length, before);
  });

  const runOf = (feedId: string, over: Partial<FeedRun> = {}): FeedRun => ({
    id: ulid(),
    channelId: 'ch12',
    feedId,
    feedVersion: 1,
    trigger: 'schedule',
    state: 'queued',
    attempt: 1,
    notBefore: '2026-12-04T10:00:00.000Z',
    createdAt: '2026-12-04T10:00:00.000Z',
    revision: 1,
    ...over,
  });

  run(
    'RUNS: one active run per feed — a second insert is refused; once it ends, another may start',
    async (h) => {
      const feed = ulid();
      const first = runOf(feed);
      assert.equal(await h.store.transaction((tx) => tx.insertRun(first)), true);
      assert.equal(await h.store.transaction((tx) => tx.insertRun(runOf(feed))), false, 'queued');
      const running = { ...first, state: 'running' as const, revision: 2 };
      assert.equal(await h.store.transaction((tx) => tx.putRun(running, 1)), true);
      assert.equal(await h.store.transaction((tx) => tx.insertRun(runOf(feed))), false, 'running');
      assert.equal((await h.store.activeRun(feed))?.id, first.id);

      const done = { ...running, state: 'succeeded' as const, revision: 3 };
      assert.equal(await h.store.transaction((tx) => tx.putRun(done, 2)), true);
      assert.equal(await h.store.activeRun(feed), undefined);
      const next = runOf(feed, { createdAt: '2026-12-04T11:00:00.000Z' });
      assert.equal(await h.store.transaction((tx) => tx.insertRun(next)), true);
      // Another feed is never blocked by this one.
      assert.equal(await h.store.transaction((tx) => tx.insertRun(runOf(ulid()))), true);

      assert.deepEqual(
        (await h.store.runs(feed, 10)).map((r) => r.id),
        [next.id, first.id],
        'newest first',
      );
      assert.equal((await h.store.lastRun(feed))?.id, next.id);
    },
  );

  run('RUNS: a write is compare-and-set on revision — the loser writes nothing', async (h) => {
    const r = runOf(ulid());
    await h.store.transaction((tx) => tx.insertRun(r));
    const a = { ...r, state: 'running' as const, leaseHolder: 'a', revision: 2 };
    const b = { ...r, state: 'running' as const, leaseHolder: 'b', revision: 2 };
    assert.equal(await h.store.transaction((tx) => tx.putRun(a, 1)), true);
    assert.equal(await h.store.transaction((tx) => tx.putRun(b, 1)), false);
    assert.equal((await h.store.run(r.id))?.leaseHolder, 'a');
  });

  run(
    'RUNS: due is a queued run whose time has come, or a running one whose lease lapsed',
    async (h) => {
      const now = '2026-12-04T12:00:00.000Z';
      const later = runOf(ulid(), { notBefore: '2026-12-04T12:01:00.000Z' });
      const ready = runOf(ulid(), { notBefore: '2026-12-04T11:59:00.000Z' });
      const earlier = runOf(ulid(), { notBefore: '2026-12-04T11:00:00.000Z' });
      const held = runOf(ulid(), { state: 'running', leaseUntil: '2026-12-04T12:05:00.000Z' });
      const lapsed = runOf(ulid(), {
        state: 'running',
        leaseUntil: '2026-12-04T11:58:00.000Z',
        notBefore: '2026-12-04T11:30:00.000Z',
      });
      const finished = runOf(ulid(), { state: 'failed', notBefore: '2026-12-04T09:00:00.000Z' });
      for (const r of [later, ready, earlier, held, lapsed, finished]) {
        await h.store.transaction((tx) => tx.insertRun(r));
      }
      assert.deepEqual(
        (await h.store.dueRuns(now, 10)).map((r) => r.id),
        [earlier.id, lapsed.id, ready.id],
      );
      assert.equal((await h.store.dueRuns(now, 1)).length, 1);
    },
  );

  run(
    'SETTINGS: the area version is the sum of its rows — monotonic, written with the row',
    async (h) => {
      assert.equal(await h.store.configVersion(), 0);
      const row = {
        key: 'feeds.egressAllowlist',
        level: 'deployment',
        scopeId: '',
        channelId: null,
        value: 'wire.example.com',
        set: true,
        version: 1,
        updatedBy: 'op',
        updatedAt: '2026-12-04T10:00:00.000Z',
      };
      assert.equal(await h.store.transaction((tx) => tx.putSetting(row)), 1);
      assert.equal(
        await h.store.transaction((tx) =>
          tx.putSetting({ ...row, set: false, value: undefined, version: 2 }, 1),
        ),
        2,
        'a reset keeps the row and raises its version',
      );
      assert.equal(await h.store.configVersion(), 2);
      assert.equal((await h.store.setting(row.key, 'deployment', ''))?.set, false);
      assert.equal(
        (await h.store.settings({ channelId: 'any' })).length,
        1,
        'deployment rows reach every channel',
      );
    },
  );

  run(
    'ITEMS: a key is recorded once per feed — the second is a duplicate, another feed may have it',
    async (h) => {
      const feedA = ulid();
      const item = {
        feedId: feedA,
        itemKey: 'guid-1',
        channelId: 'ch12',
        targetType: 'asset' as const,
        targetId: ulid(),
        runId: ulid(),
        firstSeenAt: '2026-12-04T10:00:00.000Z',
      };
      assert.equal(await h.store.transaction((tx) => tx.recordItem(item)), true);
      assert.equal(
        await h.store.transaction((tx) => tx.recordItem({ ...item, targetId: ulid() })),
        false,
      );
      assert.deepEqual(
        await h.store.feedItem(feedA, 'guid-1'),
        { ...item, status: 'announced' },
        'the first id stands, announced',
      );
      assert.equal(
        await h.store.transaction((tx) => tx.recordItem({ ...item, feedId: ulid() })),
        true,
      );
    },
  );

  // --- the delivery log (EP-32.6) ---

  run(
    'DELIVERY: an item is settled once, from announced, in its own channel — found by the id it was announced under',
    async (h) => {
      const feedId = ulid();
      const targetId = ulid();
      const item = {
        feedId,
        itemKey: 'guid-1',
        channelId: 'ch12',
        targetType: 'asset' as const,
        targetId,
        runId: ulid(),
        firstSeenAt: '2026-12-04T10:00:00.000Z',
      };
      await h.store.transaction((tx) => tx.recordItem(item));
      assert.equal((await h.store.feedItemByTarget('asset', targetId))?.itemKey, 'guid-1');
      assert.equal(await h.store.feedItemByTarget('asset', ulid()), undefined);
      assert.equal(
        await h.store.feedItemByTarget('wire', targetId),
        undefined,
        'an asset is no wire, whatever its id',
      );

      const where = { channelId: 'ch12', feedId, itemKey: 'guid-1' };
      const at = '2026-12-04T10:01:00.000Z';
      assert.equal(
        await h.store.transaction((tx) =>
          tx.settleItem({ ...where, channelId: 'ch99' }, { status: 'created', at }),
        ),
        false,
        'another channel settles nothing',
      );
      assert.equal(
        await h.store.transaction((tx) =>
          tx.settleItem(where, { status: 'rejected', at, problems: ['title: is required'] }),
        ),
        true,
      );
      assert.equal(
        await h.store.transaction((tx) => tx.settleItem(where, { status: 'created', at })),
        false,
        'settled once',
      );
      assert.deepEqual(await h.store.feedItem(feedId, 'guid-1'), {
        ...item,
        status: 'rejected',
        settledAt: at,
        problems: ['title: is required'],
      });
    },
  );

  run(
    'DELIVERY: the log pages newest first in byte order, by run and status, with counts',
    async (h) => {
      const feedId = ulid();
      const [run1, run2] = [ulid(), ulid()];
      const record = (itemKey: string, runId: string, firstSeenAt: string) =>
        h.store.transaction((tx) =>
          tx.recordItem({
            feedId,
            itemKey,
            channelId: 'ch12',
            targetType: 'asset',
            targetId: ulid(),
            runId,
            firstSeenAt,
          }),
        );
      const t1 = '2026-12-04T10:00:00.000Z';
      const t2 = '2026-12-04T11:00:00.000Z';
      // Byte order: 'Z' < 'a' < 'é' — a locale collation would put them otherwise.
      for (const key of ['a', 'Z', 'é']) await record(key, run1, t1);
      for (const key of ['b', 'c']) await record(key, run2, t2);
      await h.store.transaction((tx) =>
        tx.recordItem({
          feedId: ulid(),
          itemKey: 'd',
          channelId: 'ch12',
          targetType: 'wire',
          targetId: ulid(),
          runId: run2,
          firstSeenAt: t2,
        }),
      );
      await h.store.transaction((tx) =>
        tx.settleItem({ channelId: 'ch12', feedId, itemKey: 'a' }, { status: 'created', at: t2 }),
      );

      const keys = (items: { itemKey: string }[]) => items.map((i) => i.itemKey);
      const all = await h.store.deliveries(feedId, { limit: 10 });
      assert.deepEqual(keys(all), ['c', 'b', 'é', 'a', 'Z']);

      const first = await h.store.deliveries(feedId, { limit: 2 });
      const last = first.at(-1)!;
      const rest = await h.store.deliveries(feedId, {
        limit: 10,
        before: { firstSeenAt: last.firstSeenAt, itemKey: last.itemKey },
      });
      assert.deepEqual([...keys(first), ...keys(rest)], keys(all), 'pages meet, nothing twice');

      assert.deepEqual(keys(await h.store.deliveries(feedId, { limit: 10, runId: run1 })), [
        'é',
        'a',
        'Z',
      ]);
      assert.deepEqual(keys(await h.store.deliveries(feedId, { limit: 10, status: 'created' })), [
        'a',
      ]);
      assert.deepEqual(await h.store.deliveryCounts(feedId), {
        announced: 4,
        created: 1,
        rejected: 0,
      });
      assert.deepEqual(await h.store.deliveryCounts(feedId, run1), {
        announced: 2,
        created: 1,
        rejected: 0,
      });
      assert.deepEqual(await h.store.deliveryCounts(ulid()), {
        announced: 0,
        created: 0,
        rejected: 0,
      });
    },
  );

  run(
    'DELIVERY: the consumer’s seen-mark is durable and commits with the transaction',
    async (h) => {
      const id = ulid();
      assert.equal(await h.store.transaction((tx) => tx.markSeen(id)), true);
      assert.equal(await h.store.transaction((tx) => tx.markSeen(id)), false);
      const again = ulid();
      await assert.rejects(
        h.store.transaction(async (tx) => {
          await tx.markSeen(again);
          throw new Error('rolled back');
        }),
        /rolled back/,
      );
      assert.equal(
        await h.store.transaction((tx) => tx.markSeen(again)),
        true,
        'a mark rolled back with its transaction was never made',
      );
    },
  );

  // --- outbound feeds and keys (EP-37.4) ---------------------------------------------------------

  run(
    'an outbound slug is unique across channels; the channel lists its own, by name in byte order',
    async (h) => {
      const service = new IntegrationService({ store: h.store });
      const b = await service.createOutboundFeed(
        caller(),
        outInput({ name: 'beta', slug: 'b-feed' }),
      );
      const z = await service.createOutboundFeed(
        caller(),
        outInput({ name: 'Zulu', slug: 'z-feed' }),
      );
      assert.deepEqual(await h.store.outboundFeed(b.id), b);
      assert.deepEqual(await h.store.outboundFeedBySlug('z-feed'), z);
      await assert.rejects(
        service.createOutboundFeed(caller('ch99', 'rival'), outInput({ slug: 'b-feed' })),
        /slug b-feed is taken/,
      );
      assert.deepEqual(
        (await service.listOutboundFeeds(caller())).map((f) => f.id),
        [z.id, b.id],
      );
      assert.equal((await service.listOutboundFeeds(caller('ch99', 'rival'))).length, 0);
      const [audit] = await audits(h.outbox);
      assert.equal(audit?.entityType, 'feed');
      assert.equal(audit?.action, 'feed.created');
    },
  );

  run('an outbound replace is compare-and-set; the slug is fixed', async (h) => {
    const service = new IntegrationService({ store: h.store });
    const feed = await service.createOutboundFeed(caller(), outInput());
    const next = await service.replaceOutboundFeed(caller(), feed.id, {
      ...outInput({ enabled: false }),
      version: 1,
    });
    assert.equal(next.version, 2);
    await assert.rejects(
      service.replaceOutboundFeed(caller(), feed.id, { ...outInput(), version: 1 }),
      /is at version 2, not 1/,
    );
    await assert.rejects(
      service.replaceOutboundFeed(caller(), feed.id, {
        ...outInput({ slug: 'another' }),
        version: 2,
      }),
      /slug: is fixed at creation/,
    );
  });

  run(
    'a key: the secret answered once, its hash stored; it opens its feed until revoked',
    async (h) => {
      const service = new IntegrationService({ store: h.store });
      const feed = await service.createOutboundFeed(caller(), outInput());
      const { key, secret } = await service.issueFeedKey(caller(), feed.id, { label: 'Partner A' });
      assert.match(secret, /^afk_[A-Za-z0-9_-]{43}$/);
      assert.equal(key.prefix, secret.slice(4, 12));
      assert.equal('hash' in key, false, 'the view carries no hash');
      const stored = await h.store.feedKey(key.id);
      assert.ok(stored && stored.hash !== secret && !JSON.stringify(stored).includes(secret));

      assert.deepEqual(await service.authenticateFeedKey('partner-epg', secret), {
        feed,
        keyId: key.id,
      });
      assert.equal(await service.authenticateFeedKey('partner-epg', secret + 'x'), undefined);
      assert.equal(await service.authenticateFeedKey('other-feed', secret), undefined);

      // Rotation: a second key beside the first, then the first revoked.
      const second = await service.issueFeedKey(caller(), feed.id, {});
      const revoked = await service.revokeFeedKey(caller(), feed.id, key.id);
      assert.equal(revoked.revokedBy, 'admin-1');
      assert.equal(await service.authenticateFeedKey('partner-epg', secret), undefined);
      assert.equal(
        (await service.authenticateFeedKey('partner-epg', second.secret))?.keyId,
        second.key.id,
      );
      await assert.rejects(service.revokeFeedKey(caller(), feed.id, key.id), /already revoked/);
      assert.deepEqual(
        (await service.listFeedKeys(caller(), feed.id)).map((k) => [
          k.id,
          k.revokedAt !== undefined,
        ]),
        [
          [second.key.id, false],
          [key.id, true],
        ],
      );

      // The audit names the key; neither the secret nor its hash is in any record.
      const keyAudits = (await audits(h.outbox)).filter((a) => a.entityType === 'feed-key');
      assert.deepEqual(
        keyAudits.map((a) => [a.action, a.revision]),
        [
          ['feed-key.issued', 1],
          ['feed-key.issued', 1],
          ['feed-key.revoked', 2],
        ],
      );
      const everything = JSON.stringify(await h.outbox.listUnsent(1000));
      assert.equal(everything.includes(secret), false);
      assert.equal(everything.includes(stored.hash), false);

      // A disabled feed opens to no key.
      await service.replaceOutboundFeed(caller(), feed.id, {
        ...outInput({ enabled: false }),
        version: 1,
      });
      assert.equal(await service.authenticateFeedKey('partner-epg', second.secret), undefined);
    },
  );

  // --- the EPG's read models (EP-37.8) -------------------------------------------------------------

  const message = (type: string, payload: Record<string, unknown>, channelId = 'ch12') => {
    const env = buildEnvelope({ type, channelId, payload: payload as never });
    return { id: env.messageId, subject: `atlas.${channelId}.${type}`, body: env };
  };
  const scheduleUpdated = (version: number, items: Record<string, unknown>[], over = {}) =>
    message('schedule.updated', {
      scheduleId: SCHEDULE,
      state: 'draft',
      itemCount: items.length,
      version,
      liveItems: [],
      broadcastDate: '2026-12-08',
      timezone: 'Asia/Tehran',
      items,
      ...over,
    });
  const category = (
    id: string,
    path: string,
    version: number,
    epg: Record<string, unknown> = {},
    action = 'updated',
  ) => message('taxonomy.updated', { kind: 'category', action, id, path, version, epg });
  const SCHEDULE = ulid();
  const programme = (min: number) => ({
    itemId: ulid(),
    start: `2026-12-08T${String(10 + Math.floor(min / 60)).padStart(2, '0')}:${String(min % 60).padStart(2, '0')}:00.000Z`,
    end: `2026-12-08T${String(10 + Math.floor((min + 30) / 60)).padStart(2, '0')}:${String((min + 30) % 60).padStart(2, '0')}:00.000Z`,
  });

  run(
    "a schedule's programmes are held from schedule.updated, replaced whole, never by an older version",
    async (h) => {
      const first = [programme(0)];
      assert.equal(await applyEpgEvent(h.store, scheduleUpdated(2, first)), 'applied');
      const newer = scheduleUpdated(3, [programme(30), programme(60)]);
      assert.equal(await applyEpgEvent(h.store, newer), 'applied');
      assert.equal(
        await applyEpgEvent(h.store, newer),
        'stale',
        'a redelivery is not applied twice',
      );
      assert.equal(await applyEpgEvent(h.store, scheduleUpdated(2, first)), 'stale');
      const held = await h.store.epgSchedule(SCHEDULE);
      assert.equal(held?.version, 3);
      assert.equal(held?.programmes.length, 2);
      assert.equal(held?.timezone, 'Asia/Tehran');
      assert.deepEqual(
        (await h.store.epgSchedules('ch12', '2026-12-01', '2026-12-31')).map((s) => s.scheduleId),
        [SCHEDULE],
      );
      assert.equal((await h.store.epgSchedules('ch12', '2026-12-09', '2026-12-31')).length, 0);
      assert.equal((await h.store.epgSchedules('ch99', '2026-12-01', '2026-12-31')).length, 0);
      // From a producer before EP-37.8: no programmes, nothing to hold.
      const bare = message('schedule.updated', { scheduleId: ulid(), state: 'draft', version: 1 });
      assert.equal(await applyEpgEvent(h.store, bare), 'ignored');
    },
  );

  run(
    "categories are held with their own EPG fields; a move rewrites the subtree's paths; resolution is nearest-wins",
    async (h) => {
      const [drama, series, season] = [ulid(), ulid(), ulid()];
      await applyEpgEvent(h.store, category(drama, '/drama/', 1, { showInEpg: true }));
      await applyEpgEvent(
        h.store,
        category(series, '/drama/series/', 2, {
          epgTitle: 'The Series',
          epgDescription: 'Three generations.',
        }),
      );
      await applyEpgEvent(
        h.store,
        category(season, '/drama/series/s2/', 1, { epgTitle: 'The Series II' }),
      );
      let held = await h.store.epgCategories('ch12');
      assert.deepEqual(resolveEpg(held, '/drama/series/s2/'), {
        showInEpg: true,
        epgTitle: 'The Series II',
        epgDescription: 'Three generations.',
      });
      assert.equal(
        await applyEpgEvent(h.store, category(series, '/drama/series/', 1)),
        'stale',
        'an older version is not applied',
      );

      // The series moves under /archive/: its season follows; the season's version is untouched.
      await applyEpgEvent(
        h.store,
        category(series, '/archive/series/', 3, { epgTitle: 'The Series' }, 'moved'),
      );
      held = await h.store.epgCategories('ch12');
      assert.deepEqual(
        held.map((c) => [c.path, c.version]),
        [
          ['/archive/series/', 3],
          ['/archive/series/s2/', 1],
          ['/drama/', 1],
        ],
      );
      assert.deepEqual(resolveEpg(held, '/archive/series/s2/'), { epgTitle: 'The Series II' });

      // EP-37.8 part 2: the label is held — and kept when a later change does not carry one.
      await applyEpgEvent(
        h.store,
        message('taxonomy.updated', {
          kind: 'category',
          action: 'updated',
          id: drama,
          path: '/drama/',
          version: 2,
          label: 'Drama',
          epg: {},
        }),
      );
      await applyEpgEvent(h.store, category(drama, '/drama/', 3, { showInEpg: false }));
      const dramaHeld = (await h.store.epgCategories('ch12')).find((c) => c.categoryId === drama);
      assert.deepEqual([dramaHeld?.label, dramaHeld?.epg], ['Drama', { showInEpg: false }]);

      await applyEpgEvent(h.store, category(season, '/archive/series/s2/', 2, {}, 'deleted'));
      assert.equal((await h.store.epgCategories('ch12')).length, 2);
      assert.equal((await h.store.epgCategories('ch99')).length, 0);
      // Another vocabulary is not this copy's.
      const tag = message('taxonomy.updated', { kind: 'tag', action: 'created', id: ulid() });
      assert.equal(await applyEpgEvent(h.store, tag), 'ignored');
    },
  );

  run(
    'delivery receipts: newest first with ties by id, by kind or key, after a cursor; pruned by age',
    async (h) => {
      const feedId = ulid();
      const other = ulid();
      const keyA = ulid();
      const keyB = ulid();
      const receipt = (id: string, at: string, over: Partial<DeliveryReceipt> = {}) => ({
        id,
        feedId,
        channelId: 'ch12',
        kind: 'pull' as const,
        at,
        status: 200,
        keyId: keyA,
        method: 'GET' as const,
        ...over,
      });
      // Ids chosen so byte order decides the tie at 10:00; a JS sort would agree.
      const rows = [
        receipt('01J00000000000000000000001', '2026-12-08T09:00:00.000Z'),
        receipt('01J00000000000000000000003', '2026-12-08T10:00:00.000Z', { keyId: keyB }),
        receipt('01J0000000000000000000000Z', '2026-12-08T10:00:00.000Z', { bytes: 12 }),
        receipt('01J00000000000000000000004', '2026-12-08T11:00:00.000Z', {
          kind: 'push',
          status: 0,
          detail: 'connection refused',
        }),
        receipt('01J00000000000000000000005', '2026-12-08T12:00:00.000Z', { feedId: other }),
      ];
      for (const row of rows) {
        const { keyId, ...rest } = row;
        const stored: DeliveryReceipt = row.kind === 'push' ? rest : { ...rest, keyId };
        await h.store.transaction((tx) => tx.insertReceipt(stored));
      }

      const ids = (list: DeliveryReceipt[]) => list.map((r) => r.id);
      const all = await h.store.receipts(feedId, { limit: 10 });
      assert.deepEqual(ids(all), [
        '01J00000000000000000000004',
        '01J0000000000000000000000Z',
        '01J00000000000000000000003',
        '01J00000000000000000000001',
      ]);
      assert.equal(all[1]?.bytes, 12, 'the receipt comes back whole');
      assert.equal(all[0]?.keyId, undefined);
      assert.equal(all[0]?.detail, 'connection refused');

      assert.deepEqual(ids(await h.store.receipts(feedId, { kind: 'push', limit: 10 })), [
        '01J00000000000000000000004',
      ]);
      assert.deepEqual(ids(await h.store.receipts(feedId, { keyId: keyB, limit: 10 })), [
        '01J00000000000000000000003',
      ]);
      // A cursor INSIDE the tie: the next page starts at the other receipt of 10:00.
      const after = { at: '2026-12-08T10:00:00.000Z', id: '01J0000000000000000000000Z' };
      assert.deepEqual(ids(await h.store.receipts(feedId, { before: after, limit: 10 })), [
        '01J00000000000000000000003',
        '01J00000000000000000000001',
      ]);
      assert.deepEqual(ids(await h.store.receipts(feedId, { limit: 2 })), ids(all).slice(0, 2));

      // Pruned by age across feeds: everything before 11:00 goes, whichever feed holds it.
      assert.equal(
        await h.store.transaction((tx) => tx.pruneReceipts('2026-12-08T11:00:00.000Z')),
        3,
      );
      assert.deepEqual(ids(await h.store.receipts(feedId, { limit: 10 })), [
        '01J00000000000000000000004',
      ]);
      assert.equal((await h.store.receipts(other, { limit: 10 })).length, 1);
    },
  );

  run(
    'push state: insert once, compare-and-set after; due ones by time, leased ones skipped',
    async (h) => {
      const state = (
        feedId: string,
        nextCheckAt: string,
        over: Partial<PushState> = {},
      ): PushState => ({
        feedId,
        channelId: 'ch12',
        nextCheckAt,
        attempt: 0,
        forced: false,
        revision: 1,
        ...over,
      });
      const a = state('01J0000000000000000000000A', '2026-12-08T09:00:00.000Z', {
        secret: 'aps_x',
      });
      const b = state('01J0000000000000000000000B', '2026-12-08T08:00:00.000Z');
      const c = state('01J0000000000000000000000C', '2026-12-08T10:00:00.000Z');
      for (const x of [a, b, c])
        assert.equal(await h.store.transaction((tx) => tx.putPushState(x)), true);
      assert.equal(await h.store.transaction((tx) => tx.putPushState(a)), false, 'inserted once');
      assert.deepEqual(
        await h.store.pushState(a.feedId),
        a,
        'the document round-trips, secret and all',
      );

      const now = '2026-12-08T09:30:00.000Z';
      assert.deepEqual(
        (await h.store.duePushes(now, 10)).map((x) => x.feedId),
        [b.feedId, a.feedId],
        'due ones, soonest first; c is not due',
      );
      // A claim is a compare-and-set: the first wins, a second from the same revision loses.
      const claimed = { ...a, leaseUntil: '2026-12-08T09:32:00.000Z', revision: 2 };
      assert.equal(await h.store.transaction((tx) => tx.putPushState(claimed, 1)), true);
      assert.equal(await h.store.transaction((tx) => tx.putPushState({ ...claimed }, 1)), false);
      assert.deepEqual(
        (await h.store.duePushes(now, 10)).map((x) => x.feedId),
        [b.feedId],
        'a leased push is not due to anyone else',
      );
      assert.deepEqual(
        (await h.store.duePushes('2026-12-08T09:33:00.000Z', 10)).map((x) => x.feedId),
        [b.feedId, a.feedId],
        'a lease that lapsed is taken over',
      );
    },
  );

  run('web targets: a key once per channel, compare-and-set, by name; found by key', async (h) => {
    const target = (id: string, channelId: string, key: string, name: string): WebTarget => ({
      id,
      channelId,
      key,
      name,
      url: 'https://www.example/atlas',
      enabled: true,
      version: 1,
      createdBy: 'admin',
      createdAt: '2026-12-20T10:00:00.000Z',
      updatedAt: '2026-12-20T10:00:00.000Z',
    });
    const a = target('01J0000000000000000000000A', 'ch12', 'main-site', 'Main');
    const b = target('01J0000000000000000000000B', 'ch12', 'news-site', 'Alpha');
    assert.equal(await h.store.transaction((tx) => tx.putWebTarget(a)), true);
    assert.equal(await h.store.transaction((tx) => tx.putWebTarget(b)), true);
    const clash = target('01J0000000000000000000000C', 'ch12', 'main-site', 'Clash');
    assert.equal(await h.store.transaction((tx) => tx.putWebTarget(clash)), false, 'key taken');
    const elsewhere = target('01J0000000000000000000000D', 'ch99', 'main-site', 'Other');
    assert.equal(
      await h.store.transaction((tx) => tx.putWebTarget(elsewhere)),
      true,
      'per channel',
    );

    assert.deepEqual(
      (await h.store.webTargets('ch12')).map((t) => t.name),
      ['Alpha', 'Main'],
    );
    assert.equal((await h.store.webTargetByKey('ch99', 'main-site'))?.id, elsewhere.id);
    assert.equal(await h.store.webTargetByKey('ch12', 'nope'), undefined);

    const next = { ...a, name: 'Main website', secret: 'aws_x', version: 2 };
    assert.equal(await h.store.transaction((tx) => tx.putWebTarget(next, 1)), true);
    assert.equal(
      await h.store.transaction((tx) => tx.putWebTarget({ ...next, version: 3 }, 1)),
      false,
    );
    assert.deepEqual(await h.store.webTarget(a.id), next);
  });

  run(
    'web publications: one per slot, compare-and-set, due ones by time, leased ones skipped',
    async (h) => {
      const pub = (
        id: string,
        assetId: string,
        dueAt: string | undefined,
        over: Partial<WebPublication> = {},
      ): WebPublication => ({
        id,
        channelId: 'ch12',
        targetKey: 'main-site',
        assetId,
        source: 'approval',
        state: 'queued',
        ...(dueAt !== undefined ? { dueAt } : {}),
        attempt: 0,
        createdAt:
          id === '01J0000000000000000000000A'
            ? '2026-12-20T09:00:00.000Z'
            : '2026-12-20T09:01:00.000Z',
        revision: 1,
        ...over,
      });
      const a = pub('01J0000000000000000000000A', 'asset-a', '2026-12-20T10:00:00.000Z');
      const b = pub('01J0000000000000000000000B', 'asset-b', '2026-12-20T09:30:00.000Z');
      assert.equal(await h.store.transaction((tx) => tx.putWebPublication(a)), true);
      assert.equal(await h.store.transaction((tx) => tx.putWebPublication(b)), true);
      // The slot (site, asset, airing) is taken; another airing of the same asset is its own slot.
      const again = pub('01J0000000000000000000000C', 'asset-a', '2026-12-20T11:00:00.000Z');
      assert.equal(await h.store.transaction((tx) => tx.putWebPublication(again)), false);
      const airing = {
        scheduleId: 's1',
        itemId: 'i1',
        start: '2026-12-20T18:00:00.000Z',
        end: '2026-12-20T18:30:00.000Z',
      };
      const aired = pub('01J0000000000000000000000D', 'asset-a', '2026-12-20T18:00:00.000Z', {
        airing,
        source: 'broadcast',
      });
      assert.equal(await h.store.transaction((tx) => tx.putWebPublication(aired)), true);
      assert.equal(
        (await h.store.webPublicationFor('ch12', 'main-site', 'asset-a', 'i1'))?.id,
        aired.id,
      );
      assert.equal((await h.store.webPublicationFor('ch12', 'main-site', 'asset-a', ''))?.id, a.id);

      assert.deepEqual(
        (await h.store.dueWebPublications('2026-12-20T12:00:00.000Z', 10)).map((p) => p.id),
        [b.id, a.id],
      );
      const claimed = { ...b, leaseUntil: '2026-12-20T12:02:00.000Z', revision: 2 };
      assert.equal(await h.store.transaction((tx) => tx.putWebPublication(claimed, 1)), true);
      assert.equal(await h.store.transaction((tx) => tx.putWebPublication(claimed, 1)), false);
      assert.deepEqual(
        (await h.store.dueWebPublications('2026-12-20T12:00:00.000Z', 10)).map((p) => p.id),
        [a.id],
      );
      const { dueAt: _d, ...settled } = { ...claimed, state: 'published' as const, revision: 3 };
      delete (settled as { leaseUntil?: string }).leaseUntil;
      assert.equal(await h.store.transaction((tx) => tx.putWebPublication(settled, 2)), true);
      assert.deepEqual(
        (await h.store.webPublications('ch12', { state: 'published', limit: 10 })).map((p) => p.id),
        [b.id],
      );
      assert.equal((await h.store.webPublications('ch12', { limit: 10 })).length, 3);
      assert.deepEqual(await h.store.webPublication(b.id), settled);
    },
  );
}

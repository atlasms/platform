// A behaviour suite every IntegrationStore must pass — node:sqlite in tests, Postgres in production.
//
// Driven through IntegrationService, because what has to hold on the store actually deployed are
// properties of the unit of work: a feed and its audit record commit together or not at all, a
// replace is compare-and-set (two administrators from one version: one wins, one is told), a create
// never overwrites, and a channel lists only its own feeds, in the same order on both adapters.

import test from 'node:test';
import assert from 'node:assert/strict';
import { ulid, type Envelope, type EventPayloads } from '@atlas/contracts';
import type { OutboxStore } from '@atlas/messaging';
import { compile } from '@atlas/policy';
import type { InboundFeedInput } from './feed.ts';
import { IntegrationService, type ServiceCaller } from './service.ts';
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
}

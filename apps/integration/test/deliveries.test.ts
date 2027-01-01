// The delivery log (EP-32.6; integration-feeds.md §13.5): what each item a feed announced became.
// MAM's answers arrive through the consumer on the in-memory broker — `asset.created` for the asset
// id Integration minted, `feed.item.rejected` with MAM's problems — and the log is read over HTTP.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildEnvelope, ulid, type EventPayloads } from '@atlas/contracts';
import { InMemoryBroker, type Message } from '@atlas/messaging';
import { compile, type EffectivePolicy, type Rule } from '@atlas/policy';
import {
  buildIntegrationApp,
  IntegrationService,
  INTERNAL_HEADERS,
  sqliteIntegrationStore,
  startDeliveryConsumer,
  type DeliveryOutcome,
  type DeliveryPage,
  type InboundFeed,
} from '../src/index.ts';

const ADMIN: Rule[] = [{ id: 'a', permissions: ['feed:admin'], scope: { channelIds: ['ch12'] } }];
const READER: Rule[] = [{ id: 'r', permissions: ['feed:read'], scope: { channelIds: ['ch12'] } }];
const RIVAL: Rule[] = [{ id: 'x', permissions: ['feed:admin'], scope: { channelIds: ['ch99'] } }];

async function harness() {
  const store = sqliteIntegrationStore();
  const policies: Record<string, EffectivePolicy> = {
    admin: compile({ subjectId: 'admin', permVersion: 1, rules: ADMIN }),
    reader: compile({ subjectId: 'reader', permVersion: 1, rules: READER }),
    rival: compile({ subjectId: 'rival', permVersion: 1, rules: RIVAL }),
    nobody: compile({ subjectId: 'nobody', permVersion: 1, rules: [] }),
  };
  let clock = Date.parse('2026-12-05T09:00:00.000Z');
  const service = new IntegrationService({ store, now: () => new Date(clock) });
  const app = await buildIntegrationApp({ service, policyFor: (userId) => policies[userId] });
  const as = (userId: string, channelId = userId === 'rival' ? 'ch99' : 'ch12') => ({
    [INTERNAL_HEADERS.user]: userId,
    [INTERNAL_HEADERS.channel]: channelId,
  });

  const broker = new InMemoryBroker();
  const outcomes: DeliveryOutcome[] = [];
  startDeliveryConsumer({ broker, service, onOutcome: (_s, o) => outcomes.push(o) });

  const created = await app.inject({
    method: 'POST',
    url: '/api/v1/feeds/in',
    headers: as('admin'),
    payload: {
      name: 'Wire',
      format: 'json',
      source: { url: 'https://feeds.example/wire.json' },
      enabled: true,
    },
  });
  const feed = created.json<InboundFeed>();

  /** What 32.5's announcement records: the item, `announced`, under an asset id it minted. */
  const announce = async (
    itemKey: string,
    runId: string,
    targetType: 'asset' | 'wire' = 'asset',
  ) => {
    const targetId = ulid();
    await store.transaction((tx) =>
      tx.recordItem({
        feedId: feed.id,
        itemKey,
        channelId: 'ch12',
        targetType,
        targetId,
        runId,
        firstSeenAt: new Date(clock).toISOString(),
      }),
    );
    return targetId;
  };
  const publish = async (type: string, payload: object, channelId = 'ch12'): Promise<Message> => {
    const env = buildEnvelope({ type, channelId, payload: payload as never });
    const msg = { id: env.messageId, subject: `atlas.${channelId}.${type}`, body: env };
    await broker.publish(msg);
    return msg;
  };
  const assetCreated = (assetId: string, channelId = 'ch12') =>
    publish(
      'asset.created',
      {
        assetId,
        core: { title: 'Storm', fileType: 'json' },
      } satisfies EventPayloads['asset.created'],
      channelId,
    );
  const log = async (query = '', who = 'reader') =>
    app.inject({
      method: 'GET',
      url: `/api/v1/feeds/${feed.id}/deliveries${query}`,
      headers: as(who),
    });
  const tick = (ms: number) => {
    clock += ms;
  };
  return { app, broker, feed, announce, publish, assetCreated, log, outcomes, tick };
}

test('created and rejected are recorded from MAM’s answers — once, and only for a feed’s own items', async () => {
  const h = await harness();
  const run = ulid();
  const storm = await h.announce('guid-storm', run);
  const flood = await h.announce('guid-flood', run);
  await h.announce('guid-quiet', run);

  h.tick(60_000);
  await h.assetCreated(storm);
  const rejected = await h.publish('feed.item.rejected', {
    feedId: h.feed.id,
    runId: run,
    itemId: 'guid-flood',
    mappedAssetId: flood,
    problems: ['genre: "Comedy" names no live term in the genre vocabulary'],
  } satisfies EventPayloads['feed.item.rejected']);
  // Any other asset: nothing written. The same answer again: a duplicate.
  await h.assetCreated(ulid());
  await h.broker.publish(rejected);
  // An answer in another channel settles nothing of ch12's.
  await h.assetCreated(storm, 'ch99');
  assert.deepEqual(h.outcomes, ['settled', 'settled', 'skipped', 'duplicate', 'skipped']);
  assert.equal(h.broker.deadLetters.length, 0);

  const res = await h.log();
  assert.equal(res.statusCode, 200, res.body);
  const page = res.json<DeliveryPage>();
  const byKey = new Map(page.items.map((i) => [i.itemKey, i]));
  assert.equal(byKey.get('guid-storm')?.status, 'created');
  assert.equal(byKey.get('guid-storm')?.settledAt, '2026-12-05T09:01:00.000Z');
  assert.equal(byKey.get('guid-flood')?.status, 'rejected');
  assert.deepEqual(byKey.get('guid-flood')?.problems, [
    'genre: "Comedy" names no live term in the genre vocabulary',
  ]);
  assert.equal(byKey.get('guid-quiet')?.status, 'announced', 'MAM has not answered it');
  assert.deepEqual(page.counts, { announced: 1, created: 1, rejected: 1 });
  assert.equal(page.next, undefined);
});

test('a message that is not an answer is refused — retried, then dead-lettered', async () => {
  const h = await harness();
  await h.broker.publish({
    id: ulid(),
    subject: 'atlas.ch12.asset.created',
    body: { not: 'an envelope' },
  });
  await h.publish('feed.item.rejected', { feedId: h.feed.id, itemId: 'x', problems: [] });
  assert.equal(h.broker.deadLetters.length, 2);
  assert.match(h.broker.deadLetters[0]!.error, /not an envelope/);
  assert.match(h.broker.deadLetters[1]!.error, /does not match its schema/);
});

test('the log pages newest first with a cursor, and filters by run and status', async () => {
  const h = await harness();
  const [run1, run2] = [ulid(), ulid()];
  for (const key of ['a', 'b', 'c']) await h.announce(key, run1);
  h.tick(3_600_000);
  const d = await h.announce('d', run2);
  await h.announce('e', run2);
  await h.assetCreated(d);

  const keys = (p: DeliveryPage) => p.items.map((i) => i.itemKey);
  const first = (await h.log('?limit=2')).json<DeliveryPage>();
  assert.deepEqual(keys(first), ['e', 'd']);
  assert.ok(first.next);
  const second = (await h.log(`?limit=2&cursor=${first.next}`)).json<DeliveryPage>();
  assert.deepEqual(keys(second), ['c', 'b']);
  const third = (await h.log(`?limit=2&cursor=${second.next}`)).json<DeliveryPage>();
  assert.deepEqual(keys(third), ['a']);
  assert.equal(third.next, undefined);

  const ofRun = (await h.log(`?runId=${run2}`)).json<DeliveryPage>();
  assert.deepEqual(keys(ofRun), ['e', 'd']);
  assert.deepEqual(ofRun.counts, { announced: 1, created: 1, rejected: 0 }, 'the run’s counts');
  assert.deepEqual(keys((await h.log('?status=created')).json<DeliveryPage>()), ['d']);

  for (const bad of ['?limit=0', '?limit=201', '?status=lost', '?runId=7', '?cursor=bm9wZQ']) {
    assert.equal((await h.log(bad)).statusCode, 422, bad);
  }
});

test('the log is the channel’s, under feed:read', async () => {
  const h = await harness();
  assert.equal((await h.log('', 'admin')).statusCode, 200, 'feed:admin implies read');
  assert.equal((await h.log('', 'nobody')).statusCode, 403);
  assert.equal((await h.log('', 'rival')).statusCode, 404, 'another channel’s feed is not there');
  const none = await h.app.inject({
    method: 'GET',
    url: `/api/v1/feeds/${ulid()}/deliveries`,
    headers: { [INTERNAL_HEADERS.user]: 'reader', [INTERNAL_HEADERS.channel]: 'ch12' },
  });
  assert.equal(none.statusCode, 404);
});

test('EP-38.5: a wire is settled by the Newsroom’s word, and shown by its own id', async () => {
  const h = await harness();
  const run = ulid();
  const wireId = await h.announce('w-1', run, 'wire');
  await h.announce('w-2', run, 'wire');
  const assetId = await h.announce('a-1', run);
  await h.publish('wire.received', {
    wireId,
    source: h.feed.id,
    headline: 'Port strike',
    at: '2026-12-05T09:00:00.000Z',
  } satisfies EventPayloads['wire.received']);
  await h.publish('feed.item.rejected', {
    feedId: h.feed.id,
    itemId: 'w-2',
    problems: ['urgency must be a whole number from 1 to 9'],
  } satisfies EventPayloads['feed.item.rejected']);
  // An asset's id is no wire's, whoever says so.
  await h.publish('wire.received', {
    wireId: assetId,
    source: h.feed.id,
    headline: 'x',
    at: '2026-12-05T09:00:00.000Z',
  } satisfies EventPayloads['wire.received']);
  assert.deepEqual(h.outcomes, ['settled', 'settled', 'skipped']);

  const { items } = (await h.log()).json<DeliveryPage>();
  const shown = (key: string) => {
    const { itemKey, status, ...rest } = items.find((i) => i.itemKey === key)!;
    return [itemKey, status, 'assetId' in rest, 'wireId' in rest && rest.wireId];
  };
  assert.deepEqual(shown('w-1'), ['w-1', 'created', false, wireId]);
  assert.deepEqual(shown('w-2').slice(0, 2), ['w-2', 'rejected']);
  assert.deepEqual(shown('a-1'), ['a-1', 'announced', true, false]);
  assert.ok(!('targetType' in items[0]!) && !('targetId' in items[0]!));
});

test('EP-38.5: the ready-made mappings, for whoever may write one', async () => {
  const h = await harness();
  const get = (who: string) =>
    h.app.inject({
      method: 'GET',
      url: '/api/v1/feeds/in/templates',
      headers: { [INTERNAL_HEADERS.user]: who, [INTERNAL_HEADERS.channel]: 'ch12' },
    });
  const res = await get('admin');
  assert.equal(res.statusCode, 200, res.body);
  assert.deepEqual(
    res.json<{ id: string; targetType: string }[]>().map((t) => [t.id, t.targetType]),
    ['ninjs-1', 'ninjs-2', 'ninjs-3', 'newsml-g2', 'newsml-g2-nitf'].map((id) => [id, 'wire']),
  );
  assert.equal((await get('reader')).statusCode, 403);

  // Taken into a preview as it is.
  const [ninjs] = res.json<{ format: string; targetType: string; mapping: object }[]>();
  const preview = await h.app.inject({
    method: 'POST',
    url: '/api/v1/feeds/in/preview',
    headers: { [INTERNAL_HEADERS.user]: 'admin', [INTERNAL_HEADERS.channel]: 'ch12' },
    payload: {
      format: ninjs!.format,
      targetType: ninjs!.targetType,
      mapping: ninjs!.mapping,
      sample: '{"uri":"urn:1","headline":"Port strike","urgency":2}',
    },
  });
  assert.equal(preview.statusCode, 200, preview.body);
  assert.deepEqual(preview.json<{ items: object[] }>().items, [
    {
      index: 0,
      key: preview.json<{ items: { key: string }[] }>().items[0]?.key,
      fields: { itemId: 'urn:1', headline: 'Port strike', urgency: 2 },
      problems: [],
    },
  ]);
});

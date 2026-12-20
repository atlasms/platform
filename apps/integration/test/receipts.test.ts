// Delivery receipts (EP-37.7; integration-feeds §13.15): every pull an outbound feed's key OPENED is
// recorded — whatever it answered — before the answer goes out; a pull the key did not open is not.
// Listed per feed under feed:admin, newest first; pruned past `feeds.receiptRetention`.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildEnvelope, ulid } from '@atlas/contracts';
import { compile, type EffectivePolicy, type Rule } from '@atlas/policy';
import {
  applyEpgEvent,
  buildIntegrationApp,
  IntegrationService,
  INTERNAL_HEADERS,
  RECEIPT_PRUNE_EVERY_MS,
  sqliteIntegrationStore,
  type DeliveryReceipt,
  type IntegrationStore,
  type IssuedFeedKey,
  type OutboundFeed,
  type ReceiptPage,
} from '../src/index.ts';

const ADMIN: Rule[] = [{ id: 'a', permissions: ['feed:admin'], scope: { channelIds: ['ch12'] } }];
const READER: Rule[] = [{ id: 'r', permissions: ['feed:read'], scope: { channelIds: ['ch12'] } }];
const RIVAL: Rule[] = [{ id: 'x', permissions: ['feed:admin'], scope: { channelIds: ['ch99'] } }];

async function harness(options: { store?: IntegrationStore; start?: string } = {}) {
  const store = options.store ?? sqliteIntegrationStore();
  let now = new Date(options.start ?? '2026-12-08T09:00:00.000Z');
  const policies: Record<string, EffectivePolicy> = {
    admin: compile({ subjectId: 'admin', permVersion: 1, rules: ADMIN }),
    reader: compile({ subjectId: 'reader', permVersion: 1, rules: READER }),
    rival: compile({ subjectId: 'rival', permVersion: 1, rules: RIVAL }),
  };
  const service = new IntegrationService({ store, now: () => now });
  const app = await buildIntegrationApp({ service, policyFor: (u) => policies[u] });
  const as = (user: string, channel = 'ch12') => ({
    [INTERNAL_HEADERS.user]: user,
    [INTERNAL_HEADERS.channel]: channel,
  });
  const define = async (slug: string, kind = 'epg-xmltv') => {
    const feed = (
      await app.inject({
        method: 'POST',
        url: '/api/v1/feeds/out',
        headers: as('admin'),
        payload: { name: slug, slug, kind, enabled: true },
      })
    ).json<OutboundFeed>();
    const issue = async () =>
      (
        await app.inject({
          method: 'POST',
          url: `/api/v1/feeds/out/${feed.id}/keys`,
          headers: as('admin'),
        })
      ).json<IssuedFeedKey>();
    return { feed, issue, ...(await issue()) };
  };
  const env = buildEnvelope({
    type: 'schedule.updated',
    channelId: 'ch12',
    payload: {
      scheduleId: ulid(),
      state: 'draft',
      version: 1,
      broadcastDate: '2026-12-08',
      timezone: 'UTC',
      items: [
        {
          itemId: 'i1',
          start: '2026-12-08T18:00:00.000Z',
          end: '2026-12-08T18:45:00.000Z',
          mediaTitle: 'The News',
        },
      ],
    } as never,
  });
  await applyEpgEvent(store, {
    id: env.messageId,
    subject: 'atlas.ch12.schedule.updated',
    body: env,
  });
  const pull = (slug: string, key?: string, query = '', method: 'GET' | 'HEAD' = 'GET') =>
    app.inject({
      method,
      url: `/pub/${slug}${query}`,
      headers: key === undefined ? {} : { [INTERNAL_HEADERS.feedKey]: key },
    });
  const receipts = async (feedId: string, query = '', user = 'admin', channel = 'ch12') =>
    app.inject({
      method: 'GET',
      url: `/api/v1/feeds/out/${feedId}/deliveries${query}`,
      headers: as(user, channel),
    });
  const advance = (ms: number) => {
    now = new Date(now.getTime() + ms);
  };
  return { app, store, service, define, pull, receipts, advance };
}

test('a pull the key opened is a receipt: who, when, what was served, and its size', async () => {
  const h = await harness();
  const { feed, key, secret } = await h.define('partner-epg');
  const res = await h.pull('partner-epg', secret, '?from=2026-12-08&to=2026-12-09');
  assert.equal(res.statusCode, 200);

  const page = (await h.receipts(feed.id)).json<ReceiptPage>();
  assert.equal(page.items.length, 1);
  const [r] = page.items as [DeliveryReceipt];
  assert.ok(r.id.length === 26);
  assert.deepEqual(
    { ...r, id: undefined, correlationId: undefined },
    {
      id: undefined,
      correlationId: undefined,
      feedId: feed.id,
      channelId: 'ch12',
      kind: 'pull',
      at: '2026-12-08T09:00:00.000Z',
      keyId: key.id,
      method: 'GET',
      status: 200,
      from: '2026-12-08',
      to: '2026-12-09',
      bytes: Buffer.byteLength(res.body, 'utf8'),
    },
  );
  assert.ok(r.correlationId, 'the request that served it can be found in the logs');
  assert.equal(page.next, undefined);
});

test('a HEAD is recorded as one, with no bytes: nothing was sent', async () => {
  const h = await harness();
  const { feed, secret } = await h.define('partner-epg');
  assert.equal((await h.pull('partner-epg', secret, '', 'HEAD')).statusCode, 200);
  const [r] = (await h.receipts(feed.id)).json<ReceiptPage>().items as [DeliveryReceipt];
  assert.equal(r.method, 'HEAD');
  assert.equal(r.status, 200);
  assert.equal(r.bytes, undefined);
});

test('a refusal BEHIND the key is a receipt with its reason; one the key did not open is not', async () => {
  const h = await harness();
  const epg = await h.define('partner-epg');
  // A TV-Anytime feed before the deployment names its authority: refused, behind the key (§13.16).
  const tva = await h.define('partner-tva', 'epg-tv-anytime');

  assert.equal((await h.pull('partner-epg', epg.secret, '?from=tomorrow')).statusCode, 422);
  assert.equal((await h.pull('partner-tva', tva.secret)).statusCode, 409);
  // Not opened: no key, a wrong one, another feed's, an unknown slug.
  assert.equal((await h.pull('partner-epg')).statusCode, 401);
  assert.equal((await h.pull('partner-epg', epg.secret + 'x')).statusCode, 401);
  assert.equal((await h.pull('partner-epg', tva.secret)).statusCode, 401);
  assert.equal((await h.pull('no-such-feed', epg.secret)).statusCode, 401);

  const onEpg = (await h.receipts(epg.feed.id)).json<ReceiptPage>().items;
  assert.equal(onEpg.length, 1, 'only the pull the key opened');
  assert.equal(onEpg[0]?.status, 422);
  assert.match(onEpg[0]?.detail ?? '', /from must be a date/);
  assert.equal(onEpg[0]?.bytes, undefined);

  const onTva = (await h.receipts(tva.feed.id)).json<ReceiptPage>().items;
  assert.equal(onTva.length, 1);
  assert.equal(onTva[0]?.status, 409);
  assert.match(onTva[0]?.detail ?? '', /feeds\.tvaAuthority/);
});

test('a document is not served when its receipt cannot be written', async () => {
  const inner = sqliteIntegrationStore();
  let failing = false;
  // The store as deployed, but its next receipt write refused — the database said no.
  const store: IntegrationStore = {
    ...inner,
    transaction: (fn) =>
      inner.transaction((tx) =>
        fn({
          ...tx,
          insertReceipt: async (r) => {
            if (failing) throw new Error('database refused the receipt');
            return tx.insertReceipt(r);
          },
        }),
      ),
  };
  const h = await harness({ store });
  const { feed, secret } = await h.define('partner-epg');
  failing = true;
  const res = await h.pull('partner-epg', secret);
  assert.equal(res.statusCode, 500);
  assert.doesNotMatch(res.body, /<tv/, 'no document without its receipt');
  failing = false;
  assert.equal((await h.receipts(feed.id)).json<ReceiptPage>().items.length, 0);
});

test('receipts are listed newest first, filtered by key or kind, a page at a time', async () => {
  const h = await harness();
  const { feed, key, secret, issue } = await h.define('partner-epg');
  const second = await issue();
  for (let i = 0; i < 3; i++) {
    await h.pull('partner-epg', secret);
    h.advance(1000);
    await h.pull('partner-epg', second.secret);
    h.advance(1000);
  }
  const all = (await h.receipts(feed.id)).json<ReceiptPage>().items;
  assert.equal(all.length, 6);
  const ats = all.map((r) => r.at);
  assert.deepEqual(ats, [...ats].sort().reverse(), 'newest first');

  const mine = (await h.receipts(feed.id, `?keyId=${key.id}`)).json<ReceiptPage>().items;
  assert.equal(mine.length, 3);
  assert.ok(mine.every((r) => r.keyId === key.id));
  assert.equal((await h.receipts(feed.id, '?kind=push')).json<ReceiptPage>().items.length, 0);

  const seen: string[] = [];
  let cursor: string | undefined;
  do {
    const page = (
      await h.receipts(feed.id, `?limit=4${cursor ? `&cursor=${cursor}` : ''}`)
    ).json<ReceiptPage>();
    seen.push(...page.items.map((r) => r.id));
    cursor = page.next;
  } while (cursor);
  assert.deepEqual(
    seen,
    all.map((r) => r.id),
  );

  for (const bad of ['?limit=0', '?limit=201', '?kind=fetch', '?keyId=nope', '?cursor=xyz']) {
    assert.equal((await h.receipts(feed.id, bad)).statusCode, 422, bad);
  }
});

test('receipts are feed:admin, and another channel’s feed is a 404', async () => {
  const h = await harness();
  const { feed, secret } = await h.define('partner-epg');
  await h.pull('partner-epg', secret);
  assert.equal((await h.receipts(feed.id, '', 'reader')).statusCode, 403);
  assert.equal((await h.receipts(feed.id, '', 'rival', 'ch99')).statusCode, 404);
  assert.equal((await h.receipts(ulid())).statusCode, 404);
});

test('receipts past feeds.receiptRetention are pruned, at most once an hour per replica', async () => {
  const h = await harness();
  const { feed, secret } = await h.define('partner-epg');
  await h.pull('partner-epg', secret); // day 0
  h.advance(60 * 86_400_000);
  await h.pull('partner-epg', secret); // day 60
  h.advance(31 * 86_400_000); // day 91: the first is past the default P90D

  assert.equal(await h.service.pruneReceipts(), 1);
  assert.equal((await h.receipts(feed.id)).json<ReceiptPage>().items.length, 1);
  assert.equal(await h.service.pruneReceipts(), undefined, 'not again within the hour');

  // An operator shortens it (the row the settings route writes): the next prune, an hour on, keeps
  // 30 days — and the receipt from day 60 is 31 days old.
  await h.store.transaction((tx) =>
    tx.putSetting({
      key: 'feeds.receiptRetention',
      level: 'deployment',
      scopeId: '',
      channelId: null,
      value: 'P30D',
      set: true,
      version: 1,
      updatedBy: 'ops',
      updatedAt: '2026-12-08T09:00:00.000Z',
    }),
  );
  h.advance(RECEIPT_PRUNE_EVERY_MS);
  assert.equal(await h.service.pruneReceipts(), 1);
  assert.equal((await h.receipts(feed.id)).json<ReceiptPage>().items.length, 0);
});

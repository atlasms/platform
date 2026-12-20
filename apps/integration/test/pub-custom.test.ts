// A custom feed served at `/pub` (EP-37.5 part 2; integration-feeds §13.17): approved assets read
// through the AssetSource port (MAM, as svc-integration, in production), the document reused for a
// minute per feed version, a 409 when the principal is not configured and a 503 when MAM fails —
// each a receipt; and a schedule feed built from what Integration holds, needing nothing from MAM.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildEnvelope, ulid } from '@atlas/contracts';
import { compile, type EffectivePolicy, type Rule } from '@atlas/policy';
import {
  applyEpgEvent,
  AssetSourceError,
  buildIntegrationApp,
  IntegrationService,
  INTERNAL_HEADERS,
  sqliteIntegrationStore,
  type AssetSource,
  type IssuedFeedKey,
  type OutboundFeed,
  type ReceiptPage,
} from '../src/index.ts';

const ADMIN: Rule[] = [{ id: 'a', permissions: ['feed:admin'], scope: { channelIds: ['ch12'] } }];

const custom = (over: Record<string, unknown> = {}) => ({
  source: { type: 'assets', categoryId: 'news' },
  format: 'json',
  fields: [
    { from: 'id', as: 'ref' },
    { from: 'title', as: 'headline' },
  ],
  ...over,
});

async function harness(assets?: AssetSource) {
  const store = sqliteIntegrationStore();
  let now = new Date('2026-12-08T09:00:00.000Z');
  const policies: Record<string, EffectivePolicy> = {
    admin: compile({ subjectId: 'admin', permVersion: 1, rules: ADMIN }),
  };
  const service = new IntegrationService({
    store,
    now: () => now,
    ...(assets !== undefined ? { assets } : {}),
  });
  const app = await buildIntegrationApp({ service, policyFor: (u) => policies[u] });
  const admin = { [INTERNAL_HEADERS.user]: 'admin', [INTERNAL_HEADERS.channel]: 'ch12' };
  const define = async (slug: string, definition: Record<string, unknown>) => {
    const created = await app.inject({
      method: 'POST',
      url: '/api/v1/feeds/out',
      headers: admin,
      payload: { name: slug, slug, kind: 'custom', enabled: true, custom: definition },
    });
    assert.equal(created.statusCode, 201, created.body);
    const feed = created.json<OutboundFeed>();
    const { secret } = (
      await app.inject({ method: 'POST', url: `/api/v1/feeds/out/${feed.id}/keys`, headers: admin })
    ).json<IssuedFeedKey>();
    return { feed, secret };
  };
  const replace = (feed: OutboundFeed, definition: Record<string, unknown>) =>
    app.inject({
      method: 'PUT',
      url: `/api/v1/feeds/out/${feed.id}`,
      headers: admin,
      payload: {
        name: feed.name,
        slug: feed.slug,
        kind: 'custom',
        enabled: true,
        custom: definition,
        version: feed.version,
      },
    });
  const pull = (slug: string, key: string, query = '') =>
    app.inject({
      method: 'GET',
      url: `/pub/${slug}${query}`,
      headers: { [INTERNAL_HEADERS.feedKey]: key },
    });
  const receipts = async (feedId: string) =>
    (
      await app.inject({
        method: 'GET',
        url: `/api/v1/feeds/out/${feedId}/deliveries`,
        headers: admin,
      })
    ).json<ReceiptPage>().items;
  const advance = (ms: number) => {
    now = new Date(now.getTime() + ms);
  };
  return { store, define, replace, pull, receipts, advance };
}

/** An AssetSource that counts its reads and answers what it is given. */
function counting(answer: () => Promise<Array<Record<string, unknown>>>) {
  const calls: Array<[string, string, number]> = [];
  const source: AssetSource = {
    async approvedAssets(channelId, categoryId, limit) {
      calls.push([channelId, categoryId, limit]);
      return answer();
    },
  };
  return { source, calls };
}

test('an asset feed answers its picked fields from MAM, for the feed’s channel and category', async () => {
  const { source, calls } = counting(async () => [
    { id: 'a1', title: 'Evening News', createdBy: 'u1', state: 'approved' },
  ]);
  const h = await harness(source);
  const { feed, secret } = await h.define('partner-custom', custom());
  const res = await h.pull('partner-custom', secret);
  assert.equal(res.statusCode, 200, res.body);
  assert.equal(res.headers['content-type'], 'application/json; charset=utf-8');
  assert.equal(res.headers['cache-control'], 'private, max-age=60');
  assert.deepEqual(res.json(), {
    feed: 'partner-custom',
    generatedAt: '2026-12-08T09:00:00.000Z',
    items: [{ ref: 'a1', headline: 'Evening News' }],
  });
  assert.deepEqual(calls, [['ch12', 'news', 500]]);
  const [r] = await h.receipts(feed.id);
  assert.equal(r?.status, 200);
  assert.equal(r?.from, undefined, 'an asset feed reads no broadcast days');
});

test('the document is reused for a minute per feed version — MAM is read once however often partners pull', async () => {
  const { source, calls } = counting(async () => [{ id: 'a1', title: 'News' }]);
  const h = await harness(source);
  const { feed, secret } = await h.define('partner-custom', custom());
  for (let i = 0; i < 5; i++)
    assert.equal((await h.pull('partner-custom', secret)).statusCode, 200);
  assert.equal(calls.length, 1);
  assert.equal((await h.receipts(feed.id)).length, 5, 'every pull is still a receipt');

  h.advance(61_000);
  await h.pull('partner-custom', secret);
  assert.equal(calls.length, 2, 'a minute on, read again');

  // An edit is served at once: the cache is per version.
  const replaced = await h.replace(feed, custom({ format: 'xml' }));
  assert.equal(replaced.statusCode, 200, replaced.body);
  const xml = await h.pull('partner-custom', secret);
  assert.equal(xml.headers['content-type'], 'application/xml; charset=utf-8');
  assert.equal(calls.length, 3);
});

test('not configured is a 409, MAM failing a 503 — each a receipt with its reason, and nothing cached from a failure', async () => {
  const none = await harness();
  const a = await none.define('no-source', custom());
  const unconfigured = await none.pull('no-source', a.secret);
  assert.equal(unconfigured.statusCode, 409);
  assert.match(unconfigured.body, /service principal/);
  assert.equal((await none.receipts(a.feed.id))[0]?.status, 409);

  const said = await harness({
    approvedAssets: async () => {
      throw new AssetSourceError('unconfigured', 'set ATLAS_INTEGRATION_CLIENT_ID');
    },
  });
  const b = await said.define('said-unconfigured', custom());
  assert.equal((await said.pull('said-unconfigured', b.secret)).statusCode, 409);

  let failing = true;
  const { source, calls } = counting(async () => {
    if (failing) throw new AssetSourceError('failed', '/api/v1/assets answered 503');
    return [{ id: 'a1', title: 'Back' }];
  });
  const flaky = await harness(source);
  const c = await flaky.define('flaky', custom());
  const down = await flaky.pull('flaky', c.secret);
  assert.equal(down.statusCode, 503);
  const [r] = await flaky.receipts(c.feed.id);
  assert.deepEqual([r?.status, /answered 503/.test(r?.detail ?? '')], [503, true]);
  failing = false;
  assert.equal((await flaky.pull('flaky', c.secret)).statusCode, 200, 'the next pull reads again');
  assert.equal(calls.length, 2);
});

test('a schedule feed is built from the programmes Integration holds, over broadcast days, needing nothing from MAM', async () => {
  const h = await harness();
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
          end: '2026-12-08T18:30:00.000Z',
          mediaTitle: 'The News',
          live: true,
        },
      ],
    } as never,
  });
  await applyEpgEvent(h.store, {
    id: env.messageId,
    subject: 'atlas.ch12.schedule.updated',
    body: env,
  });
  const { feed, secret } = await h.define(
    'partner-schedule',
    custom({
      source: { type: 'schedule' },
      format: 'xml',
      fields: [
        { from: 'start', as: 'at' },
        { from: 'title', as: 'what' },
        { from: 'live', as: 'live' },
      ],
    }),
  );
  const res = await h.pull('partner-schedule', secret, '?from=2026-12-08&to=2026-12-08');
  assert.equal(res.statusCode, 200, res.body);
  assert.match(
    res.body,
    /<item><at>2026-12-08T18:00:00.000Z<\/at><what>The News<\/what><live>true<\/live><\/item>/,
  );
  const [r] = await h.receipts(feed.id);
  assert.deepEqual([r?.from, r?.to], ['2026-12-08', '2026-12-08']);
  assert.equal((await h.pull('partner-schedule', secret, '?from=bad')).statusCode, 422);
});

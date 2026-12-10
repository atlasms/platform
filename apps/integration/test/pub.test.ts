// The pull endpoint (EP-37.5; integration-feeds §13.11): a partner pulls `/pub/{slug}` with the feed's
// API key (the gateway forwards it as x-atlas-feed-key). The EPG feed answers XMLTV from what
// Integration holds; every way the key does not open the feed is the same 401.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildEnvelope, ulid } from '@atlas/contracts';
import { compile, type EffectivePolicy, type Rule } from '@atlas/policy';
import {
  applyEpgEvent,
  buildIntegrationApp,
  IntegrationService,
  INTERNAL_HEADERS,
  pullRange,
  sqliteIntegrationStore,
  type IssuedFeedKey,
  type OutboundFeed,
} from '../src/index.ts';

const ADMIN: Rule[] = [{ id: 'a', permissions: ['feed:admin'], scope: { channelIds: ['ch12'] } }];

async function harness() {
  const store = sqliteIntegrationStore();
  const policies: Record<string, EffectivePolicy> = {
    admin: compile({ subjectId: 'admin', permVersion: 1, rules: ADMIN }),
  };
  const service = new IntegrationService({
    store,
    now: () => new Date('2026-12-08T09:00:00.000Z'),
  });
  const app = await buildIntegrationApp({ service, policyFor: (u) => policies[u] });
  const admin = { [INTERNAL_HEADERS.user]: 'admin', [INTERNAL_HEADERS.channel]: 'ch12' };
  const define = async (slug: string, kind: string) => {
    const feed = (
      await app.inject({
        method: 'POST',
        url: '/api/v1/feeds/out',
        headers: admin,
        payload: { name: slug, slug, kind, enabled: true },
      })
    ).json<OutboundFeed>();
    const issued = (
      await app.inject({ method: 'POST', url: `/api/v1/feeds/out/${feed.id}/keys`, headers: admin })
    ).json<IssuedFeedKey>();
    return { feed, ...issued };
  };
  const event = (type: string, payload: Record<string, unknown>) => {
    const env = buildEnvelope({ type, channelId: 'ch12', payload: payload as never });
    return { id: env.messageId, subject: `atlas.ch12.${type}`, body: env };
  };
  // What the EPG is built from: one programme under a category with EPG fields.
  await applyEpgEvent(
    store,
    event('taxonomy.updated', {
      kind: 'category',
      action: 'created',
      id: 'series',
      path: '/drama/series/',
      version: 1,
      label: 'Series',
      epg: { epgTitle: 'The Series & Friends' },
    }),
  );
  await applyEpgEvent(
    store,
    event('schedule.updated', {
      scheduleId: ulid(),
      state: 'draft',
      version: 2,
      broadcastDate: '2026-12-08',
      timezone: 'UTC',
      items: [
        {
          itemId: 'i1',
          start: '2026-12-08T18:00:00.000Z',
          end: '2026-12-08T18:45:00.000Z',
          categoryId: 'series',
          mediaTitle: 'Episode 4',
          episode: 4,
        },
      ],
    }),
  );
  const pull = (slug: string, key?: string, query = '') =>
    app.inject({
      method: 'GET',
      url: `/pub/${slug}${query}`,
      headers: key === undefined ? {} : { [INTERNAL_HEADERS.feedKey]: key },
    });
  return { app, admin, define, pull };
}

test('an EPG feed pulled with its key answers XMLTV built from what Integration holds', async () => {
  const h = await harness();
  const { secret } = await h.define('partner-epg', 'epg-xmltv');
  const res = await h.pull('partner-epg', secret);
  assert.equal(res.statusCode, 200, res.body);
  assert.equal(res.headers['content-type'], 'application/xml; charset=utf-8');
  assert.equal(res.headers['cache-control'], 'private, max-age=60');
  assert.match(
    res.body,
    /<programme start="20261208180000 \+0000" stop="20261208184500 \+0000" channel="ch12">/,
  );
  assert.match(res.body, /<title>The Series &amp; Friends<\/title>/);
  assert.match(res.body, /<sub-title>Episode 4<\/sub-title>/);
  // A window without the day: an empty guide, not an error.
  const later = await h.pull('partner-epg', secret, '?from=2026-12-20&to=2026-12-21');
  assert.equal(later.statusCode, 200);
  assert.doesNotMatch(later.body, /<programme/);
});

test('every way the key does not open the feed is the same 401, with a Bearer challenge', async () => {
  const h = await harness();
  const { feed, key, secret } = await h.define('partner-epg', 'epg-xmltv');
  const other = await h.define('other-feed', 'epg-xmltv');
  const revoked = await h.define('revoked-feed', 'epg-xmltv');
  await h.app.inject({
    method: 'POST',
    url: `/api/v1/feeds/out/${revoked.feed.id}/keys/${revoked.key.id}/revoke`,
    headers: h.admin,
  });
  const cases: Array<[string, string | undefined]> = [
    ['partner-epg', undefined], //                   no key
    ['partner-epg', `afk_${'x'.repeat(43)}`], //     a wrong key
    ['partner-epg', other.secret], //                another feed's key
    ['revoked-feed', revoked.secret], //             a revoked key
    ['no-such-feed', secret], //                     an unknown slug
  ];
  const bodies = new Set<string>();
  for (const [slug, k] of cases) {
    const res = await h.pull(slug, k);
    assert.equal(res.statusCode, 401, `${slug} with ${k === undefined ? 'no key' : 'that key'}`);
    assert.equal(res.headers['www-authenticate'], 'Bearer realm="atlas-pub"');
    bodies.add(res.json<{ message: string }>().message);
  }
  assert.equal(bodies.size, 1, 'one answer for every refusal — nothing to tell them apart by');

  // Disabled: the key no longer opens it.
  await h.app.inject({
    method: 'PUT',
    url: `/api/v1/feeds/out/${feed.id}`,
    headers: h.admin,
    payload: {
      name: 'partner-epg',
      slug: 'partner-epg',
      kind: 'epg-xmltv',
      enabled: false,
      version: 1,
    },
  });
  assert.equal((await h.pull('partner-epg', secret)).statusCode, 401);
  void key;
});

test('a kind not served yet is a 404 behind the key; a range that cannot be read is a 422', async () => {
  const h = await harness();
  const custom = await h.define('custom-feed', 'custom');
  assert.equal((await h.pull('custom-feed', custom.secret)).statusCode, 404);
  const { secret } = await h.define('partner-epg', 'epg-xmltv');
  for (const q of [
    '?from=tomorrow',
    '?from=2026-12-10&to=2026-12-09',
    '?from=2026-12-01&to=2026-12-31',
  ]) {
    assert.equal((await h.pull('partner-epg', secret, q)).statusCode, 422, q);
  }
});

test('pullRange: today and six days on by default; a span of at most 14 days', () => {
  const now = new Date('2026-12-08T23:30:00.000Z');
  assert.deepEqual(pullRange({}, now), { from: '2026-12-08', to: '2026-12-14' });
  assert.deepEqual(pullRange({ from: '2026-12-31' }, now), {
    from: '2026-12-31',
    to: '2027-01-06',
  });
  assert.deepEqual(pullRange({ from: '2026-12-01', to: '2026-12-14' }, now), {
    from: '2026-12-01',
    to: '2026-12-14',
  });
  assert.throws(() => pullRange({ from: '2026-12-01', to: '2026-12-15' }, now), /at most 14/);
});

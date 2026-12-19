// TV-Anytime and the HbbTV launcher served at `/pub` (EP-37.9, EP-37.11; integration-feeds §13.16):
// the same key, the same 401 and a receipt for every pull the key opened, each kind its own body
// and its own cache lifetime. TV-Anytime is a 409 until the deployment names its CRID authority.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildEnvelope, ulid } from '@atlas/contracts';
import { compile, type EffectivePolicy, type Rule } from '@atlas/policy';
import {
  applyEpgEvent,
  buildIntegrationApp,
  IntegrationService,
  INTERNAL_HEADERS,
  sqliteIntegrationStore,
  type IssuedFeedKey,
  type LauncherDocument,
  type OutboundFeed,
  type ReceiptPage,
} from '../src/index.ts';

const ADMIN: Rule[] = [{ id: 'a', permissions: ['feed:admin'], scope: { channelIds: ['ch12'] } }];

async function harness(start = '2026-12-08T09:00:00.000Z') {
  const store = sqliteIntegrationStore();
  let now = new Date(start);
  const policies: Record<string, EffectivePolicy> = {
    admin: compile({ subjectId: 'admin', permVersion: 1, rules: ADMIN }),
  };
  const service = new IntegrationService({ store, now: () => now });
  const app = await buildIntegrationApp({ service, policyFor: (u) => policies[u] });
  const admin = { [INTERNAL_HEADERS.user]: 'admin', [INTERNAL_HEADERS.channel]: 'ch12' };
  const define = async (slug: string, kind: string, extra: Record<string, unknown> = {}) => {
    const created = await app.inject({
      method: 'POST',
      url: '/api/v1/feeds/out',
      headers: admin,
      payload: { name: slug, slug, kind, enabled: true, ...extra },
    });
    assert.equal(created.statusCode, 201, created.body);
    const feed = created.json<OutboundFeed>();
    const issued = (
      await app.inject({ method: 'POST', url: `/api/v1/feeds/out/${feed.id}/keys`, headers: admin })
    ).json<IssuedFeedKey>();
    return { feed, ...issued };
  };
  const event = (type: string, payload: Record<string, unknown>) => {
    const env = buildEnvelope({ type, channelId: 'ch12', payload: payload as never });
    return { id: env.messageId, subject: `atlas.ch12.${type}`, body: env };
  };
  await applyEpgEvent(
    store,
    event('taxonomy.updated', {
      kind: 'category',
      action: 'created',
      id: 'news',
      path: '/news/',
      version: 1,
      label: 'News',
      epg: { epgTitle: 'Evening News' },
    }),
  );
  // Two days: a late programme across midnight on the 7th, and two on the 8th.
  const day = (broadcastDate: string, items: Array<[string, string, string, string?]>) =>
    applyEpgEvent(
      store,
      event('schedule.updated', {
        scheduleId: ulid(),
        state: 'draft',
        version: 1,
        broadcastDate,
        timezone: 'UTC',
        items: items.map(([itemId, startAt, endAt, categoryId]) => ({
          itemId,
          start: startAt,
          end: endAt,
          mediaTitle: `Item ${itemId}`,
          ...(categoryId !== undefined ? { categoryId } : {}),
        })),
      }),
    );
  await day('2026-12-07', [['late', '2026-12-07T23:30:00.000Z', '2026-12-08T00:30:00.000Z']]);
  await day('2026-12-08', [
    ['bulletin', '2026-12-08T18:00:00.000Z', '2026-12-08T18:30:00.000Z', 'news'],
    ['film', '2026-12-08T18:30:00.000Z', '2026-12-08T20:30:00.000Z'],
  ]);
  const pull = (slug: string, key: string, query = '') =>
    app.inject({
      method: 'GET',
      url: `/pub/${slug}${query}`,
      headers: { [INTERNAL_HEADERS.feedKey]: key },
    });
  const setAuthority = (value: string) =>
    store.transaction((tx) =>
      tx.putSetting({
        key: 'feeds.tvaAuthority',
        level: 'deployment',
        scopeId: '',
        channelId: null,
        value,
        set: true,
        version: 1,
        updatedBy: 'ops',
        updatedAt: start,
      }),
    );
  const receipts = async (feedId: string) =>
    (
      await app.inject({
        method: 'GET',
        url: `/api/v1/feeds/out/${feedId}/deliveries`,
        headers: admin,
      })
    ).json<ReceiptPage>().items;
  const at = (iso: string) => {
    now = new Date(iso);
  };
  return { define, pull, setAuthority, receipts, at };
}

test('a TV-Anytime feed is a 409 until the deployment names its authority, and that refusal is a receipt', async () => {
  const h = await harness();
  const { feed, secret } = await h.define('partner-tva', 'epg-tv-anytime');
  const refused = await h.pull('partner-tva', secret);
  assert.equal(refused.statusCode, 409, refused.body);
  assert.match(refused.body, /feeds\.tvaAuthority/);
  const [r] = await h.receipts(feed.id);
  assert.equal(r?.status, 409);
  assert.match(r?.detail ?? '', /feeds\.tvaAuthority/);
});

test('a TV-Anytime feed answers TVAMain over broadcast days, its CRIDs under the authority', async () => {
  const h = await harness();
  await h.setAuthority('broadcaster.example');
  const { feed, secret } = await h.define('partner-tva', 'epg-tv-anytime');
  const res = await h.pull('partner-tva', secret, '?from=2026-12-08&to=2026-12-08');
  assert.equal(res.statusCode, 200, res.body);
  assert.equal(res.headers['content-type'], 'application/xml; charset=utf-8');
  assert.equal(res.headers['cache-control'], 'private, max-age=60');
  assert.match(res.body, /<TVAMain xmlns="urn:tva:metadata:2019"/);
  assert.match(res.body, /programId="crid:\/\/broadcaster\.example\/ch12\/bulletin"/);
  assert.match(res.body, /<Title type="main">Evening News<\/Title>/);
  assert.doesNotMatch(res.body, /\/late"/, 'the 7th is not in the range asked for');
  const [r] = await h.receipts(feed.id);
  assert.deepEqual([r?.status, r?.from, r?.to], [200, '2026-12-08', '2026-12-08']);
  // The same range rules as XMLTV.
  assert.equal(
    (await h.pull('partner-tva', secret, '?from=2026-12-10&to=2026-12-09')).statusCode,
    422,
  );
});

test('the launcher answers now, next and the apps at the moment of the pull, cached for seconds', async () => {
  const h = await harness();
  const apps = [
    { name: 'Weather', url: 'https://apps.example/weather' },
    { name: 'News app', url: 'https://apps.example/news', categoryId: 'news' },
  ];
  const { feed, secret } = await h.define('launcher', 'hbbtv-launcher', { launcher: { apps } });

  // Just after midnight: the programme that began on the 7th is still on.
  h.at('2026-12-08T00:10:00.000Z');
  const early = await h.pull('launcher', secret);
  assert.equal(early.statusCode, 200, early.body);
  assert.equal(early.headers['content-type'], 'application/json; charset=utf-8');
  assert.equal(early.headers['cache-control'], 'private, max-age=15');
  const doc = early.json<LauncherDocument>();
  assert.equal(doc.channel, 'ch12');
  assert.equal(doc.generatedAt, '2026-12-08T00:10:00.000Z');
  assert.equal(doc.now?.title, 'Item late');
  assert.equal(doc.next?.title, 'Evening News');
  assert.deepEqual(
    doc.apps.map((a) => a.name),
    ['Weather'],
    'the news app waits for its category',
  );

  // During the bulletin: the category's app is offered too.
  h.at('2026-12-08T18:10:00.000Z');
  const during = (await h.pull('launcher', secret)).json<LauncherDocument>();
  assert.equal(during.now?.title, 'Evening News');
  assert.equal(during.next?.subTitle ?? during.next?.title, 'Item film');
  assert.deepEqual(
    during.apps.map((a) => a.name),
    ['Weather', 'News app'],
  );

  // After the last: nothing on, nothing next — nulls, not an error. A range is ignored.
  h.at('2026-12-08T23:00:00.000Z');
  const after = (await h.pull('launcher', secret, '?from=2026-12-01')).json<LauncherDocument>();
  assert.deepEqual([after.now, after.next], [null, null]);

  const rs = await h.receipts(feed.id);
  assert.equal(rs.length, 3);
  assert.deepEqual([rs[0]?.from, rs[0]?.to], ['2026-12-07', '2026-12-09']);
});

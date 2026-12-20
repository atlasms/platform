// The outbound feed registry and its keys over HTTP (EP-37.4; integration-feeds.md §13.8): the
// contract's routes, and what a client sees — the secret once, behind no-store; 409 for a taken slug
// and a stale version; 422 by path; 404 for another channel's feed; 403 for a reader on the keys.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { compile, type EffectivePolicy, type Rule } from '@atlas/policy';
import {
  buildIntegrationApp,
  IntegrationService,
  INTERNAL_HEADERS,
  parseOutboundFeedInput,
  sqliteIntegrationStore,
  type IssuedFeedKey,
  type OutboundFeed,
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
  };
  const service = new IntegrationService({ store });
  const app = await buildIntegrationApp({ service, policyFor: (userId) => policies[userId] });
  const as = (userId: string) => ({
    [INTERNAL_HEADERS.user]: userId,
    [INTERNAL_HEADERS.channel]: userId === 'rival' ? 'ch99' : 'ch12',
  });
  return { app, as, service };
}

const body = { name: 'EPG for Partner A', slug: 'partner-a-epg', kind: 'epg-xmltv', enabled: true };

test('define, list, read and replace an outbound feed; a taken slug and a stale version are 409', async () => {
  const { app, as } = await harness();
  const created = await app.inject({
    method: 'POST',
    url: '/api/v1/feeds/out',
    headers: as('admin'),
    payload: body,
  });
  assert.equal(created.statusCode, 201, created.body);
  const feed = created.json<OutboundFeed>();
  assert.equal(feed.slug, 'partner-a-epg');

  const listed = await app.inject({
    method: 'GET',
    url: '/api/v1/feeds/out',
    headers: as('reader'),
  });
  assert.deepEqual(
    listed.json<OutboundFeed[]>().map((f) => f.id),
    [feed.id],
  );
  const taken = await app.inject({
    method: 'POST',
    url: '/api/v1/feeds/out',
    headers: as('rival'),
    payload: body,
  });
  assert.equal(taken.statusCode, 409, 'a slug is unique across the deployment');

  const elsewhere = await app.inject({
    method: 'GET',
    url: `/api/v1/feeds/out/${feed.id}`,
    headers: as('rival'),
  });
  assert.equal(elsewhere.statusCode, 404);

  const replaced = await app.inject({
    method: 'PUT',
    url: `/api/v1/feeds/out/${feed.id}`,
    headers: as('admin'),
    payload: { ...body, enabled: false, version: 1 },
  });
  assert.equal(replaced.statusCode, 200, replaced.body);
  const stale = await app.inject({
    method: 'PUT',
    url: `/api/v1/feeds/out/${feed.id}`,
    headers: as('admin'),
    payload: { ...body, version: 1 },
  });
  assert.equal(stale.statusCode, 409);
  const reslug = await app.inject({
    method: 'PUT',
    url: `/api/v1/feeds/out/${feed.id}`,
    headers: as('admin'),
    payload: { ...body, slug: 'new-url', version: 2 },
  });
  assert.equal(reslug.statusCode, 422);
});

test('a key: issued once behind no-store, listed without a secret, revoked; a reader may not touch keys', async () => {
  const { app, as, service } = await harness();
  const feed = (
    await app.inject({
      method: 'POST',
      url: '/api/v1/feeds/out',
      headers: as('admin'),
      payload: body,
    })
  ).json<OutboundFeed>();
  const keysUrl = `/api/v1/feeds/out/${feed.id}/keys`;

  const issued = await app.inject({
    method: 'POST',
    url: keysUrl,
    headers: as('admin'),
    payload: { label: ' Partner A ' },
  });
  assert.equal(issued.statusCode, 201, issued.body);
  assert.equal(issued.headers['cache-control'], 'no-store');
  const { key, secret } = issued.json<IssuedFeedKey>();
  assert.equal(key.label, 'Partner A');

  // Issued with no body at all — a label is optional.
  const bare = await app.inject({ method: 'POST', url: keysUrl, headers: as('admin') });
  assert.equal(bare.statusCode, 201, bare.body);

  const listed = await app.inject({ method: 'GET', url: keysUrl, headers: as('admin') });
  assert.equal(listed.statusCode, 200);
  assert.equal(listed.body.includes(secret), false);
  assert.equal(listed.body.includes('"hash"'), false);

  for (const [method, url] of [
    ['GET', keysUrl],
    ['POST', keysUrl],
    ['POST', `${keysUrl}/${key.id}/revoke`],
  ] as const) {
    const refused = await app.inject({ method, url, headers: as('reader') });
    assert.equal(refused.statusCode, 403, `${method} ${url} as a reader`);
  }
  const rival = await app.inject({ method: 'GET', url: keysUrl, headers: as('rival') });
  assert.equal(rival.statusCode, 404);

  assert.ok(await service.authenticateFeedKey('partner-a-epg', secret));
  const revoked = await app.inject({
    method: 'POST',
    url: `${keysUrl}/${key.id}/revoke`,
    headers: as('admin'),
  });
  assert.equal(revoked.statusCode, 200, revoked.body);
  assert.equal(await service.authenticateFeedKey('partner-a-epg', secret), undefined);
  const again = await app.inject({
    method: 'POST',
    url: `${keysUrl}/${key.id}/revoke`,
    headers: as('admin'),
  });
  assert.equal(again.statusCode, 409);

  const bad = await app.inject({
    method: 'POST',
    url: keysUrl,
    headers: as('admin'),
    payload: { label: '', scope: 'all' },
  });
  assert.equal(bad.statusCode, 422);
});

test('a feed holds at most five live keys: rotate by issuing, then revoking', async () => {
  const { app, as } = await harness();
  const feed = (
    await app.inject({
      method: 'POST',
      url: '/api/v1/feeds/out',
      headers: as('admin'),
      payload: body,
    })
  ).json<OutboundFeed>();
  const keysUrl = `/api/v1/feeds/out/${feed.id}/keys`;
  const ids: string[] = [];
  for (let i = 0; i < 5; i++) {
    const r = await app.inject({ method: 'POST', url: keysUrl, headers: as('admin') });
    ids.push(r.json<IssuedFeedKey>().key.id);
  }
  const sixth = await app.inject({ method: 'POST', url: keysUrl, headers: as('admin') });
  assert.equal(sixth.statusCode, 409);
  await app.inject({ method: 'POST', url: `${keysUrl}/${ids[0]}/revoke`, headers: as('admin') });
  const after = await app.inject({ method: 'POST', url: keysUrl, headers: as('admin') });
  assert.equal(after.statusCode, 201);
});

test('the parser: every problem at once, by path; unknown fields refused', () => {
  assert.throws(
    () =>
      parseOutboundFeedInput({
        name: ' ',
        slug: 'Bad Slug',
        kind: 'rss',
        enabled: 'yes',
        webhook: { url: 'https://x' },
      }),
    (err: Error & { details?: { problems: string[] } }) => {
      assert.deepEqual(err.details?.problems, [
        'webhook: is not a field of an outbound feed',
        'name: must not be blank',
        'slug: is required — 3 to 64 lower-case letters, digits and inner hyphens (the feed’s name in /pub/{slug})',
        'kind: must be one of custom, epg-xmltv, epg-tv-anytime, hbbtv-launcher',
        'enabled: is required, true or false',
      ]);
      return true;
    },
  );
  for (const slug of ['ab', '-abc', 'abc-', 'a'.repeat(65)]) {
    assert.throws(() => parseOutboundFeedInput({ ...body, slug }), /slug:/, slug);
  }
  assert.equal(parseOutboundFeedInput({ ...body, slug: 'abc' }).slug, 'abc');
});

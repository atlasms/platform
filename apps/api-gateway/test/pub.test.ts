// The gateway's partner route (EP-37.5): `/pub/` needs no user token — an outbound feed's API key is
// the credential, presented as a bearer and checked by Integration. The gateway forwards it as
// `x-atlas-feed-key` ONLY when it is shaped as a feed key, so a user's JWT never reaches the service;
// a pull is GET or HEAD.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { generateTestKey } from '@atlas/service-kit';
import { buildGateway } from '../src/index.ts';

const routes = [
  {
    service: 'integration',
    origin: 'http://integration:3000',
    prefix: '/pub/',
    public: true,
    feedKey: true,
  },
];

const KEY = `afk_${'A'.repeat(43)}`;

async function gateway() {
  const key = await generateTestKey();
  const sent: Array<{ url: string; headers: Headers }> = [];
  const app = buildGateway({
    jwks: key.jwks,
    routes,
    fetchImpl: (async (url: string, init?: RequestInit) => {
      const headers = new Headers(init?.headers as ConstructorParameters<typeof Headers>[0]);
      sent.push({ url, headers });
      return new Response('<tv/>', { status: 200, headers: { 'content-type': 'application/xml' } });
    }) as typeof fetch,
  });
  return { app, sent, token: await key.sign({ sub: 'u1', channelId: 'ch12' }) };
}

test('a feed key is forwarded as x-atlas-feed-key — never as authorization, never an identity', async () => {
  const { app, sent } = await gateway();
  const res = await app.inject({
    method: 'GET',
    url: '/pub/partner-epg?from=2026-12-08',
    headers: { authorization: `Bearer ${KEY}` },
  });
  assert.equal(res.statusCode, 200);
  assert.equal(sent[0]!.url, 'http://integration:3000/pub/partner-epg?from=2026-12-08');
  assert.equal(sent[0]!.headers.get('x-atlas-feed-key'), KEY);
  assert.equal(sent[0]!.headers.get('authorization'), null);
  assert.equal(sent[0]!.headers.get('x-atlas-user'), null);
  assert.equal(res.headers['content-type'], 'application/xml');
  await app.close();
});

test('a user’s JWT, or anything not shaped as a feed key, is not forwarded at all', async () => {
  const { app, sent, token } = await gateway();
  for (const authorization of [
    `Bearer ${token}`,
    `Bearer afk_short`,
    `Basic ${Buffer.from('a:b').toString('base64')}`,
    `Bearer ${KEY} extra`,
  ]) {
    await app.inject({ method: 'GET', url: '/pub/partner-epg', headers: { authorization } });
  }
  assert.equal(sent.length, 4, 'passed on — the service answers 401 for a missing key');
  for (const s of sent) {
    assert.equal(s.headers.get('x-atlas-feed-key'), null);
    assert.equal(s.headers.get('authorization'), null);
  }
  // A client cannot set the internal header itself: only the gateway's own reach the service.
  await app.inject({
    method: 'GET',
    url: '/pub/partner-epg',
    headers: { 'x-atlas-feed-key': KEY },
  });
  assert.equal(sent.at(-1)!.headers.get('x-atlas-feed-key'), null);
  await app.close();
});

test('a pull reads: anything but GET and HEAD is a 405', async () => {
  const { app, sent } = await gateway();
  const res = await app.inject({
    method: 'POST',
    url: '/pub/partner-epg',
    headers: { authorization: `Bearer ${KEY}`, 'content-type': 'application/json' },
    payload: '{}',
  });
  assert.equal(res.statusCode, 405);
  assert.equal(res.headers['allow'], 'GET, HEAD');
  assert.equal(sent.length, 0);
  await app.close();
});

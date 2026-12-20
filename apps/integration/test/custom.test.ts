// Custom outbound feeds (EP-37.5 part 2; integration-feeds §13.17): the definition parsed strictly,
// the document rendered from picked fields, and MAM read as Integration's service principal
// (ADR-0013) — a token per channel reused, pages followed, only approved assets kept.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer, type IncomingMessage } from 'node:http';
import type { AddressInfo } from 'node:net';
import {
  AssetSourceError,
  mamAssetSource,
  parseCustom,
  parseOutboundFeedInput,
  renderCustom,
  type CustomFeed,
} from '../src/index.ts';

const base = { name: 'Partner', slug: 'partner-custom', kind: 'custom', enabled: true };
const assets: CustomFeed = {
  source: { type: 'assets', categoryId: 'news' },
  format: 'json',
  fields: [
    { from: 'title', as: 'headline' },
    { from: 'durationSec', as: 'seconds' },
    { from: 'createdAt', as: 'published' },
  ],
};

test('a custom feed must have its definition, and no other kind may', () => {
  assert.deepEqual(parseOutboundFeedInput({ ...base, custom: assets }).custom, assets);
  assert.throws(() => parseOutboundFeedInput(base), /custom: is required for a custom feed/);
  assert.throws(
    () => parseOutboundFeedInput({ ...base, kind: 'epg-xmltv', custom: assets }),
    /custom: only a custom feed has one/,
  );
});

test('the definition is parsed strictly, every problem by path', () => {
  const problems: string[] = [];
  parseCustom(
    {
      source: { type: 'assets', extra: 1 },
      format: 'csv',
      fields: [
        { from: 'createdBy', as: 'who' },
        { from: 'title', as: '1bad' },
        { from: 'title', as: 'name' },
        { from: 'description', as: 'name' },
      ],
      other: true,
    },
    problems,
  );
  const said = problems.join('\n');
  for (const expected of [
    /custom\.other: is not a field/,
    /custom\.source\.extra: is not a field/,
    /custom\.source\.categoryId: is required/,
    /custom\.format: must be one of json, xml/,
  ]) {
    assert.match(said, expected);
  }

  const fields: string[] = [];
  parseCustom(
    {
      source: { type: 'schedule' },
      format: 'xml',
      fields: [
        { from: 'createdBy', as: 'who' },
        { from: 'title', as: '1bad' },
        { from: 'title', as: 'name' },
        { from: 'description', as: 'name' },
      ],
    },
    fields,
  );
  const fieldSaid = fields.join('\n');
  assert.match(
    fieldSaid,
    /fields\[0\]\.from: must be one of itemId, start/,
    'an asset field is not a schedule field',
  );
  assert.match(fieldSaid, /fields\[1\]\.as: a letter or underscore/);
  assert.match(fieldSaid, /fields\[3\]\.as: name is published twice/);

  const none: string[] = [];
  parseCustom({ source: { type: 'schedule' }, format: 'json', fields: [] }, none);
  assert.match(none.join(), /custom\.fields: must be 1–30 fields/);
});

test('the document carries the picked fields under their names, and leaves out a field with no value', () => {
  const records = [
    {
      title: 'Evening <News> & more',
      durationSec: 1800,
      createdAt: '2026-12-19T18:00:00.000Z',
      createdBy: 'u1',
    },
    { title: 'No duration', createdAt: '2026-12-19T17:00:00.000Z' },
  ];
  const json = renderCustom(
    { slug: 'partner-custom', custom: assets },
    records,
    '2026-12-19T19:00:00.000Z',
  );
  assert.equal(json.contentType, 'application/json; charset=utf-8');
  assert.deepEqual(JSON.parse(json.body), {
    feed: 'partner-custom',
    generatedAt: '2026-12-19T19:00:00.000Z',
    items: [
      { headline: 'Evening <News> & more', seconds: 1800, published: '2026-12-19T18:00:00.000Z' },
      { headline: 'No duration', published: '2026-12-19T17:00:00.000Z' },
    ],
  });
  assert.doesNotMatch(json.body, /u1/, 'a field not picked is not published');

  const xml = renderCustom(
    { slug: 'partner-custom', custom: { ...assets, format: 'xml' } },
    records,
    '2026-12-19T19:00:00.000Z',
  );
  assert.equal(xml.contentType, 'application/xml; charset=utf-8');
  assert.match(xml.body, /<feed slug="partner-custom" generatedAt="2026-12-19T19:00:00.000Z">/);
  assert.match(
    xml.body,
    /<item><headline>Evening &lt;News&gt; &amp; more<\/headline><seconds>1800<\/seconds><published>2026-12-19T18:00:00.000Z<\/published><\/item>/,
  );
  assert.match(xml.body, /<item><headline>No duration<\/headline><published>/);
});

/** A gateway that is IAM's /auth/token and MAM's /api/v1/assets, recording what it was asked. */
async function fakeGateway(
  pages: Array<{ items: unknown[]; nextCursor?: string }>,
  opts: { tokenStatus?: number; pageStatus?: number } = {},
) {
  const seen: Array<{ path: string; auth?: string; body?: unknown }> = [];
  const read = (req: IncomingMessage) =>
    new Promise<string>((resolve) => {
      let b = '';
      req.on('data', (c) => (b += c)).on('end', () => resolve(b));
    });
  const server = createServer(async (req, res) => {
    const body = await read(req);
    const url = new URL(req.url ?? '/', 'http://x');
    seen.push({
      path: `${url.pathname}${url.search}`,
      ...(req.headers.authorization ? { auth: req.headers.authorization } : {}),
      ...(body ? { body: JSON.parse(body) as unknown } : {}),
    });
    res.setHeader('content-type', 'application/json');
    if (url.pathname === '/auth/token') {
      res.statusCode = opts.tokenStatus ?? 200;
      res.end(
        JSON.stringify({ accessToken: `tok-${seen.length}`, expiresIn: '5m', permVersion: 1 }),
      );
      return;
    }
    res.statusCode = opts.pageStatus ?? 200;
    const cursor = url.searchParams.get('cursor');
    res.end(JSON.stringify(pages[cursor === null ? 0 : Number(cursor)] ?? { items: [] }));
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return { origin, seen, close: () => new Promise<void>((r) => server.close(() => r())) };
}

test('MAM is read as the service principal: one token per channel reused, pages followed, only approved kept', async () => {
  const gw = await fakeGateway([
    {
      items: [
        { id: 'a1', state: 'approved' },
        { id: 'a2', state: 'ready' },
      ],
      nextCursor: '1',
    },
    { items: [{ id: 'a3', state: 'approved' }] },
  ]);
  let now = 0;
  const source = mamAssetSource({
    clientId: 'svc-id',
    clientSecret: 'asc_secret',
    gatewayOrigin: gw.origin,
    now: () => now,
  });
  try {
    const first = await source.approvedAssets('ch12', 'news', 500);
    assert.deepEqual(
      first.map((a) => a['id']),
      ['a1', 'a3'],
      'a ready asset is never published',
    );

    assert.equal(gw.seen[0]?.path, '/auth/token');
    assert.deepEqual(gw.seen[0]?.body, {
      clientId: 'svc-id',
      clientSecret: 'asc_secret',
      channelId: 'ch12',
    });
    const page = new URL(gw.seen[1]?.path ?? '', 'http://x');
    assert.equal(page.pathname, '/api/v1/assets');
    assert.deepEqual(Object.fromEntries(page.searchParams), {
      categoryId: 'news',
      subtree: 'true',
      state: 'approved',
      order: 'desc',
      limit: '200',
    });
    assert.equal(gw.seen[1]?.auth, 'Bearer tok-1');
    assert.equal(new URL(gw.seen[2]?.path ?? '', 'http://x').searchParams.get('cursor'), '1');

    // The token is reused within its life, asked again near its end, and per channel.
    await source.approvedAssets('ch12', 'news', 500);
    assert.equal(gw.seen.filter((s) => s.path === '/auth/token').length, 1);
    now = 4.6 * 60_000;
    await source.approvedAssets('ch12', 'news', 500);
    await source.approvedAssets('ch99', 'news', 500);
    const tokens = gw.seen.filter((s) => s.path === '/auth/token');
    assert.equal(tokens.length, 3);
    assert.equal((tokens[2]?.body as { channelId: string }).channelId, 'ch99');

    // At most `limit`.
    assert.equal((await source.approvedAssets('ch12', 'news', 1)).length, 1);
  } finally {
    await gw.close();
  }
});

test('not configured is one error; IAM or MAM refusing is another', async () => {
  const unconfigured = mamAssetSource({ gatewayOrigin: 'http://127.0.0.1:1' });
  await assert.rejects(
    unconfigured.approvedAssets('ch12', 'news', 500),
    (e: unknown) => e instanceof AssetSourceError && e.reason === 'unconfigured',
  );

  for (const opts of [{ tokenStatus: 401 }, { pageStatus: 503 }]) {
    const gw = await fakeGateway([{ items: [] }], opts);
    const source = mamAssetSource({ clientId: 'id', clientSecret: 's', gatewayOrigin: gw.origin });
    try {
      await assert.rejects(
        source.approvedAssets('ch12', 'news', 500),
        (e: unknown) =>
          e instanceof AssetSourceError &&
          e.reason === 'failed' &&
          /answered (401|503)/.test(e.message),
        JSON.stringify(opts),
      );
    } finally {
      await gw.close();
    }
  }
  // A gateway that is not there: failed, not a crash.
  const nowhere = mamAssetSource({
    clientId: 'id',
    clientSecret: 's',
    gatewayOrigin: 'http://127.0.0.1:1',
    timeoutMs: 2000,
  });
  await assert.rejects(
    nowhere.approvedAssets('ch12', 'news', 500),
    (e: unknown) => e instanceof AssetSourceError && e.reason === 'failed',
  );
});

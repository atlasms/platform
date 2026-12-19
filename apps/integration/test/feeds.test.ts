// The inbound feed registry over HTTP (EP-32.1): the contract's routes, the gateway's headers, the
// caller's policy — and the answers a client sees: 201/200, 409 on a stale version, 422 by path,
// 404 for another channel's feed, 403 without the grant, 401 when no policy can be resolved.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { SqliteOutboxStore } from '@atlas/data';
import type { Envelope } from '@atlas/contracts';
import { compile, type EffectivePolicy, type Rule } from '@atlas/policy';
import {
  buildIntegrationApp,
  IntegrationService,
  INTERNAL_HEADERS,
  sqliteIntegrationStore,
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
  const errors: unknown[] = [];
  const app = await buildIntegrationApp({
    service: new IntegrationService({ store }),
    policyFor: (userId) => policies[userId],
    onError: (err) => errors.push(err),
  });
  const as = (userId: string, channelId = userId === 'rival' ? 'ch99' : 'ch12') => ({
    [INTERNAL_HEADERS.user]: userId,
    [INTERNAL_HEADERS.channel]: channelId,
  });
  const outbox = new SqliteOutboxStore(store.db);
  return { app, as, outbox, errors };
}

const body = {
  name: 'Wire',
  format: 'xml',
  source: { url: 'https://feeds.example/wire.xml' },
  enabled: true,
};

test('define, list, read and replace a feed through the routes the contract declares', async () => {
  const { app, as, outbox, errors } = await harness();

  const created = await app.inject({
    method: 'POST',
    url: '/api/v1/feeds/in',
    headers: as('admin'),
    payload: body,
  });
  assert.equal(created.statusCode, 201, created.body);
  const feed = created.json<InboundFeed>();
  assert.equal(feed.version, 1);
  assert.equal(feed.channelId, 'ch12');

  const listed = await app.inject({
    method: 'GET',
    url: '/api/v1/feeds/in',
    headers: as('reader'),
  });
  assert.equal(listed.statusCode, 200);
  assert.deepEqual(
    listed.json<InboundFeed[]>().map((f) => f.id),
    [feed.id],
  );

  const one = await app.inject({
    method: 'GET',
    url: `/api/v1/feeds/in/${feed.id}`,
    headers: as('reader'),
  });
  assert.deepEqual(one.json(), feed);

  const replaced = await app.inject({
    method: 'PUT',
    url: `/api/v1/feeds/in/${feed.id}`,
    headers: as('admin'),
    payload: { ...body, enabled: false, version: 1 },
  });
  assert.equal(replaced.statusCode, 200, replaced.body);
  assert.equal(replaced.json<InboundFeed>().version, 2);
  assert.equal(replaced.json<InboundFeed>().enabled, false);

  // The audit records went out through the outbox, as the user who made them, in channel ch12.
  const sent = (await outbox.listUnsent(10)).map((r) => ({
    subject: r.message.subject,
    actor: (r.message.body as Envelope).actor,
  }));
  assert.deepEqual(sent, [
    { subject: 'atlas.ch12.audit.recorded', actor: { kind: 'user', id: 'admin' } },
    { subject: 'atlas.ch12.audit.recorded', actor: { kind: 'user', id: 'admin' } },
  ]);
  assert.deepEqual(errors, []);
  await app.close();
});

test('a stale version is a 409; a bad body a 422 naming every field; neither writes', async () => {
  const { app, as, outbox } = await harness();
  const feed = (
    await app.inject({
      method: 'POST',
      url: '/api/v1/feeds/in',
      headers: as('admin'),
      payload: body,
    })
  ).json<InboundFeed>();
  await app.inject({
    method: 'PUT',
    url: `/api/v1/feeds/in/${feed.id}`,
    headers: as('admin'),
    payload: { ...body, name: 'first', version: 1 },
  });

  const stale = await app.inject({
    method: 'PUT',
    url: `/api/v1/feeds/in/${feed.id}`,
    headers: as('admin'),
    payload: { ...body, name: 'second', version: 1 },
  });
  assert.equal(stale.statusCode, 409);
  assert.equal(stale.json<{ code: string }>().code, 'CONFLICT');

  const bad = await app.inject({
    method: 'POST',
    url: '/api/v1/feeds/in',
    headers: as('admin'),
    payload: {
      name: '',
      format: 'csv',
      source: { url: 'https://u:p@feeds.example/' },
      enabled: true,
    },
  });
  assert.equal(bad.statusCode, 422);
  assert.deepEqual(bad.json<{ details: { problems: string[] } }>().details.problems, [
    'name: must not be blank',
    'format: must be one of json, xml',
    'source.url: must not carry credentials — a secret does not belong in a definition every reader sees',
  ]);
  assert.equal((await outbox.listUnsent(10)).length, 2, 'the create and the one good replace only');
  await app.close();
});

test('another channel’s feed is a 404, never a 403 — and it cannot be written either', async () => {
  const { app, as } = await harness();
  const feed = (
    await app.inject({
      method: 'POST',
      url: '/api/v1/feeds/in',
      headers: as('admin'),
      payload: body,
    })
  ).json<InboundFeed>();

  const read = await app.inject({
    method: 'GET',
    url: `/api/v1/feeds/in/${feed.id}`,
    headers: as('rival'),
  });
  assert.equal(read.statusCode, 404);
  const write = await app.inject({
    method: 'PUT',
    url: `/api/v1/feeds/in/${feed.id}`,
    headers: as('rival'),
    payload: { ...body, version: 1 },
  });
  assert.equal(write.statusCode, 404);
  const list = await app.inject({ method: 'GET', url: '/api/v1/feeds/in', headers: as('rival') });
  assert.deepEqual(list.json(), []);

  // A ch12 grant does not reach a request made in ch99: the channel is the token's, not a parameter.
  const elsewhere = await app.inject({
    method: 'GET',
    url: '/api/v1/feeds/in',
    headers: as('admin', 'ch99'),
  });
  assert.equal(elsewhere.statusCode, 403);
  await app.close();
});

test('feed:read reads but cannot write; no grant is a 403; no resolvable policy is a 401', async () => {
  const { app, as } = await harness();
  const write = await app.inject({
    method: 'POST',
    url: '/api/v1/feeds/in',
    headers: as('reader'),
    payload: body,
  });
  assert.equal(write.statusCode, 403);
  assert.match(write.json<{ message: string }>().message, /feed:admin required/);

  const nothing = await app.inject({
    method: 'GET',
    url: '/api/v1/feeds/in',
    headers: as('nobody'),
  });
  assert.equal(nothing.statusCode, 403);

  const unknown = await app.inject({
    method: 'GET',
    url: '/api/v1/feeds/in',
    headers: as('ghost'),
  });
  assert.equal(unknown.statusCode, 401, 'fails closed: no policy is never an empty one');

  const noCaller = await app.inject({ method: 'GET', url: '/api/v1/feeds/in' });
  assert.equal(noCaller.statusCode, 401);
  await app.close();
});

const mapping = {
  items: '$.items[*]',
  fields: [
    { source: '$.headline', target: 'title', transform: { kind: 'trim' } },
    { target: 'mediaType', transform: { kind: 'default', value: 'document' } },
    { target: 'fileType', transform: { kind: 'default', value: 'json' } },
    { source: '$.minutes', target: 'durationSec', transform: { kind: 'number' } },
  ],
};

test('a feed is saved with its mapping, and a mapping with a problem is refused whole, by path', async () => {
  const { app, as } = await harness();
  const saved = await app.inject({
    method: 'POST',
    url: '/api/v1/feeds/in',
    headers: as('admin'),
    payload: { ...body, format: 'json', mapping },
  });
  assert.equal(saved.statusCode, 201, saved.body);
  assert.deepEqual(saved.json<InboundFeed>().mapping, mapping);

  const refused = await app.inject({
    method: 'POST',
    url: '/api/v1/feeds/in',
    headers: as('admin'),
    // XML paths in a JSON feed: the mapping is read by the feed's format.
    payload: {
      ...body,
      format: 'json',
      mapping: { items: '/rss/channel/item', fields: [{ source: 'title', target: 'title' }] },
    },
  });
  assert.equal(refused.statusCode, 422);
  assert.deepEqual(refused.json<{ details: { problems: string[] } }>().details.problems, [
    'mapping.items: must start with $',
    'mapping.fields[0].source: must start with $',
    'mapping.fields: must map mediaType, fileType — MAM creates no asset without them (a default transform will do)',
  ]);
  await app.close();
});

test('the preview runs a mapping over a pasted sample: the first items, each with its problems; it writes nothing', async () => {
  const { app, as, outbox } = await harness();
  const items = Array.from({ length: 25 }, (_, i) => ({
    headline: ` story ${i} `,
    minutes: i === 1 ? 'n/a' : `${i}`,
  }));
  const res = await app.inject({
    method: 'POST',
    url: '/api/v1/feeds/in/preview',
    headers: as('admin'),
    payload: { format: 'json', mapping, sample: JSON.stringify({ items }) },
  });
  assert.equal(res.statusCode, 200, res.body);
  const run = res.json<{
    itemCount: number;
    shown: number;
    items: { index: number; fields: Record<string, unknown>; problems: string[] }[];
  }>();
  assert.equal(run.itemCount, 25);
  assert.equal(run.shown, 20);
  assert.deepEqual(run.items[0]?.fields, {
    title: 'story 0',
    mediaType: 'document',
    fileType: 'json',
    durationSec: 0,
  });
  assert.deepEqual(run.items[0]?.problems, []);
  assert.deepEqual(run.items[1]?.problems, ['durationSec: "n/a" is not a number']);
  assert.equal((await outbox.listUnsent(10)).length, 0, 'a preview commits nothing');

  const broken = await app.inject({
    method: 'POST',
    url: '/api/v1/feeds/in/preview',
    headers: as('admin'),
    payload: {
      format: 'xml',
      mapping: {
        items: '/r/i',
        fields: [
          { source: 't', target: 'title' },
          { target: 'mediaType', transform: { kind: 'default', value: 'document' } },
          { target: 'fileType', transform: { kind: 'default', value: 'xml' } },
        ],
      },
      sample: '<r><i>',
    },
  });
  assert.equal(broken.statusCode, 422);
  assert.match(
    broken.json<{ message: string }>().message,
    /^sample: the document is not well-formed XML/,
  );

  const reader = await app.inject({
    method: 'POST',
    url: '/api/v1/feeds/in/preview',
    headers: as('reader'),
    payload: { format: 'json', mapping, sample: '{}' },
  });
  assert.equal(reader.statusCode, 403, 'previewing is authoring: feed:admin');
  await app.close();
});

test('runs and settings over HTTP: run now is a 202, the runs list newest first, the allowlist is the operator’s', async () => {
  const store = sqliteIntegrationStore();
  const policies: Record<string, EffectivePolicy> = {
    admin: compile({ subjectId: 'admin', permVersion: 1, rules: ADMIN }),
    reader: compile({ subjectId: 'reader', permVersion: 1, rules: READER }),
    operator: compile({
      subjectId: 'operator',
      permVersion: 1,
      rules: [{ id: 'o', permissions: ['config:admin'] }],
    }),
  };
  const app = await buildIntegrationApp({
    service: new IntegrationService({ store }),
    policyFor: (userId) => policies[userId],
  });
  const as = (userId: string) => ({
    [INTERNAL_HEADERS.user]: userId,
    [INTERNAL_HEADERS.channel]: 'ch12',
  });
  const feed = (
    await app.inject({
      method: 'POST',
      url: '/api/v1/feeds/in',
      headers: as('admin'),
      payload: { ...body, format: 'json', mapping },
    })
  ).json<InboundFeed>();

  const run = await app.inject({
    method: 'POST',
    url: `/api/v1/feeds/${feed.id}/run`,
    headers: as('admin'),
  });
  assert.equal(run.statusCode, 202, run.body);
  assert.equal(run.json<{ state: string }>().state, 'queued');
  const again = await app.inject({
    method: 'POST',
    url: `/api/v1/feeds/${feed.id}/run`,
    headers: as('admin'),
  });
  assert.equal(again.statusCode, 409);
  const refused = await app.inject({
    method: 'POST',
    url: `/api/v1/feeds/${feed.id}/run`,
    headers: as('reader'),
  });
  assert.equal(refused.statusCode, 403);

  const runs = await app.inject({
    method: 'GET',
    url: `/api/v1/feeds/${feed.id}/runs?limit=5`,
    headers: as('reader'),
  });
  assert.equal(runs.statusCode, 200);
  assert.equal(runs.json<unknown[]>().length, 1);
  const badLimit = await app.inject({
    method: 'GET',
    url: `/api/v1/feeds/${feed.id}/runs?limit=0`,
    headers: as('reader'),
  });
  assert.equal(badLimit.statusCode, 422);
  // Two digits, and past the cap: the check was /^[1-9]d{0,2}$/ — a `d`, not `\d` — so ?limit=50
  // was refused as "not a whole number".
  for (const [limit, status] of [
    ['50', 200],
    ['100', 200],
    ['101', 422],
    ['5d', 422],
  ] as const) {
    const r = await app.inject({
      method: 'GET',
      url: `/api/v1/feeds/${feed.id}/runs?limit=${limit}`,
      headers: as('reader'),
    });
    assert.equal(r.statusCode, status, `?limit=${limit}`);
  }

  const view = await app.inject({
    method: 'GET',
    url: '/api/v1/settings/integration',
    headers: as('operator'),
  });
  assert.equal(view.statusCode, 200, view.body);
  assert.deepEqual(
    view.json<{ settings: { key: string }[] }>().settings.map((s) => s.key),
    ['feeds.egressAllowlist', 'feeds.receiptRetention', 'feeds.tvaAuthority'],
  );
  const set = await app.inject({
    method: 'PUT',
    url: '/api/v1/settings/integration/feeds.egressAllowlist',
    headers: as('operator'),
    payload: { level: 'deployment', value: 'wire.example.com' },
  });
  assert.equal(set.statusCode, 200, set.body);
  const stale = await app.inject({
    method: 'PUT',
    url: '/api/v1/settings/integration/feeds.egressAllowlist',
    headers: as('operator'),
    payload: { level: 'deployment', value: 'other.example.com' },
  });
  assert.equal(stale.statusCode, 409, 'a row that exists is named by its version');
  const next = await app.inject({
    method: 'PUT',
    url: '/api/v1/settings/integration/feeds.egressAllowlist?version=1',
    headers: as('operator'),
    payload: { level: 'deployment', value: 'other.example.com' },
  });
  assert.equal(next.statusCode, 200, next.body);
  // Past version 9: the same `d` for `\d` refused ?version=10 as "not a positive integer".
  for (let version = 2; version <= 10; version++) {
    const r = await app.inject({
      method: 'PUT',
      url: `/api/v1/settings/integration/feeds.egressAllowlist?version=${version}`,
      headers: as('operator'),
      payload: { level: 'deployment', value: `v${version}.example.com` },
    });
    assert.equal(r.statusCode, 200, `?version=${version}: ${r.body}`);
  }
  await app.close();
});

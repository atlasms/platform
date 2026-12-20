// The web connector's sites (EP-37.10 part 2; integration-feeds §13.19): a registry per channel,
// keyed for the categories that name a site, compare-and-set and audited; a signing secret shown
// once, kept, never answered again.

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
  type WebTargetView,
} from '../src/index.ts';

const rules = (perms: string[], channel = 'ch12'): Rule[] => [
  { id: 'r', permissions: perms, scope: { channelIds: [channel] } },
];

async function harness() {
  const store = sqliteIntegrationStore();
  const policies: Record<string, EffectivePolicy> = {
    admin: compile({ subjectId: 'admin', permVersion: 1, rules: rules(['feed:admin']) }),
    reader: compile({ subjectId: 'reader', permVersion: 1, rules: rules(['feed:read']) }),
    rival: compile({ subjectId: 'rival', permVersion: 1, rules: rules(['feed:admin'], 'ch99') }),
  };
  const service = new IntegrationService({
    store,
    now: () => new Date('2026-12-20T10:00:00.000Z'),
  });
  const app = await buildIntegrationApp({ service, policyFor: (u) => policies[u] });
  const as = (user: string, channel = 'ch12') => ({
    [INTERNAL_HEADERS.user]: user,
    [INTERNAL_HEADERS.channel]: channel,
  });
  const site = {
    key: 'main-site',
    name: 'Main site',
    url: 'https://www.example/atlas',
    enabled: true,
  };
  const create = (payload: object = site, user = 'admin') =>
    app.inject({
      method: 'POST',
      url: '/api/v1/connectors/web-targets',
      headers: as(user),
      payload,
    });
  const outbox = new SqliteOutboxStore(store.db);
  const audits = async () =>
    (await outbox.listUnsent(1000))
      .map((r) => r.message.body as Envelope)
      .filter((e) => e.type === 'audit.recorded')
      .map(
        (e) => e.payload as { entityType: string; revision: number; action: string; delta: object },
      );
  return { app, store, as, site, create, audits };
}

test('a site is created, listed and read; its key is unique in the channel', async () => {
  const h = await harness();
  const res = await h.create();
  assert.equal(res.statusCode, 201, res.body);
  const made = res.json<WebTargetView>();
  assert.deepEqual(
    [made.key, made.channelId, made.version, made.hasSecret],
    ['main-site', 'ch12', 1, false],
  );
  assert.equal((await h.create({ ...h.site, name: 'Again' })).statusCode, 409, 'the key is taken');
  // Another channel may use the same key: categories name sites within their channel.
  assert.equal((await h.create(h.site, 'rival')).statusCode, 403);
  const list = await h.app.inject({
    method: 'GET',
    url: '/api/v1/connectors/web-targets',
    headers: h.as('reader'),
  });
  assert.deepEqual(
    list.json<WebTargetView[]>().map((t) => t.key),
    ['main-site'],
  );
  const other = await h.app.inject({
    method: 'GET',
    url: `/api/v1/connectors/web-targets/${made.id}`,
    headers: h.as('rival', 'ch99'),
  });
  assert.equal(other.statusCode, 404, "another channel's site is not found");
});

test('a definition is parsed strictly; the reader cannot write', async () => {
  const h = await harness();
  const bad = await h.create({
    key: 'Main Site',
    name: '',
    url: 'http://www.example',
    enabled: 'yes',
    extra: 1,
  });
  assert.equal(bad.statusCode, 422);
  const said = bad.json<{ details: { problems: string[] } }>().details.problems.join('\n');
  for (const p of [
    /extra: is not a field/,
    /key: is required/,
    /name: is required/,
    /url: must be https/,
    /enabled: is required/,
  ]) {
    assert.match(said, p);
  }
  assert.equal((await h.create(h.site, 'reader')).statusCode, 403);
});

test('a replace is compare-and-set and keeps the key; each write is audited', async () => {
  const h = await harness();
  const made = (await h.create()).json<WebTargetView>();
  const put = (payload: object) =>
    h.app.inject({
      method: 'PUT',
      url: `/api/v1/connectors/web-targets/${made.id}`,
      headers: h.as('admin'),
      payload,
    });
  const ok = await put({ ...h.site, name: 'Main website', version: 1 });
  assert.equal(ok.statusCode, 200, ok.body);
  assert.equal(ok.json<WebTargetView>().version, 2);
  assert.equal((await put({ ...h.site, version: 1 })).statusCode, 409, 'stale');
  const moved = await put({ ...h.site, key: 'other-site', version: 2 });
  assert.equal(moved.statusCode, 422);
  assert.match(moved.body, /key: is fixed at creation/);
  assert.deepEqual(
    (await h.audits())
      .filter((a) => a.entityType === 'web-target')
      .map((a) => [a.revision, a.action]),
    [
      [1, 'web-target.created'],
      [2, 'web-target.replaced'],
    ],
  );
});

test('the signing secret is shown once, kept, never answered or audited', async () => {
  const h = await harness();
  const made = (await h.create()).json<WebTargetView>();
  const issue = () =>
    h.app.inject({
      method: 'POST',
      url: `/api/v1/connectors/web-targets/${made.id}/secret`,
      headers: h.as('admin'),
    });
  const res = await issue();
  assert.equal(res.statusCode, 201, res.body);
  assert.equal(res.headers['cache-control'], 'no-store');
  const { secret } = res.json<{ secret: string }>();
  assert.match(secret, /^aws_[A-Za-z0-9_-]{43}$/);
  assert.equal((await h.store.webTarget(made.id))?.secret, secret, 'kept: it signs');

  const read = await h.app.inject({
    method: 'GET',
    url: `/api/v1/connectors/web-targets/${made.id}`,
    headers: h.as('reader'),
  });
  assert.equal(read.json<WebTargetView>().hasSecret, true);
  assert.ok(!read.body.includes(secret));
  const audit = (await h.audits()).find((a) => a.action === 'web-target.secret-issued');
  assert.ok(audit && !JSON.stringify(audit).includes(secret), 'audited without the secret');
  assert.deepEqual((audit.delta as Record<string, unknown>)['secret'], { after: '[issued]' });

  const again = (await issue()).json<{ secret: string }>().secret;
  assert.notEqual(again, secret, 'a new one replaces it');
  assert.equal((await h.store.webTarget(made.id))?.secret, again);
  assert.equal(
    (
      await h.app.inject({
        method: 'POST',
        url: `/api/v1/connectors/web-targets/${made.id}/secret`,
        headers: h.as('reader'),
      })
    ).statusCode,
    403,
  );
});

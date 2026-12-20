// Push delivery (EP-37.6; integration-feeds §13.18): a feed's document POSTed when it CHANGES,
// signed with the feed's secret, through the egress guard; unchanged, nothing is sent; a push-now
// sends anyway; a failure is retried 1, 2, 4, 8 minutes, then publish.failed and no more tries at
// that document; every attempt a receipt; one replica pushes a feed, under a lease.
//
// The receiver is a local HTTP server. A definition must be https (tested on the parser); the
// deliveries here store their feed directly with an http URL to 127.0.0.1, and the guard's private-
// address check is the one thing replaced — the allowlist and everything else run as deployed.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { createServer, type IncomingHttpHeaders } from 'node:http';
import type { AddressInfo } from 'node:net';
import { SqliteOutboxStore } from '@atlas/data';
import { buildEnvelope, ulid, type Envelope } from '@atlas/contracts';
import { compile } from '@atlas/policy';
import {
  applyEpgEvent,
  IntegrationService,
  parseOutboundFeedInput,
  sqliteIntegrationStore,
  type OutboundFeed,
  type ServiceCaller,
} from '../src/index.ts';

const caller = (perms = ['feed:read', 'feed:admin']): ServiceCaller => ({
  userId: 'admin',
  channelId: 'ch12',
  policy: compile({
    subjectId: 'admin',
    permVersion: 1,
    rules: [{ id: 'r', permissions: perms, scope: { channelIds: ['ch12'] } }],
  }),
  correlationId: ulid(),
});

/** A webhook that answers what it is told and records what it got. */
async function receiver() {
  const got: Array<{ headers: IncomingHttpHeaders; body: string }> = [];
  let status = 200;
  const server = createServer((req, res) => {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      got.push({ headers: req.headers, body });
      res.statusCode = status;
      res.end(status === 200 ? 'ok' : 'nope');
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/hook?token=abc`;
  return {
    url,
    got,
    answer: (s: number) => {
      status = s;
    },
    close: () => new Promise<void>((r) => server.close(() => r())),
  };
}

async function harness(options: { allowlist?: string; kind?: string; custom?: object } = {}) {
  const store = sqliteIntegrationStore();
  let now = new Date('2026-12-08T09:00:00.000Z');
  const service = new IntegrationService({
    store,
    now: () => now,
    egress: { forbidden: () => false },
  });
  const rx = await receiver();
  await store.transaction((tx) =>
    tx.putSetting({
      key: 'feeds.egressAllowlist',
      level: 'deployment',
      scopeId: '',
      channelId: null,
      value: options.allowlist ?? '127.0.0.1',
      set: true,
      version: 1,
      updatedBy: 'ops',
      updatedAt: now.toISOString(),
    }),
  );
  const feed: OutboundFeed = {
    id: ulid(),
    channelId: 'ch12',
    name: 'partner',
    slug: 'partner-push',
    kind: (options.kind ?? 'epg-xmltv') as OutboundFeed['kind'],
    enabled: true,
    push: { url: rx.url },
    ...(options.custom !== undefined
      ? { custom: options.custom as NonNullable<OutboundFeed['custom']> }
      : {}),
    version: 1,
    createdBy: 'admin',
    createdAt: now.toISOString(),
    updatedAt: now.toISOString(),
  };
  await store.transaction((tx) => tx.putOutboundFeed(feed));
  let n = 0;
  const schedule = (title: string) => {
    const env = buildEnvelope({
      type: 'schedule.updated',
      channelId: 'ch12',
      payload: {
        scheduleId: '01J00000000000000000000SCH',
        state: 'draft',
        version: ++n,
        broadcastDate: '2026-12-08',
        timezone: 'UTC',
        items: [
          {
            itemId: 'i1',
            start: '2026-12-08T18:00:00.000Z',
            end: '2026-12-08T18:30:00.000Z',
            mediaTitle: title,
          },
        ],
      } as never,
    });
    return applyEpgEvent(store, {
      id: env.messageId,
      subject: 'atlas.ch12.schedule.updated',
      body: env,
    });
  };
  await schedule('The News');
  const outbox = new SqliteOutboxStore(store.db);
  const events = async (type: string) =>
    (await outbox.listUnsent(1000))
      .map((r) => r.message.body as Envelope)
      .filter((e) => e.type === type);
  const advance = (ms: number) => {
    now = new Date(now.getTime() + ms);
  };
  return { store, service, feed, rx, schedule, events, advance, nowIs: () => now };
}

test('a push definition is https, without credentials, and never on a launcher', () => {
  const base = { name: 'p', slug: 'partner-push', kind: 'epg-xmltv', enabled: true };
  assert.deepEqual(
    parseOutboundFeedInput({ ...base, push: { url: 'https://partner.example/hook' } }).push,
    { url: 'https://partner.example/hook' },
  );
  for (const [push, why] of [
    [{ url: 'http://partner.example/hook' }, /must be https/],
    [{ url: 'https://u:p@partner.example/hook' }, /credentials/],
    [{ url: 'https://partner.example/hook', secret: 'x' }, /push\.secret: is not a field/],
    [{}, /push\.url: is required/],
  ] as const) {
    assert.throws(() => parseOutboundFeedInput({ ...base, push }), why);
  }
  assert.throws(
    () =>
      parseOutboundFeedInput({
        ...base,
        kind: 'hbbtv-launcher',
        push: { url: 'https://partner.example/hook' },
      }),
    /a launcher does not push/,
  );
});

test('a changed document is POSTed, signed with the feed’s secret; a delivery is a receipt and publish.completed', async () => {
  const h = await harness();
  try {
    assert.equal(await h.service.pushDue(), 0, 'nothing pushes before a secret exists');
    const { secret } = await h.service.issuePushSecret(caller(), h.feed.id);
    assert.match(secret, /^aps_[A-Za-z0-9_-]{43}$/);

    assert.equal(await h.service.pushDue(), 1);
    const [got] = h.rx.got;
    assert.ok(got);
    assert.match(got.body, /<title>The News<\/title>/);
    assert.equal(got.headers['content-type'], 'application/xml; charset=utf-8');
    assert.equal(got.headers['x-atlas-feed'], 'partner-push');
    const sig = String(got.headers['x-atlas-signature']);
    const t = /t=(\d+)/.exec(sig)?.[1];
    const expected = createHmac('sha256', secret).update(`${t}.${got.body}`).digest('hex');
    assert.equal(
      sig,
      `t=${t},v1=${expected}`,
      'the receiver can check it with the secret it was given',
    );
    assert.equal(Number(t), Math.floor(h.nowIs().getTime() / 1000));

    const [receipt] = (await h.store.receipts(h.feed.id, { limit: 10 })).filter(
      (r) => r.kind === 'push',
    );
    assert.equal(receipt?.status, 200);
    assert.equal(receipt?.id, got.headers['x-atlas-delivery']);
    const [completed] = await h.events('publish.completed');
    assert.deepEqual(
      { ...(completed?.payload as Record<string, unknown>), receipt: undefined },
      {
        connectorId: h.feed.id,
        kind: 'epg',
        subjectRef: { entityType: 'feed', entityId: h.feed.id },
        destination: h.rx.url.split('?')[0],
        receipt: undefined,
        publishedAt: '2026-12-08T09:00:00.000Z',
      },
      'the destination drops its query: a webhook token is not announced',
    );
    const state = await h.service.getPushState(caller(), h.feed.id);
    assert.equal(state.hasSecret, true);
    assert.equal(state.lastPushedAt, '2026-12-08T09:00:00.000Z');
    assert.ok(!JSON.stringify(state).includes(secret), 'the state never carries the secret');
  } finally {
    await h.rx.close();
  }
});

test('unchanged, nothing is sent; changed, it is — and a push-now sends even unchanged', async () => {
  const h = await harness();
  try {
    await h.service.issuePushSecret(caller(), h.feed.id);
    await h.service.pushDue();
    assert.equal(h.rx.got.length, 1);

    h.advance(5 * 60_000);
    assert.equal(await h.service.pushDue(), 0);
    assert.equal(h.rx.got.length, 1, 'the same document is not sent again');

    await h.schedule('The Late News');
    assert.equal(await h.service.pushDue(), 0, 'not due until its next check');
    h.advance(5 * 60_000);
    assert.equal(await h.service.pushDue(), 1);
    assert.match(h.rx.got[1]?.body ?? '', /The Late News/);

    await h.service.requestPush(caller(), h.feed.id);
    assert.equal(await h.service.pushDue(), 1, 'a push-now is due at once and sends unchanged');
    assert.equal(h.rx.got.length, 3);
  } finally {
    await h.rx.close();
  }
});

test('a custom document that differs only in when it was made is not a change', async () => {
  const h = await harness({
    kind: 'custom',
    custom: {
      source: { type: 'schedule' },
      format: 'json',
      fields: [{ from: 'title', as: 'title' }],
    },
  });
  try {
    await h.service.issuePushSecret(caller(), h.feed.id);
    await h.service.pushDue();
    h.advance(5 * 60_000);
    assert.equal(await h.service.pushDue(), 0, 'generatedAt moved; nothing else did');
    const completed = await h.events('publish.completed');
    assert.equal((completed[0]?.payload as { kind: string }).kind, 'feed');
  } finally {
    await h.rx.close();
  }
});

test('a failure is retried 1, 2, 4, 8 minutes on, then publish.failed — and that document is not tried again', async () => {
  const h = await harness();
  try {
    await h.service.issuePushSecret(caller(), h.feed.id);
    h.rx.answer(500);
    await h.service.pushDue();
    for (const minutes of [1, 2, 4, 8]) {
      h.advance(minutes * 60_000 - 1);
      assert.equal(await h.service.pushDue(), 0);
      const before = h.rx.got.length;
      await h.service.pushDue();
      assert.equal(h.rx.got.length, before, `not before ${minutes} min`);
      h.advance(1);
      await h.service.pushDue();
      assert.equal(h.rx.got.length, before + 1, `retried after ${minutes} min`);
    }
    assert.equal(h.rx.got.length, 5);
    const failed = await h.events('publish.failed');
    assert.equal(failed.length, 1);
    assert.match(
      (failed[0]?.payload as { error: { message: string } }).error.message,
      /5 attempts failed; the last: the receiver answered HTTP 500/,
    );
    const pushes = (await h.store.receipts(h.feed.id, { limit: 20 })).filter(
      (r) => r.kind === 'push',
    );
    assert.equal(pushes.length, 5);
    assert.ok(pushes.every((r) => r.status === 500 && /HTTP 500/.test(r.detail ?? '')));

    // That document is given up on, however long passes; a new one is tried afresh.
    h.rx.answer(200);
    h.advance(60 * 60_000);
    await h.service.pushDue();
    assert.equal(h.rx.got.length, 5);
    await h.schedule('Changed');
    h.advance(5 * 60_000);
    assert.equal(await h.service.pushDue(), 1);
  } finally {
    await h.rx.close();
  }
});

test('a host off the egress allowlist is refused by the guard, and the receipt says so', async () => {
  const h = await harness({ allowlist: 'partner.example' });
  try {
    await h.service.issuePushSecret(caller(), h.feed.id);
    assert.equal(await h.service.pushDue(), 0);
    assert.equal(h.rx.got.length, 0, 'nothing left the building');
    const [r] = await h.store.receipts(h.feed.id, { limit: 5 });
    assert.equal(r?.status, 0);
    assert.match(r?.detail ?? '', /not on the egress allowlist/);
    assert.match((await h.service.getPushState(caller(), h.feed.id)).lastError ?? '', /allowlist/);
  } finally {
    await h.rx.close();
  }
});

test('two replicas on one tick push a feed once: the claim is compare-and-set', async () => {
  const h = await harness();
  try {
    await h.service.issuePushSecret(caller(), h.feed.id);
    const other = new IntegrationService({
      store: h.store,
      now: h.nowIs,
      egress: { forbidden: () => false },
    });
    const sent = await Promise.all([h.service.pushDue(), other.pushDue()]);
    assert.equal(
      sent.reduce((a, b) => a + b, 0),
      1,
    );
    assert.equal(h.rx.got.length, 1);
  } finally {
    await h.rx.close();
  }
});

test('push-now needs a url and a secret; reading the state needs feed:read, the rest feed:admin', async () => {
  const h = await harness();
  try {
    await assert.rejects(h.service.requestPush(caller(), h.feed.id), /no push secret/);
    await assert.rejects(
      h.service.issuePushSecret(caller(['feed:read']), h.feed.id),
      (e: unknown) => (e as { status?: number }).status === 403,
    );
    const view = await h.service.getPushState(caller(['feed:read']), h.feed.id);
    assert.deepEqual([view.hasSecret, view.attempt], [false, 0]);
    const { push: _push, ...withoutPush } = h.feed;
    await h.store.transaction((tx) => tx.putOutboundFeed({ ...withoutPush, version: 2 }, 1));
    await assert.rejects(h.service.requestPush(caller(), h.feed.id), /no push url/);
  } finally {
    await h.rx.close();
  }
});

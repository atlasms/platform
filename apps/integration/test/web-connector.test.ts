// The web publish connector (EP-37.10 part 3; integration-feeds §13.19): an approval, a schedule sent
// to air, or an operator's request queues a PUBLICATION; a worker sends the signed web record when it
// is due, withdraws it when its window or keep-duration ends, retries a failure, and gives up after
// five. Precedence: the airing's override, then the category's profile, then the asset.
//
// The site is a local HTTP server; the asset source is a fake (MAM as svc-integration in production).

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
  sqliteIntegrationStore,
  type ServiceCaller,
  type WebPublication,
} from '../src/index.ts';

const ASSET = '01J0000000000000000000ASET';
const caller: ServiceCaller = {
  userId: 'admin',
  channelId: 'ch12',
  policy: compile({
    subjectId: 'admin',
    permVersion: 1,
    rules: [{ id: 'r', permissions: ['feed:read', 'feed:admin'], scope: { channelIds: ['ch12'] } }],
  }),
  correlationId: ulid(),
};

async function site() {
  const got: Array<{ headers: IncomingHttpHeaders; body: Record<string, unknown>; raw: string }> =
    [];
  let status = 200;
  const server = createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => (raw += c));
    req.on('end', () => {
      got.push({ headers: req.headers, body: JSON.parse(raw) as Record<string, unknown>, raw });
      res.statusCode = status;
      res.end();
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/atlas`,
    got,
    answer: (s: number) => {
      status = s;
    },
    close: () => new Promise<void>((r) => server.close(() => r())),
  };
}

async function harness(
  profile: Record<string, unknown>,
  asset: Record<string, unknown> | undefined = {
    id: ASSET,
    title: 'Episode 5',
    description: 'The final.',
    categoryId: 'series',
    durationSec: 1800,
    episodeNo: 5,
    state: 'approved',
  },
) {
  const store = sqliteIntegrationStore();
  let now = new Date('2026-12-20T09:00:00.000Z');
  let current: Record<string, unknown> | undefined = asset;
  const service = new IntegrationService({
    store,
    now: () => now,
    egress: { forbidden: () => false },
    assets: {
      asset: async () => current,
      approvedAssets: async () => [],
    },
  });
  const rx = await site();
  await store.transaction(async (tx) => {
    await tx.putSetting({
      key: 'feeds.egressAllowlist',
      level: 'deployment',
      scopeId: '',
      channelId: null,
      value: '127.0.0.1',
      set: true,
      version: 1,
      updatedBy: 'ops',
      updatedAt: now.toISOString(),
    });
    await tx.putWebTarget({
      id: '01J00000000000000000000ST1',
      channelId: 'ch12',
      key: 'main-site',
      name: 'Main site',
      url: rx.url,
      enabled: true,
      secret: 'aws_secret',
      version: 2,
      createdBy: 'admin',
      createdAt: now.toISOString(),
      updatedAt: now.toISOString(),
    });
  });
  const event = (type: string, payload: Record<string, unknown>) => {
    const env = buildEnvelope({ type, channelId: 'ch12', payload: payload as never });
    return { id: env.messageId, subject: `atlas.ch12.${type}`, body: env };
  };
  await applyEpgEvent(
    store,
    event('taxonomy.updated', {
      kind: 'category',
      action: 'created',
      id: 'series',
      path: '/drama/series/',
      version: 1,
      epg: {},
      web: { webState: 'published', webTarget: 'main-site', ...profile },
    }),
  );
  const outbox = new SqliteOutboxStore(store.db);
  const events = async (type: string) =>
    (await outbox.listUnsent(1000))
      .map((r) => r.message.body as Envelope)
      .filter((e) => e.type === type);
  const publications = () => store.webPublications('ch12', { limit: 50 });
  return {
    store,
    service,
    rx,
    event,
    events,
    publications,
    setAsset: (a: Record<string, unknown> | undefined) => {
      current = a;
    },
    at: (iso: string) => {
      now = new Date(iso);
    },
    advance: (ms: number) => {
      now = new Date(now.getTime() + ms);
    },
  };
}

const approved = (h: Awaited<ReturnType<typeof harness>>) =>
  h.event('asset.approved', {
    assetId: ASSET,
    approver: 'u1',
    approvedAt: '2026-12-20T09:00:00.000Z',
    categoryPath: '/drama/series/',
  });

test('an on-approval category publishes the approved asset: a signed record, then publish.completed', async () => {
  const h = await harness({ sendTrigger: 'on-approval', webTitle: 'The Series', featured: true });
  try {
    const msg = approved(h);
    assert.equal(await h.service.applyWebEvent(msg), 1);
    assert.equal(await h.service.applyWebEvent(msg), 0, 'a redelivery queues nothing');
    assert.equal(await h.service.webDue(), 1);

    const [got] = h.rx.got;
    assert.ok(got);
    assert.deepEqual(got.body, {
      action: 'publish',
      publication: (await h.publications())[0]?.id,
      site: 'main-site',
      asset: { id: ASSET, durationSec: 1800, episode: 5 },
      title: 'The Series',
      description: 'The final.',
      featured: true,
      window: {},
      publishedAt: '2026-12-20T09:00:00.000Z',
    });
    const sig = String(got.headers['x-atlas-signature']);
    const t = /t=(\d+)/.exec(sig)?.[1];
    assert.equal(
      sig,
      `t=${t},v1=${createHmac('sha256', 'aws_secret').update(`${t}.${got.raw}`).digest('hex')}`,
    );
    assert.equal(got.headers['x-atlas-site'], 'main-site');
    const [pub] = await h.publications();
    assert.deepEqual([pub?.state, pub?.publishedAt], ['published', '2026-12-20T09:00:00.000Z']);
    const [done] = await h.events('publish.completed');
    assert.equal((done?.payload as { kind: string }).kind, 'web');
  } finally {
    await h.rx.close();
  }
});

test('a category that does not send on approval queues nothing for an approval', async () => {
  for (const profile of [
    { sendTrigger: 'on-broadcast' },
    { sendTrigger: 'on-approval', webState: 'unpublished' },
    { sendTrigger: 'on-approval', webTarget: undefined },
  ]) {
    const h = await harness(profile);
    try {
      assert.equal(await h.service.applyWebEvent(approved(h)), 0, JSON.stringify(profile));
    } finally {
      await h.rx.close();
    }
  }
});

test('on broadcast: each airing of a schedule sent to air is published at its scheduled start, its overrides first', async () => {
  const h = await harness({
    sendTrigger: 'on-broadcast',
    webTitle: 'The Series',
    webSummary: 'Drama.',
  });
  try {
    const scheduleId = '01J00000000000000000000SCH';
    await applyEpgEvent(
      h.store,
      h.event('schedule.updated', {
        scheduleId,
        state: 'draft',
        version: 1,
        broadcastDate: '2026-12-20',
        timezone: 'UTC',
        items: [
          {
            itemId: 'i1',
            start: '2026-12-20T18:00:00.000Z',
            end: '2026-12-20T18:30:00.000Z',
            mediaId: ASSET,
            categoryId: 'series',
            webTitle: 'Tonight: the final',
          },
          { itemId: 'i2', start: '2026-12-20T19:00:00.000Z', end: '2026-12-20T19:30:00.000Z' },
        ],
      }),
    );
    assert.equal(await h.service.applyWebEvent(h.event('schedule.sent-to-air', { scheduleId })), 1);
    assert.equal(await h.service.webDue(), 0, 'not before its scheduled start');
    h.at('2026-12-20T18:00:00.000Z');
    assert.equal(await h.service.webDue(), 1);
    const body = h.rx.got[0]?.body;
    assert.equal(body?.['title'], 'Tonight: the final', "the airing's override wins");
    assert.equal(body?.['summary'], 'Drama.', 'the profile fills what the airing does not set');
    assert.deepEqual(body?.['airing'], {
      scheduleId,
      itemId: 'i1',
      start: '2026-12-20T18:00:00.000Z',
      end: '2026-12-20T18:30:00.000Z',
    });
    // Sent to air again: the airing's slot is filled, nothing is queued twice.
    assert.equal(await h.service.applyWebEvent(h.event('schedule.sent-to-air', { scheduleId })), 0);
  } finally {
    await h.rx.close();
  }
});

test('the window: nothing before it opens; skipped once it has closed', async () => {
  const h = await harness({
    sendTrigger: 'on-approval',
    publishStart: '2026-12-21T00:00:00Z',
    publishEnd: '2026-12-22T00:00:00Z',
  });
  try {
    await h.service.applyWebEvent(approved(h));
    assert.equal((await h.publications())[0]?.dueAt, '2026-12-21T00:00:00.000Z');
    assert.equal(await h.service.webDue(), 0);
    h.at('2026-12-22T00:00:01.000Z');
    await h.service.webDue();
    const [pub] = await h.publications();
    assert.deepEqual([pub?.state, pub?.lastError], ['skipped', 'its publish window has closed']);
    assert.equal(h.rx.got.length, 0);
  } finally {
    await h.rx.close();
  }
});

test('a published record is withdrawn when its keep-duration ends, and by hand before it', async () => {
  const h = await harness({ sendTrigger: 'on-approval', webKeepDuration: 'P2D' });
  try {
    await h.service.applyWebEvent(approved(h));
    await h.service.webDue();
    assert.equal((await h.publications())[0]?.dueAt, '2026-12-22T09:00:00.000Z');
    h.at('2026-12-22T09:00:00.000Z');
    assert.equal(await h.service.webDue(), 1);
    assert.equal(h.rx.got[1]?.body['action'], 'withdraw');
    assert.equal((await h.publications())[0]?.state, 'withdrawn');

    // Published again by hand, then withdrawn by hand at once.
    const again = await h.service.publishToWeb(caller, ASSET);
    assert.equal(again.state, 'queued');
    await h.service.webDue();
    const live = (await h.publications())[0] as WebPublication;
    assert.equal(live.state, 'published');
    await h.service.withdrawFromWeb(caller, live.id);
    await h.service.webDue();
    assert.equal(h.rx.got.at(-1)?.body['action'], 'withdraw');
    assert.equal((await h.publications())[0]?.state, 'withdrawn');
    await assert.rejects(h.service.withdrawFromWeb(caller, live.id), /only a published record/);
  } finally {
    await h.rx.close();
  }
});

test('a failure is retried 1, 2, 4, 8 minutes on; the fifth gives up with publish.failed', async () => {
  const h = await harness({ sendTrigger: 'on-approval' });
  try {
    h.rx.answer(503);
    await h.service.applyWebEvent(approved(h));
    await h.service.webDue();
    for (const minutes of [1, 2, 4, 8]) {
      h.advance(minutes * 60_000);
      await h.service.webDue();
    }
    assert.equal(h.rx.got.length, 5);
    const [pub] = await h.publications();
    assert.equal(pub?.state, 'failed');
    assert.match(pub?.lastError ?? '', /HTTP 503/);
    const failed = await h.events('publish.failed');
    assert.equal(failed.length, 1);
    assert.equal((failed[0]?.payload as { kind: string }).kind, 'web');
  } finally {
    await h.rx.close();
  }
});

test('an asset no longer approved is skipped; a site with no secret is a failed attempt', async () => {
  const h = await harness({ sendTrigger: 'on-approval' });
  try {
    await h.service.applyWebEvent(approved(h));
    h.setAsset(undefined);
    await h.service.webDue();
    assert.deepEqual(
      [(await h.publications())[0]?.state, (await h.publications())[0]?.lastError],
      ['skipped', 'the asset is no longer approved'],
    );

    const bare = await harness({ sendTrigger: 'on-approval' });
    try {
      const held = await bare.store.webTargetByKey('ch12', 'main-site');
      const { secret: _s, ...noSecret } = held!;
      await bare.store.transaction((tx) => tx.putWebTarget({ ...noSecret, version: 3 }, 2));
      await bare.service.applyWebEvent(approved(bare));
      await bare.service.webDue();
      const [pub] = await bare.publications();
      assert.deepEqual([pub?.state, pub?.attempt], ['queued', 1]);
      assert.match(pub?.lastError ?? '', /has no secret/);
      assert.equal(bare.rx.got.length, 0);
    } finally {
      await bare.rx.close();
    }
  } finally {
    await h.rx.close();
  }
});

test('publishing by hand needs a category that names a site', async () => {
  const h = await harness({ sendTrigger: 'manual', webTarget: undefined });
  try {
    await assert.rejects(h.service.publishToWeb(caller, ASSET), /names no web target/);
    h.setAsset(undefined);
    await assert.rejects(h.service.publishToWeb(caller, ASSET), /not an approved asset/);
  } finally {
    await h.rx.close();
  }
});

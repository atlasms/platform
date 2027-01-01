// Feed runs (EP-32.4; integration-feeds.md §13.3) through the service: the schedule, "run now",
// the lease, the retries, and the allowlist read from Integration's own setting — against a real
// local HTTP server (the address check is relaxed for loopback ONLY here; egress.test.ts proves the
// real one refuses it).

import { test, after, before } from 'node:test';
import assert from 'node:assert/strict';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { SqliteOutboxStore } from '@atlas/data';
import type { Envelope, EventPayloads } from '@atlas/contracts';
import { compile, type Rule } from '@atlas/policy';
import {
  IntegrationService,
  isForbiddenAddress,
  LEASE_MS,
  sqliteIntegrationStore,
  type FeedRun,
  type InboundFeedInput,
  type ServiceCaller,
} from '../src/index.ts';

let server: Server;
let port: number;
/** What the server answers next for /feed.json — a test sets it. */
let answer: { status: number; body: string } = { status: 200, body: '' };
let hits = 0;

before(async () => {
  server = createServer((req, res) => {
    hits += 1;
    res.writeHead(answer.status, { 'content-type': 'application/json' });
    res.end(answer.body);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  port = (server.address() as AddressInfo).port;
});
after(() => {
  server.closeAllConnections();
  server.close();
});

const DOC = JSON.stringify({
  items: [
    { id: 'a', headline: 'A', minutes: '3' },
    { id: 'b', headline: 'B', minutes: 'x' },
    { id: 'c', minutes: '1' },
  ],
});

const who = (rules: Rule[], userId = 'u', channelId = 'ch12'): ServiceCaller => ({
  userId,
  channelId,
  policy: compile({ subjectId: userId, permVersion: 1, rules }),
});
const admin = who([{ id: 'a', permissions: ['feed:admin'], scope: { channelIds: ['ch12'] } }]);
const runner = who([{ id: 'r', permissions: ['feed:run'], scope: { channelIds: ['ch12'] } }]);
const reader = who([{ id: 'r', permissions: ['feed:read'], scope: { channelIds: ['ch12'] } }]);
/** An operator: config:admin with NO scope — the only grant that writes a deployment setting. */
const operator = who([{ id: 'o', permissions: ['config:admin'] }], 'op');
const channelConfigAdmin = who([
  { id: 'c', permissions: ['config:admin'], scope: { channelIds: ['ch12'] } },
]);

function harness() {
  let now = Date.parse('2026-12-04T10:00:00.000Z');
  const finished: FeedRun[] = [];
  const store = sqliteIntegrationStore();
  const service = new IntegrationService({
    store,
    now: () => new Date(now),
    egress: {
      resolve: async () => [{ address: '127.0.0.1', family: 4 }],
      forbidden: (ip) => ip !== '127.0.0.1' && isForbiddenAddress(ip),
      timeoutMs: 2_000,
    },
    onRunFinished: (run) => finished.push(run),
  });
  const feedInput = (over: Partial<InboundFeedInput> = {}): InboundFeedInput => ({
    name: 'Wire',
    format: 'json',
    source: { url: `http://feeds.test:${port}/feed.json` },
    mapping: {
      items: '$.items[*]',
      key: '$.id',
      fields: [
        { source: '$.headline', target: 'title' },
        { target: 'mediaType', transform: { kind: 'default', value: 'document' } },
        { target: 'fileType', transform: { kind: 'default', value: 'json' } },
        { source: '$.minutes', target: 'durationSec', transform: { kind: 'number' } },
      ],
    },
    enabled: true,
    ...over,
  });
  const allow = (hosts: string) =>
    service.putSetting(
      operator,
      'feeds.egressAllowlist',
      { level: 'deployment', value: hosts },
      undefined,
    );
  return {
    service,
    store,
    finished,
    feedInput,
    allow,
    advance: (ms: number) => {
      now += ms;
    },
  };
}

test('run now: fetched through the guard, mapped, and counted — the run records what it found', async () => {
  const h = harness();
  answer = { status: 200, body: DOC };
  await h.allow('feeds.test');
  const feed = await h.service.createInboundFeed(admin, h.feedInput());

  const queued = await h.service.requestRun(runner, feed.id);
  assert.equal(queued.state, 'queued');
  assert.equal(queued.trigger, 'manual');
  assert.equal(queued.requestedBy, 'u');

  assert.equal(await h.service.workOnce('pod-a'), 'succeeded');
  assert.equal(await h.service.workOnce('pod-a'), 'idle');
  const [run] = await h.service.listRuns(reader, feed.id);
  assert.equal(run?.state, 'succeeded');
  assert.equal(run?.itemCount, 3);
  assert.equal(run?.itemsWithProblems, 2, 'B is not a number; the third has no title');
  assert.equal(run?.fetched?.status, 200);
  assert.equal(run?.leaseHolder, undefined, 'the lease is released');
  assert.deepEqual(
    h.finished.map((r) => r.state),
    ['succeeded'],
  );
});

test('run now is refused: a disabled feed, one without a mapping, one already running — and without the grant', async () => {
  const h = harness();
  const disabled = await h.service.createInboundFeed(admin, h.feedInput({ enabled: false }));
  await assert.rejects(h.service.requestRun(runner, disabled.id), /disabled/);
  const { mapping: _m, ...bare } = h.feedInput();
  const unmapped = await h.service.createInboundFeed(admin, bare);
  await assert.rejects(h.service.requestRun(runner, unmapped.id), /no mapping/);

  const feed = await h.service.createInboundFeed(admin, h.feedInput());
  const first = await h.service.requestRun(runner, feed.id);
  await assert.rejects(
    h.service.requestRun(admin, feed.id),
    (e: Error & { status?: number; details?: { runId?: string } }) =>
      e.status === 409 && e.details?.runId === first.id,
  );
  await assert.rejects(
    h.service.requestRun(reader, feed.id),
    (e: Error & { status?: number }) => e.status === 403,
  );
});

test('the allowlist is the deployment’s: empty fails the run; a channel’s config:admin cannot set it', async () => {
  const h = harness();
  const feed = await h.service.createInboundFeed(admin, h.feedInput());
  await h.service.requestRun(runner, feed.id);
  const before = hits;
  assert.equal(await h.service.workOnce('pod-a'), 'failed');
  assert.equal(hits, before, 'nothing was fetched');
  assert.match((await h.store.lastRun(feed.id))?.error ?? '', /egress allowlist — it is empty/);

  await assert.rejects(
    h.service.putSetting(
      channelConfigAdmin,
      'feeds.egressAllowlist',
      { level: 'deployment', value: 'evil.example' },
      undefined,
    ),
    (e: Error & { status?: number }) => e.status === 403,
  );
  await assert.rejects(
    h.service.putSetting(
      operator,
      'feeds.egressAllowlist',
      { level: 'deployment', value: 'http://x/\n' },
      undefined,
    ),
    (e: Error & { status?: number }) => e.status === 422,
  );
  const view = await h.allow('feeds.test\n*.example.com');
  assert.equal(view.resolved.value, 'feeds.test\n*.example.com');
});

test('a transient failure is retried after 1 and 5 minutes; the third fails the run', async () => {
  const h = harness();
  answer = { status: 503, body: '' };
  await h.allow('feeds.test');
  const feed = await h.service.createInboundFeed(admin, h.feedInput());
  await h.service.requestRun(runner, feed.id);

  assert.equal(await h.service.workOnce('pod-a'), 'queued');
  let run = await h.store.lastRun(feed.id);
  assert.equal(run?.attempt, 2);
  assert.equal(run?.notBefore, '2026-12-04T10:01:00.000Z');
  assert.match(run?.error ?? '', /HTTP 503/);
  assert.equal(await h.service.workOnce('pod-a'), 'idle', 'not before its time');

  h.advance(60_000);
  assert.equal(await h.service.workOnce('pod-a'), 'queued');
  run = await h.store.lastRun(feed.id);
  assert.equal(run?.attempt, 3);
  assert.equal(run?.notBefore, '2026-12-04T10:06:00.000Z');

  h.advance(5 * 60_000);
  assert.equal(await h.service.workOnce('pod-a'), 'failed');
  run = await h.store.lastRun(feed.id);
  assert.match(run?.error ?? '', /HTTP 503 \(after 3 attempts\)/);
  assert.deepEqual(
    h.finished.map((r) => r.state),
    ['failed'],
    'one outcome, not one per attempt',
  );

  // What a retry cannot cure fails at once.
  answer = { status: 404, body: '' };
  await h.service.requestRun(runner, feed.id);
  assert.equal(await h.service.workOnce('pod-a'), 'failed');
  assert.equal((await h.store.lastRun(feed.id))?.attempt, 1);
  answer = { status: 200, body: '{not json' };
  await h.service.requestRun(runner, feed.id);
  assert.equal(await h.service.workOnce('pod-a'), 'failed');
  assert.match((await h.store.lastRun(feed.id))?.error ?? '', /not JSON/);
});

test('the schedule: a run every N minutes, never two at once, only for an enabled feed with a mapping', async () => {
  const h = harness();
  answer = { status: 200, body: DOC };
  await h.allow('feeds.test');
  const feed = await h.service.createInboundFeed(
    admin,
    h.feedInput({ schedule: { everyMinutes: 15 } }),
  );
  await h.service.createInboundFeed(admin, h.feedInput({ name: 'manual only' }));
  await h.service.createInboundFeed(
    admin,
    h.feedInput({ name: 'off', enabled: false, schedule: { everyMinutes: 5 } }),
  );

  assert.equal(await h.service.scheduleDue(), 1, 'only the scheduled, enabled feed');
  assert.equal(await h.service.scheduleDue(), 0, 'its run is still queued');
  assert.equal(await h.service.workOnce('pod-a'), 'succeeded');

  h.advance(14 * 60_000);
  assert.equal(await h.service.scheduleDue(), 0, 'not yet');
  h.advance(60_000);
  assert.equal(await h.service.scheduleDue(), 1);
  const runs = await h.service.listRuns(reader, feed.id);
  assert.deepEqual(
    runs.map((r) => [r.trigger, r.state]),
    [
      ['schedule', 'queued'],
      ['schedule', 'succeeded'],
    ],
  );
});

test('the lease: a replica that dies mid-run is taken over, and its late answer writes nothing', async () => {
  const h = harness();
  answer = { status: 200, body: DOC };
  await h.allow('feeds.test');
  const feed = await h.service.createInboundFeed(admin, h.feedInput());
  const queued = await h.service.requestRun(runner, feed.id);

  // pod-a claims it, then "dies": simulate by claiming directly, as workOnce's first step does.
  const claimed: FeedRun = {
    ...queued,
    state: 'running',
    leaseHolder: 'pod-a',
    leaseUntil: new Date(Date.parse(queued.createdAt) + LEASE_MS).toISOString(),
    revision: 2,
  };
  assert.equal(await h.store.transaction((tx) => tx.putRun(claimed, 1)), true);
  assert.equal(await h.service.workOnce('pod-b'), 'idle', 'held while the lease runs');

  h.advance(LEASE_MS + 1_000);
  assert.equal(await h.service.workOnce('pod-b'), 'succeeded', 'the lapsed lease is taken over');
  // pod-a's answer arrives late, written over the revision it held: refused.
  assert.equal(
    await h.store.transaction((tx) => tx.putRun({ ...claimed, state: 'failed', revision: 3 }, 2)),
    false,
  );
  assert.equal((await h.store.run(queued.id))?.state, 'succeeded');
});

test('a feed disabled after its run was queued fails the run rather than fetching', async () => {
  const h = harness();
  answer = { status: 200, body: DOC };
  await h.allow('feeds.test');
  const feed = await h.service.createInboundFeed(admin, h.feedInput());
  await h.service.requestRun(runner, feed.id);
  await h.service.replaceInboundFeed(admin, feed.id, {
    ...h.feedInput({ enabled: false }),
    version: 1,
  });
  const before = hits;
  assert.equal(await h.service.workOnce('pod-a'), 'failed');
  assert.equal(hits, before);
  assert.equal((await h.store.lastRun(feed.id))?.error, 'the feed was disabled');
});

test('a successful run announces each NEW item once: feed.item.received with a minted asset id; a rerun finds duplicates', async () => {
  const h = harness();
  answer = { status: 200, body: DOC };
  await h.allow('feeds.test');
  const feed = await h.service.createInboundFeed(admin, h.feedInput());
  const outbox = new SqliteOutboxStore(h.store.db);
  const announced = async () =>
    (await outbox.listUnsent(100))
      .map((r) => r.message.body as Envelope)
      .filter((e) => e.type === 'feed.item.received')
      .map((e) => e.payload as unknown as EventPayloads['feed.item.received']);

  await h.service.requestRun(runner, feed.id);
  assert.equal(await h.service.workOnce('pod-a'), 'succeeded');
  let run = await h.store.lastRun(feed.id);
  assert.equal(run?.itemsNew, 1, 'only A: B has a bad number, C no title');
  assert.equal(run?.itemsDuplicate, 0);
  const [a] = await announced();
  assert.equal(a?.itemId, 'a');
  assert.equal(a?.targetType, 'asset');
  assert.equal(a?.runId, run?.id);
  assert.deepEqual(a?.fields, {
    title: 'A',
    mediaType: 'document',
    fileType: 'json',
    durationSec: 3,
  });
  const recorded = await h.store.feedItem(feed.id, 'a');
  assert.deepEqual([recorded?.targetType, recorded?.targetId], ['asset', a?.mappedAssetId]);

  assert.ok(!('mappedWireId' in (a ?? {})));

  // The source fixed B: the next run announces B, and A is a duplicate.
  answer = {
    status: 200,
    body: JSON.stringify({
      items: [
        { id: 'a', headline: 'A', minutes: '3' },
        { id: 'b', headline: 'B', minutes: '4' },
      ],
    }),
  };
  await h.service.requestRun(runner, feed.id);
  assert.equal(await h.service.workOnce('pod-a'), 'succeeded');
  run = await h.store.lastRun(feed.id);
  assert.equal(run?.itemsNew, 1);
  assert.equal(run?.itemsDuplicate, 1);
  assert.deepEqual(
    (await announced()).map((p) => p.itemId),
    ['a', 'b'],
    'A was never announced twice',
  );
});

test('a run whose outcome cannot be written announces nothing — the items roll back with it', async () => {
  const h = harness();
  answer = { status: 200, body: DOC };
  await h.allow('feeds.test');
  const feed = await h.service.createInboundFeed(admin, h.feedInput());
  await h.service.requestRun(runner, feed.id);
  // Another replica takes the run over while this one fetches: simulate by bumping the revision
  // between claim and commit.
  const real = h.store.transaction.bind(h.store);
  let calls = 0;
  h.store.transaction = (async (fn: Parameters<typeof real>[0]) => {
    calls += 1;
    if (calls === 2) {
      const current = (await h.store.lastRun(feed.id))!;
      await real((tx) =>
        tx.putRun({ ...current, revision: current.revision + 1 }, current.revision),
      );
    }
    return real(fn);
  }) as typeof h.store.transaction;
  assert.equal(await h.service.workOnce('pod-a'), 'lost');
  assert.equal(await h.store.feedItem(feed.id, 'a'), undefined);
  const outbox = new SqliteOutboxStore(h.store.db);
  assert.equal(
    (await outbox.listUnsent(100)).filter(
      (r) => (r.message.body as Envelope).type === 'feed.item.received',
    ).length,
    0,
  );
});

test('EP-38.5: a feed for a wire announces wires, under ids of their own', async () => {
  const h = harness();
  answer = { status: 200, body: DOC };
  await h.allow('feeds.test');
  const mapping = {
    items: '$.items[*]',
    key: '$.id',
    fields: [{ source: '$.headline', target: 'headline' }],
  };
  const feed = await h.service.createInboundFeed(
    admin,
    h.feedInput({ name: 'Agency', targetType: 'wire', mapping }),
  );
  await h.service.requestRun(runner, feed.id);
  assert.equal(await h.service.workOnce('pod-a'), 'succeeded');
  const announced = (await new SqliteOutboxStore(h.store.db).listUnsent(100))
    .map((r) => r.message.body as Envelope)
    .filter((e) => e.type === 'feed.item.received')
    .map((e) => e.payload as unknown as EventPayloads['feed.item.received']);
  assert.deepEqual(
    announced.map((p) => [p.itemId, p.targetType, p.feedName, p.fields]),
    [
      ['a', 'wire', 'Agency', { headline: 'A' }],
      ['b', 'wire', 'Agency', { headline: 'B' }],
    ],
    'C has no headline',
  );
  const a = announced[0]!;
  assert.ok(!('mappedAssetId' in a), 'it is no asset');
  const recorded = await h.store.feedItem(feed.id, 'a');
  assert.deepEqual([recorded?.targetType, recorded?.targetId], ['wire', a.mappedWireId]);
});

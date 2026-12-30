// Reports and statistics over HTTP (EP-41.1, EP-41.3): the period, the numbers and who may ask. The
// counting itself is held to both databases in src/store-conformance.ts.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildEnvelope, ulid } from '@atlas/contracts';
import { compile, type EffectivePolicy, type Rule } from '@atlas/policy';
import { HealthRegistry, ValidationError } from '@atlas/service-kit';
import {
  bucketEdges,
  buildLoggingApp,
  ingest,
  INTERNAL_HEADERS,
  MAX_BUCKETS,
  parsePeriod,
  sqliteAuditStore,
  type Report,
} from '../src/index.ts';

const CH = 'ch12';
const NOW = new Date('2026-06-10T12:00:00.000Z');
const iso = (ms: number): string => new Date(ms).toISOString();

function policyFor(rules: Partial<Rule>[]): EffectivePolicy {
  return compile({
    subjectId: 'user-1',
    permVersion: 1,
    rules: rules.map((r, i) => ({ id: `r-${i}`, permissions: [], ...r })),
    roles: [],
    groups: [],
  });
}

async function harness(rules: Partial<Rule>[]) {
  const store = sqliteAuditStore();
  const app = await buildLoggingApp({
    store,
    policyFor: () => policyFor(rules),
    health: new HealthRegistry(),
    now: () => NOW,
  });
  const headers = { [INTERNAL_HEADERS.user]: 'user-1', [INTERNAL_HEADERS.channel]: CH };
  return {
    app,
    async say(
      type: string,
      occurredAt: string,
      payload: Record<string, unknown>,
      actor: { kind: 'user' | 'service'; id: string } = { kind: 'service', id: 'svc' },
    ) {
      const envelope = { ...buildEnvelope({ type, channelId: CH, payload, actor }), occurredAt };
      await ingest(store, {
        id: envelope.messageId,
        subject: `atlas.${CH}.${type}`,
        body: envelope,
      });
    },
    async get(path: string) {
      const res = await app.inject({ method: 'GET', url: `/api/v1${path}`, headers });
      return { status: res.statusCode, body: res.json() as Report & { message?: string } };
    },
  };
}

const PERIOD = 'from=2026-06-01T00:00:00Z&to=2026-06-04T00:00:00Z';

// --- the period -----------------------------------------------------------------------------------

test('the period defaults to the last thirty days in days, and two days or less in hours', () => {
  const month = parsePeriod({}, NOW);
  assert.equal(month.bucket, 'day');
  assert.equal(month.timeZone, 'UTC');
  assert.equal(month.edges[0], '2026-05-11T12:00:00.000Z');
  assert.equal(month.edges[1], '2026-05-12T00:00:00.000Z', 'cut at midnight, not every 24 hours');
  assert.equal(month.edges.at(-1), NOW.toISOString());
  assert.equal(parsePeriod({ from: '2026-06-09T12:00:00Z' }, NOW).edges.length, 25);
});

test('every mistake in the period is named, at once', () => {
  assert.throws(
    () => parsePeriod({ from: 'yesterday', bucket: 'week', timeZone: 'Mars/Olympus' }, NOW),
    (err: unknown) =>
      err instanceof ValidationError &&
      ['from', 'bucket', 'timeZone'].every((word) => err.message.includes(word)),
  );
  assert.throws(
    () => parsePeriod({ from: '2026-06-02T00:00:00Z', to: '2026-06-01T00:00:00Z' }, NOW),
    /from must be before to/,
  );
  assert.throws(
    () => parsePeriod({ from: '2026-01-01T00:00:00Z', bucket: 'hour' }, NOW),
    new RegExp(`${MAX_BUCKETS} hours`),
  );
});

test('a day is the zone’s own: 23 and 25 hours where the clocks change', () => {
  const hours = (from: string, to: string): number[] => {
    const edges = bucketEdges(Date.parse(from), Date.parse(to), 'day', 'Europe/London');
    return edges.slice(1).map((edge, i) => (edge - edges[i]!) / 3_600_000);
  };
  assert.deepEqual(hours('2026-03-28T00:00:00Z', '2026-03-30T23:00:00Z'), [24, 23, 24]);
  assert.deepEqual(hours('2026-10-23T23:00:00Z', '2026-10-27T00:00:00Z'), [24, 25, 24]);
});

test('an hour starts on the local hour, in a zone half an hour off as well', () => {
  const edges = bucketEdges(
    Date.parse('2026-06-01T00:10:00Z'),
    Date.parse('2026-06-01T02:00:00Z'),
    'hour',
    'Asia/Kolkata',
  );
  assert.deepEqual(edges.map(iso), [
    '2026-06-01T00:10:00.000Z',
    '2026-06-01T00:30:00.000Z',
    '2026-06-01T01:30:00.000Z',
    '2026-06-01T02:00:00.000Z',
  ]);
});

// --- the reports ----------------------------------------------------------------------------------

test('a report has every bucket, the empty ones too, its totals and its breakdown', async () => {
  const h = await harness([{ permissions: ['analytics:read'] }]);
  for (const [day, sourceKind, sizeBytes] of [
    ['01', 'upload', 10],
    ['03', 'upload', 20],
    ['03', 'watch', 5],
  ] as const) {
    await h.say('ingest.accepted', `2026-06-${day}T08:00:00.000Z`, {
      assetId: ulid(),
      sourceKind,
      sizeBytes,
    });
  }
  const { status, body } = await h.get(`/reports/ingest-volume?${PERIOD}`);
  assert.equal(status, 200);
  const values = (accepted: number, sizeBytes: number | null) => ({
    ...{ accepted, rejected: 0, quarantined: 0, sizeBytes, durationSec: null },
  });
  assert.deepEqual(body, {
    name: 'ingest-volume',
    channelId: CH,
    from: '2026-06-01T00:00:00.000Z',
    to: '2026-06-04T00:00:00.000Z',
    bucket: 'day',
    timeZone: 'UTC',
    totals: values(3, 35),
    buckets: [
      { start: '2026-06-01T00:00:00.000Z', values: values(1, 10) },
      { start: '2026-06-02T00:00:00.000Z', values: values(0, null) },
      { start: '2026-06-03T00:00:00.000Z', values: values(2, 25) },
    ],
    breakdown: {
      by: 'source',
      rows: [
        { key: 'upload', values: values(2, 30) },
        { key: 'watch', values: values(1, 5) },
      ],
    },
  });
  await h.app.close();
});

test('an average is over the whole period’s jobs, not an average of the days’ averages', async () => {
  const h = await harness([{ permissions: ['analytics:read'] }]);
  const job = async (day: string, seconds: number, media: number) => {
    const jobId = ulid();
    const start = Date.parse(`2026-06-${day}T08:00:00.000Z`);
    await h.say('transcode.started', iso(start), { jobId, assetId: ulid() });
    await h.say('transcode.completed', iso(start + seconds * 1000), {
      jobId,
      assetId: ulid(),
      renditions: [{ kind: 'proxy', path: 'p', durationSec: media }],
    });
  };
  await job('01', 10, 40);
  await job('01', 20, 40);
  await job('02', 90, 160);
  const { body } = await h.get(`/reports/transcode-throughput?${PERIOD}`);
  assert.equal(body.totals['averageSec'], 40);
  assert.equal(body.totals['longestSec'], 90);
  assert.equal(body.totals['speed'], 2);
  assert.deepEqual(
    body.buckets.map((b) => b.values['averageSec']),
    [15, 90, null],
  );
  await h.app.close();
});

test('a user active on two days is one user in the total', async () => {
  const h = await harness([{ permissions: ['analytics:read'] }]);
  for (const [day, id] of [
    ['01', 'ada'],
    ['02', 'ada'],
    ['02', 'grace'],
  ] as const) {
    await h.say(
      'audit.recorded',
      `2026-06-${day}T08:00:00.000Z`,
      {
        entityType: 'asset',
        entityId: ulid(),
        revision: 1,
        action: 'a',
        origin: { service: 'mam' },
        delta: {},
      },
      { kind: 'user', id },
    );
  }
  const { body } = await h.get(`/reports/user-activity?${PERIOD}`);
  assert.deepEqual(body.totals, { changes: 3, users: 2 });
  assert.deepEqual(body.breakdown?.rows[0], {
    key: 'ada',
    values: { changes: 2 },
    lastAt: '2026-06-02T08:00:00.000Z',
  });
  await h.app.close();
});

test('a report needs analytics:read, on this channel; a wrong name or period is told apart', async () => {
  const refused: Partial<Rule>[][] = [
    [{ permissions: ['logs:read', 'ops:read'] }],
    [{ permissions: ['analytics:read'], scope: { channelIds: ['ch99'] } }],
  ];
  for (const rules of refused) {
    const h = await harness(rules);
    assert.equal((await h.get('/reports/ingest-volume')).status, 403);
    assert.equal((await h.get('/reports/no-such')).status, 403, 'refused before it is looked up');
    await h.app.close();
  }
  const h = await harness([{ permissions: ['analytics:read'] }]);
  assert.equal((await h.get('/reports/restore-times')).status, 200);
  assert.equal((await h.get('/reports/no-such')).status, 404);
  assert.equal((await h.get('/reports/toString')).status, 404);
  assert.equal((await h.get('/reports/restore-times?bucket=week')).status, 422);
  await h.app.close();
});

// --- the statistics -------------------------------------------------------------------------------

test('the statistics count only what the caller could read in the log', async () => {
  const rules = [{ permissions: ['ops:read', 'asset:read'] }];
  const h = await harness(rules);
  const when = '2026-06-01T08:00:00.000Z';
  const audit = (entityType: string) => ({
    ...{
      entityType,
      entityId: ulid(),
      revision: 1,
      action: 'a',
      origin: { service: 'mam' },
      delta: {},
    },
  });
  await h.say('asset.updated', when, { assetId: ulid() });
  await h.say('audit.recorded', when, audit('asset'));
  await h.say('audit.recorded', when, audit('role')); // iam's: not this caller's to know of
  await h.say('schedule.updated', when, { scheduleId: ulid() });
  const { status, body } = await h.get(`/metrics?${PERIOD}`);
  assert.equal(status, 200);
  assert.deepEqual(body.totals, { events: 2, changes: 1, failures: 0, alerts: 0 });
  assert.deepEqual(
    body.breakdown?.rows.map((r) => [r.key, r.values['events']]),
    [['asset', 2]],
  );
  await h.app.close();
});

test('the statistics need ops:read', async () => {
  const h = await harness([{ permissions: ['logs:read', 'analytics:read'] }]);
  assert.equal((await h.get('/metrics')).status, 403);
  await h.app.close();
});

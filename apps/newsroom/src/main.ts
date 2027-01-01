// The Newsroom service's container entrypoint.
//
// A NestJS service (ADR-0014): the image runs this file compiled by SWC (`dist/main.js`, source
// maps on), while the workspace libraries it imports load as source under Node's strip-only
// TypeScript — so a library may not use syntax that emits, but this service's own code may.
//
// This file is the only one that reads the environment or touches real infrastructure. Everything
// it wires is injected into `buildNewsroomApp`, so the tests never see any of it.

import { migrate, openPool, PgOutboxStore } from '@atlas/data-pg';
import { OutboxRelay, type Message } from '@atlas/messaging';
import { NatsBroker } from '@atlas/messaging-nats';
import { PolicyClient } from '@atlas/policy/client';
import {
  createLogger,
  createTracer,
  currentTraceparent,
  HealthRegistry,
  loadConfig,
  MetricRegistry,
} from '@atlas/service-kit';
import {
  ANSWER_PATTERNS,
  buildNewsroomApp,
  FEED_ITEMS_PATTERN,
  MEDIA_EVENTS_PATTERN,
  NewsroomService,
  pgMigrations,
  pgNewsroomStore,
  SCHEDULES_PATTERN,
  startConsumer,
} from './index.ts';

const config = loadConfig({
  port: { env: 'PORT', type: 'number', default: 3000 },
  host: { env: 'HOST', type: 'string', default: '0.0.0.0' },
  iamOrigin: { env: 'ATLAS_IAM_ORIGIN', type: 'string', default: 'http://iam:3000' },
  databaseUrl: {
    env: 'ATLAS_PG_URL',
    type: 'string',
    default: 'postgres://atlas:atlas@postgres:5432/atlas',
  },
  // The service's OWN Postgres schema (EP-07.6): the database is shared infrastructure, the
  // tables are not. Named after the service; every connection's search_path is pinned to it.
  pgSchema: { env: 'ATLAS_PG_SCHEMA', type: 'string', default: 'newsroom' },
  natsUrl: { env: 'ATLAS_NATS_URL', type: 'string', default: 'nats://nats:4222' },
  relayIntervalMs: { env: 'ATLAS_RELAY_INTERVAL_MS', type: 'number', default: 250 },
  // EP-38.6: how often the clock is looked at, to put bulletins on air and to end them.
  clockIntervalMs: { env: 'ATLAS_CLOCK_INTERVAL_MS', type: 'number', default: 5_000 },
  policyTtlMs: { env: 'ATLAS_POLICY_TTL_MS', type: 'number', default: 30_000 },
  // EP-04.7 / ADR-0004. No endpoint means no export: spans are still created and `traceparent`
  // still propagates, so a site without a collector pays only the cost of an id.
  otlpEndpoint: { env: 'ATLAS_OTLP_ENDPOINT', type: 'string', default: '' },
  traceSampleRatio: { env: 'ATLAS_TRACE_SAMPLE_RATIO', type: 'number', default: 1 },
});

const log = createLogger('newsroom');

const tracer = createTracer({
  service: 'newsroom',
  ...(config.otlpEndpoint !== '' ? { endpoint: config.otlpEndpoint } : {}),
  sampleRatio: config.traceSampleRatio,
});

const metrics = new MetricRegistry();
const events = metrics.counter({
  name: 'atlas_newsroom_events_total',
  help: "Other services' events taken in, by type and outcome.",
  labelNames: ['type', 'outcome'],
});
/** `atlas.<channel>.asset.approved` → `asset.approved`. */
const typeOf = (subject: string): string => subject.split('.').slice(2).join('.');

const pool = openPool({ connectionString: config.databaseUrl, schema: config.pgSchema });

/**
 * Wait for the database, within a budget.
 *
 * On a fresh install every service starts at once and Postgres is not up yet. Exiting immediately
 * hands the problem to Kubernetes' restart backoff, which grows to five minutes — measured on a
 * first deploy, that was 7 restarts and 16 minutes to reach ready, long after the database was
 * serving. Retrying here recovers in seconds.
 *
 * The budget matters as much as the retry: a wrong password or a missing database is a permanent
 * failure, and a service that retries one of those forever never tells anyone it is misconfigured.
 * After the budget we exit and let the pod report CrashLoopBackOff, which is the signal an
 * operator actually looks for.
 */
async function migrateWithRetry(budgetMs = 120_000, intervalMs = 2_000): Promise<void> {
  const deadline = Date.now() + budgetMs;
  for (let attempt = 1; ; attempt++) {
    try {
      const { applied } = await migrate(pool, pgMigrations);
      if (applied.length > 0) log.info('migrations applied', { applied });
      return;
    } catch (err) {
      if (Date.now() >= deadline) throw err;
      log.warn('database unavailable, retrying', {
        attempt,
        error: (err as Error).message,
        msRemaining: deadline - Date.now(),
      });
      await new Promise((resolve) => setTimeout(resolve, intervalMs));
    }
  }
}

await migrateWithRetry();

const health = new HealthRegistry()
  .register(
    'iam',
    async () => (await fetch(new URL('/healthz', config.iamOrigin)).catch(() => null))?.ok === true,
    // Critical: without IAM no caller's permissions can be resolved. Reporting ready would only
    // route requests into refusals.
    { critical: true },
  )
  .register('postgres', async () => (await pool.query('SELECT 1').catch(() => null)) !== null, {
    critical: true,
  });

const policies = new PolicyClient({ origin: config.iamOrigin, ttlMs: config.policyTtlMs });
let broker: NatsBroker | undefined;
const service = new NewsroomService({
  store: pgNewsroomStore(pool),
  // Who is in a script: while the broker is away nobody is told, and each of them still asks.
  publishLive: async (msg) => await broker?.publishLive(msg),
  policyFor: (userId) => policies.policyFor(userId),
  // The trace context is captured where the event is CREATED, inside the request (EP-13.3): the
  // relay publishes later on a timer with no ambient context at all.
  traceHeaders: () => {
    const traceparent = currentTraceparent();
    return traceparent ? { traceparent } : undefined;
  },
});

const app = await buildNewsroomApp({
  service,
  policyFor: (userId) => policies.policyFor(userId),
  health,
  metrics,
  tracer,
  onAccessLog: (record) => log.info('access', { ...record }),
  onError: (err, ctx) =>
    log.error('unhandled error', {
      ...ctx,
      error: (err as Error).message,
      stack: (err as Error).stack,
    }),
});

// --- the broker -------------------------------------------------------------------------------------
//
// NOT a readiness check. With NATS down this service still serves requests; what it commits
// accumulates in the outbox to be relayed when the broker returns — that is what the outbox is for.
// Failing readiness here would take the service out of service to protect a broadcast, which
// inverts the priority.

let retryTimer: NodeJS.Timeout | undefined;
const outbox = new PgOutboxStore(pool);

async function startBroker(): Promise<void> {
  try {
    broker = await NatsBroker.connect({ servers: config.natsUrl, service: 'newsroom' });
  } catch (err) {
    // Retry rather than exit. A broker that is slow to start would otherwise crash-loop this
    // service, and it does not need the broker to serve requests.
    log.warn('broker unavailable, retrying', { error: (err as Error).message });
    retryTimer = setTimeout(() => void startBroker(), 5_000);
    return;
  }

  const counted = {
    broker,
    onHandled: (subject: string, outcome: string) => events.inc({ outcome, type: typeOf(subject) }),
    onError: (err: unknown, msg: Message) => {
      events.inc({ outcome: 'failed', type: typeOf(msg.subject) });
      log.warn('a message could not be taken in', {
        subject: msg.subject,
        messageId: msg.id,
        error: (err as Error).message,
      });
    },
  };
  // EP-38.4: MAM's word on the media in scripts. A new installation reads it from the beginning.
  startConsumer({
    ...counted,
    pattern: MEDIA_EVENTS_PATTERN,
    handle: (msg) => service.clips.apply(msg),
  });
  // EP-38.5: what the inbound feeds bring for a wire.
  startConsumer({
    ...counted,
    pattern: FEED_ITEMS_PATTERN,
    handle: (msg) => service.wires.take(msg),
  });
  // EP-38.6: what Scheduling says to a hand-off, and what is done to a bulletin there afterwards.
  for (const pattern of ANSWER_PATTERNS) {
    startConsumer({ ...counted, pattern, handle: (msg) => service.handoffs.answered(msg) });
  }
  startConsumer({
    ...counted,
    pattern: SCHEDULES_PATTERN,
    handle: (msg) => service.handoffs.scheduleChanged(msg),
  });
  log.info('consumers started');

  const relay = new OutboxRelay(outbox, broker);
  log.info('outbox relay started', { intervalMs: config.relayIntervalMs });
  const tick = async (): Promise<void> => {
    try {
      const n = await relay.drain();
      if (n > 0) log.info('relayed events', { count: n });
    } catch (err) {
      // Left unsent on purpose: the next tick retries. Marking them sent to clear the error would
      // silently drop the event, which is the one outcome the outbox exists to prevent.
      log.error('relay tick failed', { error: (err as Error).message });
    }
    retryTimer = setTimeout(() => void tick(), config.relayIntervalMs);
  };
  void tick();
}

void startBroker();

// --- the clock (EP-38.6) -----------------------------------------------------------------------------
//
// Not the broker's business: with NATS down a bulletin still begins and ends. Every replica runs it, and
// each rundown is moved by whichever is first.

let clockTimer: NodeJS.Timeout | undefined;
let draining = false;
async function clock(): Promise<void> {
  try {
    const moved = await service.handoffs.advance();
    if (moved.onair + moved.done > 0) log.info('bulletins moved by the clock', { ...moved });
  } catch (err) {
    log.error('a bulletin could not be moved by the clock', { error: (err as Error).message });
  }
  if (!draining) clockTimer = setTimeout(() => void clock(), config.clockIntervalMs);
}
void clock();

await app.listen({ port: config.port, host: config.host });
log.info('newsroom listening', { port: config.port, host: config.host });

// Kubernetes stops routing and sends SIGTERM at the same moment, so a request already in flight
// can still arrive; draining the app (Nest on Fastify) is what stops every rollout dropping requests. The manifest's
// terminationGracePeriodSeconds gives this 30s.
for (const signal of ['SIGTERM', 'SIGINT'] as const) {
  process.on(signal, () => {
    log.info(`${signal} received, draining`);
    draining = true;
    if (clockTimer) clearTimeout(clockTimer);
    if (retryTimer) clearTimeout(retryTimer);
    void app
      .close()
      // After the app closes, so spans for in-flight requests make the final batch.
      .then(() => tracer.shutdown())
      .then(() => broker?.close())
      .then(() => pool.end())
      .then(() => process.exit(0))
      .catch(() => process.exit(1));
  });
}

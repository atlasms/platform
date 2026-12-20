// The Integration service's container entrypoint.
//
// Run with plain `node`, no bundler and no tsx: Node 24 strips types natively, so the image ships
// the same source the tests run against — which is why nothing in this service's import graph may
// use syntax that EMITS (a constructor parameter property, an enum): AGENTS.md §6, and eslint.
//
// This file is the only one that reads the environment or touches real infrastructure. Everything
// it wires is injected into `buildIntegrationApp`, so the tests never see any of it.

import { migrate, openPool, PgOutboxStore } from '@atlas/data-pg';
import { OutboxRelay } from '@atlas/messaging';
import { NatsBroker } from '@atlas/messaging-nats';
import { hostname } from 'node:os';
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
  buildIntegrationApp,
  IntegrationService,
  mamAssetSource,
  pgIntegrationStore,
  pgMigrations,
  startDeliveryConsumer,
  startEpgConsumer,
  startWebConsumer,
} from './index.ts';

const config = loadConfig({
  port: { env: 'PORT', type: 'number', default: 3000 },
  host: { env: 'HOST', type: 'string', default: '0.0.0.0' },
  iamOrigin: { env: 'ATLAS_IAM_ORIGIN', type: 'string', default: 'http://iam:3000' },
  // How long a caller's compiled policy is cached; a grant change reaches here within it.
  policyTtlMs: { env: 'ATLAS_POLICY_TTL_MS', type: 'number', default: 30_000 },
  databaseUrl: {
    env: 'ATLAS_PG_URL',
    type: 'string',
    default: 'postgres://atlas:atlas@postgres:5432/atlas',
  },
  // The service's OWN Postgres schema (EP-07.6): the database is shared infrastructure, the
  // tables are not. Named after the service; every connection's search_path is pinned to it.
  pgSchema: { env: 'ATLAS_PG_SCHEMA', type: 'string', default: 'integration' },
  natsUrl: { env: 'ATLAS_NATS_URL', type: 'string', default: 'nats://nats:4222' },
  relayIntervalMs: { env: 'ATLAS_RELAY_INTERVAL_MS', type: 'number', default: 250 },
  // EP-32.4: how often the scheduler looks for feeds due, and the worker for runs due when idle.
  scheduleIntervalMs: { env: 'ATLAS_FEED_SCHEDULE_INTERVAL_MS', type: 'number', default: 30_000 },
  workIntervalMs: { env: 'ATLAS_FEED_WORK_INTERVAL_MS', type: 'number', default: 5_000 },
  // EP-04.7 / ADR-0004. No endpoint means no export: spans are still created and `traceparent`
  // still propagates, so a site without a collector pays only the cost of an id.
  otlpEndpoint: { env: 'ATLAS_OTLP_ENDPOINT', type: 'string', default: '' },
  traceSampleRatio: { env: 'ATLAS_TRACE_SAMPLE_RATIO', type: 'number', default: 1 },
  // EP-37.5 part 2 / ADR-0013: Integration as the service principal svc-integration, for custom
  // asset feeds. Both from the optional `integration-client-secret` Secret; either empty, asset
  // feeds answer 409 (not configured) and everything else works.
  clientId: { env: 'ATLAS_INTEGRATION_CLIENT_ID', type: 'string', default: '' },
  clientSecret: { env: 'ATLAS_INTEGRATION_CLIENT_SECRET', type: 'string', default: '' },
  gatewayOrigin: {
    env: 'ATLAS_GATEWAY_ORIGIN',
    type: 'string',
    default: 'http://api-gateway:8080',
  },
});

const log = createLogger('integration');

const tracer = createTracer({
  service: 'integration',
  ...(config.otlpEndpoint !== '' ? { endpoint: config.otlpEndpoint } : {}),
  sampleRatio: config.traceSampleRatio,
});

const metrics = new MetricRegistry();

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
      // The outbox, the Tier-3 settings table (EP-33.2), the inbound feeds, their runs and items
      // (EP-32.1–32.5) and the delivery log's seen-marks (EP-32.6).
      // Every table carries channel_id (AGENTS.md §5.3); the outbox table is the exception.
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

// A closed label set: how runs end, never which feed (that is the run's own record).
const runsFinished = metrics.counter({
  name: 'atlas_integration_feed_runs_total',
  help: 'Inbound feed runs that ended, by trigger and outcome (EP-32.4).',
  labelNames: ['trigger', 'outcome'],
});

const store = pgIntegrationStore(pool);
const service = new IntegrationService({
  store,
  assets: mamAssetSource({
    ...(config.clientId !== '' ? { clientId: config.clientId } : {}),
    ...(config.clientSecret !== '' ? { clientSecret: config.clientSecret } : {}),
    gatewayOrigin: config.gatewayOrigin,
  }),
  onRunFinished: (run) => {
    runsFinished.inc({ trigger: run.trigger, outcome: run.state });
    const fields = {
      runId: run.id,
      feedId: run.feedId,
      channelId: run.channelId,
      attempt: run.attempt,
      ...(run.itemCount !== undefined ? { itemCount: run.itemCount } : {}),
      ...(run.itemsWithProblems !== undefined ? { itemsWithProblems: run.itemsWithProblems } : {}),
    };
    if (run.state === 'failed') log.warn('feed run failed', { ...fields, error: run.error });
    else log.info('feed run finished', fields);
  },
  // The trace context is captured where the event is CREATED, inside the request (EP-13.3): the
  // relay publishes later on a timer with no ambient context at all.
  traceHeaders: () => {
    const traceparent = currentTraceparent();
    return traceparent ? { traceparent } : undefined;
  },
});
const policies = new PolicyClient({ origin: config.iamOrigin, ttlMs: config.policyTtlMs });

const app = await buildIntegrationApp({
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

let broker: NatsBroker | undefined;
let retryTimer: NodeJS.Timeout | undefined;
const outbox = new PgOutboxStore(pool);

async function startBroker(): Promise<void> {
  try {
    broker = await NatsBroker.connect({ servers: config.natsUrl, service: 'integration' });
  } catch (err) {
    // Retry rather than exit. A broker that is slow to start would otherwise crash-loop this
    // service, and it does not need the broker to serve requests.
    log.warn('broker unavailable, retrying', { error: (err as Error).message });
    retryTimer = setTimeout(() => void startBroker(), 5_000);
    return;
  }

  // EP-32.6: MAM's answers to the items feeds announced, into the delivery log (§13.5). Every
  // replica attaches to the same durables, so each answer is recorded once.
  startDeliveryConsumer({
    broker,
    service,
    onOutcome: (subject, outcome) => {
      // `skipped` is every asset that is not a feed's — far too common to log.
      if (outcome !== 'skipped') log.info('feed item delivery recorded', { subject, outcome });
    },
    onError: (err, msg) =>
      log.warn('delivery consumer refused a message', {
        subject: msg.subject,
        messageId: msg.id,
        error: (err as Error).message,
      }),
  });

  // EP-37.8: the EPG's read models — every schedule's programmes and every category's EPG fields,
  // from their events (§13.9). Shared durables, as above: each change is applied once.
  startEpgConsumer({
    broker,
    store,
    onOutcome: (subject, outcome) => {
      // `ignored` is every other vocabulary's change; `stale` a redelivery.
      if (outcome === 'applied') log.info('epg read model updated', { subject });
    },
    onError: (err, msg) =>
      log.warn('epg consumer refused a message', {
        subject: msg.subject,
        messageId: msg.id,
        error: (err as Error).message,
      }),
  });

  // EP-37.10: approvals and schedules sent to air, into web publications (§13.19). Shared durables.
  startWebConsumer({
    broker,
    service,
    onQueued: (subject, queued) => {
      if (queued > 0) log.info('web publications queued', { subject, queued });
    },
    onError: (err, msg) =>
      log.warn('web consumer refused a message', {
        subject: msg.subject,
        messageId: msg.id,
        error: (err as Error).message,
      }),
  });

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

// --- feed runs (EP-32.4; integration-feeds.md §13.3) -----------------------------------------------
//
// Every replica schedules and works: the partial unique index stops two queueing one feed, and the
// lease stops two fetching one run. The holder is the pod's name, so a run's record says where it ran.
const holder = process.env['HOSTNAME'] ?? hostname();
let scheduleTimer: NodeJS.Timeout | undefined;
let workTimer: NodeJS.Timeout | undefined;
let draining = false;

const schedule = async (): Promise<void> => {
  try {
    const queued = await service.scheduleDue();
    if (queued > 0) log.info('feed runs queued', { queued });
  } catch (err) {
    log.error('feed scheduling failed', { error: (err as Error).message });
  }
  // Push delivery (EP-37.6; §13.18): feeds whose document changed, each claimed under a lease.
  try {
    const pushed = await service.pushDue();
    if (pushed > 0) log.info('feeds pushed', { pushed });
  } catch (err) {
    log.error('push delivery failed', { error: (err as Error).message });
  }
  // The web connector (EP-37.10; §13.19): publications due to publish or withdraw, under a lease.
  try {
    const published = await service.webDue();
    if (published > 0) log.info('web records sent', { published });
  } catch (err) {
    log.error('web publishing failed', { error: (err as Error).message });
  }
  // Delivery receipts past `feeds.receiptRetention` (EP-37.7; §13.15): at most hourly per replica.
  try {
    const pruned = await service.pruneReceipts();
    if (pruned) log.info('delivery receipts pruned', { pruned });
  } catch (err) {
    log.error('pruning delivery receipts failed', { error: (err as Error).message });
  }
  if (!draining) scheduleTimer = setTimeout(() => void schedule(), config.scheduleIntervalMs);
};

// Work until nothing is due, then wait: a backlog drains at once, an idle service polls gently.
const work = async (): Promise<void> => {
  try {
    while (!draining && (await service.workOnce(holder)) !== 'idle');
  } catch (err) {
    log.error('feed run failed to complete', { error: (err as Error).message });
  }
  if (!draining) workTimer = setTimeout(() => void work(), config.workIntervalMs);
};

void schedule();
void work();

await app.listen({ port: config.port, host: config.host });
log.info('integration listening', { port: config.port, host: config.host });

// Kubernetes stops routing and sends SIGTERM at the same moment, so a request already in flight
// can still arrive; draining Fastify is what stops every rollout dropping requests. The manifest's
// terminationGracePeriodSeconds gives this 30s.
for (const signal of ['SIGTERM', 'SIGINT'] as const) {
  process.on(signal, () => {
    log.info(`${signal} received, draining`);
    if (retryTimer) clearTimeout(retryTimer);
    // A run in flight is not awaited: its lease lapses and another replica takes it over (§13.3).
    draining = true;
    if (scheduleTimer) clearTimeout(scheduleTimer);
    if (workTimer) clearTimeout(workTimer);
    void app
      .close()
      // After Fastify closes, so spans for in-flight requests make the final batch.
      .then(() => tracer.shutdown())
      .then(() => broker?.close())
      .then(() => pool.end())
      .then(() => process.exit(0))
      .catch(() => process.exit(1));
  });
}

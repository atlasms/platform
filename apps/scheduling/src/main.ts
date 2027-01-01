// The Scheduling service's container entrypoint.
//
// A NestJS service (ADR-0014): the image runs this file compiled by SWC (`dist/main.js`, source
// maps on), while the workspace libraries it imports load as source under Node's strip-only
// TypeScript — so a library may not use syntax that emits, but this service's own code may.
//
// This file is the only one that reads the environment or touches real infrastructure. Everything
// it wires is injected into `buildSchedulingApp`, so the tests never see any of it.

import { migrate, openPool, PgOutboxStore } from '@atlas/data-pg';
import { OutboxRelay } from '@atlas/messaging';
import { NatsBroker } from '@atlas/messaging-nats';
import { PolicyClient } from '@atlas/policy/client';
import {
  createLogger,
  createTracer,
  currentTraceparent,
  HealthRegistry,
  internalKeys,
  loadConfig,
  MetricRegistry,
} from '@atlas/service-kit';
import {
  buildSchedulingApp,
  hsmAvailability,
  hsmDestinations,
  hsmPlayout,
  pgMigrations,
  pgScheduleStore,
  SchedulingService,
  startApprovalConsumer,
  startPlayoutConsumer,
  startRundownConsumer,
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
  // tables are not — four services in `public` were four relays draining one `outbox`.
  pgSchema: { env: 'ATLAS_PG_SCHEMA', type: 'string', default: 'scheduling' },
  natsUrl: { env: 'ATLAS_NATS_URL', type: 'string', default: 'nats://nats:4222' },
  // 250 ms, not 1 s (EP-21.4): an idle relay holds a committed event for up to one interval, and
  // NFR-PERF-3 gives a change one second to reach Studio. At 1 s the perf sanity measured p95 at
  // 684 ms, most of it this wait; at 250 ms it is a quarter. The idle drain is one indexed query.
  relayIntervalMs: { env: 'ATLAS_RELAY_INTERVAL_MS', type: 'number', default: 250 },
  policyTtlMs: { env: 'ATLAS_POLICY_TTL_MS', type: 'number', default: 30_000 },
  // HSM, asked where each rendition is at validation time (EP-31, availability.ts), signed with
  // the first of HSM's READ keys (hsm-read-keys). No key: availability is reported `unchecked`.
  hsmOrigin: { env: 'ATLAS_HSM_ORIGIN', type: 'string', default: 'http://hsm:3000' },
  hsmReadKeys: { env: 'ATLAS_HSM_READ_KEYS', type: 'string', default: '' },
  // EP-31.7 ◆: a playlist and its files, handed to HSM, signed with the first of HSM's EXPORT keys
  // (hsm-export-keys). No key: nothing can be sent to air, and send-to-air is a 503 that says so.
  hsmExportKeys: { env: 'ATLAS_HSM_EXPORT_KEYS', type: 'string', default: '' },
  handOverIntervalMs: { env: 'ATLAS_HAND_OVER_INTERVAL_MS', type: 'number', default: 10_000 },
  // EP-04.7 / ADR-0004. No endpoint means no export: spans are still created and `traceparent`
  // still propagates, so a site without a collector pays only the cost of an id.
  otlpEndpoint: { env: 'ATLAS_OTLP_ENDPOINT', type: 'string', default: '' },
  traceSampleRatio: { env: 'ATLAS_TRACE_SAMPLE_RATIO', type: 'number', default: 1 },
});

const log = createLogger('scheduling');

const tracer = createTracer({
  service: 'scheduling',
  ...(config.otlpEndpoint !== '' ? { endpoint: config.otlpEndpoint } : {}),
  sampleRatio: config.traceSampleRatio,
});

const metrics = new MetricRegistry();
const approvalEvents = metrics.counter({
  name: 'atlas_scheduling_approval_events_total',
  help: 'MAM asset events taken by the approval consumer, by type and outcome.',
  labelNames: ['type', 'outcome'],
});
const playoutEvents = metrics.counter({
  name: 'atlas_scheduling_playout_events_total',
  help: "HSM's export results taken by the send-to-air consumer, by type and outcome.",
  labelNames: ['type', 'outcome'],
});
const rundownEvents = metrics.counter({
  name: 'atlas_scheduling_rundown_events_total',
  help: "The newsroom's bulletins taken by the rundown consumer, by outcome.",
  labelNames: ['outcome'],
});
const handOvers = metrics.counter({
  name: 'atlas_scheduling_hand_overs_total',
  help: 'Sendings handed to HSM after the request that made them, by outcome. Waiting: HSM away.',
  labelNames: ['outcome'],
});
/** `atlas.<channel>.asset.approved` → `asset.approved` — a closed set, never the channel. */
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
      // The outbox, the schedules and the reel rows with their §3.6 indexes. Every row is
      // channel-scoped; the outbox table is the exception.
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

const store = pgScheduleStore(pool);
const [hsmKey] = internalKeys(config.hsmReadKeys);
if (hsmKey === undefined) {
  log.warn('no HSM read key (ATLAS_HSM_READ_KEYS): validation reports availability as unchecked');
}
const [hsmExportKey] = internalKeys(config.hsmExportKeys);
if (hsmKey === undefined || hsmExportKey === undefined) {
  log.warn('no HSM export key (ATLAS_HSM_EXPORT_KEYS) or no read key: nothing can be sent to air');
}
const service = new SchedulingService({
  store,
  ...(hsmKey !== undefined && hsmExportKey !== undefined
    ? {
        playout: hsmPlayout({
          origin: config.hsmOrigin,
          readKey: hsmKey,
          exportKey: hsmExportKey,
        }),
      }
    : {}),
  // Asked again (service.handOverDue); an operator sees the reason here before the alert.
  onPlayoutError: (err, ctx) =>
    log.error('HSM could not be asked for the playout', { ...ctx, error: (err as Error).message }),
  ...(hsmKey !== undefined
    ? {
        availability: hsmAvailability({ origin: config.hsmOrigin, key: hsmKey }),
        // EP-31.10: export profiles are checked against HSM's allow-list with the same read key.
        destinations: hsmDestinations({ origin: config.hsmOrigin, key: hsmKey }),
      }
    : {}),
  // Logged where it happens: a 503 reaches the caller, and the cause is the operator's.
  onDestinationsError: (err) =>
    log.error('HSM export destinations unavailable', { error: (err as Error).message }),
  // HSM away is not a verdict — the report says unchecked; the cause is the operator's.
  onAvailabilityError: (err, ctx) =>
    log.warn('HSM availability unavailable', { ...ctx, error: (err as Error).message }),
  // The trace context is captured where the event is CREATED, inside the request (EP-13.3): the
  // relay publishes later on a timer with no ambient context at all.
  traceHeaders: () => {
    const traceparent = currentTraceparent();
    return traceparent ? { traceparent } : undefined;
  },
});
const policies = new PolicyClient({ origin: config.iamOrigin, ttlMs: config.policyTtlMs });

const app = await buildSchedulingApp({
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
    broker = await NatsBroker.connect({ servers: config.natsUrl, service: 'scheduling' });
  } catch (err) {
    // Retry rather than exit. A broker that is slow to start would otherwise crash-loop this
    // service, and it does not need the broker to serve requests.
    log.warn('broker unavailable, retrying', { error: (err as Error).message });
    retryTimer = setTimeout(() => void startBroker(), 5_000);
    return;
  }

  // EP-31: MAM's word on each approval, kept for validation. One durable over every asset event,
  // so the stream's order is the order they are applied in.
  startApprovalConsumer({
    broker,
    service,
    onApplied: (subject) => approvalEvents.inc({ outcome: 'applied', type: typeOf(subject) }),
    onSkipped: (subject, outcome) => approvalEvents.inc({ outcome, type: typeOf(subject) }),
    onError: (err, msg) => {
      approvalEvents.inc({ outcome: 'refused', type: typeOf(msg.subject) });
      log.warn('approval consumer refused a message', {
        subject: msg.subject,
        messageId: msg.id,
        error: (err as Error).message,
      });
    },
  });
  log.info('approval consumer started');

  // EP-31.7: HSM's word on each playlist it was handed.
  startPlayoutConsumer({
    broker,
    service,
    onHandled: (subject, outcome) => {
      playoutEvents.inc({ outcome, type: typeOf(subject) });
      log.info('playout export result', { subject, outcome });
    },
    onError: (err, msg) => {
      playoutEvents.inc({ outcome: 'refused', type: typeOf(msg.subject) });
      log.warn('send-to-air consumer refused a message', {
        subject: msg.subject,
        messageId: msg.id,
        error: (err as Error).message,
      });
    },
  });

  // EP-38.6: the newsroom's bulletins, into the schedule of their day.
  startRundownConsumer({
    broker,
    service,
    onHandled: (subject, outcome) => {
      rundownEvents.inc({ outcome });
      log.info('rundown handed over', { subject, outcome });
    },
    onError: (err, msg) => {
      rundownEvents.inc({ outcome: 'error' });
      log.warn('rundown consumer refused a message', {
        subject: msg.subject,
        messageId: msg.id,
        error: (err as Error).message,
      });
    },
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

// --- sendings HSM has not taken (EP-31.7) ---------------------------------------------------------------
//
// Not the broker's business: with NATS down a playlist is still handed over. Every replica runs it;
// HSM takes the same export twice as once.

let handOverTimer: NodeJS.Timeout | undefined;
let draining = false;
async function handOverPass(): Promise<void> {
  try {
    const done = await service.handOverDue();
    for (const [outcome, n] of Object.entries(done)) if (n > 0) handOvers.inc({ outcome }, n);
    if (done.accepted + done.failed > 0) log.info('sendings handed over', { ...done });
  } catch (err) {
    log.error('handing over failed', { error: (err as Error).message });
  }
  if (!draining) {
    handOverTimer = setTimeout(() => void handOverPass(), config.handOverIntervalMs);
  }
}
void handOverPass();

await app.listen({ port: config.port, host: config.host });
log.info('scheduling listening', { port: config.port, host: config.host });

// Kubernetes stops routing and sends SIGTERM at the same moment, so a request already in flight
// can still arrive; draining Fastify is what stops every rollout dropping requests. The manifest's
// terminationGracePeriodSeconds gives this 30s.
for (const signal of ['SIGTERM', 'SIGINT'] as const) {
  process.on(signal, () => {
    log.info(`${signal} received, draining`);
    draining = true;
    if (handOverTimer) clearTimeout(handOverTimer);
    if (retryTimer) clearTimeout(retryTimer);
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

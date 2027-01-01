// IAM's container entrypoint (EP-01.4).
//
// A NestJS service (ADR-0014): the image runs this file compiled by SWC (`dist/main.js`, source
// maps on), while the workspace libraries it imports load as source under Node's strip-only
// TypeScript — so a library may not use syntax that emits, but this service's own code may.

import { migrate, openPool, PgOutboxStore } from '@atlas/data-pg';
import { OutboxRelay } from '@atlas/messaging';
import { NatsBroker } from '@atlas/messaging-nats';
import {
  createTracer,
  createLogger,
  currentTraceparent,
  HealthRegistry,
  internalKeys,
  loadConfig,
} from '@atlas/service-kit';
import {
  buildIamApp,
  DEFAULT_LOCKOUT,
  IamAdmin,
  StudioSettings,
  IamService,
  KeyRing,
  pgIamStore,
  pgMigrations,
  seedStarterRoles,
} from './index.ts';

const config = loadConfig({
  port: { env: 'PORT', type: 'number', default: 3000 },
  host: { env: 'HOST', type: 'string', default: '0.0.0.0' },
  issuer: { env: 'ATLAS_ISSUER', type: 'string', default: 'atlas-iam' },
  audience: { env: 'ATLAS_AUDIENCE', type: 'string', default: 'atlas' },
  // The keys READERS sign with (iam-read-keys; ADR-0008, EP-25.3): Notifications asking who a user
  // is as an addressee. They open the principals route and nothing else. Comma-separated.
  readKeys: { env: 'ATLAS_IAM_READ_KEYS', type: 'string', default: '' },
  accessTokenTtl: { env: 'ATLAS_ACCESS_TOKEN_TTL', type: 'string', default: '15m' },
  // EP-10.4: identity persists. Before this IAM was in-memory Maps, and every user, grant and
  // session vanished with the pod.
  databaseUrl: {
    env: 'ATLAS_PG_URL',
    type: 'string',
    default: 'postgres://atlas:atlas@postgres:5432/atlas',
  },
  // The service's OWN Postgres schema (EP-07.6): the database is shared infrastructure, the
  // tables are not — four services in `public` were four relays draining one `outbox`.
  pgSchema: { env: 'ATLAS_PG_SCHEMA', type: 'string', default: 'iam' },
  // EP-10.6: the outbox relay. `permissions.changed` and the rest ride out of the same rows the
  // grant was written in.
  natsUrl: { env: 'ATLAS_NATS_URL', type: 'string', default: 'nats://nats:4222' },
  // 250 ms, not 1 s (EP-21.4): an idle relay holds a committed event for up to one interval, and
  // NFR-PERF-3 gives a change one second to reach Studio. At 1 s the perf sanity measured p95 at
  // 684 ms, most of it this wait; at 250 ms it is a quarter. The idle drain is one indexed query.
  relayIntervalMs: { env: 'ATLAS_RELAY_INTERVAL_MS', type: 'number', default: 250 },
  // iam.md §11 calls these out as configuration, and a site with an unusual threat model will want
  // them. The defaults come from DEFAULT_LOCKOUT rather than being restated, so there is one place
  // that decides what "ten in fifteen minutes" means.
  lockoutThreshold: {
    env: 'ATLAS_LOCKOUT_THRESHOLD',
    type: 'number',
    default: DEFAULT_LOCKOUT.threshold,
  },
  lockoutWindowMs: {
    env: 'ATLAS_LOCKOUT_WINDOW_MS',
    type: 'number',
    default: DEFAULT_LOCKOUT.windowMs,
  },
  lockoutDurationMs: {
    env: 'ATLAS_LOCKOUT_DURATION_MS',
    type: 'number',
    default: DEFAULT_LOCKOUT.durationMs,
  },
  // EP-04.7 / ADR-0004. No endpoint means no export: spans are still created and `traceparent`
  // still propagates, so a site without a collector pays only the cost of an id and its traces are
  // already joined up the day one appears.
  otlpEndpoint: { env: 'ATLAS_OTLP_ENDPOINT', type: 'string', default: '' },
  traceSampleRatio: { env: 'ATLAS_TRACE_SAMPLE_RATIO', type: 'number', default: 1 },
});

const log = createLogger('iam');

const tracer = createTracer({
  service: 'iam',
  ...(config.otlpEndpoint !== '' ? { endpoint: config.otlpEndpoint } : {}),
  sampleRatio: config.traceSampleRatio,
});

// Generated per process for now. Production must load the ring from a secret so every replica
// signs with the SAME key — until that lands, a multi-replica IAM would reject its own tokens,
// which is why the dev manifest pins replicas to 1.
const keyRing = await KeyRing.create();

const pool = openPool({ connectionString: config.databaseUrl, schema: config.pgSchema });

/**
 * Wait for the database, within a budget — the same shape as every other service here. On a fresh
 * install Postgres is not up when IAM starts; retrying recovers in seconds where a crash hands the
 * problem to Kubernetes' backoff. The budget is what turns a wrong password into CrashLoopBackOff,
 * which is the signal an operator actually looks for.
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

const health = new HealthRegistry().register(
  'postgres',
  async () => (await pool.query('SELECT 1').catch(() => null)) !== null,
  // Critical: nothing IAM does — not a login, not a policy — works without its store.
  { critical: true },
);
const service = new IamService({
  keyRing,
  store: pgIamStore(pool),
  issuer: config.issuer,
  audience: config.audience,
  accessTokenTtl: config.accessTokenTtl,
  lockout: {
    threshold: config.lockoutThreshold,
    windowMs: config.lockoutWindowMs,
    durationMs: config.lockoutDurationMs,
  },
});

// Optional bootstrap account, and deliberately opt-in: it only happens when BOTH variables are
// set, so a production deployment that forgets to unset something cannot silently acquire a
// known-username account.
// The shipped role catalogue (EP-10.7, authorization-model.md §9). Inert until something is
// assigned to a subject — registering them only makes them available to assign.
log.info('starter roles registered', { added: await seedStarterRoles(service.store) });

/**
 * One bootstrap account in one channel. Two may be seeded: the dev account, and since EP-30.2 a
 * RIVAL in a second channel (`ATLAS_SEED_RIVAL_*`) with the same grant in its own channel, so the
 * isolation suite can prove that a full grant in one tenant reaches nothing in another.
 */
async function seedAccount(
  seedUser: string,
  seedPassword: string,
  channelId: string,
  grantId: string,
) {
  // The store persists now, so the seed is idempotent: an existing account is kept as it is —
  // its password included, because a restart must not silently reset a credential someone changed.
  const user =
    (await service.store.userByUsername(seedUser)) ??
    (await service.createUser({ username: seedUser, password: seedPassword, channelId }));

  // A grant, or the account can log in and do nothing. CHANNEL-SCOPED rather than an unscoped
  // assignment of the starter roles: the starter roles ship unscoped for an operator to narrow,
  // and a bootstrap account that could write in every channel is not a useful default even in
  // dev — it would also make cross-tenant refusal untestable in a deployed environment. Written
  // by a fixed id, so a restart replaces rather than duplicates it.
  await service.store.transaction((tx) =>
    tx.putAssignment({
      id: grantId,
      userId: user.id,
      rule: {
        id: grantId,
        description:
          'dev bootstrap: full asset lifecycle within the seeded channel, and its history',
        // `logs:read` so the smoke suite can read the audit history of what it wrote (EP-19.1) —
        // the one check that proves gateway → MAM → outbox → broker → sink → Postgres end to end.
        permissions: [
          'asset:read',
          'asset:write',
          'asset:approve',
          'taxonomy:read',
          // #260: the category tree, so the suites can file assets under a real category and the
          // smoke suite can build, move and read back a tree.
          'taxonomy:admin',
          // The field schemas (decided 2026-11-06): their own permission, no longer taxonomy:admin.
          'metadata:admin',
          // EP-28.5: the people register, so the smoke suite can cast a person.
          'people:read',
          'people:admin',
          'logs:read',
          // EP-18: the program table, so the smoke suite can write a reel and read it back.
          'schedule:read',
          'schedule:write',
          // EP-10.4/10.6: the admin surface, so the smoke suite can grant and watch the grant's
          // events cross the spine. Channel-scoped like the rest.
          'user:admin',
          // EP-15.1: the chunked upload, so the smoke suite can push bytes through the gateway;
          // EP-15.3/15.6: the rules and the review, so it can hold one and release it.
          'ingest:read',
          'ingest:write',
          'ingest:approve',
          'ingest:admin',
          // EP-19.4: the audit log's retention policy, so the smoke suite can set and read it.
          'compliance:admin',
          // EP-16.6: the channel's transcode profile registry. Channel-scoped, so the smoke suite
          // can write a channel profile and is refused a platform-wide one.
          'config:admin',
          // EP-22.2: workflow definitions, so the smoke suite can author, publish and read one
          // back; `workflow:audit` reads its audit history (EP-22.11).
          'workflow:read',
          'workflow:admin',
          'workflow:audit',
          // EP-22.3: start and signal an instance on the cluster's Temporal.
          'workflow:act',
          // EP-25.2: hand out, cancel and audit tasks, so the smoke suite can drive them.
          'task:assign',
          'task:admin',
          'task:audit',
          // EP-25.4: send messages, so the smoke suite can.
          'message:send',
          // EP-25.5: operations' alerts reach the smoke user's inbox.
          'ops:read',
          // EP-41.1: the channel's reports, so the smoke suite can read one.
          'analytics:read',
          // EP-32.1: the inbound feed registry, so the smoke suite can define a feed, replace it
          // and read its audit history back.
          'feed:read',
          'feed:admin',
          // EP-31.10: the channel's export profiles, so the smoke suite can be refused a
          // destination HSM does not allow-list for the channel.
          'schedule:admin',
          // EP-38.1: the newsroom, so the smoke suite can make a rundown and its stories.
          'news:read',
          'news:write',
          'news:approve',
          // EP-38.6: hand a bulletin over to Scheduling.
          'news:send',
        ],
        scope: { channelIds: [channelId] },
      },
    }),
  );

  log.warn('seeded a bootstrap user from the environment — never do this in production', {
    username: seedUser,
    channelId,
  });
}

const seedUser = process.env['ATLAS_SEED_USERNAME'];
const seedPassword = process.env['ATLAS_SEED_PASSWORD'];
if (seedUser && seedPassword) {
  await seedAccount(
    seedUser,
    seedPassword,
    process.env['ATLAS_SEED_CHANNEL'] ?? 'ch12',
    'seed-grant',
  );
}
const rivalUser = process.env['ATLAS_SEED_RIVAL_USERNAME'];
const rivalPassword = process.env['ATLAS_SEED_RIVAL_PASSWORD'];
if (rivalUser && rivalPassword) {
  await seedAccount(
    rivalUser,
    rivalPassword,
    process.env['ATLAS_SEED_RIVAL_CHANNEL'] ?? 'ch99',
    'seed-grant-rival',
  );
}

// The trace context is captured where the event is CREATED, inside the request (EP-13.3): the
// relay publishes later on a timer with no ambient context at all.
const traceHeaders = (): Record<string, string> | undefined => {
  const traceparent = currentTraceparent();
  return traceparent ? { traceparent } : undefined;
};
const admin = new IamAdmin({ service, store: service.store, traceHeaders });
// EP-30.5: the `studio` settings area — the channel's brand, the person's theme.
const studioSettings = new StudioSettings({ service, store: service.store, traceHeaders });

const app = await buildIamApp({
  service,
  admin,
  studioSettings,
  keyRing,
  health,
  tracer,
  onAccessLog: (record) => log.info('access', { ...record }),
  readKeys: internalKeys(config.readKeys),
  onInternalRefused: (reason, ctx) => log.warn('internal request refused', { ...ctx, reason }),
});

// --- the broker: the outbox relay (EP-10.6) ----------------------------------------------------------
//
// NOT a readiness check. With NATS down this service still signs people in and answers policies;
// the events wait in the outbox and the relay resumes. Failing readiness here would take login
// out of service to protect a queue that loses nothing by waiting.

let broker: NatsBroker | undefined;
let retryTimer: NodeJS.Timeout | undefined;
const outbox = new PgOutboxStore(pool);

async function startBroker(): Promise<void> {
  try {
    broker = await NatsBroker.connect({ servers: config.natsUrl, service: 'iam' });
  } catch (err) {
    log.warn('broker unavailable, retrying', { error: (err as Error).message });
    retryTimer = setTimeout(() => void startBroker(), 5_000);
    return;
  }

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

await app.listen({ port: config.port, host: config.host });
log.info('iam listening', { port: config.port, host: config.host });

// Kubernetes sends SIGTERM and waits terminationGracePeriodSeconds before SIGKILL. Closing
// Fastify lets in-flight requests finish; ignoring the signal drops requests on every rollout.
for (const signal of ['SIGTERM', 'SIGINT'] as const) {
  process.on(signal, () => {
    log.info(`${signal} received, draining`);
    if (retryTimer) clearTimeout(retryTimer);
    // Flush AFTER Fastify closes, so spans for in-flight requests make the final batch.
    void app
      .close()
      .then(() => tracer.shutdown())
      .then(() => broker?.close())
      .then(() => pool.end())
      .then(() => process.exit(0));
  });
}

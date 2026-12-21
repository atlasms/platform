// MAM's container entrypoint.
//
// A NestJS service (ADR-0014): the image runs this file compiled by SWC (`dist/main.js`, source
// maps on), while the workspace libraries it imports load as source under Node's strip-only
// TypeScript — so a library may not use syntax that emits, but this service's own code may.

import { migrate, openPool } from '@atlas/data-pg';
import { OutboxRelay } from '@atlas/messaging';
import { NatsBroker } from '@atlas/messaging-nats';
import { PgOutboxStore } from '@atlas/data-pg';
import {
  createTracer,
  createLogger,
  DEFAULT_MEDIA_URL_SECONDS,
  HealthRegistry,
  internalKeys,
  loadConfig,
  MAX_MEDIA_URL_SECONDS,
  MetricRegistry,
} from '@atlas/service-kit';
import {
  buildMamApp,
  DEFAULT_CACHE_MAX_ENTRIES,
  DEFAULT_CACHE_TTL_MS,
  mamMigrations,
  MamService,
  MemoryAssetCache,
  pgAssetStore,
  startCacheInvalidation,
  startSettingsInvalidation,
  startFileMirror,
  startIngestConsumer,
  startFeedItemConsumer,
  startRenderOutcomeConsumer,
  startFacetProjector,
} from './index.ts';
import { PolicyClient } from '@atlas/policy/client';

const config = loadConfig({
  port: { env: 'PORT', type: 'number', default: 3000 },
  host: { env: 'HOST', type: 'string', default: '0.0.0.0' },
  databaseUrl: { env: 'ATLAS_PG_URL', type: 'string', required: true },
  // The service's OWN Postgres schema (EP-07.6): the database is shared infrastructure, the
  // tables are not — four services in `public` were four relays draining one `outbox`.
  pgSchema: { env: 'ATLAS_PG_SCHEMA', type: 'string', default: 'mam' },
  iamOrigin: { env: 'ATLAS_IAM_ORIGIN', type: 'string', default: 'http://iam:3000' },
  natsUrl: { env: 'ATLAS_NATS_URL', type: 'string', default: 'nats://nats:4222' },
  policyTtlMs: { env: 'ATLAS_POLICY_TTL_MS', type: 'number', default: 30_000 },
  // 250 ms, not 1 s (EP-21.4): an idle relay holds a committed event for up to one interval, and
  // NFR-PERF-3 gives a change one second to reach Studio. At 1 s the perf sanity measured p95 at
  // 684 ms, most of it this wait; at 250 ms it is a quarter. The idle drain is one indexed query.
  relayIntervalMs: { env: 'ATLAS_RELAY_INTERVAL_MS', type: 'number', default: 250 },
  // EP-17.7: the in-process read cache. Entries is the LRU bound; 0 turns the cache off. The TTL
  // is the bound on how stale another replica may be while the broker is away — see cache.ts.
  cacheMaxEntries: {
    env: 'ATLAS_MAM_CACHE_MAX_ENTRIES',
    type: 'number',
    default: DEFAULT_CACHE_MAX_ENTRIES,
  },
  cacheTtlMs: { env: 'ATLAS_MAM_CACHE_TTL_MS', type: 'number', default: DEFAULT_CACHE_TTL_MS },
  // EP-04.7 / ADR-0004. No endpoint means no export: spans are still created and `traceparent`
  // still propagates, so a site without a collector pays only the cost of an id and its traces are
  // already joined up the day one appears.
  otlpEndpoint: { env: 'ATLAS_OTLP_ENDPOINT', type: 'string', default: '' },
  traceSampleRatio: { env: 'ATLAS_TRACE_SAMPLE_RATIO', type: 'number', default: 1 },
  // EP-24.5: how often lapsed approvals are swept to `expired` (review plan WS-D1, default 60 s).
  expirySweepMs: { env: 'ATLAS_MAM_EXPIRY_SWEEP_MS', type: 'number', default: 60_000 },
  // ADR-0012: the keys media URLs are signed with (media-url-keys; the first one signs) and how long
  // a URL lives. No key: a media URL is a 503 and Studio plays nothing.
  mediaUrlKeys: { env: 'ATLAS_MEDIA_URL_KEYS', type: 'string', default: '' },
  // EP-34.2: the keys READERS sign with (mam-read-keys; ADR-0008) — RIM asking whether a person may
  // ingest into a category. They open /internal/v1/ingest-category alone. None: it refuses all.
  readKeys: { env: 'ATLAS_MAM_READ_KEYS', type: 'string', default: '' },
  mediaUrlTtlS: {
    env: 'ATLAS_MEDIA_URL_TTL_S',
    type: 'number',
    default: DEFAULT_MEDIA_URL_SECONDS,
  },
});
if (config.mediaUrlTtlS < 60 || config.mediaUrlTtlS > MAX_MEDIA_URL_SECONDS) {
  throw new Error(
    `ATLAS_MEDIA_URL_TTL_S must be between 60 and ${MAX_MEDIA_URL_SECONDS} seconds (ADR-0012)`,
  );
}
const [mediaUrlKey] = internalKeys(config.mediaUrlKeys);

const log = createLogger('mam');

const tracer = createTracer({
  service: 'mam',
  ...(config.otlpEndpoint !== '' ? { endpoint: config.otlpEndpoint } : {}),
  sampleRatio: config.traceSampleRatio,
});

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
 * failure, and a service that retries one of those forever is a service that never tells anyone it
 * is misconfigured. After the budget we exit and let the pod report CrashLoopBackOff, which is the
 * signal an operator actually looks for.
 */
async function migrateWithRetry(budgetMs = 120_000, intervalMs = 2_000): Promise<void> {
  const deadline = Date.now() + budgetMs;
  for (let attempt = 1; ; attempt++) {
    try {
      const { applied } = await migrate(pool, mamMigrations);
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

const store = pgAssetStore(pool);
const metrics = new MetricRegistry();
const cacheReads = metrics.counter({
  name: 'atlas_mam_cache_reads_total',
  help: 'Asset cache reads by family and outcome. hit/(hit+miss) is the hit rate; bypass is no-cache.',
  labelNames: ['family', 'outcome'],
});
const cache =
  config.cacheMaxEntries > 0
    ? new MemoryAssetCache({ maxEntries: config.cacheMaxEntries, ttlMs: config.cacheTtlMs })
    : undefined;
const service = new MamService({
  store,
  ...(cache ? { cache } : {}),
  ...(mediaUrlKey !== undefined
    ? { mediaUrls: { key: mediaUrlKey, ttlSeconds: config.mediaUrlTtlS } }
    : {}),
  onCacheRead: (family, outcome) => cacheReads.inc({ family, outcome }),
  onIngestCategoryDropped: (reason, ctx) =>
    log.warn('ingest category no longer takes media; asset created uncategorized', {
      ...ctx,
      reason,
    }),
});
const policies = new PolicyClient({ origin: config.iamOrigin, ttlMs: config.policyTtlMs });

const health = new HealthRegistry()
  .register(
    'postgres',
    async () => (await pool.query('SELECT 1').catch(() => null)) !== null,
    // Critical: without the database MAM can answer nothing, so reporting ready would only route
    // traffic into failures.
    { critical: true },
  )
  .register(
    'iam',
    async () => (await fetch(new URL('/healthz', config.iamOrigin)).catch(() => null))?.ok === true,
    // Critical: no policy means every request is 401 — ready would be a lie.
    { critical: true },
  );

const app = await buildMamApp({
  service,
  policyFor: (userId) => policies.policyFor(userId),
  readKeys: internalKeys(config.readKeys),
  onInternalRefused: (reason, ctx) => log.warn('internal request refused', { ...ctx, reason }),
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

// --- the outbox relay -------------------------------------------------------
//
// In-process for now: one fewer deployable, and it drains the same database the domain transaction
// committed to. EP-03.7 pipelines it; a standalone relay is a later question.
//
// NOTE the broker is NOT a readiness check. With NATS down, writes still commit and their events
// accumulate in the outbox to be relayed when it returns — that is precisely what the outbox is
// for. Failing readiness here would take MAM out of service to protect an announcement, which
// inverts the priority: the catalogue is the critical path, the broadcast of it is not.

const outbox = new PgOutboxStore(pool);
let broker: NatsBroker | undefined;
let relayTimer: NodeJS.Timeout | undefined;

async function startRelay(): Promise<void> {
  try {
    broker = await NatsBroker.connect({ servers: config.natsUrl, service: 'mam' });
  } catch (err) {
    // Retry rather than exit. A broker that is slow to start would otherwise crash-loop MAM, and
    // MAM does not need the broker to serve requests.
    log.warn('broker unavailable, retrying', { error: (err as Error).message });
    relayTimer = setTimeout(() => void startRelay(), 5_000);
    return;
  }

  const relay = new OutboxRelay(outbox, broker);
  log.info('outbox relay started', { intervalMs: config.relayIntervalMs });

  // EP-17.7: every replica hears every audit record and forgets the asset it names. Broadcast:
  // not a share of the work, not durable, not retried — the TTL covers what this misses.
  if (cache) {
    startCacheInvalidation({ broker, service });
    log.info('cache invalidation started', {
      maxEntries: config.cacheMaxEntries,
      ttlMs: config.cacheTtlMs,
    });
  }

  // EP-33.2: another replica's settings write reaches this one's settings cache.
  startSettingsInvalidation({ broker, service });
  log.info('settings invalidation started');

  // EP-17.8: the FileRef mirror — MAM's first consumer. Durable per subject, so a restart resumes
  // where it left off; a message the mirror keeps refusing goes to the dead-letter queue.
  startFileMirror({
    broker,
    service,
    onApplied: (subject) => log.info('file mirror applied', { subject }),
    onDuplicate: (subject) => log.info('file mirror duplicate', { subject }),
    onError: (err, msg) =>
      log.warn('file mirror refused a message', {
        subject: msg.subject,
        messageId: msg.id,
        error: (err as Error).message,
      }),
  });
  log.info('file mirror started', {
    subjects: ['transcode.completed', 'file.placed', 'file.moved'],
  });
  // EP-28.6: a category change re-projects its subtree's facets — a default reaches search.
  startFacetProjector({
    broker,
    service,
    onApplied: (categoryId, reprojected) =>
      log.info('facets re-projected', { categoryId, reprojected }),
    onError: (err, msg) =>
      log.warn('facet projector refused a message', {
        subject: msg.subject,
        messageId: msg.id,
        error: (err as Error).message,
      }),
  });
  // EP-15.5: an accepted ingest becomes an asset, under the id RIM minted.
  startIngestConsumer({
    broker,
    service,
    onApplied: (subject, outcome) => log.info('ingest consumed', { subject, outcome }),
    onError: (err, msg) =>
      log.warn('ingest consumer refused a message', {
        subject: msg.subject,
        messageId: msg.id,
        error: (err as Error).message,
      }),
  });

  // EP-32.5: an inbound feed's new item becomes an asset under the id Integration minted — or a
  // feed.item.rejected, acknowledged, when it fails the checks a person's create would.
  startFeedItemConsumer({
    broker,
    service,
    onOutcome: (subject, outcome) => {
      if (outcome === 'rejected') log.warn('feed item rejected', { subject });
      else log.info('feed item consumed', { subject, outcome });
    },
    onError: (err, msg) =>
      log.warn('feed item consumer refused a message', {
        subject: msg.subject,
        messageId: msg.id,
        error: (err as Error).message,
      }),
  });

  // EP-26.8: a render MTS refused or gave up on fails its edit project (its success is a
  // transcode.completed, which the file mirror above already routes to the render path).
  startRenderOutcomeConsumer({
    broker,
    service,
    onOutcome: (subject, outcome) => {
      if (outcome !== 'skipped') log.info('render outcome consumed', { subject, outcome });
    },
    onError: (err, msg) =>
      log.warn('render outcome consumer refused a message', {
        subject: msg.subject,
        messageId: msg.id,
        error: (err as Error).message,
      }),
  });

  const tick = async (): Promise<void> => {
    try {
      const n = await relay.drain();
      if (n > 0) log.info('relayed events', { count: n });
    } catch (err) {
      // Left unsent on purpose: the next tick retries. Marking them sent to clear the error would
      // silently drop the event, which is the one outcome the outbox exists to prevent.
      log.error('relay drain failed', { error: (err as Error).message });
    }
    relayTimer = setTimeout(() => void tick(), config.relayIntervalMs);
  };
  void tick();
}

void startRelay();

// EP-24.5: the expiry sweep. Every replica runs it — safe, since each asset is a compare-and-set
// (WS-D3's "all instances sweeping" fallback); a batch at a time, so a backlog drains over ticks.
const assetsExpired = metrics.counter({
  name: 'atlas_mam_assets_expired_total',
  help: 'Approved assets whose expiresAt passed, swept to expired — each needs a fresh review.',
});
const expirySweep = setInterval(() => {
  service
    .expireLapsed()
    .then((n) => {
      if (n > 0) {
        assetsExpired.inc({}, n);
        log.info('expired lapsed approvals', { count: n });
      }
    })
    .catch((err: unknown) => log.warn('expiry sweep failed', { error: (err as Error).message }));
}, config.expirySweepMs);
expirySweep.unref();

// EP-24.6 ◆: the purge sweep — rejected assets past retainUntil are purged and HSM deletes their
// files (asset.deleted). Every replica runs it, as the expiry sweep: each asset a compare-and-set.
const assetsPurged = metrics.counter({
  name: 'atlas_mam_assets_purged_total',
  help: 'Rejected assets whose retainUntil passed, purged — HSM deletes their files.',
});
const purgeSweep = setInterval(() => {
  service
    .purgeRetained()
    .then((n) => {
      if (n > 0) {
        assetsPurged.inc({}, n);
        log.info('purged retention-lapsed rejects', { count: n });
      }
    })
    .catch((err: unknown) => log.warn('purge sweep failed', { error: (err as Error).message }));
}, config.expirySweepMs);
purgeSweep.unref();

await app.listen({ port: config.port, host: config.host });
log.info('mam listening', { port: config.port, host: config.host });

for (const signal of ['SIGTERM', 'SIGINT'] as const) {
  process.on(signal, () => {
    log.info(`${signal} received, draining`);
    if (relayTimer) clearTimeout(relayTimer);
    clearInterval(expirySweep);
    clearInterval(purgeSweep);
    void app
      .close()
      // Flushed after Fastify closes so spans for in-flight requests make the final batch, and
      // before the pool and broker so a slow collector cannot hold those connections open.
      .then(() => tracer.shutdown())
      .then(() => broker?.close())
      .then(() => pool.end())
      .then(() => process.exit(0))
      .catch(() => process.exit(1));
  });
}

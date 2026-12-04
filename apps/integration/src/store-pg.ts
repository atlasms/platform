// The Postgres adapter — production. Same port, same conformance suite.

import type { Migration } from '@atlas/data';
import {
  outboxHeadersMigration,
  outboxMigration,
  PgOutboxStore,
  PgSettingsTable,
  settingsMigration,
  withTransaction,
  type PgPool,
} from '@atlas/data-pg';
import type { InboundFeed } from './feed.ts';
import type { FeedRun } from './run.ts';
import type { IntegrationStore, IntegrationTx } from './store.ts';

export const pgMigrations: Migration[] = [
  outboxMigration,
  outboxHeadersMigration,
  // The Tier-3 settings table every service with an outbox is given (EP-33.2) — none declared yet.
  settingsMigration,
  {
    id: 'integration_inbound_feeds',
    up: `CREATE TABLE IF NOT EXISTS inbound_feeds (
           id         text PRIMARY KEY,
           channel_id text NOT NULL,
           name       text NOT NULL,
           version    integer NOT NULL,
           data       jsonb NOT NULL
         );
         CREATE INDEX IF NOT EXISTS inbound_feeds_channel_idx ON inbound_feeds (channel_id, name, id);`,
  },
  {
    // EP-32.4: one fetch of one feed. At most ONE active (queued/running) run per feed — the
    // partial unique index, which the scheduler and "run now" both insert against.
    id: 'integration_feed_runs',
    up: `CREATE TABLE IF NOT EXISTS feed_runs (
           id         text PRIMARY KEY,
           channel_id text NOT NULL,
           feed_id    text NOT NULL,
           state      text NOT NULL,
           not_before text NOT NULL,
           lease_until text,
           created_at text NOT NULL,
           revision   integer NOT NULL,
           data       jsonb NOT NULL
         );
         CREATE UNIQUE INDEX IF NOT EXISTS feed_runs_one_active ON feed_runs (feed_id)
           WHERE state IN ('queued', 'running');
         CREATE INDEX IF NOT EXISTS feed_runs_due_idx ON feed_runs (state, not_before);
         CREATE INDEX IF NOT EXISTS feed_runs_feed_idx ON feed_runs (feed_id, created_at, id);`,
  },
  {
    // EP-32.5: the items a feed has seen, by the source's key — dedupe, and the asset id each was
    // announced with.
    id: 'integration_feed_items',
    up: `CREATE TABLE IF NOT EXISTS feed_items (
           feed_id       text NOT NULL,
           item_key      text NOT NULL,
           channel_id    text NOT NULL,
           asset_id      text NOT NULL,
           run_id        text NOT NULL,
           first_seen_at text NOT NULL,
           PRIMARY KEY (feed_id, item_key)
         )`,
  },
];

const AREA = 'integration';

const runParams = (r: FeedRun) => [
  r.channelId,
  r.feedId,
  r.state,
  r.notBefore,
  r.leaseUntil ?? null,
  r.createdAt,
  r.revision,
  JSON.stringify(r),
  r.id,
];

export function pgIntegrationStore(pool: PgPool): IntegrationStore {
  const outbox = new PgOutboxStore(pool);
  const settings = new PgSettingsTable();
  const sumVersions = 'SELECT COALESCE(SUM(version), 0) AS v FROM settings WHERE area = $1';

  return {
    async transaction(fn) {
      return withTransaction(pool, async (client) => {
        const tx: IntegrationTx = {
          async putInboundFeed(feed, ifVersion) {
            const params = [feed.channelId, feed.name, feed.version, JSON.stringify(feed), feed.id];
            const result =
              ifVersion !== undefined
                ? await client.query(
                    `UPDATE inbound_feeds SET channel_id = $1, name = $2, version = $3, data = $4
                     WHERE id = $5 AND version = $6`,
                    [...params, ifVersion],
                  )
                : await client.query(
                    `INSERT INTO inbound_feeds (channel_id, name, version, data, id)
                     VALUES ($1, $2, $3, $4, $5) ON CONFLICT (id) DO NOTHING`,
                    params,
                  );
            return result.rowCount === 1;
          },
          async enqueue(record) {
            await outbox.enqueue(client, record);
          },
          async insertRun(run) {
            // No conflict target: the id's PRIMARY KEY and the one-active partial index alike.
            const result = await client.query(
              `INSERT INTO feed_runs (channel_id, feed_id, state, not_before, lease_until, created_at, revision, data, id)
               VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9) ON CONFLICT DO NOTHING`,
              runParams(run),
            );
            return result.rowCount === 1;
          },
          async putRun(run, ifRevision) {
            const result = await client.query(
              `UPDATE feed_runs SET channel_id = $1, feed_id = $2, state = $3, not_before = $4,
                 lease_until = $5, created_at = $6, revision = $7, data = $8
               WHERE id = $9 AND revision = $10`,
              [...runParams(run), ifRevision],
            );
            return result.rowCount === 1;
          },
          async recordItem(item) {
            const result = await client.query(
              `INSERT INTO feed_items (feed_id, item_key, channel_id, asset_id, run_id, first_seen_at)
               VALUES ($1, $2, $3, $4, $5, $6) ON CONFLICT DO NOTHING`,
              [
                item.feedId,
                item.itemKey,
                item.channelId,
                item.assetId,
                item.runId,
                item.firstSeenAt,
              ],
            );
            return result.rowCount === 1;
          },
          async putSetting(row, ifVersion) {
            await settings.put(client, { ...row, area: AREA }, ifVersion);
            // On THIS client: the sum includes the row just written, in the transaction that wrote it.
            const { rows } = await client.query<{ v: string }>(sumVersions, [AREA]);
            return Number(rows[0]?.v ?? 0);
          },
        };
        return fn(tx);
      });
    },
    async inboundFeed(id) {
      const { rows } = await pool.query<{ data: InboundFeed }>(
        'SELECT data FROM inbound_feeds WHERE id = $1',
        [id],
      );
      return rows[0]?.data;
    },
    async inboundFeeds(channelId) {
      // `COLLATE "C"`: byte order, which is what sqlite's default BINARY gives — the two adapters
      // must list in the same order, and a database's locale collation would not.
      const { rows } = await pool.query<{ data: InboundFeed }>(
        'SELECT data FROM inbound_feeds WHERE channel_id = $1 ORDER BY name COLLATE "C", id',
        [channelId],
      );
      return rows.map((r) => r.data);
    },
    async enabledInboundFeeds() {
      const { rows } = await pool.query<{ data: InboundFeed }>(
        `SELECT data FROM inbound_feeds WHERE (data->>'enabled')::boolean ORDER BY id`,
      );
      return rows.map((r) => r.data);
    },
    async run(id) {
      const { rows } = await pool.query<{ data: FeedRun }>(
        'SELECT data FROM feed_runs WHERE id = $1',
        [id],
      );
      return rows[0]?.data;
    },
    async runs(feedId, limit) {
      const { rows } = await pool.query<{ data: FeedRun }>(
        'SELECT data FROM feed_runs WHERE feed_id = $1 ORDER BY created_at DESC, id DESC LIMIT $2',
        [feedId, limit],
      );
      return rows.map((r) => r.data);
    },
    async lastRun(feedId) {
      const { rows } = await pool.query<{ data: FeedRun }>(
        'SELECT data FROM feed_runs WHERE feed_id = $1 ORDER BY created_at DESC, id DESC LIMIT 1',
        [feedId],
      );
      return rows[0]?.data;
    },
    async activeRun(feedId) {
      const { rows } = await pool.query<{ data: FeedRun }>(
        `SELECT data FROM feed_runs WHERE feed_id = $1 AND state IN ('queued', 'running')`,
        [feedId],
      );
      return rows[0]?.data;
    },
    async dueRuns(now, limit) {
      // Timestamps are ISO-8601 TEXT in both adapters, so they compare as they sort.
      const { rows } = await pool.query<{ data: FeedRun }>(
        `SELECT data FROM feed_runs
         WHERE (state = 'queued' AND not_before <= $1) OR (state = 'running' AND lease_until < $1)
         ORDER BY not_before COLLATE "C", id LIMIT $2`,
        [now, limit],
      );
      return rows.map((r) => r.data);
    },
    async feedItem(feedId, itemKey) {
      const { rows } = await pool.query<Record<string, string>>(
        'SELECT * FROM feed_items WHERE feed_id = $1 AND item_key = $2',
        [feedId, itemKey],
      );
      const r = rows[0];
      return r
        ? {
            feedId: r['feed_id']!,
            itemKey: r['item_key']!,
            channelId: r['channel_id']!,
            assetId: r['asset_id']!,
            runId: r['run_id']!,
            firstSeenAt: r['first_seen_at']!,
          }
        : undefined;
    },
    async settings(filter) {
      return settings.list(pool, { area: AREA, ...filter });
    },
    async setting(key, level, scopeId) {
      return settings.get(pool, AREA, key, level, scopeId);
    },
    async configVersion() {
      const { rows } = await pool.query<{ v: string }>(sumVersions, [AREA]);
      return Number(rows[0]?.v ?? 0);
    },
    async close() {
      await pool.end();
    },
  };
}

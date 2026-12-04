// The node:sqlite adapter — the test double, held to the same conformance suite as Postgres.

import {
  migrate,
  openDb,
  outboxHeadersMigration,
  outboxMigration,
  settingsMigration,
  SqliteOutboxStore,
  SqliteSettingsTable,
  withTransactionAsync,
  type Db,
  type Migration,
} from '@atlas/data';
import type { InboundFeed } from './feed.ts';
import type { FeedItem, FeedRun } from './run.ts';
import type { IntegrationStore, IntegrationTx } from './store.ts';

export const sqliteMigrations: Migration[] = [
  outboxMigration,
  outboxHeadersMigration,
  // The Tier-3 settings table every service with an outbox is given (EP-33.2) — none declared yet.
  settingsMigration,
  {
    id: 'integration_inbound_feeds',
    up: `CREATE TABLE IF NOT EXISTS inbound_feeds (
           id         TEXT PRIMARY KEY,
           channel_id TEXT NOT NULL,
           name       TEXT NOT NULL,
           version    INTEGER NOT NULL,
           data       TEXT NOT NULL
         );
         CREATE INDEX IF NOT EXISTS inbound_feeds_channel_idx ON inbound_feeds (channel_id, name, id);`,
  },
  {
    // EP-32.4: one fetch of one feed. At most ONE active (queued/running) run per feed — the
    // partial unique index, which the scheduler and "run now" both insert against.
    id: 'integration_feed_runs',
    up: `CREATE TABLE IF NOT EXISTS feed_runs (
           id         TEXT PRIMARY KEY,
           channel_id TEXT NOT NULL,
           feed_id    TEXT NOT NULL,
           state      TEXT NOT NULL,
           not_before TEXT NOT NULL,
           lease_until TEXT,
           created_at TEXT NOT NULL,
           revision   INTEGER NOT NULL,
           data       TEXT NOT NULL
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
           feed_id       TEXT NOT NULL,
           item_key      TEXT NOT NULL,
           channel_id    TEXT NOT NULL,
           asset_id      TEXT NOT NULL,
           run_id        TEXT NOT NULL,
           first_seen_at TEXT NOT NULL,
           PRIMARY KEY (feed_id, item_key)
         )`,
  },
];

const AREA = 'integration';

const toFeed = (row: { data: string }): InboundFeed => JSON.parse(row.data) as InboundFeed;
const toRun = (row: { data: string }): FeedRun => JSON.parse(row.data) as FeedRun;
const itemOf = (r: Record<string, string>): FeedItem => ({
  feedId: r['feed_id']!,
  itemKey: r['item_key']!,
  channelId: r['channel_id']!,
  assetId: r['asset_id']!,
  runId: r['run_id']!,
  firstSeenAt: r['first_seen_at']!,
});

export function sqliteIntegrationStore(path = ':memory:'): IntegrationStore & { db: Db } {
  const db = openDb(path);
  migrate(db, sqliteMigrations);
  const outbox = new SqliteOutboxStore(db);
  const settings = new SqliteSettingsTable();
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
  const configVersion = (): number =>
    Number(
      (
        db
          .prepare('SELECT COALESCE(SUM(version), 0) AS v FROM settings WHERE area = ?')
          .get(AREA) as { v: number }
      ).v,
    );

  const tx: IntegrationTx = {
    async putInboundFeed(feed, ifVersion) {
      const params = [feed.channelId, feed.name, feed.version, JSON.stringify(feed), feed.id];
      const result =
        ifVersion !== undefined
          ? db
              .prepare(
                `UPDATE inbound_feeds SET channel_id = ?, name = ?, version = ?, data = ?
                 WHERE id = ? AND version = ?`,
              )
              .run(...params, ifVersion)
          : db
              .prepare(
                `INSERT INTO inbound_feeds (channel_id, name, version, data, id)
                 VALUES (?, ?, ?, ?, ?) ON CONFLICT (id) DO NOTHING`,
              )
              .run(...params);
      return Number(result.changes) === 1;
    },
    async enqueue(record) {
      outbox.enqueue(record);
    },
    async insertRun(run) {
      // No conflict target: the id's PRIMARY KEY and the one-active partial index alike.
      const result = db
        .prepare(
          `INSERT INTO feed_runs (channel_id, feed_id, state, not_before, lease_until, created_at, revision, data, id)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT DO NOTHING`,
        )
        .run(...runParams(run));
      return Number(result.changes) === 1;
    },
    async putRun(run, ifRevision) {
      const result = db
        .prepare(
          `UPDATE feed_runs SET channel_id = ?, feed_id = ?, state = ?, not_before = ?, lease_until = ?,
             created_at = ?, revision = ?, data = ? WHERE id = ? AND revision = ?`,
        )
        .run(...runParams(run), ifRevision);
      return Number(result.changes) === 1;
    },
    async recordItem(item) {
      const result = db
        .prepare(
          `INSERT INTO feed_items (feed_id, item_key, channel_id, asset_id, run_id, first_seen_at)
           VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT DO NOTHING`,
        )
        .run(item.feedId, item.itemKey, item.channelId, item.assetId, item.runId, item.firstSeenAt);
      return Number(result.changes) === 1;
    },
    async putSetting(row, ifVersion) {
      settings.put(db, { ...row, area: AREA }, ifVersion);
      return configVersion();
    },
  };

  return {
    db,
    async transaction(fn) {
      return withTransactionAsync(db, () => fn(tx));
    },
    async inboundFeed(id) {
      const row = db.prepare('SELECT data FROM inbound_feeds WHERE id = ?').get(id) as
        { data: string } | undefined;
      return row ? toFeed(row) : undefined;
    },
    async inboundFeeds(channelId) {
      const rows = db
        .prepare('SELECT data FROM inbound_feeds WHERE channel_id = ? ORDER BY name, id')
        .all(channelId) as { data: string }[];
      return rows.map(toFeed);
    },
    async enabledInboundFeeds() {
      const rows = db
        .prepare(
          `SELECT data FROM inbound_feeds WHERE json_extract(data, '$.enabled') = 1 ORDER BY id`,
        )
        .all() as { data: string }[];
      return rows.map(toFeed);
    },
    async run(id) {
      const row = db.prepare('SELECT data FROM feed_runs WHERE id = ?').get(id) as
        { data: string } | undefined;
      return row ? toRun(row) : undefined;
    },
    async runs(feedId, limit) {
      const rows = db
        .prepare(
          'SELECT data FROM feed_runs WHERE feed_id = ? ORDER BY created_at DESC, id DESC LIMIT ?',
        )
        .all(feedId, limit) as { data: string }[];
      return rows.map(toRun);
    },
    async lastRun(feedId) {
      const row = db
        .prepare(
          'SELECT data FROM feed_runs WHERE feed_id = ? ORDER BY created_at DESC, id DESC LIMIT 1',
        )
        .get(feedId) as { data: string } | undefined;
      return row ? toRun(row) : undefined;
    },
    async activeRun(feedId) {
      const row = db
        .prepare(`SELECT data FROM feed_runs WHERE feed_id = ? AND state IN ('queued', 'running')`)
        .get(feedId) as { data: string } | undefined;
      return row ? toRun(row) : undefined;
    },
    async dueRuns(now, limit) {
      const rows = db
        .prepare(
          `SELECT data FROM feed_runs
           WHERE (state = 'queued' AND not_before <= ?) OR (state = 'running' AND lease_until < ?)
           ORDER BY not_before, id LIMIT ?`,
        )
        .all(now, now, limit) as { data: string }[];
      return rows.map(toRun);
    },
    async feedItem(feedId, itemKey) {
      const row = db
        .prepare('SELECT * FROM feed_items WHERE feed_id = ? AND item_key = ?')
        .get(feedId, itemKey) as Record<string, string> | undefined;
      return row ? itemOf(row) : undefined;
    },
    async settings(filter) {
      return settings.list(db, { area: AREA, ...filter });
    },
    async setting(key, level, scopeId) {
      return settings.get(db, AREA, key, level, scopeId);
    },
    async configVersion() {
      return configVersion();
    },
    async close() {
      db.close();
    },
  };
}

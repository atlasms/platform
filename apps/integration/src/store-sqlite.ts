// The node:sqlite adapter — the test double, held to the same conformance suite as Postgres.

import {
  migrate,
  openDb,
  outboxHeadersMigration,
  outboxMigration,
  seenMigration,
  settingsMigration,
  SqliteOutboxStore,
  SqliteSeenStore,
  SqliteSettingsTable,
  withTransactionAsync,
  type Db,
  type Migration,
} from '@atlas/data';
import type { EpgCategory, EpgSchedule } from './epg.ts';
import type { InboundFeed } from './feed.ts';
import type { FeedKey, OutboundFeed } from './outbound.ts';
import type { DeliveryReceipt } from './receipt.ts';
import type { PushState } from './push.ts';
import type { WebTarget } from './web-target.ts';
import { itemKeyOf, type WebPublication } from './web.ts';
import type { TargetType } from './mapping.ts';
import type { DeliveryCounts, FeedItem, FeedRun } from './run.ts';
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
  // EP-32.6: the delivery log — MAM's answer per item, and the dedup mark of the consumer that
  // records it. The indexes: asset.created finds its item by asset id; the log pages a feed's
  // items newest first; a run's counts group its items.
  seenMigration,
  {
    id: 'integration_feed_item_delivery',
    up: `ALTER TABLE feed_items ADD COLUMN status TEXT NOT NULL DEFAULT 'announced';
         ALTER TABLE feed_items ADD COLUMN settled_at TEXT;
         ALTER TABLE feed_items ADD COLUMN problems TEXT;
         CREATE INDEX IF NOT EXISTS feed_items_asset_idx ON feed_items (asset_id);
         CREATE INDEX IF NOT EXISTS feed_items_log_idx ON feed_items (feed_id, first_seen_at, item_key);
         CREATE INDEX IF NOT EXISTS feed_items_run_idx ON feed_items (run_id, status);`,
  },
  {
    // EP-38.5: what the item became; `asset_id` is the id minted for it, whichever it is.
    id: 'integration_feed_item_target',
    up: `ALTER TABLE feed_items ADD COLUMN target_type TEXT NOT NULL DEFAULT 'asset';`,
  },
  {
    // EP-37.4: outbound feeds — a slug unique across the deployment (/pub/{slug} names no channel) —
    // and their keys, stored as hashes, revoked rather than deleted.
    id: 'integration_outbound_feeds',
    up: `CREATE TABLE IF NOT EXISTS outbound_feeds (
           id         TEXT PRIMARY KEY,
           channel_id TEXT NOT NULL,
           slug       TEXT NOT NULL UNIQUE,
           name       TEXT NOT NULL,
           version    INTEGER NOT NULL,
           data       TEXT NOT NULL
         );
         CREATE INDEX IF NOT EXISTS outbound_feeds_channel_idx ON outbound_feeds (channel_id, name, id);
         CREATE TABLE IF NOT EXISTS outbound_feed_keys (
           id         TEXT PRIMARY KEY,
           channel_id TEXT NOT NULL,
           feed_id    TEXT NOT NULL,
           hash       TEXT NOT NULL UNIQUE,
           created_at TEXT NOT NULL,
           revoked_at TEXT,
           data       TEXT NOT NULL
         );
         CREATE INDEX IF NOT EXISTS outbound_feed_keys_feed_idx ON outbound_feed_keys (feed_id, created_at, id);`,
  },
  {
    // EP-37.8: the EPG's read models — every schedule's programmes and every category's path and
    // own EPG fields, each from its event (integration-feeds §13.9).
    id: 'integration_epg_models',
    up: `CREATE TABLE IF NOT EXISTS epg_schedules (
           schedule_id    TEXT PRIMARY KEY,
           channel_id     TEXT NOT NULL,
           broadcast_date TEXT NOT NULL,
           version        INTEGER NOT NULL,
           data           TEXT NOT NULL
         );
         CREATE INDEX IF NOT EXISTS epg_schedules_day_idx ON epg_schedules (channel_id, broadcast_date);
         CREATE TABLE IF NOT EXISTS epg_categories (
           channel_id  TEXT NOT NULL,
           category_id TEXT NOT NULL,
           path        TEXT NOT NULL,
           data        TEXT NOT NULL,
           PRIMARY KEY (channel_id, category_id)
         );`,
  },
  {
    // EP-37.7: delivery receipts — every pull a feed's key opened (and every push, with 37.6).
    // Listed per feed newest first; pruned by age across feeds (integration-feeds §13.15).
    id: 'integration_outbound_receipts',
    up: `CREATE TABLE IF NOT EXISTS outbound_receipts (
           id         TEXT PRIMARY KEY,
           channel_id TEXT NOT NULL,
           feed_id    TEXT NOT NULL,
           kind       TEXT NOT NULL,
           key_id     TEXT,
           at         TEXT NOT NULL,
           data       TEXT NOT NULL
         );
         CREATE INDEX IF NOT EXISTS outbound_receipts_feed_idx ON outbound_receipts (feed_id, at, id);
         CREATE INDEX IF NOT EXISTS outbound_receipts_at_idx ON outbound_receipts (at);`,
  },
  {
    // EP-37.6: a feed's push state — its signing secret, what it last delivered, when it is next
    // checked and who holds it (a lease), compare-and-set on `revision` (integration-feeds §13.18).
    id: 'integration_outbound_push',
    up: `CREATE TABLE IF NOT EXISTS outbound_push (
           feed_id       TEXT PRIMARY KEY,
           channel_id    TEXT NOT NULL,
           next_check_at TEXT NOT NULL,
           lease_until   TEXT,
           revision      INTEGER NOT NULL,
           data          TEXT NOT NULL
         );
         CREATE INDEX IF NOT EXISTS outbound_push_due_idx ON outbound_push (next_check_at);`,
  },
  {
    // EP-37.10 part 2: the web connector's sites — a key unique in its channel (categories name it),
    // a signing secret kept in the document (integration-feeds §13.19).
    id: 'integration_web_targets',
    up: `CREATE TABLE IF NOT EXISTS web_targets (
           id         TEXT PRIMARY KEY,
           channel_id TEXT NOT NULL,
           key        TEXT NOT NULL,
           name       TEXT NOT NULL,
           version    INTEGER NOT NULL,
           data       TEXT NOT NULL,
           UNIQUE (channel_id, key)
         );
         CREATE INDEX IF NOT EXISTS web_targets_channel_idx ON web_targets (channel_id, name, id);`,
  },
  {
    // EP-37.10 part 3: the web connector's publications — one per site, asset and airing ('' for
    // none), due to publish or withdraw at `due_at`, claimed under a lease (integration-feeds §13.19).
    id: 'integration_web_publications',
    up: `CREATE TABLE IF NOT EXISTS web_publications (
           id          TEXT PRIMARY KEY,
           channel_id  TEXT NOT NULL,
           target_key  TEXT NOT NULL,
           asset_id    TEXT NOT NULL,
           item_key    TEXT NOT NULL,
           state       TEXT NOT NULL,
           due_at      TEXT,
           lease_until TEXT,
           created_at  TEXT NOT NULL,
           revision    INTEGER NOT NULL,
           data        TEXT NOT NULL,
           UNIQUE (channel_id, target_key, asset_id, item_key)
         );
         CREATE INDEX IF NOT EXISTS web_publications_due_idx ON web_publications (due_at);
         CREATE INDEX IF NOT EXISTS web_publications_channel_idx
           ON web_publications (channel_id, created_at, id);`,
  },
];

const AREA = 'integration';

const toFeed = (row: { data: string }): InboundFeed => JSON.parse(row.data) as InboundFeed;
const toRun = (row: { data: string }): FeedRun => JSON.parse(row.data) as FeedRun;
const toOut = (row: { data: string }): OutboundFeed => JSON.parse(row.data) as OutboundFeed;
const toKey = (row: { data: string }): FeedKey => JSON.parse(row.data) as FeedKey;
const itemOf = (r: Record<string, string | null>): FeedItem => ({
  feedId: r['feed_id']!,
  itemKey: r['item_key']!,
  channelId: r['channel_id']!,
  targetType: r['target_type'] as TargetType,
  targetId: r['asset_id']!,
  runId: r['run_id']!,
  firstSeenAt: r['first_seen_at']!,
  status: r['status'] as FeedItem['status'],
  ...(r['settled_at'] ? { settledAt: r['settled_at'] } : {}),
  ...(r['problems'] ? { problems: JSON.parse(r['problems']) as string[] } : {}),
});

const noCounts = (): DeliveryCounts => ({ announced: 0, created: 0, rejected: 0 });

export function sqliteIntegrationStore(path = ':memory:'): IntegrationStore & { db: Db } {
  const db = openDb(path);
  migrate(db, sqliteMigrations);
  const outbox = new SqliteOutboxStore(db);
  const seen = new SqliteSeenStore(db);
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
          `INSERT INTO feed_items
             (feed_id, item_key, channel_id, target_type, asset_id, run_id, first_seen_at)
           VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT DO NOTHING`,
        )
        .run(
          item.feedId,
          item.itemKey,
          item.channelId,
          item.targetType,
          item.targetId,
          item.runId,
          item.firstSeenAt,
        );
      return Number(result.changes) === 1;
    },
    async settleItem(where, outcome) {
      const result = db
        .prepare(
          `UPDATE feed_items SET status = ?, settled_at = ?, problems = ?
           WHERE feed_id = ? AND item_key = ? AND channel_id = ? AND status = 'announced'`,
        )
        .run(
          outcome.status,
          outcome.at,
          outcome.problems ? JSON.stringify(outcome.problems) : null,
          where.feedId,
          where.itemKey,
          where.channelId,
        );
      return Number(result.changes) === 1;
    },
    async markSeen(messageId) {
      return seen.mark(db, messageId);
    },
    async putEpgSchedule(e) {
      db.prepare(
        `INSERT INTO epg_schedules (schedule_id, channel_id, broadcast_date, version, data)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT (schedule_id) DO UPDATE SET broadcast_date = excluded.broadcast_date,
           version = excluded.version, data = excluded.data`,
      ).run(e.scheduleId, e.channelId, e.broadcastDate, e.version, JSON.stringify(e));
    },
    async putEpgCategory(c) {
      db.prepare(
        `INSERT INTO epg_categories (channel_id, category_id, path, data) VALUES (?, ?, ?, ?)
         ON CONFLICT (channel_id, category_id) DO UPDATE SET path = excluded.path, data = excluded.data`,
      ).run(c.channelId, c.categoryId, c.path, JSON.stringify(c));
    },
    async deleteEpgCategory(channelId, categoryId) {
      db.prepare('DELETE FROM epg_categories WHERE channel_id = ? AND category_id = ?').run(
        channelId,
        categoryId,
      );
    },
    async putOutboundFeed(feed, ifVersion) {
      const params = [feed.channelId, feed.name, feed.version, JSON.stringify(feed), feed.id];
      // No conflict target on the insert: the id's PRIMARY KEY and the slug's UNIQUE alike.
      const result =
        ifVersion !== undefined
          ? db
              .prepare(
                `UPDATE outbound_feeds SET channel_id = ?, name = ?, version = ?, data = ?
                 WHERE id = ? AND version = ?`,
              )
              .run(...params, ifVersion)
          : db
              .prepare(
                `INSERT INTO outbound_feeds (channel_id, name, version, data, id, slug)
                 VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT DO NOTHING`,
              )
              .run(...params, feed.slug);
      return Number(result.changes) === 1;
    },
    async insertFeedKey(key) {
      db.prepare(
        `INSERT INTO outbound_feed_keys (channel_id, feed_id, hash, created_at, data, id)
         VALUES (?, ?, ?, ?, ?, ?)`,
      ).run(key.channelId, key.feedId, key.hash, key.createdAt, JSON.stringify(key), key.id);
    },
    async revokeFeedKey(id, at, by) {
      const result = db
        .prepare(
          `UPDATE outbound_feed_keys
              SET revoked_at = ?, data = json_set(data, '$.revokedAt', ?, '$.revokedBy', ?)
            WHERE id = ? AND revoked_at IS NULL`,
        )
        .run(at, at, by, id);
      return Number(result.changes) === 1;
    },
    async insertReceipt(r) {
      db.prepare(
        `INSERT INTO outbound_receipts (channel_id, feed_id, kind, key_id, at, data, id)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      ).run(r.channelId, r.feedId, r.kind, r.keyId ?? null, r.at, JSON.stringify(r), r.id);
    },
    async putWebPublication(p, ifRevision) {
      const params = [
        p.channelId,
        p.targetKey,
        p.assetId,
        itemKeyOf(p),
        p.state,
        p.dueAt ?? null,
        p.leaseUntil ?? null,
        p.createdAt,
        p.revision,
        JSON.stringify(p),
        p.id,
      ];
      const result =
        ifRevision !== undefined
          ? db
              .prepare(
                `UPDATE web_publications SET channel_id = ?, target_key = ?, asset_id = ?, item_key = ?, state = ?,
                   due_at = ?, lease_until = ?, created_at = ?, revision = ?, data = ?
                 WHERE id = ? AND revision = ?`,
              )
              .run(...params, ifRevision)
          : db
              .prepare(
                `INSERT INTO web_publications (channel_id, target_key, asset_id, item_key, state, due_at, lease_until, created_at, revision, data, id)
                 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT DO NOTHING`,
              )
              .run(...params);
      return Number(result.changes) === 1;
    },
    async putWebTarget(t, ifVersion) {
      const params = [t.channelId, t.key, t.name, t.version, JSON.stringify(t), t.id];
      const result =
        ifVersion !== undefined
          ? db
              .prepare(
                `UPDATE web_targets SET channel_id = ?, key = ?, name = ?, version = ?, data = ?
                 WHERE id = ? AND version = ?`,
              )
              .run(...params, ifVersion)
          : db
              .prepare(
                `INSERT INTO web_targets (channel_id, key, name, version, data, id)
                 VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT DO NOTHING`,
              )
              .run(...params);
      return Number(result.changes) === 1;
    },
    async putPushState(state, ifRevision) {
      const params = [
        state.channelId,
        state.nextCheckAt,
        state.leaseUntil ?? null,
        state.revision,
        JSON.stringify(state),
        state.feedId,
      ];
      const result =
        ifRevision !== undefined
          ? db
              .prepare(
                `UPDATE outbound_push SET channel_id = ?, next_check_at = ?, lease_until = ?, revision = ?, data = ?
                 WHERE feed_id = ? AND revision = ?`,
              )
              .run(...params, ifRevision)
          : db
              .prepare(
                `INSERT INTO outbound_push (channel_id, next_check_at, lease_until, revision, data, feed_id)
                 VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT (feed_id) DO NOTHING`,
              )
              .run(...params);
      return Number(result.changes) === 1;
    },
    async pruneReceipts(before) {
      return Number(db.prepare('DELETE FROM outbound_receipts WHERE at < ?').run(before).changes);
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
    async outboundFeed(id) {
      const row = db.prepare('SELECT data FROM outbound_feeds WHERE id = ?').get(id) as
        { data: string } | undefined;
      return row ? toOut(row) : undefined;
    },
    async outboundFeeds(channelId) {
      const rows = db
        .prepare('SELECT data FROM outbound_feeds WHERE channel_id = ? ORDER BY name, id')
        .all(channelId) as { data: string }[];
      return rows.map(toOut);
    },
    async outboundFeedBySlug(slug) {
      const row = db.prepare('SELECT data FROM outbound_feeds WHERE slug = ?').get(slug) as
        { data: string } | undefined;
      return row ? toOut(row) : undefined;
    },
    async feedKey(id) {
      const row = db.prepare('SELECT data FROM outbound_feed_keys WHERE id = ?').get(id) as
        { data: string } | undefined;
      return row ? toKey(row) : undefined;
    },
    async feedKeys(feedId) {
      const rows = db
        .prepare(
          'SELECT data FROM outbound_feed_keys WHERE feed_id = ? ORDER BY created_at DESC, id DESC',
        )
        .all(feedId) as { data: string }[];
      return rows.map(toKey);
    },
    async webPublication(id) {
      const row = db.prepare('SELECT data FROM web_publications WHERE id = ?').get(id) as
        { data: string } | undefined;
      return row ? (JSON.parse(row.data) as WebPublication) : undefined;
    },
    async webPublicationFor(channelId, targetKey, assetId, itemKey) {
      const row = db
        .prepare(
          `SELECT data FROM web_publications
            WHERE channel_id = ? AND target_key = ? AND asset_id = ? AND item_key = ?`,
        )
        .get(channelId, targetKey, assetId, itemKey) as { data: string } | undefined;
      return row ? (JSON.parse(row.data) as WebPublication) : undefined;
    },
    async webPublications(channelId, query) {
      const rows = db
        .prepare(
          `SELECT data FROM web_publications WHERE channel_id = ? AND (? IS NULL OR state = ?)
            ORDER BY created_at DESC, id DESC LIMIT ?`,
        )
        .all(channelId, query.state ?? null, query.state ?? null, query.limit) as {
        data: string;
      }[];
      return rows.map((r) => JSON.parse(r.data) as WebPublication);
    },
    async dueWebPublications(now, limit) {
      const rows = db
        .prepare(
          `SELECT data FROM web_publications
            WHERE due_at IS NOT NULL AND due_at <= ? AND (lease_until IS NULL OR lease_until < ?)
            ORDER BY due_at, id LIMIT ?`,
        )
        .all(now, now, limit) as { data: string }[];
      return rows.map((r) => JSON.parse(r.data) as WebPublication);
    },
    async webTarget(id) {
      const row = db.prepare('SELECT data FROM web_targets WHERE id = ?').get(id) as
        { data: string } | undefined;
      return row ? (JSON.parse(row.data) as WebTarget) : undefined;
    },
    async webTargets(channelId) {
      const rows = db
        .prepare('SELECT data FROM web_targets WHERE channel_id = ? ORDER BY name, id')
        .all(channelId) as { data: string }[];
      return rows.map((r) => JSON.parse(r.data) as WebTarget);
    },
    async webTargetByKey(channelId, key) {
      const row = db
        .prepare('SELECT data FROM web_targets WHERE channel_id = ? AND key = ?')
        .get(channelId, key) as { data: string } | undefined;
      return row ? (JSON.parse(row.data) as WebTarget) : undefined;
    },
    async pushState(feedId) {
      const row = db.prepare('SELECT data FROM outbound_push WHERE feed_id = ?').get(feedId) as
        { data: string } | undefined;
      return row ? (JSON.parse(row.data) as PushState) : undefined;
    },
    async duePushes(now, limit) {
      const rows = db
        .prepare(
          `SELECT data FROM outbound_push
            WHERE next_check_at <= ? AND (lease_until IS NULL OR lease_until < ?)
            ORDER BY next_check_at, feed_id LIMIT ?`,
        )
        .all(now, now, limit) as { data: string }[];
      return rows.map((r) => JSON.parse(r.data) as PushState);
    },
    async receipts(feedId, query) {
      const where = ['feed_id = ?'];
      const params: (string | number)[] = [feedId];
      if (query.kind !== undefined) {
        where.push('kind = ?');
        params.push(query.kind);
      }
      if (query.keyId !== undefined) {
        where.push('key_id = ?');
        params.push(query.keyId);
      }
      if (query.before !== undefined) {
        where.push('(at < ? OR (at = ? AND id < ?))');
        params.push(query.before.at, query.before.at, query.before.id);
      }
      const rows = db
        .prepare(
          `SELECT data FROM outbound_receipts WHERE ${where.join(' AND ')}
           ORDER BY at DESC, id DESC LIMIT ?`,
        )
        .all(...params, query.limit) as { data: string }[];
      return rows.map((r) => JSON.parse(r.data) as DeliveryReceipt);
    },
    async epgSchedule(scheduleId) {
      const row = db
        .prepare('SELECT data FROM epg_schedules WHERE schedule_id = ?')
        .get(scheduleId) as { data: string } | undefined;
      return row ? (JSON.parse(row.data) as EpgSchedule) : undefined;
    },
    async epgSchedules(channelId, from, to) {
      const rows = db
        .prepare(
          `SELECT data FROM epg_schedules
            WHERE channel_id = ? AND broadcast_date >= ? AND broadcast_date <= ?
            ORDER BY broadcast_date, schedule_id`,
        )
        .all(channelId, from, to) as { data: string }[];
      return rows.map((r) => JSON.parse(r.data) as EpgSchedule);
    },
    async epgCategories(channelId) {
      const rows = db
        .prepare('SELECT data FROM epg_categories WHERE channel_id = ? ORDER BY path, category_id')
        .all(channelId) as { data: string }[];
      return rows.map((r) => JSON.parse(r.data) as EpgCategory);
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
    async feedItemByTarget(type, id) {
      const row = db
        .prepare('SELECT * FROM feed_items WHERE asset_id = ? AND target_type = ?')
        .get(id, type) as Record<string, string> | undefined;
      return row ? itemOf(row) : undefined;
    },
    async deliveries(feedId, query) {
      const where = ['feed_id = ?'];
      const params: (string | number)[] = [feedId];
      if (query.runId !== undefined) {
        where.push('run_id = ?');
        params.push(query.runId);
      }
      if (query.status !== undefined) {
        where.push('status = ?');
        params.push(query.status);
      }
      if (query.before !== undefined) {
        where.push('(first_seen_at < ? OR (first_seen_at = ? AND item_key < ?))');
        params.push(query.before.firstSeenAt, query.before.firstSeenAt, query.before.itemKey);
      }
      const rows = db
        .prepare(
          `SELECT * FROM feed_items WHERE ${where.join(' AND ')}
           ORDER BY first_seen_at DESC, item_key DESC LIMIT ?`,
        )
        .all(...params, query.limit) as Record<string, string>[];
      return rows.map(itemOf);
    },
    async deliveryCounts(feedId, runId) {
      const rows = db
        .prepare(
          `SELECT status, COUNT(*) AS n FROM feed_items
           WHERE feed_id = ? AND (? IS NULL OR run_id = ?) GROUP BY status`,
        )
        .all(feedId, runId ?? null, runId ?? null) as { status: FeedItem['status']; n: number }[];
      const counts = noCounts();
      for (const r of rows) counts[r.status] = Number(r.n);
      return counts;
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

// The Postgres adapter — production. Same port, same conformance suite.

import type { Migration } from '@atlas/data';
import {
  outboxHeadersMigration,
  outboxMigration,
  PgOutboxStore,
  PgSeenStore,
  PgSettingsTable,
  seenMigration,
  settingsMigration,
  withTransaction,
  type PgPool,
} from '@atlas/data-pg';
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
  // EP-32.6: the delivery log — MAM's answer per item, and the dedup mark of the consumer that
  // records it. The indexes: asset.created finds its item by asset id; the log pages a feed's
  // items newest first (in byte order, as sqlite sorts); a run's counts group its items.
  seenMigration,
  {
    id: 'integration_feed_item_delivery',
    up: `ALTER TABLE feed_items ADD COLUMN IF NOT EXISTS status text NOT NULL DEFAULT 'announced';
         ALTER TABLE feed_items ADD COLUMN IF NOT EXISTS settled_at text;
         ALTER TABLE feed_items ADD COLUMN IF NOT EXISTS problems jsonb;
         CREATE INDEX IF NOT EXISTS feed_items_asset_idx ON feed_items (asset_id);
         CREATE INDEX IF NOT EXISTS feed_items_log_idx
           ON feed_items (feed_id, first_seen_at COLLATE "C", item_key COLLATE "C");
         CREATE INDEX IF NOT EXISTS feed_items_run_idx ON feed_items (run_id, status);`,
  },
  {
    // EP-38.5: an item may be a wire, and then `asset_id` is the id minted for that. The column
    // keeps its name: a replica of the version before still writes to it while this one starts.
    id: 'integration_feed_item_target',
    up: `ALTER TABLE feed_items ADD COLUMN IF NOT EXISTS target_type text NOT NULL DEFAULT 'asset';`,
  },
  {
    // EP-37.4: outbound feeds — a slug unique across the deployment (/pub/{slug} names no channel) —
    // and their keys, stored as hashes, revoked rather than deleted.
    id: 'integration_outbound_feeds',
    up: `CREATE TABLE IF NOT EXISTS outbound_feeds (
           id         text PRIMARY KEY,
           channel_id text NOT NULL,
           slug       text NOT NULL UNIQUE,
           name       text NOT NULL,
           version    integer NOT NULL,
           data       jsonb NOT NULL
         );
         CREATE INDEX IF NOT EXISTS outbound_feeds_channel_idx ON outbound_feeds (channel_id, name, id);
         CREATE TABLE IF NOT EXISTS outbound_feed_keys (
           id         text PRIMARY KEY,
           channel_id text NOT NULL,
           feed_id    text NOT NULL,
           hash       text NOT NULL UNIQUE,
           created_at text NOT NULL,
           revoked_at text,
           data       jsonb NOT NULL
         );
         CREATE INDEX IF NOT EXISTS outbound_feed_keys_feed_idx ON outbound_feed_keys (feed_id, created_at, id);`,
  },
  {
    // EP-37.8: the EPG's read models — every schedule's programmes and every category's path and
    // own EPG fields, each from its event (integration-feeds §13.9).
    id: 'integration_epg_models',
    up: `CREATE TABLE IF NOT EXISTS epg_schedules (
           schedule_id    text PRIMARY KEY,
           channel_id     text NOT NULL,
           broadcast_date text NOT NULL,
           version        integer NOT NULL,
           data           jsonb NOT NULL
         );
         CREATE INDEX IF NOT EXISTS epg_schedules_day_idx ON epg_schedules (channel_id, broadcast_date);
         CREATE TABLE IF NOT EXISTS epg_categories (
           channel_id  text NOT NULL,
           category_id text NOT NULL,
           path        text NOT NULL,
           data        jsonb NOT NULL,
           PRIMARY KEY (channel_id, category_id)
         );`,
  },
  {
    // EP-37.7: delivery receipts — every pull a feed's key opened (and every push, with 37.6).
    // Listed per feed newest first (byte order, as sqlite sorts); pruned by age across feeds
    // (integration-feeds §13.15).
    id: 'integration_outbound_receipts',
    up: `CREATE TABLE IF NOT EXISTS outbound_receipts (
           id         text PRIMARY KEY,
           channel_id text NOT NULL,
           feed_id    text NOT NULL,
           kind       text NOT NULL,
           key_id     text,
           at         text NOT NULL,
           data       jsonb NOT NULL
         );
         CREATE INDEX IF NOT EXISTS outbound_receipts_feed_idx
           ON outbound_receipts (feed_id, at COLLATE "C", id COLLATE "C");
         CREATE INDEX IF NOT EXISTS outbound_receipts_at_idx ON outbound_receipts (at COLLATE "C");`,
  },
  {
    // EP-37.6: a feed's push state — its signing secret, what it last delivered, when it is next
    // checked and who holds it (a lease), compare-and-set on `revision` (integration-feeds §13.18).
    id: 'integration_outbound_push',
    up: `CREATE TABLE IF NOT EXISTS outbound_push (
           feed_id       text PRIMARY KEY,
           channel_id    text NOT NULL,
           next_check_at text NOT NULL,
           lease_until   text,
           revision      integer NOT NULL,
           data          jsonb NOT NULL
         );
         CREATE INDEX IF NOT EXISTS outbound_push_due_idx ON outbound_push (next_check_at COLLATE "C");`,
  },
  {
    // EP-37.10 part 2: the web connector's sites — a key unique in its channel (categories name it),
    // a signing secret kept in the document (integration-feeds §13.19).
    id: 'integration_web_targets',
    up: `CREATE TABLE IF NOT EXISTS web_targets (
           id         text PRIMARY KEY,
           channel_id text NOT NULL,
           key        text NOT NULL,
           name       text NOT NULL,
           version    integer NOT NULL,
           data       jsonb NOT NULL,
           UNIQUE (channel_id, key)
         );
         CREATE INDEX IF NOT EXISTS web_targets_channel_idx ON web_targets (channel_id, name, id);`,
  },
  {
    // EP-37.10 part 3: the web connector's publications — one per site, asset and airing ('' for
    // none), due to publish or withdraw at `due_at`, claimed under a lease (integration-feeds §13.19).
    id: 'integration_web_publications',
    up: `CREATE TABLE IF NOT EXISTS web_publications (
           id          text PRIMARY KEY,
           channel_id  text NOT NULL,
           target_key  text NOT NULL,
           asset_id    text NOT NULL,
           item_key    text NOT NULL,
           state       text NOT NULL,
           due_at      text,
           lease_until text,
           created_at  text NOT NULL,
           revision    integer NOT NULL,
           data        jsonb NOT NULL,
           UNIQUE (channel_id, target_key, asset_id, item_key)
         );
         CREATE INDEX IF NOT EXISTS web_publications_due_idx ON web_publications (due_at COLLATE "C");
         CREATE INDEX IF NOT EXISTS web_publications_channel_idx
           ON web_publications (channel_id, created_at COLLATE "C", id COLLATE "C");`,
  },
];

interface ItemRow {
  feed_id: string;
  item_key: string;
  channel_id: string;
  asset_id: string;
  target_type: TargetType;
  run_id: string;
  first_seen_at: string;
  status: FeedItem['status'];
  settled_at: string | null;
  problems: string[] | null;
}

const itemOf = (r: ItemRow): FeedItem => ({
  feedId: r.feed_id,
  itemKey: r.item_key,
  channelId: r.channel_id,
  targetType: r.target_type,
  targetId: r.asset_id,
  runId: r.run_id,
  firstSeenAt: r.first_seen_at,
  status: r.status,
  ...(r.settled_at !== null ? { settledAt: r.settled_at } : {}),
  ...(r.problems !== null ? { problems: r.problems } : {}),
});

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
  const seen = new PgSeenStore(pool);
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
              `INSERT INTO feed_items
                 (feed_id, item_key, channel_id, target_type, asset_id, run_id, first_seen_at)
               VALUES ($1, $2, $3, $4, $5, $6, $7) ON CONFLICT DO NOTHING`,
              [
                item.feedId,
                item.itemKey,
                item.channelId,
                item.targetType,
                item.targetId,
                item.runId,
                item.firstSeenAt,
              ],
            );
            return result.rowCount === 1;
          },
          async settleItem(where, outcome) {
            const result = await client.query(
              `UPDATE feed_items SET status = $1, settled_at = $2, problems = $3
               WHERE feed_id = $4 AND item_key = $5 AND channel_id = $6 AND status = 'announced'`,
              [
                outcome.status,
                outcome.at,
                outcome.problems ? JSON.stringify(outcome.problems) : null,
                where.feedId,
                where.itemKey,
                where.channelId,
              ],
            );
            return result.rowCount === 1;
          },
          async markSeen(messageId) {
            return seen.mark(client, messageId);
          },
          async putEpgSchedule(e) {
            await client.query(
              `INSERT INTO epg_schedules (schedule_id, channel_id, broadcast_date, version, data)
               VALUES ($1, $2, $3, $4, $5)
               ON CONFLICT (schedule_id) DO UPDATE SET broadcast_date = EXCLUDED.broadcast_date,
                 version = EXCLUDED.version, data = EXCLUDED.data`,
              [e.scheduleId, e.channelId, e.broadcastDate, e.version, JSON.stringify(e)],
            );
          },
          async putEpgCategory(c) {
            await client.query(
              `INSERT INTO epg_categories (channel_id, category_id, path, data) VALUES ($1, $2, $3, $4)
               ON CONFLICT (channel_id, category_id) DO UPDATE SET path = EXCLUDED.path, data = EXCLUDED.data`,
              [c.channelId, c.categoryId, c.path, JSON.stringify(c)],
            );
          },
          async deleteEpgCategory(channelId, categoryId) {
            await client.query(
              'DELETE FROM epg_categories WHERE channel_id = $1 AND category_id = $2',
              [channelId, categoryId],
            );
          },
          async putOutboundFeed(feed, ifVersion) {
            const params = [feed.channelId, feed.name, feed.version, JSON.stringify(feed), feed.id];
            // No conflict target on the insert: the id's PRIMARY KEY and the slug's UNIQUE alike.
            const result =
              ifVersion !== undefined
                ? await client.query(
                    `UPDATE outbound_feeds SET channel_id = $1, name = $2, version = $3, data = $4
                     WHERE id = $5 AND version = $6`,
                    [...params, ifVersion],
                  )
                : await client.query(
                    `INSERT INTO outbound_feeds (channel_id, name, version, data, id, slug)
                     VALUES ($1, $2, $3, $4, $5, $6) ON CONFLICT DO NOTHING`,
                    [...params, feed.slug],
                  );
            return result.rowCount === 1;
          },
          async insertFeedKey(key) {
            await client.query(
              `INSERT INTO outbound_feed_keys (channel_id, feed_id, hash, created_at, data, id)
               VALUES ($1, $2, $3, $4, $5, $6)`,
              [key.channelId, key.feedId, key.hash, key.createdAt, JSON.stringify(key), key.id],
            );
          },
          async revokeFeedKey(id, at, by) {
            const result = await client.query(
              `UPDATE outbound_feed_keys
                  SET revoked_at = $1,
                      data = data || jsonb_build_object('revokedAt', $1::text, 'revokedBy', $2::text)
                WHERE id = $3 AND revoked_at IS NULL`,
              [at, by, id],
            );
            return result.rowCount === 1;
          },
          async insertReceipt(r) {
            await client.query(
              `INSERT INTO outbound_receipts (channel_id, feed_id, kind, key_id, at, data, id)
               VALUES ($1, $2, $3, $4, $5, $6, $7)`,
              [r.channelId, r.feedId, r.kind, r.keyId ?? null, r.at, JSON.stringify(r), r.id],
            );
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
                ? await client.query(
                    `UPDATE web_publications SET channel_id = $1, target_key = $2, asset_id = $3, item_key = $4, state = $5,
                       due_at = $6, lease_until = $7, created_at = $8, revision = $9, data = $10
                     WHERE id = $11 AND revision = $12`,
                    [...params, ifRevision],
                  )
                : await client.query(
                    `INSERT INTO web_publications (channel_id, target_key, asset_id, item_key, state, due_at, lease_until, created_at, revision, data, id)
                     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11) ON CONFLICT DO NOTHING`,
                    params,
                  );
            return result.rowCount === 1;
          },
          async putWebTarget(t, ifVersion) {
            const params = [t.channelId, t.key, t.name, t.version, JSON.stringify(t), t.id];
            const result =
              ifVersion !== undefined
                ? await client.query(
                    `UPDATE web_targets SET channel_id = $1, key = $2, name = $3, version = $4, data = $5
                     WHERE id = $6 AND version = $7`,
                    [...params, ifVersion],
                  )
                : await client.query(
                    `INSERT INTO web_targets (channel_id, key, name, version, data, id)
                     VALUES ($1, $2, $3, $4, $5, $6) ON CONFLICT DO NOTHING`,
                    params,
                  );
            return result.rowCount === 1;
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
                ? await client.query(
                    `UPDATE outbound_push SET channel_id = $1, next_check_at = $2, lease_until = $3, revision = $4, data = $5
                     WHERE feed_id = $6 AND revision = $7`,
                    [...params, ifRevision],
                  )
                : await client.query(
                    `INSERT INTO outbound_push (channel_id, next_check_at, lease_until, revision, data, feed_id)
                     VALUES ($1, $2, $3, $4, $5, $6) ON CONFLICT (feed_id) DO NOTHING`,
                    params,
                  );
            return result.rowCount === 1;
          },
          async pruneReceipts(before) {
            const result = await client.query(
              'DELETE FROM outbound_receipts WHERE at COLLATE "C" < $1',
              [before],
            );
            return result.rowCount ?? 0;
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
    async outboundFeed(id) {
      const { rows } = await pool.query<{ data: OutboundFeed }>(
        'SELECT data FROM outbound_feeds WHERE id = $1',
        [id],
      );
      return rows[0]?.data;
    },
    async outboundFeeds(channelId) {
      const { rows } = await pool.query<{ data: OutboundFeed }>(
        'SELECT data FROM outbound_feeds WHERE channel_id = $1 ORDER BY name COLLATE "C", id',
        [channelId],
      );
      return rows.map((r) => r.data);
    },
    async outboundFeedBySlug(slug) {
      const { rows } = await pool.query<{ data: OutboundFeed }>(
        'SELECT data FROM outbound_feeds WHERE slug = $1',
        [slug],
      );
      return rows[0]?.data;
    },
    async feedKey(id) {
      const { rows } = await pool.query<{ data: FeedKey }>(
        'SELECT data FROM outbound_feed_keys WHERE id = $1',
        [id],
      );
      return rows[0]?.data;
    },
    async feedKeys(feedId) {
      const { rows } = await pool.query<{ data: FeedKey }>(
        `SELECT data FROM outbound_feed_keys WHERE feed_id = $1
          ORDER BY created_at COLLATE "C" DESC, id COLLATE "C" DESC`,
        [feedId],
      );
      return rows.map((r) => r.data);
    },
    async webPublication(id) {
      const { rows } = await pool.query<{ data: WebPublication }>(
        'SELECT data FROM web_publications WHERE id = $1',
        [id],
      );
      return rows[0]?.data;
    },
    async webPublicationFor(channelId, targetKey, assetId, itemKey) {
      const { rows } = await pool.query<{ data: WebPublication }>(
        `SELECT data FROM web_publications
          WHERE channel_id = $1 AND target_key = $2 AND asset_id = $3 AND item_key = $4`,
        [channelId, targetKey, assetId, itemKey],
      );
      return rows[0]?.data;
    },
    async webPublications(channelId, query) {
      const { rows } = await pool.query<{ data: WebPublication }>(
        `SELECT data FROM web_publications WHERE channel_id = $1 AND ($2::text IS NULL OR state = $2)
          ORDER BY created_at COLLATE "C" DESC, id COLLATE "C" DESC LIMIT $3`,
        [channelId, query.state ?? null, query.limit],
      );
      return rows.map((r) => r.data);
    },
    async dueWebPublications(now, limit) {
      const { rows } = await pool.query<{ data: WebPublication }>(
        `SELECT data FROM web_publications
          WHERE due_at IS NOT NULL AND due_at COLLATE "C" <= $1
            AND (lease_until IS NULL OR lease_until COLLATE "C" < $1)
          ORDER BY due_at COLLATE "C", id COLLATE "C" LIMIT $2`,
        [now, limit],
      );
      return rows.map((r) => r.data);
    },
    async webTarget(id) {
      const { rows } = await pool.query<{ data: WebTarget }>(
        'SELECT data FROM web_targets WHERE id = $1',
        [id],
      );
      return rows[0]?.data;
    },
    async webTargets(channelId) {
      const { rows } = await pool.query<{ data: WebTarget }>(
        `SELECT data FROM web_targets WHERE channel_id = $1
          ORDER BY name COLLATE "C", id COLLATE "C"`,
        [channelId],
      );
      return rows.map((r) => r.data);
    },
    async webTargetByKey(channelId, key) {
      const { rows } = await pool.query<{ data: WebTarget }>(
        'SELECT data FROM web_targets WHERE channel_id = $1 AND key = $2',
        [channelId, key],
      );
      return rows[0]?.data;
    },
    async pushState(feedId) {
      const { rows } = await pool.query<{ data: PushState }>(
        'SELECT data FROM outbound_push WHERE feed_id = $1',
        [feedId],
      );
      return rows[0]?.data;
    },
    async duePushes(now, limit) {
      const { rows } = await pool.query<{ data: PushState }>(
        `SELECT data FROM outbound_push
          WHERE next_check_at COLLATE "C" <= $1 AND (lease_until IS NULL OR lease_until COLLATE "C" < $1)
          ORDER BY next_check_at COLLATE "C", feed_id COLLATE "C" LIMIT $2`,
        [now, limit],
      );
      return rows.map((r) => r.data);
    },
    async receipts(feedId, query) {
      const params: (string | number)[] = [feedId];
      const where = ['feed_id = $1'];
      const param = (v: string | number): string => {
        params.push(v);
        return `$${params.length}`;
      };
      if (query.kind !== undefined) where.push(`kind = ${param(query.kind)}`);
      if (query.keyId !== undefined) where.push(`key_id = ${param(query.keyId)}`);
      if (query.before !== undefined) {
        const at = param(query.before.at);
        const id = param(query.before.id);
        where.push(`(at COLLATE "C" < ${at} OR (at = ${at} AND id COLLATE "C" < ${id}))`);
      }
      const { rows } = await pool.query<{ data: DeliveryReceipt }>(
        `SELECT data FROM outbound_receipts WHERE ${where.join(' AND ')}
         ORDER BY at COLLATE "C" DESC, id COLLATE "C" DESC LIMIT ${param(query.limit)}`,
        params,
      );
      return rows.map((r) => r.data);
    },
    async epgSchedule(scheduleId) {
      const { rows } = await pool.query<{ data: EpgSchedule }>(
        'SELECT data FROM epg_schedules WHERE schedule_id = $1',
        [scheduleId],
      );
      return rows[0]?.data;
    },
    async epgSchedules(channelId, from, to) {
      const { rows } = await pool.query<{ data: EpgSchedule }>(
        `SELECT data FROM epg_schedules
          WHERE channel_id = $1 AND broadcast_date >= $2 AND broadcast_date <= $3
          ORDER BY broadcast_date COLLATE "C", schedule_id COLLATE "C"`,
        [channelId, from, to],
      );
      return rows.map((r) => r.data);
    },
    async epgCategories(channelId) {
      const { rows } = await pool.query<{ data: EpgCategory }>(
        'SELECT data FROM epg_categories WHERE channel_id = $1 ORDER BY path COLLATE "C", category_id COLLATE "C"',
        [channelId],
      );
      return rows.map((r) => r.data);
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
      const { rows } = await pool.query<ItemRow>(
        'SELECT * FROM feed_items WHERE feed_id = $1 AND item_key = $2',
        [feedId, itemKey],
      );
      return rows[0] ? itemOf(rows[0]) : undefined;
    },
    async feedItemByTarget(type, id) {
      const { rows } = await pool.query<ItemRow>(
        'SELECT * FROM feed_items WHERE asset_id = $1 AND target_type = $2',
        [id, type],
      );
      return rows[0] ? itemOf(rows[0]) : undefined;
    },
    async deliveries(feedId, query) {
      const params: (string | number)[] = [feedId];
      const where = ['feed_id = $1'];
      const param = (v: string | number): string => {
        params.push(v);
        return `$${params.length}`;
      };
      if (query.runId !== undefined) where.push(`run_id = ${param(query.runId)}`);
      if (query.status !== undefined) where.push(`status = ${param(query.status)}`);
      if (query.before !== undefined) {
        const at = param(query.before.firstSeenAt);
        const key = param(query.before.itemKey);
        where.push(
          `(first_seen_at COLLATE "C" < ${at} OR (first_seen_at = ${at} AND item_key COLLATE "C" < ${key}))`,
        );
      }
      const { rows } = await pool.query<ItemRow>(
        `SELECT * FROM feed_items WHERE ${where.join(' AND ')}
         ORDER BY first_seen_at COLLATE "C" DESC, item_key COLLATE "C" DESC LIMIT ${param(query.limit)}`,
        params,
      );
      return rows.map(itemOf);
    },
    async deliveryCounts(feedId, runId) {
      const { rows } = await pool.query<{ status: FeedItem['status']; n: string }>(
        `SELECT status, COUNT(*) AS n FROM feed_items
         WHERE feed_id = $1 AND ($2::text IS NULL OR run_id = $2) GROUP BY status`,
        [feedId, runId ?? null],
      );
      const counts: DeliveryCounts = { announced: 0, created: 0, rejected: 0 };
      for (const r of rows) counts[r.status] = Number(r.n);
      return counts;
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

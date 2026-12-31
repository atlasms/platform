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
import type { FileEntry, Replica } from './file.ts';
import type { PlayoutExport } from './export.ts';
import { kindsOf, type Operation } from './operation.ts';
import type { RestoreRequest } from './restore.ts';
import { HSM_SETTINGS_AREA } from './settings.ts';
import type { HsmStore, HsmTx } from './store.ts';
import type { StorageTarget } from './targets.ts';
import type { TierPolicy } from './tiering.ts';

export const pgMigrations: Migration[] = [
  outboxMigration,
  outboxHeadersMigration,
  // The Tier-3 settings table every service with an outbox is given (EP-33.2) — EP-31.10's
  // export destinations are its first (settings.ts).
  settingsMigration,
  {
    id: 'hsm_storage_targets',
    up: `CREATE TABLE IF NOT EXISTS storage_targets (
           id         text PRIMARY KEY,
           channel_id text,
           scope      text NOT NULL,
           tier       text NOT NULL,
           is_default boolean NOT NULL,
           enabled    boolean NOT NULL,
           version    integer NOT NULL,
           data       jsonb NOT NULL
         );
         CREATE UNIQUE INDEX IF NOT EXISTS storage_targets_default_idx
           ON storage_targets (scope, tier) WHERE is_default AND enabled;`,
  },
  {
    id: 'hsm_files',
    up: `CREATE TABLE IF NOT EXISTS files (
           id         text PRIMARY KEY,
           channel_id text NOT NULL,
           asset_id   text NOT NULL,
           kind       text NOT NULL,
           variant    text NOT NULL,
           target_id  text NOT NULL,
           version    integer NOT NULL,
           deleted_at timestamptz,
           data       jsonb NOT NULL
         );
         CREATE UNIQUE INDEX IF NOT EXISTS files_live_idx
           ON files (asset_id, kind, variant) WHERE deleted_at IS NULL;
         CREATE INDEX IF NOT EXISTS files_asset_idx ON files (channel_id, asset_id);
         CREATE TABLE IF NOT EXISTS file_replicas (
           file_id    text NOT NULL REFERENCES files(id),
           target_id  text NOT NULL,
           channel_id text NOT NULL,
           data       jsonb NOT NULL,
           PRIMARY KEY (file_id, target_id)
         );`,
  },
  {
    id: 'hsm_operations',
    up: `CREATE TABLE IF NOT EXISTS operations (
           id          text PRIMARY KEY,
           channel_id  text NOT NULL,
           state       text NOT NULL,
           holder      text,
           lease_until timestamptz,
           retry_at    timestamptz,
           created_at  timestamptz NOT NULL,
           data        jsonb NOT NULL
         );
         CREATE INDEX IF NOT EXISTS operations_due_idx ON operations (state, retry_at, created_at);`,
  },
  // EP-24.6: the dedup marks of HSM's first broker consumer (`asset.deleted`).
  seenMigration,
  {
    id: 'hsm_restore_requests',
    up: `CREATE TABLE IF NOT EXISTS restore_requests (
           id         text PRIMARY KEY,
           channel_id text NOT NULL,
           asset_id   text NOT NULL,
           state      text NOT NULL,
           version    integer NOT NULL,
           created_at timestamptz NOT NULL,
           data       jsonb NOT NULL
         );
         CREATE INDEX IF NOT EXISTS restore_requests_open_idx
           ON restore_requests (asset_id, created_at) WHERE state = 'restoring';
         CREATE INDEX IF NOT EXISTS restore_requests_channel_idx
           ON restore_requests (channel_id, created_at);`,
  },
  {
    // EP-36.3: the policies, and what HSM knows of use — kept from what MAM and Scheduling announce.
    id: 'hsm_tiering',
    up: `CREATE TABLE IF NOT EXISTS tier_policies (
           id         text PRIMARY KEY,
           channel_id text NOT NULL,
           version    integer NOT NULL,
           data       jsonb NOT NULL
         );
         CREATE INDEX IF NOT EXISTS tier_policies_channel_idx ON tier_policies (channel_id);
         CREATE TABLE IF NOT EXISTS known_schedules (
           schedule_id text PRIMARY KEY,
           channel_id  text NOT NULL,
           version     integer NOT NULL
         );
         CREATE TABLE IF NOT EXISTS airings (
           schedule_id text NOT NULL,
           position    integer NOT NULL,
           channel_id  text NOT NULL,
           asset_id    text NOT NULL,
           starts_at   timestamptz NOT NULL,
           ends_at     timestamptz NOT NULL,
           PRIMARY KEY (schedule_id, position)
         );
         CREATE INDEX IF NOT EXISTS airings_asset_idx ON airings (channel_id, asset_id);
         CREATE TABLE IF NOT EXISTS asset_retention (
           asset_id      text PRIMARY KEY,
           channel_id    text NOT NULL,
           keep_duration text,
           keep_at       timestamptz,
           allowed_count integer,
           allowed_at    timestamptz
         );
         CREATE TABLE IF NOT EXISTS task_leases (
           name        text PRIMARY KEY,
           holder      text NOT NULL,
           lease_until timestamptz NOT NULL
         );
         CREATE INDEX IF NOT EXISTS operations_file_idx ON operations ((data->>'fileId'));`,
  },
  {
    // EP-36.4: which file an item airs (null: the broadcast rendition), and finding what airs next.
    id: 'hsm_airing_rendition',
    up: `ALTER TABLE airings ADD COLUMN IF NOT EXISTS rendition text;
         CREATE INDEX IF NOT EXISTS airings_start_idx ON airings (starts_at);`,
  },
  {
    // EP-36.5: when each stored copy was last checked, or came to where it is. The default is for a
    // pod of the version before, still inserting while this one rolls out.
    id: 'hsm_sweeps',
    up: `ALTER TABLE files ADD COLUMN IF NOT EXISTS checked_at timestamptz NOT NULL DEFAULT now();
         UPDATE files SET checked_at =
           COALESCE(data->'storage'->>'since', data->>'createdAt')::timestamptz;
         CREATE INDEX IF NOT EXISTS files_checked_idx ON files (checked_at)
           WHERE deleted_at IS NULL AND data->'storage'->>'status' = 'available';
         CREATE INDEX IF NOT EXISTS files_quarantined_idx ON files (id)
           WHERE deleted_at IS NULL AND data->'storage'->>'status' = 'quarantined';
         ALTER TABLE file_replicas
           ADD COLUMN IF NOT EXISTS checked_at timestamptz NOT NULL DEFAULT now();
         UPDATE file_replicas SET checked_at = (data->>'createdAt')::timestamptz;
         CREATE INDEX IF NOT EXISTS file_replicas_checked_idx ON file_replicas (checked_at);`,
  },
  {
    // EP-31.7: schedules sent to control rooms.
    id: 'hsm_playout_exports',
    up: `CREATE TABLE IF NOT EXISTS playout_exports (
           id           text PRIMARY KEY,
           channel_id   text NOT NULL,
           destination  text NOT NULL,
           playlist_key text NOT NULL,
           state        text NOT NULL,
           version      integer NOT NULL,
           created_at   timestamptz NOT NULL,
           data         jsonb NOT NULL,
           playlist     text NOT NULL
         );
         -- One open export writes a playlist at a destination.
         CREATE UNIQUE INDEX IF NOT EXISTS playout_exports_open_idx
           ON playout_exports (destination, playlist_key) WHERE state IN ('copying', 'publishing');`,
  },
];

export function pgHsmStore(pool: PgPool): HsmStore {
  const outbox = new PgOutboxStore(pool);
  const seen = new PgSeenStore(pool);
  const settings = new PgSettingsTable();
  const sumVersions = 'SELECT COALESCE(SUM(version), 0) AS v FROM settings WHERE area = $1';

  const opParams = (op: Operation): unknown[] => [
    op.channelId,
    op.state,
    op.holder ?? null,
    op.leaseUntil ?? null,
    op.retryAt ?? null,
    op.createdAt,
    JSON.stringify(op),
    op.id,
  ];

  return {
    async transaction(fn) {
      return withTransaction(pool, async (client) => {
        const tx: HsmTx = {
          async putFile(f, ifVersion) {
            const params = [
              f.channelId,
              f.assetId,
              f.kind,
              f.variant ?? '',
              f.storage.targetId,
              f.version,
              f.deletedAt ?? null,
              JSON.stringify(f),
              f.lastVerifiedAt ?? f.storage.since ?? f.createdAt,
              f.id,
            ];
            if (ifVersion === undefined) {
              // ON CONFLICT DO NOTHING covers both the id and the live (asset, kind, variant) index.
              const r = await client.query(
                `INSERT INTO files
                   (channel_id, asset_id, kind, variant, target_id, version, deleted_at, data, checked_at, id)
                 VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10) ON CONFLICT DO NOTHING`,
                params,
              );
              return r.rowCount === 1;
            }
            const r = await client.query(
              `UPDATE files SET channel_id = $1, asset_id = $2, kind = $3, variant = $4, target_id = $5,
                 version = $6, deleted_at = $7, data = $8, checked_at = $9
               WHERE id = $10 AND version = $11`,
              [...params, ifVersion],
            );
            return r.rowCount === 1;
          },
          async putReplica(rep) {
            await client.query(
              `INSERT INTO file_replicas (file_id, target_id, channel_id, data, checked_at)
               VALUES ($1, $2, $3, $4, $5)
               ON CONFLICT (file_id, target_id) DO UPDATE
                 SET data = EXCLUDED.data, checked_at = EXCLUDED.checked_at`,
              [
                rep.fileId,
                rep.targetId,
                rep.channelId,
                JSON.stringify(rep),
                rep.lastVerifiedAt ?? rep.createdAt,
              ],
            );
          },
          async markChecked({ fileId, replicaOn, path, at, verified }) {
            const verdict = JSON.stringify(verified ? { lastVerifiedAt: at } : {});
            const r =
              replicaOn === undefined
                ? await client.query(
                    `UPDATE files SET checked_at = $1, data = data || $2::jsonb
                      WHERE id = $3 AND data->'storage'->>'path' = $4 AND deleted_at IS NULL`,
                    [at, verdict, fileId, path],
                  )
                : await client.query(
                    `UPDATE file_replicas SET checked_at = $1, data = data || $2::jsonb
                      WHERE file_id = $3 AND data->>'path' = $4 AND target_id = $5`,
                    [at, verdict, fileId, path, replicaOn],
                  );
            return r.rowCount === 1;
          },
          async deleteReplicas(fileId) {
            await client.query('DELETE FROM file_replicas WHERE file_id = $1', [fileId]);
          },
          async deleteReplica(fileId, targetId) {
            await client.query('DELETE FROM file_replicas WHERE file_id = $1 AND target_id = $2', [
              fileId,
              targetId,
            ]);
          },
          async putTierPolicy(p, ifVersion) {
            const params = [p.channelId, p.version, JSON.stringify(p), p.id];
            const r =
              ifVersion === undefined
                ? await client.query(
                    `INSERT INTO tier_policies (channel_id, version, data, id) VALUES ($1, $2, $3, $4)
                     ON CONFLICT (id) DO NOTHING`,
                    params,
                  )
                : await client.query(
                    `UPDATE tier_policies SET channel_id = $1, version = $2, data = $3
                      WHERE id = $4 AND version = $5`,
                    [...params, ifVersion],
                  );
            return r.rowCount === 1;
          },
          async putAirings(schedule, airings) {
            const newer = await client.query(
              `INSERT INTO known_schedules (schedule_id, channel_id, version) VALUES ($1, $2, $3)
               ON CONFLICT (schedule_id) DO UPDATE SET version = EXCLUDED.version
                 WHERE known_schedules.version < EXCLUDED.version`,
              [schedule.id, schedule.channelId, schedule.version],
            );
            if (newer.rowCount !== 1) return;
            await client.query('DELETE FROM airings WHERE schedule_id = $1', [schedule.id]);
            if (airings.length === 0) return;
            await client.query(
              `INSERT INTO airings
                 (schedule_id, channel_id, position, asset_id, starts_at, ends_at, rendition)
               SELECT $1, $2, t.n, t.asset_id, t.starts_at, t.ends_at, t.rendition
                 FROM unnest($3::text[], $4::timestamptz[], $5::timestamptz[], $6::text[])
                      WITH ORDINALITY AS t(asset_id, starts_at, ends_at, rendition, n)`,
              [
                schedule.id,
                schedule.channelId,
                airings.map((a) => a.assetId),
                airings.map((a) => a.start),
                airings.map((a) => a.end),
                airings.map((a) => a.rendition ?? null),
              ],
            );
          },
          async putRetention({ assetId, channelId, at, keepDuration, allowedBroadcastCount }) {
            await client.query(
              `INSERT INTO asset_retention AS r
                 (asset_id, channel_id, keep_duration, keep_at, allowed_count, allowed_at)
               VALUES ($1, $2, $3, $4, $5, $6)
               ON CONFLICT (asset_id) DO UPDATE SET
                 keep_duration = CASE WHEN EXCLUDED.keep_at > COALESCE(r.keep_at, '-infinity')
                   THEN EXCLUDED.keep_duration ELSE r.keep_duration END,
                 keep_at = GREATEST(r.keep_at, EXCLUDED.keep_at),
                 allowed_count = CASE WHEN EXCLUDED.allowed_at > COALESCE(r.allowed_at, '-infinity')
                   THEN EXCLUDED.allowed_count ELSE r.allowed_count END,
                 allowed_at = GREATEST(r.allowed_at, EXCLUDED.allowed_at)`,
              [
                assetId,
                channelId,
                keepDuration?.value ?? null,
                keepDuration ? at : null,
                allowedBroadcastCount?.value ?? null,
                allowedBroadcastCount ? at : null,
              ],
            );
          },
          async deleteRetention(assetId) {
            await client.query('DELETE FROM asset_retention WHERE asset_id = $1', [assetId]);
          },
          async putRestore(r, ifVersion) {
            const params = [
              r.channelId,
              r.assetId,
              r.state,
              r.version,
              r.createdAt,
              JSON.stringify(r),
              r.id,
            ];
            const result =
              ifVersion === undefined
                ? await client.query(
                    `INSERT INTO restore_requests (channel_id, asset_id, state, version, created_at, data, id)
                     VALUES ($1, $2, $3, $4, $5, $6, $7) ON CONFLICT (id) DO NOTHING`,
                    params,
                  )
                : await client.query(
                    `UPDATE restore_requests SET channel_id = $1, asset_id = $2, state = $3, version = $4,
                       created_at = $5, data = $6 WHERE id = $7 AND version = $8`,
                    [...params, ifVersion],
                  );
            return result.rowCount === 1;
          },
          async insertPlayoutExport(e, playlist) {
            const r = await client.query(
              `INSERT INTO playout_exports
                 (id, channel_id, destination, playlist_key, state, version, created_at, data, playlist)
               VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9) ON CONFLICT DO NOTHING`,
              [
                e.id,
                e.channelId,
                e.destination,
                e.playlistKey,
                e.state,
                e.version,
                e.createdAt,
                JSON.stringify(e),
                playlist,
              ],
            );
            return r.rowCount === 1;
          },
          async putPlayoutExport(e, ifVersion) {
            const r = await client.query(
              `UPDATE playout_exports SET state = $1, version = $2, data = $3
                WHERE id = $4 AND version = $5`,
              [e.state, e.version, JSON.stringify(e), e.id, ifVersion],
            );
            return r.rowCount === 1;
          },
          async putTarget(t, ifVersion) {
            const params = [
              t.channelId ?? null,
              t.channelId ?? '',
              t.tier,
              t.isDefault,
              t.enabled,
              t.version,
              JSON.stringify(t),
              t.id,
            ];
            if (ifVersion === undefined) {
              const r = await client.query(
                `INSERT INTO storage_targets (channel_id, scope, tier, is_default, enabled, version, data, id)
                 VALUES ($1, $2, $3, $4, $5, $6, $7, $8) ON CONFLICT (id) DO NOTHING`,
                params,
              );
              return r.rowCount === 1;
            }
            const r = await client.query(
              `UPDATE storage_targets SET channel_id = $1, scope = $2, tier = $3, is_default = $4,
                 enabled = $5, version = $6, data = $7 WHERE id = $8 AND version = $9`,
              [...params, ifVersion],
            );
            return r.rowCount === 1;
          },
          async insertOperation(op) {
            const r = await client.query(
              `INSERT INTO operations (channel_id, state, holder, lease_until, retry_at, created_at, data, id)
               VALUES ($1, $2, $3, $4, $5, $6, $7, $8) ON CONFLICT (id) DO NOTHING`,
              opParams(op),
            );
            return r.rowCount === 1;
          },
          async putOperation(op, ifState, ifHolder) {
            const r = await client.query(
              `UPDATE operations SET channel_id = $1, state = $2, holder = $3, lease_until = $4,
                 retry_at = $5, created_at = $6, data = $7
               WHERE id = $8 AND state = $9 AND ($10::text IS NULL OR holder = $10)`,
              [...opParams(op), ifState, ifHolder ?? null],
            );
            return r.rowCount === 1;
          },
          async markSeen(messageId) {
            return seen.mark(client, messageId);
          },
          async enqueue(record) {
            await outbox.enqueue(client, record);
          },
          async putSetting(row, ifVersion) {
            await settings.put(client, { ...row, area: HSM_SETTINGS_AREA }, ifVersion);
            // On THIS client: the sum includes the row just written, in the transaction that wrote it.
            const { rows } = await client.query<{ v: string }>(sumVersions, [HSM_SETTINGS_AREA]);
            return Number(rows[0]?.v ?? 0);
          },
        };
        return fn(tx);
      });
    },
    async file(id) {
      const { rows } = await pool.query<{ data: FileEntry }>(
        'SELECT data FROM files WHERE id = $1',
        [id],
      );
      return rows[0]?.data;
    },
    async liveFile(assetId, kind, variant) {
      const { rows } = await pool.query<{ data: FileEntry }>(
        `SELECT data FROM files WHERE asset_id = $1 AND kind = $2 AND variant = $3 AND deleted_at IS NULL`,
        [assetId, kind, variant ?? ''],
      );
      return rows[0]?.data;
    },
    async assetChannel(assetId) {
      const { rows } = await pool.query<{ channel_id: string }>(
        'SELECT channel_id FROM files WHERE asset_id = $1 AND deleted_at IS NULL LIMIT 1',
        [assetId],
      );
      return rows[0]?.channel_id;
    },
    async filesOf(channelId, assetId) {
      const { rows } = await pool.query<{ data: FileEntry }>(
        `SELECT data FROM files WHERE channel_id = $1 AND asset_id = $2 AND deleted_at IS NULL
         ORDER BY kind, variant`,
        [channelId, assetId],
      );
      return rows.map((r) => r.data);
    },
    async replicasOf(fileId) {
      const { rows } = await pool.query<{ data: Replica }>(
        'SELECT data FROM file_replicas WHERE file_id = $1 ORDER BY target_id',
        [fileId],
      );
      return rows.map((r) => r.data);
    },
    async target(id) {
      const { rows } = await pool.query<{ data: StorageTarget }>(
        'SELECT data FROM storage_targets WHERE id = $1',
        [id],
      );
      return rows[0]?.data;
    },
    async targets(channelId) {
      const { rows } = await pool.query<{ data: StorageTarget }>(
        `SELECT data FROM storage_targets WHERE scope = '' OR scope = $1`,
        [channelId ?? ''],
      );
      return rows.map((r) => r.data).sort((a, b) => a.name.localeCompare(b.name));
    },
    async defaultTarget(channelId, tier) {
      const { rows } = await pool.query<{ data: StorageTarget }>(
        `SELECT data FROM storage_targets
          WHERE tier = $1 AND is_default AND enabled AND (scope = $2 OR scope = '')
          ORDER BY (scope = '') LIMIT 1`,
        [tier, channelId],
      );
      return rows[0]?.data;
    },
    async operation(id) {
      const { rows } = await pool.query<{ data: Operation }>(
        'SELECT data FROM operations WHERE id = $1',
        [id],
      );
      return rows[0]?.data;
    },
    async operationsOf(ids) {
      const { rows } = await pool.query<{ data: Operation }>(
        'SELECT data FROM operations WHERE id = ANY($1)',
        [[...ids]],
      );
      return rows.map((r) => r.data);
    },
    async operationsDue(now, limit, lane) {
      const { rows } = await pool.query<{ data: Operation }>(
        `SELECT data FROM operations
          WHERE (state = 'queued' OR (state IN ('failed', 'waiting') AND retry_at <= $1))
            AND data->>'kind' = ANY($3)
          ORDER BY (data->>'kind' IN ('restore', 'repair')) DESC, created_at, id LIMIT $2`,
        [now, limit, kindsOf(lane)],
      );
      return rows.map((r) => r.data);
    },
    async playoutExport(id) {
      const { rows } = await pool.query<{ data: PlayoutExport }>(
        'SELECT data FROM playout_exports WHERE id = $1',
        [id],
      );
      return rows[0]?.data;
    },
    async openPlayoutExports(writing) {
      const { rows } = await pool.query<{ data: PlayoutExport }>(
        `SELECT data FROM playout_exports
          WHERE state IN ('copying', 'publishing')
            AND ($1::text IS NULL OR (destination = $1 AND playlist_key = $2))
          ORDER BY created_at, id`,
        [writing?.destination ?? null, writing?.playlistKey ?? null],
      );
      return rows.map((r) => r.data);
    },
    async playlistOf(exportId) {
      const { rows } = await pool.query<{ playlist: string }>(
        'SELECT playlist FROM playout_exports WHERE id = $1',
        [exportId],
      );
      return rows[0]?.playlist;
    },
    async restore(id) {
      const { rows } = await pool.query<{ data: RestoreRequest }>(
        'SELECT data FROM restore_requests WHERE id = $1',
        [id],
      );
      return rows[0]?.data;
    },
    async openRestores(assetId) {
      const { rows } = await pool.query<{ data: RestoreRequest }>(
        `SELECT data FROM restore_requests
          WHERE state = 'restoring' AND ($1::text IS NULL OR asset_id = $1)
          ORDER BY created_at, id`,
        [assetId ?? null],
      );
      return rows.map((r) => r.data);
    },
    async restores({ channelId, state, limit }) {
      const { rows } = await pool.query<{ data: RestoreRequest }>(
        `SELECT data FROM restore_requests
          WHERE channel_id = $1 AND ($2::text IS NULL OR state = $2)
          ORDER BY created_at DESC, id DESC LIMIT $3`,
        [channelId, state ?? null, limit],
      );
      return rows.map((r) => r.data);
    },
    async restoreBacklog() {
      const { rows } = await pool.query<{ target_id: string; bytes: string }>(
        `SELECT data->>'fromTargetId' AS target_id,
                SUM(GREATEST(0, (data->>'bytesTotal')::bigint - (data->>'bytesDone')::bigint)) AS bytes
           FROM operations
          WHERE state IN ('queued', 'running', 'waiting', 'failed') AND data->>'kind' = 'restore'
          GROUP BY 1`,
      );
      return new Map(rows.map((r) => [r.target_id, Number(r.bytes)]));
    },
    async operationsLapsed(now) {
      const { rows } = await pool.query<{ data: Operation }>(
        `SELECT data FROM operations WHERE state = 'running' AND lease_until < $1`,
        [now],
      );
      return rows.map((r) => r.data);
    },
    async progress(id, holder, bytesDone, leaseUntil) {
      const r = await pool.query(
        `UPDATE operations
            SET lease_until = $1,
                data = jsonb_set(jsonb_set(data, '{bytesDone}', to_jsonb($2::bigint)), '{leaseUntil}', to_jsonb($5::text))
          WHERE id = $3 AND state = 'running' AND holder = $4`,
        // The lease twice: once as the column's timestamptz, once as the ISO string the document
        // keeps — one parameter would be inferred as timestamptz and cast back to a non-ISO text.
        [leaseUntil, bytesDone, id, holder, leaseUntil],
      );
      return r.rowCount === 1;
    },
    async tierPolicy(id) {
      const { rows } = await pool.query<{ data: TierPolicy }>(
        'SELECT data FROM tier_policies WHERE id = $1',
        [id],
      );
      return rows[0]?.data;
    },
    async tierPolicies(channelId) {
      const { rows } = await pool.query<{ data: TierPolicy }>(
        `SELECT data FROM tier_policies WHERE $1::text IS NULL OR channel_id = $1
          ORDER BY channel_id, data->>'name', id`,
        [channelId ?? null],
      );
      return rows.map((r) => r.data);
    },
    async tierCandidates({ channelId, kinds, tiers, after, givenUpSince, limit }) {
      const { rows } = await pool.query<{ data: FileEntry }>(
        `SELECT f.data FROM files f
          WHERE f.channel_id = $1 AND f.deleted_at IS NULL AND f.kind = ANY($2) AND f.id > $3
            AND f.data->'storage'->>'tier' = ANY($4)
            AND f.data->'storage'->>'status' = 'available'
            AND NOT EXISTS (
              SELECT 1 FROM operations o
               WHERE o.data->>'fileId' = f.id
                 AND (o.state IN ('queued', 'running', 'waiting', 'failed')
                      OR (o.state = 'dead-letter' AND o.data->>'updatedAt' > $5)))
          ORDER BY f.id LIMIT $6`,
        [channelId, [...kinds], after ?? '', [...tiers], givenUpSince, limit],
      );
      return rows.map((r) => r.data);
    },
    async plannedMoves(channelId) {
      const { rows } = await pool.query<{ n: string }>(
        `SELECT count(*) AS n FROM operations
          WHERE state IN ('queued', 'running', 'waiting', 'failed') AND channel_id = $1
            AND data ? 'policyId'`,
        [channelId],
      );
      return Number(rows[0]?.n ?? 0);
    },
    async airingsOf(channelId, assetIds) {
      const { rows } = await pool.query<{
        asset_id: string;
        starts_at: Date;
        ends_at: Date;
        rendition: string | null;
      }>(
        `SELECT asset_id, starts_at, ends_at, rendition FROM airings
          WHERE channel_id = $1 AND asset_id = ANY($2) ORDER BY starts_at, schedule_id, position`,
        [channelId, [...assetIds]],
      );
      return rows.map((r) => ({
        assetId: r.asset_id,
        start: r.starts_at.toISOString(),
        end: r.ends_at.toISOString(),
        ...(r.rendition !== null ? { rendition: r.rendition } : {}),
      }));
    },
    async copyToCheck(before, exceptTargets) {
      const { rows } = await pool.query<{ file: FileEntry; replica: Replica | null }>(
        `(SELECT f.data AS file, NULL::jsonb AS replica, f.checked_at FROM files f
           WHERE f.deleted_at IS NULL AND f.data->'storage'->>'status' = 'available'
             AND f.checked_at <= $1 AND NOT (f.target_id = ANY($2))
           ORDER BY f.checked_at LIMIT 1)
         UNION ALL
         (SELECT f.data, r.data, r.checked_at FROM file_replicas r
            JOIN files f ON f.id = r.file_id AND f.deleted_at IS NULL
           WHERE r.checked_at <= $1 AND NOT (r.target_id = ANY($2))
           ORDER BY r.checked_at LIMIT 1)
         ORDER BY checked_at LIMIT 1`,
        [before, [...exceptTargets]],
      );
      const row = rows[0];
      return row && { file: row.file, ...(row.replica ? { replica: row.replica } : {}) };
    },
    async repairable(givenUpSince, limit) {
      const { rows } = await pool.query<{ data: FileEntry }>(
        `SELECT f.data FROM files f
          WHERE f.deleted_at IS NULL AND f.data->'storage'->>'status' = 'quarantined'
            AND EXISTS (SELECT 1 FROM file_replicas r WHERE r.file_id = f.id)
            AND NOT EXISTS (
              SELECT 1 FROM operations o
               WHERE o.data->>'fileId' = f.id
                 AND (o.state IN ('queued', 'running', 'waiting', 'failed')
                      OR (o.state = 'dead-letter' AND o.data->>'kind' = 'repair'
                          AND o.data->>'updatedAt' > $1)))
          ORDER BY f.id LIMIT $2`,
        [givenUpSince, limit],
      );
      return rows.map((r) => r.data);
    },
    async filesToAir({ now, until, givenUpSince, limit }) {
      const { rows } = await pool.query<{ data: FileEntry; airs_at: Date }>(
        `SELECT f.data, min(a.starts_at) AS airs_at
           FROM airings a
           JOIN files f ON f.channel_id = a.channel_id AND f.asset_id = a.asset_id
             AND f.kind = COALESCE(a.rendition, 'broadcast') AND f.variant = ''
             AND f.deleted_at IS NULL
          WHERE a.starts_at > $1 AND a.starts_at <= $2
            AND f.data->'storage'->>'tier' <> 'online'
            AND f.data->'storage'->>'status' = 'available'
            AND NOT EXISTS (
              SELECT 1 FROM operations o
               WHERE o.data->>'fileId' = f.id
                 AND (o.state IN ('queued', 'running', 'waiting', 'failed')
                      OR (o.state = 'dead-letter' AND o.data->>'kind' = 'restore'
                          AND o.data->>'updatedAt' > $3)))
          GROUP BY f.id ORDER BY airs_at, f.id LIMIT $4`,
        [now, until, givenUpSince, limit],
      );
      return rows.map((r) => ({ file: r.data, airsAt: r.airs_at.toISOString() }));
    },
    async retentionOf(assetIds) {
      const { rows } = await pool.query<{
        asset_id: string;
        keep_duration: string | null;
        allowed_count: number | null;
      }>(
        'SELECT asset_id, keep_duration, allowed_count FROM asset_retention WHERE asset_id = ANY($1)',
        [[...assetIds]],
      );
      return rows.map((r) => ({
        assetId: r.asset_id,
        ...(r.keep_duration !== null ? { keepDuration: r.keep_duration } : {}),
        ...(r.allowed_count !== null ? { allowedBroadcastCount: r.allowed_count } : {}),
      }));
    },
    async takeLease(name, holder, now, until) {
      const r = await pool.query(
        `INSERT INTO task_leases (name, holder, lease_until) VALUES ($1, $2, $3)
         ON CONFLICT (name) DO UPDATE SET holder = EXCLUDED.holder, lease_until = EXCLUDED.lease_until
           WHERE task_leases.holder = EXCLUDED.holder OR task_leases.lease_until < $4`,
        [name, holder, until, now],
      );
      return r.rowCount === 1;
    },
    async settings(filter) {
      return settings.list(pool, { area: HSM_SETTINGS_AREA, ...filter });
    },
    async setting(key, level, scopeId) {
      return settings.get(pool, HSM_SETTINGS_AREA, key, level, scopeId);
    },
    async configVersion() {
      const { rows } = await pool.query<{ v: string }>(sumVersions, [HSM_SETTINGS_AREA]);
      return Number(rows[0]?.v ?? 0);
    },
    async close() {
      await pool.end();
    },
  };
}

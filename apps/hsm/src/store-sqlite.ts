// The node:sqlite adapter — the double, held to the same conformance suite as Postgres.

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
import type { FileEntry, Replica } from './file.ts';
import type { PlayoutExport } from './export.ts';
import { kindsOf, type Operation } from './operation.ts';
import type { RestoreRequest } from './restore.ts';
import { HSM_SETTINGS_AREA } from './settings.ts';
import type { HsmStore, HsmTx } from './store.ts';
import type { StorageTarget } from './targets.ts';
import type { TierPolicy } from './tiering.ts';

export const sqliteMigrations: Migration[] = [
  outboxMigration,
  outboxHeadersMigration,
  // The Tier-3 settings table every service with an outbox is given (EP-33.2) — EP-31.10's
  // export destinations are its first (settings.ts).
  settingsMigration,
  {
    id: 'hsm_storage_targets',
    up: `CREATE TABLE IF NOT EXISTS storage_targets (
           id         TEXT PRIMARY KEY,
           channel_id TEXT,
           scope      TEXT NOT NULL,
           tier       TEXT NOT NULL,
           is_default INTEGER NOT NULL,
           enabled    INTEGER NOT NULL,
           version    INTEGER NOT NULL,
           data       TEXT NOT NULL
         );
         -- At most one default per (scope, tier): where new files of that tier go.
         CREATE UNIQUE INDEX IF NOT EXISTS storage_targets_default_idx
           ON storage_targets (scope, tier) WHERE is_default = 1 AND enabled = 1;`,
  },
  {
    id: 'hsm_files',
    up: `CREATE TABLE IF NOT EXISTS files (
           id         TEXT PRIMARY KEY,
           channel_id TEXT NOT NULL,
           asset_id   TEXT NOT NULL,
           kind       TEXT NOT NULL,
           variant    TEXT NOT NULL,
           target_id  TEXT NOT NULL,
           version    INTEGER NOT NULL,
           deleted_at TEXT,
           data       TEXT NOT NULL
         );
         -- One LIVE file per (asset, kind, variant); a deleted row stays for audit.
         CREATE UNIQUE INDEX IF NOT EXISTS files_live_idx
           ON files (asset_id, kind, variant) WHERE deleted_at IS NULL;
         CREATE INDEX IF NOT EXISTS files_asset_idx ON files (channel_id, asset_id);
         CREATE TABLE IF NOT EXISTS file_replicas (
           file_id    TEXT NOT NULL REFERENCES files(id),
           target_id  TEXT NOT NULL,
           channel_id TEXT NOT NULL,
           data       TEXT NOT NULL,
           PRIMARY KEY (file_id, target_id)
         );`,
  },
  {
    id: 'hsm_operations',
    up: `CREATE TABLE IF NOT EXISTS operations (
           id          TEXT PRIMARY KEY,
           channel_id  TEXT NOT NULL,
           state       TEXT NOT NULL,
           holder      TEXT,
           lease_until TEXT,
           retry_at    TEXT,
           created_at  TEXT NOT NULL,
           data        TEXT NOT NULL
         );
         CREATE INDEX IF NOT EXISTS operations_due_idx ON operations (state, retry_at, created_at);`,
  },
  // EP-24.6: the dedup marks of HSM's first broker consumer (`asset.deleted`).
  seenMigration,
  {
    id: 'hsm_restore_requests',
    up: `CREATE TABLE IF NOT EXISTS restore_requests (
           id         TEXT PRIMARY KEY,
           channel_id TEXT NOT NULL,
           asset_id   TEXT NOT NULL,
           state      TEXT NOT NULL,
           version    INTEGER NOT NULL,
           created_at TEXT NOT NULL,
           data       TEXT NOT NULL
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
           id         TEXT PRIMARY KEY,
           channel_id TEXT NOT NULL,
           version    INTEGER NOT NULL,
           data       TEXT NOT NULL
         );
         CREATE INDEX IF NOT EXISTS tier_policies_channel_idx ON tier_policies (channel_id);
         CREATE TABLE IF NOT EXISTS known_schedules (
           schedule_id TEXT PRIMARY KEY,
           channel_id  TEXT NOT NULL,
           version     INTEGER NOT NULL
         );
         CREATE TABLE IF NOT EXISTS airings (
           schedule_id TEXT NOT NULL,
           position    INTEGER NOT NULL,
           channel_id  TEXT NOT NULL,
           asset_id    TEXT NOT NULL,
           starts_at   TEXT NOT NULL,
           ends_at     TEXT NOT NULL,
           PRIMARY KEY (schedule_id, position)
         );
         CREATE INDEX IF NOT EXISTS airings_asset_idx ON airings (channel_id, asset_id);
         CREATE TABLE IF NOT EXISTS asset_retention (
           asset_id      TEXT PRIMARY KEY,
           channel_id    TEXT NOT NULL,
           keep_duration TEXT,
           keep_at       TEXT,
           allowed_count INTEGER,
           allowed_at    TEXT
         );
         CREATE TABLE IF NOT EXISTS task_leases (
           name        TEXT PRIMARY KEY,
           holder      TEXT NOT NULL,
           lease_until TEXT NOT NULL
         );
         CREATE INDEX IF NOT EXISTS operations_file_idx
           ON operations (json_extract(data, '$.fileId'));`,
  },
  {
    // EP-36.4: which file an item airs (null: the broadcast rendition), and finding what airs next.
    id: 'hsm_airing_rendition',
    up: `ALTER TABLE airings ADD COLUMN rendition TEXT;
         CREATE INDEX IF NOT EXISTS airings_start_idx ON airings (starts_at);`,
  },
  {
    // EP-36.5: when each stored copy was last checked, or came to where it is.
    id: 'hsm_sweeps',
    up: `ALTER TABLE files ADD COLUMN checked_at TEXT NOT NULL DEFAULT '';
         UPDATE files SET checked_at =
           COALESCE(json_extract(data, '$.storage.since'), json_extract(data, '$.createdAt'));
         CREATE INDEX IF NOT EXISTS files_checked_idx ON files (checked_at)
           WHERE deleted_at IS NULL AND json_extract(data, '$.storage.status') = 'available';
         CREATE INDEX IF NOT EXISTS files_quarantined_idx ON files (id)
           WHERE deleted_at IS NULL AND json_extract(data, '$.storage.status') = 'quarantined';
         ALTER TABLE file_replicas ADD COLUMN checked_at TEXT NOT NULL DEFAULT '';
         UPDATE file_replicas SET checked_at = json_extract(data, '$.createdAt');
         CREATE INDEX IF NOT EXISTS file_replicas_checked_idx ON file_replicas (checked_at);`,
  },
  {
    // EP-31.7: schedules sent to control rooms.
    id: 'hsm_playout_exports',
    up: `CREATE TABLE IF NOT EXISTS playout_exports (
           id           TEXT PRIMARY KEY,
           channel_id   TEXT NOT NULL,
           destination  TEXT NOT NULL,
           playlist_key TEXT NOT NULL,
           state        TEXT NOT NULL,
           version      INTEGER NOT NULL,
           created_at   TEXT NOT NULL,
           data         TEXT NOT NULL,
           playlist     TEXT NOT NULL
         );
         -- One open export writes a playlist at a destination.
         CREATE UNIQUE INDEX IF NOT EXISTS playout_exports_open_idx
           ON playout_exports (destination, playlist_key) WHERE state IN ('copying', 'publishing');`,
  },
];

/** `?, ?, ?` for an IN list. */
const marks = (values: readonly unknown[]): string => values.map(() => '?').join(', ');

const parse = <T>(row: { data: string } | undefined): T | undefined =>
  row ? (JSON.parse(row.data) as T) : undefined;

export function sqliteHsmStore(path = ':memory:'): HsmStore & { db: Db } {
  const db = openDb(path);
  migrate(db, sqliteMigrations);
  const outbox = new SqliteOutboxStore(db);
  const seen = new SqliteSeenStore(db);
  const settings = new SqliteSettingsTable();
  const configVersion = (): number =>
    Number(
      (
        db
          .prepare('SELECT COALESCE(SUM(version), 0) AS v FROM settings WHERE area = ?')
          .get(HSM_SETTINGS_AREA) as { v: number }
      ).v,
    );

  const writeOp = (op: Operation): unknown[] => [
    op.channelId,
    op.state,
    op.holder ?? null,
    op.leaseUntil ?? null,
    op.retryAt ?? null,
    op.createdAt,
    JSON.stringify(op),
    op.id,
  ];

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
        try {
          const r = db
            .prepare(
              `INSERT INTO files
                 (channel_id, asset_id, kind, variant, target_id, version, deleted_at, data, checked_at, id)
               VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            )
            .run(...(params as (string | number | null)[]));
          return Number(r.changes) === 1;
        } catch (err) {
          if (String((err as Error).message).includes('UNIQUE')) return false;
          throw err;
        }
      }
      const r = db
        .prepare(
          `UPDATE files SET channel_id = ?, asset_id = ?, kind = ?, variant = ?, target_id = ?, version = ?,
             deleted_at = ?, data = ?, checked_at = ? WHERE id = ? AND version = ?`,
        )
        .run(...(params as (string | number | null)[]), ifVersion);
      return Number(r.changes) === 1;
    },
    async putReplica(r) {
      db.prepare(
        `INSERT INTO file_replicas (file_id, target_id, channel_id, data, checked_at)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT (file_id, target_id) DO UPDATE
           SET data = excluded.data, checked_at = excluded.checked_at`,
      ).run(r.fileId, r.targetId, r.channelId, JSON.stringify(r), r.lastVerifiedAt ?? r.createdAt);
    },
    async markChecked({ fileId, replicaOn, path, at, verified }) {
      const verdict = JSON.stringify(verified ? { lastVerifiedAt: at } : {});
      const r =
        replicaOn === undefined
          ? db
              .prepare(
                `UPDATE files SET checked_at = ?, data = json_patch(data, ?)
                  WHERE id = ? AND json_extract(data, '$.storage.path') = ? AND deleted_at IS NULL`,
              )
              .run(at, verdict, fileId, path)
          : db
              .prepare(
                `UPDATE file_replicas SET checked_at = ?, data = json_patch(data, ?)
                  WHERE file_id = ? AND json_extract(data, '$.path') = ? AND target_id = ?`,
              )
              .run(at, verdict, fileId, path, replicaOn);
      return Number(r.changes) === 1;
    },
    async deleteReplicas(fileId) {
      db.prepare('DELETE FROM file_replicas WHERE file_id = ?').run(fileId);
    },
    async deleteReplica(fileId, targetId) {
      db.prepare('DELETE FROM file_replicas WHERE file_id = ? AND target_id = ?').run(
        fileId,
        targetId,
      );
    },
    async putTierPolicy(p, ifVersion) {
      const params = [p.channelId, p.version, JSON.stringify(p), p.id];
      const r =
        ifVersion === undefined
          ? db
              .prepare(
                `INSERT INTO tier_policies (channel_id, version, data, id) VALUES (?, ?, ?, ?)
                 ON CONFLICT (id) DO NOTHING`,
              )
              .run(...params)
          : db
              .prepare(
                `UPDATE tier_policies SET channel_id = ?, version = ?, data = ?
                  WHERE id = ? AND version = ?`,
              )
              .run(...params, ifVersion);
      return Number(r.changes) === 1;
    },
    async putAirings(schedule, airings) {
      const newer = db
        .prepare(
          `INSERT INTO known_schedules (schedule_id, channel_id, version) VALUES (?, ?, ?)
           ON CONFLICT (schedule_id) DO UPDATE SET version = excluded.version
             WHERE known_schedules.version < excluded.version`,
        )
        .run(schedule.id, schedule.channelId, schedule.version);
      if (Number(newer.changes) !== 1) return;
      db.prepare('DELETE FROM airings WHERE schedule_id = ?').run(schedule.id);
      const insert = db.prepare(
        `INSERT INTO airings
           (schedule_id, position, channel_id, asset_id, starts_at, ends_at, rendition)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      );
      airings.forEach((a, i) =>
        insert.run(
          schedule.id,
          i + 1,
          schedule.channelId,
          a.assetId,
          new Date(a.start).toISOString(),
          new Date(a.end).toISOString(),
          a.rendition ?? null,
        ),
      );
    },
    async putRetention({ assetId, channelId, at, keepDuration, allowedBroadcastCount }) {
      db.prepare(
        `INSERT INTO asset_retention
           (asset_id, channel_id, keep_duration, keep_at, allowed_count, allowed_at)
         VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT (asset_id) DO UPDATE SET
           keep_duration = CASE WHEN excluded.keep_at > COALESCE(asset_retention.keep_at, '')
             THEN excluded.keep_duration ELSE asset_retention.keep_duration END,
           keep_at = CASE WHEN excluded.keep_at > COALESCE(asset_retention.keep_at, '')
             THEN excluded.keep_at ELSE asset_retention.keep_at END,
           allowed_count = CASE WHEN excluded.allowed_at > COALESCE(asset_retention.allowed_at, '')
             THEN excluded.allowed_count ELSE asset_retention.allowed_count END,
           allowed_at = CASE WHEN excluded.allowed_at > COALESCE(asset_retention.allowed_at, '')
             THEN excluded.allowed_at ELSE asset_retention.allowed_at END`,
      ).run(
        assetId,
        channelId,
        keepDuration?.value ?? null,
        keepDuration ? new Date(at).toISOString() : null,
        allowedBroadcastCount?.value ?? null,
        allowedBroadcastCount ? new Date(at).toISOString() : null,
      );
    },
    async deleteRetention(assetId) {
      db.prepare('DELETE FROM asset_retention WHERE asset_id = ?').run(assetId);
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
          ? db
              .prepare(
                `INSERT INTO restore_requests (channel_id, asset_id, state, version, created_at, data, id)
                 VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT (id) DO NOTHING`,
              )
              .run(...params)
          : db
              .prepare(
                `UPDATE restore_requests SET channel_id = ?, asset_id = ?, state = ?, version = ?,
                   created_at = ?, data = ? WHERE id = ? AND version = ?`,
              )
              .run(...params, ifVersion);
      return Number(result.changes) === 1;
    },
    async insertPlayoutExport(e, playlist) {
      const r = db
        .prepare(
          `INSERT INTO playout_exports
             (id, channel_id, destination, playlist_key, state, version, created_at, data, playlist)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT DO NOTHING`,
        )
        .run(
          e.id,
          e.channelId,
          e.destination,
          e.playlistKey,
          e.state,
          e.version,
          e.createdAt,
          JSON.stringify(e),
          playlist,
        );
      return Number(r.changes) === 1;
    },
    async putPlayoutExport(e, ifVersion) {
      const r = db
        .prepare(
          `UPDATE playout_exports SET state = ?, version = ?, data = ? WHERE id = ? AND version = ?`,
        )
        .run(e.state, e.version, JSON.stringify(e), e.id, ifVersion);
      return Number(r.changes) === 1;
    },
    async putTarget(t, ifVersion) {
      const params = [
        t.channelId ?? null,
        t.channelId ?? '',
        t.tier,
        t.isDefault ? 1 : 0,
        t.enabled ? 1 : 0,
        t.version,
        JSON.stringify(t),
        t.id,
      ];
      if (ifVersion === undefined) {
        const r = db
          .prepare(
            `INSERT INTO storage_targets (channel_id, scope, tier, is_default, enabled, version, data, id)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT (id) DO NOTHING`,
          )
          .run(...(params as (string | number | null)[]));
        return Number(r.changes) === 1;
      }
      const r = db
        .prepare(
          `UPDATE storage_targets SET channel_id = ?, scope = ?, tier = ?, is_default = ?, enabled = ?,
             version = ?, data = ? WHERE id = ? AND version = ?`,
        )
        .run(...(params as (string | number | null)[]), ifVersion);
      return Number(r.changes) === 1;
    },
    async insertOperation(op) {
      const r = db
        .prepare(
          `INSERT INTO operations (channel_id, state, holder, lease_until, retry_at, created_at, data, id)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT (id) DO NOTHING`,
        )
        .run(...(writeOp(op) as (string | number | null)[]));
      return Number(r.changes) === 1;
    },
    async putOperation(op, ifState, ifHolder) {
      const r = db
        .prepare(
          `UPDATE operations SET channel_id = ?, state = ?, holder = ?, lease_until = ?, retry_at = ?,
             created_at = ?, data = ?
           WHERE id = ? AND state = ? AND (? IS NULL OR holder = ?)`,
        )
        .run(
          ...(writeOp(op) as (string | number | null)[]),
          ifState,
          ifHolder ?? null,
          ifHolder ?? null,
        );
      return Number(r.changes) === 1;
    },
    async markSeen(messageId) {
      return seen.mark(db, messageId);
    },
    async enqueue(record) {
      outbox.enqueue(record);
    },
    async putSetting(row, ifVersion) {
      settings.put(db, { ...row, area: HSM_SETTINGS_AREA }, ifVersion);
      return configVersion();
    },
  };

  return {
    db,
    async transaction(fn) {
      return withTransactionAsync(db, () => fn(tx));
    },
    async file(id) {
      return parse<FileEntry>(
        db.prepare('SELECT data FROM files WHERE id = ?').get(id) as { data: string } | undefined,
      );
    },
    async liveFile(assetId, kind, variant) {
      return parse<FileEntry>(
        db
          .prepare(
            'SELECT data FROM files WHERE asset_id = ? AND kind = ? AND variant = ? AND deleted_at IS NULL',
          )
          .get(assetId, kind, variant ?? '') as { data: string } | undefined,
      );
    },
    async assetChannel(assetId) {
      const row = db
        .prepare('SELECT channel_id FROM files WHERE asset_id = ? AND deleted_at IS NULL LIMIT 1')
        .get(assetId) as { channel_id: string } | undefined;
      return row?.channel_id;
    },
    async filesOf(channelId, assetId) {
      const rows = db
        .prepare(
          `SELECT data FROM files WHERE channel_id = ? AND asset_id = ? AND deleted_at IS NULL
           ORDER BY kind, variant`,
        )
        .all(channelId, assetId) as { data: string }[];
      return rows.map((r) => JSON.parse(r.data) as FileEntry);
    },
    async replicasOf(fileId) {
      const rows = db
        .prepare('SELECT data FROM file_replicas WHERE file_id = ? ORDER BY target_id')
        .all(fileId) as { data: string }[];
      return rows.map((r) => JSON.parse(r.data) as Replica);
    },
    async target(id) {
      return parse<StorageTarget>(
        db.prepare('SELECT data FROM storage_targets WHERE id = ?').get(id) as
          { data: string } | undefined,
      );
    },
    async targets(channelId) {
      const rows = db
        .prepare(`SELECT data FROM storage_targets WHERE scope = '' OR scope = ?`)
        .all(channelId ?? '') as { data: string }[];
      return rows
        .map((r) => JSON.parse(r.data) as StorageTarget)
        .sort((a, b) => a.name.localeCompare(b.name));
    },
    async defaultTarget(channelId, tier) {
      const row = db
        .prepare(
          `SELECT data FROM storage_targets
            WHERE tier = ? AND is_default = 1 AND enabled = 1 AND (scope = ? OR scope = '')
            ORDER BY CASE WHEN scope = '' THEN 1 ELSE 0 END LIMIT 1`,
        )
        .get(tier, channelId) as { data: string } | undefined;
      return parse<StorageTarget>(row);
    },
    async operation(id) {
      return parse<Operation>(
        db.prepare('SELECT data FROM operations WHERE id = ?').get(id) as
          { data: string } | undefined,
      );
    },
    async operationsOf(ids) {
      const rows = db
        .prepare(`SELECT data FROM operations WHERE id IN (${marks(ids)})`)
        .all(...ids) as { data: string }[];
      return rows.map((r) => JSON.parse(r.data) as Operation);
    },
    async operationsDue(now, limit, lane) {
      const kinds = kindsOf(lane);
      const rows = db
        .prepare(
          `SELECT data FROM operations
            WHERE (state = 'queued' OR (state IN ('failed', 'waiting') AND retry_at <= ?))
              AND json_extract(data, '$.kind') IN (${marks(kinds)})
            ORDER BY json_extract(data, '$.kind') IN ('restore', 'repair') DESC, created_at, id
            LIMIT ?`,
        )
        .all(now, ...kinds, limit) as { data: string }[];
      return rows.map((r) => JSON.parse(r.data) as Operation);
    },
    async playoutExport(id) {
      return parse<PlayoutExport>(
        db.prepare('SELECT data FROM playout_exports WHERE id = ?').get(id) as
          { data: string } | undefined,
      );
    },
    async openPlayoutExports(writing) {
      const rows = db
        .prepare(
          `SELECT data FROM playout_exports
            WHERE state IN ('copying', 'publishing')
              AND (? IS NULL OR (destination = ? AND playlist_key = ?))
            ORDER BY created_at, id`,
        )
        .all(
          writing?.destination ?? null,
          writing?.destination ?? null,
          writing?.playlistKey ?? null,
        ) as { data: string }[];
      return rows.map((r) => JSON.parse(r.data) as PlayoutExport);
    },
    async playlistOf(exportId) {
      const row = db.prepare('SELECT playlist FROM playout_exports WHERE id = ?').get(exportId) as
        { playlist: string } | undefined;
      return row?.playlist;
    },
    async restore(id) {
      return parse<RestoreRequest>(
        db.prepare('SELECT data FROM restore_requests WHERE id = ?').get(id) as
          { data: string } | undefined,
      );
    },
    async openRestores(assetId) {
      const rows = db
        .prepare(
          `SELECT data FROM restore_requests
            WHERE state = 'restoring' AND (? IS NULL OR asset_id = ?)
            ORDER BY created_at, id`,
        )
        .all(assetId ?? null, assetId ?? null) as { data: string }[];
      return rows.map((r) => JSON.parse(r.data) as RestoreRequest);
    },
    async restores({ channelId, state, limit }) {
      const rows = db
        .prepare(
          `SELECT data FROM restore_requests
            WHERE channel_id = ? AND (? IS NULL OR state = ?)
            ORDER BY created_at DESC, id DESC LIMIT ?`,
        )
        .all(channelId, state ?? null, state ?? null, limit) as { data: string }[];
      return rows.map((r) => JSON.parse(r.data) as RestoreRequest);
    },
    async restoreBacklog() {
      const rows = db
        .prepare(
          `SELECT json_extract(data, '$.fromTargetId') AS target_id,
                  SUM(MAX(0, json_extract(data, '$.bytesTotal') - json_extract(data, '$.bytesDone'))) AS bytes
             FROM operations
            WHERE state IN ('queued', 'running', 'waiting', 'failed')
              AND json_extract(data, '$.kind') = 'restore'
            GROUP BY 1`,
        )
        .all() as { target_id: string; bytes: number }[];
      return new Map(rows.map((r) => [r.target_id, Number(r.bytes)]));
    },
    async operationsLapsed(now) {
      const rows = db
        .prepare(`SELECT data FROM operations WHERE state = 'running' AND lease_until < ?`)
        .all(now) as { data: string }[];
      return rows.map((r) => JSON.parse(r.data) as Operation);
    },
    async progress(id, holder, bytesDone, leaseUntil) {
      const current = parse<Operation>(
        db
          .prepare(`SELECT data FROM operations WHERE id = ? AND state = 'running' AND holder = ?`)
          .get(id, holder) as { data: string } | undefined,
      );
      if (!current) return false;
      const next: Operation = { ...current, bytesDone, leaseUntil };
      const r = db
        .prepare(
          `UPDATE operations SET lease_until = ?, data = ? WHERE id = ? AND state = 'running' AND holder = ?`,
        )
        .run(leaseUntil, JSON.stringify(next), id, holder);
      return Number(r.changes) === 1;
    },
    async tierPolicy(id) {
      return parse<TierPolicy>(
        db.prepare('SELECT data FROM tier_policies WHERE id = ?').get(id) as
          { data: string } | undefined,
      );
    },
    async tierPolicies(channelId) {
      const rows = db
        .prepare(
          `SELECT data FROM tier_policies WHERE ? IS NULL OR channel_id = ?
            ORDER BY channel_id, json_extract(data, '$.name'), id`,
        )
        .all(channelId ?? null, channelId ?? null) as { data: string }[];
      return rows.map((r) => JSON.parse(r.data) as TierPolicy);
    },
    async tierCandidates({ channelId, kinds, tiers, after, givenUpSince, limit }) {
      const rows = db
        .prepare(
          `SELECT f.data FROM files f
            WHERE f.channel_id = ? AND f.deleted_at IS NULL AND f.kind IN (${marks(kinds)})
              AND f.id > ? AND json_extract(f.data, '$.storage.tier') IN (${marks(tiers)})
              AND json_extract(f.data, '$.storage.status') = 'available'
              AND NOT EXISTS (
                SELECT 1 FROM operations o
                 WHERE json_extract(o.data, '$.fileId') = f.id
                   AND (o.state IN ('queued', 'running', 'waiting', 'failed')
                        OR (o.state = 'dead-letter' AND json_extract(o.data, '$.updatedAt') > ?)))
            ORDER BY f.id LIMIT ?`,
        )
        .all(channelId, ...kinds, after ?? '', ...tiers, givenUpSince, limit) as { data: string }[];
      return rows.map((r) => JSON.parse(r.data) as FileEntry);
    },
    async plannedMoves(channelId) {
      const row = db
        .prepare(
          `SELECT count(*) AS n FROM operations
            WHERE state IN ('queued', 'running', 'waiting', 'failed') AND channel_id = ?
              AND json_extract(data, '$.policyId') IS NOT NULL`,
        )
        .get(channelId) as { n: number };
      return Number(row.n);
    },
    async airingsOf(channelId, assetIds) {
      const rows = db
        .prepare(
          `SELECT asset_id, starts_at, ends_at, rendition FROM airings
            WHERE channel_id = ? AND asset_id IN (${marks(assetIds)})
            ORDER BY starts_at, schedule_id, position`,
        )
        .all(channelId, ...assetIds) as {
        asset_id: string;
        starts_at: string;
        ends_at: string;
        rendition: string | null;
      }[];
      return rows.map((r) => ({
        assetId: r.asset_id,
        start: r.starts_at,
        end: r.ends_at,
        ...(r.rendition !== null ? { rendition: r.rendition } : {}),
      }));
    },
    async copyToCheck(before, exceptTargets) {
      const skip = marks(exceptTargets);
      const row = db
        .prepare(
          `SELECT * FROM (
             SELECT * FROM (
               SELECT f.data AS file, NULL AS replica, f.checked_at FROM files f
                WHERE f.deleted_at IS NULL AND json_extract(f.data, '$.storage.status') = 'available'
                  AND f.checked_at <= ? AND f.target_id NOT IN (${skip})
                ORDER BY f.checked_at LIMIT 1)
             UNION ALL
             SELECT * FROM (
               SELECT f.data, r.data, r.checked_at FROM file_replicas r
                 JOIN files f ON f.id = r.file_id AND f.deleted_at IS NULL
                WHERE r.checked_at <= ? AND r.target_id NOT IN (${skip})
                ORDER BY r.checked_at LIMIT 1))
           ORDER BY checked_at LIMIT 1`,
        )
        .get(before, ...exceptTargets, before, ...exceptTargets) as
        { file: string; replica: string | null } | undefined;
      return (
        row && {
          file: JSON.parse(row.file) as FileEntry,
          ...(row.replica !== null ? { replica: JSON.parse(row.replica) as Replica } : {}),
        }
      );
    },
    async repairable(givenUpSince, limit) {
      const rows = db
        .prepare(
          `SELECT f.data FROM files f
            WHERE f.deleted_at IS NULL AND json_extract(f.data, '$.storage.status') = 'quarantined'
              AND EXISTS (SELECT 1 FROM file_replicas r WHERE r.file_id = f.id)
              AND NOT EXISTS (
                SELECT 1 FROM operations o
                 WHERE json_extract(o.data, '$.fileId') = f.id
                   AND (o.state IN ('queued', 'running', 'waiting', 'failed')
                        OR (o.state = 'dead-letter' AND json_extract(o.data, '$.kind') = 'repair'
                            AND json_extract(o.data, '$.updatedAt') > ?)))
            ORDER BY f.id LIMIT ?`,
        )
        .all(givenUpSince, limit) as { data: string }[];
      return rows.map((r) => JSON.parse(r.data) as FileEntry);
    },
    async filesToAir({ now, until, givenUpSince, limit }) {
      const rows = db
        .prepare(
          `SELECT f.data, min(a.starts_at) AS airs_at
             FROM airings a
             JOIN files f ON f.channel_id = a.channel_id AND f.asset_id = a.asset_id
               AND f.kind = COALESCE(a.rendition, 'broadcast') AND f.variant = ''
               AND f.deleted_at IS NULL
            WHERE a.starts_at > ? AND a.starts_at <= ?
              AND json_extract(f.data, '$.storage.tier') <> 'online'
              AND json_extract(f.data, '$.storage.status') = 'available'
              AND NOT EXISTS (
                SELECT 1 FROM operations o
                 WHERE json_extract(o.data, '$.fileId') = f.id
                   AND (o.state IN ('queued', 'running', 'waiting', 'failed')
                        OR (o.state = 'dead-letter' AND json_extract(o.data, '$.kind') = 'restore'
                            AND json_extract(o.data, '$.updatedAt') > ?)))
            GROUP BY f.id ORDER BY airs_at, f.id LIMIT ?`,
        )
        .all(now, until, givenUpSince, limit) as { data: string; airs_at: string }[];
      return rows.map((r) => ({ file: JSON.parse(r.data) as FileEntry, airsAt: r.airs_at }));
    },
    async retentionOf(assetIds) {
      const rows = db
        .prepare(
          `SELECT asset_id, keep_duration, allowed_count FROM asset_retention
            WHERE asset_id IN (${marks(assetIds)})`,
        )
        .all(...assetIds) as {
        asset_id: string;
        keep_duration: string | null;
        allowed_count: number | null;
      }[];
      return rows.map((r) => ({
        assetId: r.asset_id,
        ...(r.keep_duration !== null ? { keepDuration: r.keep_duration } : {}),
        ...(r.allowed_count !== null ? { allowedBroadcastCount: Number(r.allowed_count) } : {}),
      }));
    },
    async takeLease(name, holder, now, until) {
      const r = db
        .prepare(
          `INSERT INTO task_leases (name, holder, lease_until) VALUES (?, ?, ?)
           ON CONFLICT (name) DO UPDATE SET holder = excluded.holder, lease_until = excluded.lease_until
             WHERE task_leases.holder = excluded.holder OR task_leases.lease_until < ?`,
        )
        .run(name, holder, until, now);
      return Number(r.changes) === 1;
    },
    async settings(filter) {
      return settings.list(db, { area: HSM_SETTINGS_AREA, ...filter });
    },
    async setting(key, level, scopeId) {
      return settings.get(db, HSM_SETTINGS_AREA, key, level, scopeId);
    },
    async configVersion() {
      return configVersion();
    },
    async close() {
      db.close();
    },
  };
}

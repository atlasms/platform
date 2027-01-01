// The node:sqlite adapter — the test double, held to the same conformance suite as Postgres.
//
// Schedules are JSON documents (the header changes shape as v1 adds validation and export state);
// items are COLUMNS, because §3.6 is about indexing them: the reel is what the control room queries.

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
import type { MediaApproval } from './approvals.ts';
import type { ExportProfile } from './export-profiles.ts';
import type { RightsWindow } from './rights.ts';
import type { KnownRundown } from './rundowns.ts';
import type { Schedule, ScheduleItem } from './schedule.ts';
import type { ExportRecord } from './sending.ts';
import { SCHEDULING_SETTINGS_AREA } from './settings.ts';
import { ItemElsewhere, type ScheduleStore, type ScheduleTx } from './store.ts';

export const sqliteMigrations: Migration[] = [
  outboxMigration,
  outboxHeadersMigration,
  {
    id: 'scheduling_schedules',
    up: `CREATE TABLE IF NOT EXISTS schedules (
           id             TEXT PRIMARY KEY,
           channel_id     TEXT NOT NULL,
           broadcast_date TEXT NOT NULL,
           data           TEXT NOT NULL,
           UNIQUE (channel_id, broadcast_date)
         )`,
  },
  {
    id: 'scheduling_items',
    up: `CREATE TABLE IF NOT EXISTS schedule_items (
           id             TEXT PRIMARY KEY,
           schedule_id    TEXT NOT NULL REFERENCES schedules(id) ON DELETE CASCADE,
           channel_id     TEXT NOT NULL,
           broadcast_date TEXT NOT NULL,
           parent_item_id TEXT,
           seq            INTEGER NOT NULL,
           start          TEXT NOT NULL,
           duration_sec   REAL NOT NULL,
           "end"          TEXT NOT NULL,
           data           TEXT NOT NULL
         );
         -- §3.6: the two read patterns. "What is on this day" and "what is on air at T".
         CREATE INDEX IF NOT EXISTS schedule_items_day_idx ON schedule_items (channel_id, broadcast_date, start);
         CREATE INDEX IF NOT EXISTS schedule_items_range_idx ON schedule_items (channel_id, start, "end");`,
  },
  // EP-31: the first broker consumer here brings the seen-mark, and what it keeps — MAM's word on
  // each asset's approval, which validation reads.
  seenMigration,
  {
    id: 'scheduling_media_approvals',
    up: `CREATE TABLE IF NOT EXISTS media_approvals (
           asset_id   TEXT PRIMARY KEY,
           channel_id TEXT NOT NULL,
           data       TEXT NOT NULL
         );
         CREATE INDEX IF NOT EXISTS media_approvals_channel_idx ON media_approvals (channel_id, asset_id);`,
  },
  {
    id: 'scheduling_rights_windows',
    up: `CREATE TABLE IF NOT EXISTS rights_windows (
           id          TEXT PRIMARY KEY,
           channel_id  TEXT NOT NULL,
           asset_id    TEXT,
           category_id TEXT,
           valid_from  TEXT NOT NULL,
           valid_to    TEXT NOT NULL,
           version     INTEGER NOT NULL,
           data        TEXT NOT NULL,
           CHECK ((asset_id IS NULL) <> (category_id IS NULL))
         );
         CREATE INDEX IF NOT EXISTS rights_windows_asset_idx ON rights_windows (channel_id, asset_id);
         CREATE INDEX IF NOT EXISTS rights_windows_category_idx ON rights_windows (channel_id, category_id);`,
  },
  {
    // EP-31.10: how a channel's playlist leaves for its control room (export-profiles.ts).
    id: 'scheduling_export_profiles',
    up: `CREATE TABLE IF NOT EXISTS export_profiles (
           id         TEXT PRIMARY KEY,
           channel_id TEXT NOT NULL,
           name       TEXT NOT NULL,
           version    INTEGER NOT NULL,
           data       TEXT NOT NULL,
           UNIQUE (channel_id, name)
         );`,
  },
  // EP-31.7: what the channel's playout is (settings.ts).
  settingsMigration,
  {
    // EP-31.7: each sending to a control room, and the ids a schedule's playlist keeps.
    id: 'scheduling_export_records',
    up: `CREATE TABLE IF NOT EXISTS export_records (
           id          TEXT PRIMARY KEY,
           channel_id  TEXT NOT NULL,
           schedule_id TEXT NOT NULL REFERENCES schedules(id) ON DELETE CASCADE,
           version     INTEGER NOT NULL,
           created_at  TEXT NOT NULL,
           to_hand     INTEGER NOT NULL,
           data        TEXT NOT NULL,
           request     TEXT NOT NULL
         );
         CREATE INDEX IF NOT EXISTS export_records_schedule_idx
           ON export_records (schedule_id, created_at);
         CREATE INDEX IF NOT EXISTS export_records_to_hand_idx
           ON export_records (created_at) WHERE to_hand = 1;
         CREATE TABLE IF NOT EXISTS playlist_guids (
           schedule_id TEXT NOT NULL REFERENCES schedules(id) ON DELETE CASCADE,
           element     TEXT NOT NULL,
           channel_id  TEXT NOT NULL,
           guid        TEXT NOT NULL,
           PRIMARY KEY (schedule_id, element)
         );`,
  },
  {
    // EP-38.6: the newest hand-off of each of the newsroom's bulletins that was dealt with.
    id: 'scheduling_rundowns',
    up: `CREATE TABLE IF NOT EXISTS schedule_rundowns (
           id         TEXT PRIMARY KEY,
           channel_id TEXT NOT NULL,
           version    INTEGER NOT NULL,
           data       TEXT NOT NULL
         );`,
  },
];

const toItem = (r: { data: string }): ScheduleItem => JSON.parse(r.data) as ScheduleItem;
/** Not ended, and HSM has not taken it. */
const toHand = (r: ExportRecord): boolean => r.state === 'sending' && r.acceptedAt === undefined;

export function sqliteScheduleStore(path = ':memory:'): ScheduleStore & { db: Db } {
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
          .get(SCHEDULING_SETTINGS_AREA) as { v: number }
      ).v,
    );

  const putItem = (item: ScheduleItem, channelId: string, broadcastDate: string): void => {
    const result = db
      .prepare(
        `INSERT INTO schedule_items
         (id, schedule_id, channel_id, broadcast_date, parent_item_id, seq, start, duration_sec, "end", data)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (id) DO UPDATE SET
         parent_item_id = excluded.parent_item_id, seq = excluded.seq, start = excluded.start,
         duration_sec = excluded.duration_sec, "end" = excluded."end", data = excluded.data
       WHERE schedule_id = excluded.schedule_id`,
      )
      .run(
        item.id,
        item.scheduleId,
        channelId,
        broadcastDate,
        item.parentItemId ?? null,
        item.seq,
        item.start,
        item.durationSec,
        item.end,
        JSON.stringify(item),
      );
    if (Number(result.changes) === 0) throw new ItemElsewhere(item.id);
  };
  const header = (scheduleId: string): { channel_id: string; broadcast_date: string } => {
    const row = db
      .prepare('SELECT channel_id, broadcast_date FROM schedules WHERE id = ?')
      .get(scheduleId) as { channel_id: string; broadcast_date: string } | undefined;
    if (!row) throw new Error(`schedule ${scheduleId} does not exist`);
    return row;
  };

  const tx: ScheduleTx = {
    async put(s, ifVersion) {
      if (ifVersion !== undefined) {
        const result = db
          .prepare(
            `UPDATE schedules SET data = ? WHERE id = ? AND json_extract(data, '$.version') = ?`,
          )
          .run(JSON.stringify(s), s.id, ifVersion);
        return Number(result.changes) === 1;
      }
      // An UPSERT, never INSERT OR REPLACE: REPLACE is DELETE + INSERT, and the items cascade on
      // delete — so every header write silently wiped the reel here while Postgres's ON CONFLICT
      // DO UPDATE kept it. The conformance suite is what caught the two adapters disagreeing.
      db.prepare(
        `INSERT INTO schedules (id, channel_id, broadcast_date, data) VALUES (?, ?, ?, ?)
         ON CONFLICT (id) DO UPDATE SET data = excluded.data`,
      ).run(s.id, s.channelId, s.broadcastDate, JSON.stringify(s));
      return true;
    },
    async replaceItems(scheduleId, items) {
      const h = header(scheduleId);
      db.prepare('DELETE FROM schedule_items WHERE schedule_id = ?').run(scheduleId);
      for (const item of items) putItem(item, h.channel_id, h.broadcast_date);
    },
    async putItem(item) {
      const h = header(item.scheduleId);
      putItem(item, h.channel_id, h.broadcast_date);
    },
    async removeItem(scheduleId, itemId) {
      db.prepare(
        'DELETE FROM schedule_items WHERE schedule_id = ? AND (id = ? OR parent_item_id = ?)',
      ).run(scheduleId, itemId, itemId);
    },
    async putRundown(r, ifVersion) {
      const params = [r.channelId, r.version, JSON.stringify(r), r.id];
      const result =
        ifVersion === undefined
          ? db
              .prepare(
                'INSERT INTO schedule_rundowns (channel_id, version, data, id) VALUES (?, ?, ?, ?) ON CONFLICT (id) DO NOTHING',
              )
              .run(...params)
          : db
              .prepare(
                'UPDATE schedule_rundowns SET channel_id = ?, version = ?, data = ? WHERE id = ? AND version = ?',
              )
              .run(...params, ifVersion);
      return Number(result.changes) === 1;
    },
    async enqueue(record) {
      outbox.enqueue(record);
    },
    async markSeen(messageId) {
      return seen.mark(db, messageId);
    },
    async approvalForUpdate(assetId) {
      // sqlite serializes writers; the transaction is the lock.
      const row = db.prepare('SELECT data FROM media_approvals WHERE asset_id = ?').get(assetId) as
        { data: string } | undefined;
      return row ? (JSON.parse(row.data) as MediaApproval) : undefined;
    },
    async putApproval(a, existed) {
      const result = db
        .prepare(
          existed
            ? 'UPDATE media_approvals SET channel_id = ?, data = ? WHERE asset_id = ?'
            : 'INSERT INTO media_approvals (channel_id, data, asset_id) VALUES (?, ?, ?) ON CONFLICT (asset_id) DO NOTHING',
        )
        .run(a.channelId, JSON.stringify(a), a.assetId);
      return Number(result.changes) === 1;
    },
    async putRightsWindow(w, ifVersion) {
      const params = [
        w.channelId,
        w.assetId ?? null,
        w.categoryId ?? null,
        w.validFrom,
        w.validTo,
        w.version,
        JSON.stringify(w),
      ];
      if (ifVersion !== undefined) {
        const result = db
          .prepare(
            `UPDATE rights_windows SET channel_id = ?, asset_id = ?, category_id = ?, valid_from = ?,
               valid_to = ?, version = ?, data = ? WHERE id = ? AND version = ?`,
          )
          .run(...params, w.id, ifVersion);
        return Number(result.changes) === 1;
      }
      const result = db
        .prepare(
          `INSERT INTO rights_windows (channel_id, asset_id, category_id, valid_from, valid_to, version, data, id)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT (id) DO NOTHING`,
        )
        .run(...params, w.id);
      return Number(result.changes) === 1;
    },
    async deleteRightsWindow(id, ifVersion) {
      const result = db
        .prepare('DELETE FROM rights_windows WHERE id = ? AND version = ?')
        .run(id, ifVersion);
      return Number(result.changes) === 1;
    },
    async putExportProfile(p, ifVersion) {
      const params = [p.channelId, p.name, p.version, JSON.stringify(p)];
      const result =
        ifVersion !== undefined
          ? db
              .prepare(
                `UPDATE export_profiles SET channel_id = ?, name = ?, version = ?, data = ?
                 WHERE id = ? AND version = ?`,
              )
              .run(...params, p.id, ifVersion)
          : db
              .prepare(
                `INSERT INTO export_profiles (channel_id, name, version, data, id)
                 VALUES (?, ?, ?, ?, ?) ON CONFLICT (id) DO NOTHING`,
              )
              .run(...params, p.id);
      return Number(result.changes) === 1;
    },
    async deleteExportProfile(id, ifVersion) {
      const result = db
        .prepare('DELETE FROM export_profiles WHERE id = ? AND version = ?')
        .run(id, ifVersion);
      return Number(result.changes) === 1;
    },
    async insertExportRecord(r, request) {
      db.prepare(
        `INSERT INTO export_records
           (id, channel_id, schedule_id, version, created_at, to_hand, data, request)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(
        r.id,
        r.channelId,
        r.scheduleId,
        r.version,
        r.createdAt,
        toHand(r) ? 1 : 0,
        JSON.stringify(r),
        request,
      );
    },
    async putExportRecord(r, ifVersion) {
      const result = db
        .prepare(
          'UPDATE export_records SET version = ?, to_hand = ?, data = ? WHERE id = ? AND version = ?',
        )
        .run(r.version, toHand(r) ? 1 : 0, JSON.stringify(r), r.id, ifVersion);
      return Number(result.changes) === 1;
    },
    async putPlaylistGuids(schedule, guids) {
      const insert = db.prepare(
        `INSERT INTO playlist_guids (schedule_id, element, channel_id, guid) VALUES (?, ?, ?, ?)
         ON CONFLICT (schedule_id, element) DO NOTHING`,
      );
      for (const [element, guid] of guids) {
        insert.run(schedule.id, element, schedule.channelId, guid);
      }
    },
    async putSetting(row, ifVersion) {
      settings.put(db, { ...row, area: SCHEDULING_SETTINGS_AREA }, ifVersion);
      return configVersion();
    },
  };

  return {
    db,
    async transaction(fn) {
      return withTransactionAsync(db, () => fn(tx));
    },
    async get(id) {
      const row = db.prepare('SELECT data FROM schedules WHERE id = ?').get(id) as
        { data: string } | undefined;
      return row ? (JSON.parse(row.data) as Schedule) : undefined;
    },
    async list(channelId, options) {
      const params: (string | number)[] = [channelId];
      let where = 'channel_id = ?';
      if (options.broadcastDate !== undefined) {
        where += ' AND broadcast_date = ?';
        params.push(options.broadcastDate);
      }
      if (options.after !== undefined) {
        where += ' AND id < ?';
        params.push(options.after);
      }
      params.push(options.limit);
      const rows = db
        .prepare(
          `SELECT data FROM schedules WHERE ${where} ORDER BY broadcast_date DESC, id DESC LIMIT ?`,
        )
        .all(...params) as { data: string }[];
      return rows.map((r) => JSON.parse(r.data) as Schedule);
    },
    async byDay(channelId, broadcastDate) {
      const row = db
        .prepare('SELECT data FROM schedules WHERE channel_id = ? AND broadcast_date = ?')
        .get(channelId, broadcastDate) as { data: string } | undefined;
      return row ? (JSON.parse(row.data) as Schedule) : undefined;
    },
    async items(scheduleId) {
      const rows = db
        .prepare('SELECT data FROM schedule_items WHERE schedule_id = ? ORDER BY start, seq')
        .all(scheduleId) as { data: string }[];
      return rows.map(toItem);
    },
    async item(scheduleId, itemId) {
      const row = db
        .prepare('SELECT data FROM schedule_items WHERE schedule_id = ? AND id = ?')
        .get(scheduleId, itemId) as { data: string } | undefined;
      return row ? toItem(row) : undefined;
    },
    async onAir(channelId, from, to) {
      // Overlapping the window: started before it ends, ends after it starts. The range index.
      const rows = db
        .prepare(
          'SELECT data FROM schedule_items WHERE channel_id = ? AND start < ? AND "end" > ? ORDER BY start',
        )
        .all(channelId, to, from) as { data: string }[];
      return rows.map(toItem);
    },
    async approvals(channelId, assetIds) {
      if (assetIds.length === 0) return [];
      const rows = db
        .prepare(
          `SELECT data FROM media_approvals WHERE channel_id = ? AND asset_id IN (${assetIds.map(() => '?').join(', ')})`,
        )
        .all(channelId, ...assetIds) as { data: string }[];
      return rows.map((r) => JSON.parse(r.data) as MediaApproval);
    },
    async rundown(id) {
      const row = db.prepare('SELECT data FROM schedule_rundowns WHERE id = ?').get(id) as
        { data: string } | undefined;
      return row ? (JSON.parse(row.data) as KnownRundown) : undefined;
    },
    async rightsWindow(id) {
      const row = db.prepare('SELECT data FROM rights_windows WHERE id = ?').get(id) as
        { data: string } | undefined;
      return row ? (JSON.parse(row.data) as RightsWindow) : undefined;
    },
    async rightsWindows(channelId, subjects) {
      const assets = subjects?.assetIds ?? [];
      const categories = subjects?.categoryIds ?? [];
      const params: string[] = [channelId];
      let where = 'channel_id = ?';
      if (subjects !== undefined) {
        const any: string[] = [];
        if (assets.length > 0) {
          any.push(`asset_id IN (${assets.map(() => '?').join(', ')})`);
          params.push(...assets);
        }
        if (categories.length > 0) {
          any.push(`category_id IN (${categories.map(() => '?').join(', ')})`);
          params.push(...categories);
        }
        if (any.length === 0) return [];
        where += ` AND (${any.join(' OR ')})`;
      }
      const rows = db
        .prepare(`SELECT data FROM rights_windows WHERE ${where} ORDER BY valid_from, id`)
        .all(...params) as { data: string }[];
      return rows.map((r) => JSON.parse(r.data) as RightsWindow);
    },
    async exportProfile(id) {
      const row = db.prepare('SELECT data FROM export_profiles WHERE id = ?').get(id) as
        { data: string } | undefined;
      return row ? (JSON.parse(row.data) as ExportProfile) : undefined;
    },
    async exportProfiles(channelId) {
      const rows = db
        .prepare('SELECT data FROM export_profiles WHERE channel_id = ? ORDER BY name, id')
        .all(channelId) as { data: string }[];
      return rows.map((r) => JSON.parse(r.data) as ExportProfile);
    },
    async exportRecord(id) {
      const row = db.prepare('SELECT data FROM export_records WHERE id = ?').get(id) as
        { data: string } | undefined;
      return row ? (JSON.parse(row.data) as ExportRecord) : undefined;
    },
    async exportRecords(scheduleId, limit) {
      const rows = db
        .prepare(
          `SELECT data FROM export_records WHERE schedule_id = ?
            ORDER BY created_at DESC, id DESC LIMIT ?`,
        )
        .all(scheduleId, limit) as { data: string }[];
      return rows.map((r) => JSON.parse(r.data) as ExportRecord);
    },
    async exportsToHandOver(madeBefore, limit) {
      const rows = db
        .prepare(
          `SELECT data FROM export_records WHERE to_hand = 1 AND created_at <= ?
            ORDER BY created_at, id LIMIT ?`,
        )
        .all(madeBefore, limit) as { data: string }[];
      return rows.map((r) => JSON.parse(r.data) as ExportRecord);
    },
    async exportRequest(id) {
      const row = db.prepare('SELECT request FROM export_records WHERE id = ?').get(id) as
        { request: string } | undefined;
      return row?.request;
    },
    async playlistGuids(scheduleId) {
      const rows = db
        .prepare('SELECT element, guid FROM playlist_guids WHERE schedule_id = ?')
        .all(scheduleId) as { element: string; guid: string }[];
      return new Map(rows.map((r) => [r.element, r.guid]));
    },
    async settings(filter) {
      return settings.list(db, { area: SCHEDULING_SETTINGS_AREA, ...filter });
    },
    async setting(key, level, scopeId) {
      return settings.get(db, SCHEDULING_SETTINGS_AREA, key, level, scopeId);
    },
    async configVersion() {
      return configVersion();
    },
    async close() {
      db.close();
    },
  };
}

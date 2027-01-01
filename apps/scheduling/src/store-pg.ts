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
  type PgClient,
  type PgPool,
} from '@atlas/data-pg';
import type { MediaApproval } from './approvals.ts';
import type { ExportProfile } from './export-profiles.ts';
import type { RightsWindow } from './rights.ts';
import type { KnownRundown } from './rundowns.ts';
import type { Schedule, ScheduleItem } from './schedule.ts';
import type { ExportRecord } from './sending.ts';
import { SCHEDULING_SETTINGS_AREA } from './settings.ts';
import { ItemElsewhere, type ScheduleStore, type ScheduleTx } from './store.ts';

export const pgMigrations: Migration[] = [
  outboxMigration,
  outboxHeadersMigration,
  {
    id: 'scheduling_schedules',
    up: `CREATE TABLE IF NOT EXISTS schedules (
           id             text PRIMARY KEY,
           channel_id     text NOT NULL,
           broadcast_date date NOT NULL,
           data           jsonb NOT NULL,
           UNIQUE (channel_id, broadcast_date)
         )`,
  },
  {
    id: 'scheduling_items',
    up: `CREATE TABLE IF NOT EXISTS schedule_items (
           id             text PRIMARY KEY,
           schedule_id    text NOT NULL REFERENCES schedules(id) ON DELETE CASCADE,
           channel_id     text NOT NULL,
           broadcast_date date NOT NULL,
           parent_item_id text,
           seq            integer NOT NULL,
           start          timestamptz NOT NULL,
           duration_sec   double precision NOT NULL,
           "end"          timestamptz NOT NULL,
           data           jsonb NOT NULL
         );
         -- §3.6: "what is on this day" and "what is on air at T" are index hits, not derivations.
         CREATE INDEX IF NOT EXISTS schedule_items_day_idx ON schedule_items (channel_id, broadcast_date, start);
         CREATE INDEX IF NOT EXISTS schedule_items_range_idx ON schedule_items (channel_id, start, "end");`,
  },
  // EP-31: the first broker consumer here brings the seen-mark, and MAM's word on each approval.
  seenMigration,
  {
    id: 'scheduling_media_approvals',
    up: `CREATE TABLE IF NOT EXISTS media_approvals (
           asset_id   text PRIMARY KEY,
           channel_id text NOT NULL,
           data       jsonb NOT NULL
         );
         CREATE INDEX IF NOT EXISTS media_approvals_channel_idx ON media_approvals (channel_id, asset_id);`,
  },
  {
    id: 'scheduling_rights_windows',
    up: `CREATE TABLE IF NOT EXISTS rights_windows (
           id          text PRIMARY KEY,
           channel_id  text NOT NULL,
           asset_id    text,
           category_id text,
           valid_from  timestamptz NOT NULL,
           valid_to    timestamptz NOT NULL,
           version     integer NOT NULL,
           data        jsonb NOT NULL,
           CHECK ((asset_id IS NULL) <> (category_id IS NULL))
         );
         CREATE INDEX IF NOT EXISTS rights_windows_asset_idx ON rights_windows (channel_id, asset_id);
         CREATE INDEX IF NOT EXISTS rights_windows_category_idx ON rights_windows (channel_id, category_id);`,
  },
  {
    // EP-31.10: how a channel's playlist leaves for its control room (export-profiles.ts).
    id: 'scheduling_export_profiles',
    up: `CREATE TABLE IF NOT EXISTS export_profiles (
           id         text PRIMARY KEY,
           channel_id text NOT NULL,
           name       text NOT NULL,
           version    integer NOT NULL,
           data       jsonb NOT NULL,
           UNIQUE (channel_id, name)
         );`,
  },
  // EP-31.7: what the channel's playout is (settings.ts).
  settingsMigration,
  {
    // EP-31.7: each sending to a control room, and the ids a schedule's playlist keeps.
    id: 'scheduling_export_records',
    up: `CREATE TABLE IF NOT EXISTS export_records (
           id          text PRIMARY KEY,
           channel_id  text NOT NULL,
           schedule_id text NOT NULL REFERENCES schedules(id) ON DELETE CASCADE,
           version     integer NOT NULL,
           created_at  timestamptz NOT NULL,
           to_hand     boolean NOT NULL,
           data        jsonb NOT NULL,
           request     text NOT NULL
         );
         CREATE INDEX IF NOT EXISTS export_records_schedule_idx
           ON export_records (schedule_id, created_at);
         CREATE INDEX IF NOT EXISTS export_records_to_hand_idx
           ON export_records (created_at) WHERE to_hand;
         CREATE TABLE IF NOT EXISTS playlist_guids (
           schedule_id text NOT NULL REFERENCES schedules(id) ON DELETE CASCADE,
           element     text NOT NULL,
           channel_id  text NOT NULL,
           guid        text NOT NULL,
           PRIMARY KEY (schedule_id, element)
         );`,
  },
  {
    // EP-38.6: the newest hand-off of each of the newsroom's bulletins that was dealt with.
    id: 'scheduling_rundowns',
    up: `CREATE TABLE IF NOT EXISTS schedule_rundowns (
           id         text PRIMARY KEY,
           channel_id text NOT NULL,
           version    integer NOT NULL,
           data       jsonb NOT NULL
         );`,
  },
];

const toItem = (r: { data: ScheduleItem }): ScheduleItem => r.data;
/** Not ended, and HSM has not taken it. */
const toHand = (r: ExportRecord): boolean => r.state === 'sending' && r.acceptedAt === undefined;

export function pgScheduleStore(pool: PgPool): ScheduleStore {
  const outbox = new PgOutboxStore(pool);
  const seen = new PgSeenStore(pool);
  const settings = new PgSettingsTable();
  const sumVersions = 'SELECT COALESCE(SUM(version), 0) AS v FROM settings WHERE area = $1';

  const putItem = async (
    client: PgClient,
    item: ScheduleItem,
    channelId: string,
    broadcastDate: string,
  ): Promise<void> => {
    const result = await client.query(
      `INSERT INTO schedule_items
         (id, schedule_id, channel_id, broadcast_date, parent_item_id, seq, start, duration_sec, "end", data)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
       ON CONFLICT (id) DO UPDATE SET
         parent_item_id = EXCLUDED.parent_item_id, seq = EXCLUDED.seq, start = EXCLUDED.start,
         duration_sec = EXCLUDED.duration_sec, "end" = EXCLUDED."end", data = EXCLUDED.data
       WHERE schedule_items.schedule_id = EXCLUDED.schedule_id`,
      [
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
      ],
    );
    if (result.rowCount === 0) throw new ItemElsewhere(item.id);
  };
  const header = async (
    client: PgClient,
    scheduleId: string,
  ): Promise<{ channel_id: string; broadcast_date: string }> => {
    const { rows } = await client.query<{ channel_id: string; broadcast_date: Date }>(
      'SELECT channel_id, broadcast_date FROM schedules WHERE id = $1',
      [scheduleId],
    );
    const row = rows[0];
    if (!row) throw new Error(`schedule ${scheduleId} does not exist`);
    return { channel_id: row.channel_id, broadcast_date: dateOnly(row.broadcast_date) };
  };

  return {
    async transaction(fn) {
      return withTransaction(pool, async (client) => {
        const tx: ScheduleTx = {
          async put(s, ifVersion) {
            if (ifVersion !== undefined) {
              const result = await client.query(
                `UPDATE schedules SET data = $1 WHERE id = $2 AND (data->>'version')::int = $3`,
                [JSON.stringify(s), s.id, ifVersion],
              );
              return result.rowCount === 1;
            }
            await client.query(
              `INSERT INTO schedules (id, channel_id, broadcast_date, data) VALUES ($1, $2, $3, $4)
               ON CONFLICT (id) DO UPDATE SET data = EXCLUDED.data`,
              [s.id, s.channelId, s.broadcastDate, JSON.stringify(s)],
            );
            return true;
          },
          async replaceItems(scheduleId, items) {
            const h = await header(client, scheduleId);
            await client.query('DELETE FROM schedule_items WHERE schedule_id = $1', [scheduleId]);
            for (const item of items) await putItem(client, item, h.channel_id, h.broadcast_date);
          },
          async putItem(item) {
            const h = await header(client, item.scheduleId);
            await putItem(client, item, h.channel_id, h.broadcast_date);
          },
          async removeItem(scheduleId, itemId) {
            await client.query(
              'DELETE FROM schedule_items WHERE schedule_id = $1 AND (id = $2 OR parent_item_id = $2)',
              [scheduleId, itemId],
            );
          },
          async putRundown(r, ifVersion) {
            const params = [r.channelId, r.version, JSON.stringify(r), r.id];
            const result =
              ifVersion === undefined
                ? await client.query(
                    `INSERT INTO schedule_rundowns (channel_id, version, data, id) VALUES ($1, $2, $3, $4)
                     ON CONFLICT (id) DO NOTHING`,
                    params,
                  )
                : await client.query(
                    `UPDATE schedule_rundowns SET channel_id = $1, version = $2, data = $3
                     WHERE id = $4 AND version = $5`,
                    [...params, ifVersion],
                  );
            return result.rowCount === 1;
          },
          async enqueue(record) {
            await outbox.enqueue(client, record);
          },
          async markSeen(messageId) {
            return seen.mark(client, messageId);
          },
          async approvalForUpdate(assetId) {
            const { rows } = await client.query<{ data: MediaApproval }>(
              'SELECT data FROM media_approvals WHERE asset_id = $1 FOR UPDATE',
              [assetId],
            );
            return rows[0]?.data;
          },
          async putApproval(a, existed) {
            const result = await client.query(
              existed
                ? 'UPDATE media_approvals SET channel_id = $1, data = $2 WHERE asset_id = $3'
                : 'INSERT INTO media_approvals (channel_id, data, asset_id) VALUES ($1, $2, $3) ON CONFLICT (asset_id) DO NOTHING',
              [a.channelId, JSON.stringify(a), a.assetId],
            );
            return result.rowCount === 1;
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
              w.id,
            ];
            const result =
              ifVersion !== undefined
                ? await client.query(
                    `UPDATE rights_windows SET channel_id = $1, asset_id = $2, category_id = $3,
                       valid_from = $4, valid_to = $5, version = $6, data = $7
                     WHERE id = $8 AND version = $9`,
                    [...params, ifVersion],
                  )
                : await client.query(
                    `INSERT INTO rights_windows (channel_id, asset_id, category_id, valid_from, valid_to, version, data, id)
                     VALUES ($1, $2, $3, $4, $5, $6, $7, $8) ON CONFLICT (id) DO NOTHING`,
                    params,
                  );
            return result.rowCount === 1;
          },
          async deleteRightsWindow(id, ifVersion) {
            const result = await client.query(
              'DELETE FROM rights_windows WHERE id = $1 AND version = $2',
              [id, ifVersion],
            );
            return result.rowCount === 1;
          },
          async putExportProfile(p, ifVersion) {
            const params = [p.channelId, p.name, p.version, JSON.stringify(p), p.id];
            const result =
              ifVersion !== undefined
                ? await client.query(
                    `UPDATE export_profiles SET channel_id = $1, name = $2, version = $3, data = $4
                     WHERE id = $5 AND version = $6`,
                    [...params, ifVersion],
                  )
                : await client.query(
                    `INSERT INTO export_profiles (channel_id, name, version, data, id)
                     VALUES ($1, $2, $3, $4, $5) ON CONFLICT (id) DO NOTHING`,
                    params,
                  );
            return result.rowCount === 1;
          },
          async deleteExportProfile(id, ifVersion) {
            const result = await client.query(
              'DELETE FROM export_profiles WHERE id = $1 AND version = $2',
              [id, ifVersion],
            );
            return result.rowCount === 1;
          },
          async insertExportRecord(r, request) {
            await client.query(
              `INSERT INTO export_records
                 (id, channel_id, schedule_id, version, created_at, to_hand, data, request)
               VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
              [
                r.id,
                r.channelId,
                r.scheduleId,
                r.version,
                r.createdAt,
                toHand(r),
                JSON.stringify(r),
                request,
              ],
            );
          },
          async putExportRecord(r, ifVersion) {
            const result = await client.query(
              `UPDATE export_records SET version = $1, to_hand = $2, data = $3
                WHERE id = $4 AND version = $5`,
              [r.version, toHand(r), JSON.stringify(r), r.id, ifVersion],
            );
            return result.rowCount === 1;
          },
          async putPlaylistGuids(schedule, guids) {
            await client.query(
              `INSERT INTO playlist_guids (schedule_id, channel_id, element, guid)
               SELECT $1, $2, * FROM unnest($3::text[], $4::text[])
               ON CONFLICT (schedule_id, element) DO NOTHING`,
              [schedule.id, schedule.channelId, [...guids.keys()], [...guids.values()]],
            );
          },
          async putSetting(row, ifVersion) {
            await settings.put(client, { ...row, area: SCHEDULING_SETTINGS_AREA }, ifVersion);
            // On THIS client: the sum includes the row just written, in the transaction that wrote it.
            const { rows } = await client.query<{ v: string }>(sumVersions, [
              SCHEDULING_SETTINGS_AREA,
            ]);
            return Number(rows[0]?.v ?? 0);
          },
        };
        return fn(tx);
      });
    },
    async get(id) {
      const { rows } = await pool.query<{ data: Schedule }>(
        'SELECT data FROM schedules WHERE id = $1',
        [id],
      );
      return rows[0]?.data;
    },
    async list(channelId, options) {
      const params: (string | number)[] = [channelId];
      let where = 'channel_id = $1';
      if (options.broadcastDate !== undefined) {
        params.push(options.broadcastDate);
        where += ` AND broadcast_date = $${params.length}`;
      }
      if (options.after !== undefined) {
        params.push(options.after);
        where += ` AND id < $${params.length}`;
      }
      params.push(options.limit);
      const { rows } = await pool.query<{ data: Schedule }>(
        `SELECT data FROM schedules WHERE ${where} ORDER BY broadcast_date DESC, id DESC LIMIT $${params.length}`,
        params,
      );
      return rows.map((r) => r.data);
    },
    async byDay(channelId, broadcastDate) {
      const { rows } = await pool.query<{ data: Schedule }>(
        'SELECT data FROM schedules WHERE channel_id = $1 AND broadcast_date = $2',
        [channelId, broadcastDate],
      );
      return rows[0]?.data;
    },
    async items(scheduleId) {
      const { rows } = await pool.query<{ data: ScheduleItem }>(
        'SELECT data FROM schedule_items WHERE schedule_id = $1 ORDER BY start, seq',
        [scheduleId],
      );
      return rows.map(toItem);
    },
    async item(scheduleId, itemId) {
      const { rows } = await pool.query<{ data: ScheduleItem }>(
        'SELECT data FROM schedule_items WHERE schedule_id = $1 AND id = $2',
        [scheduleId, itemId],
      );
      return rows[0] ? toItem(rows[0]) : undefined;
    },
    async onAir(channelId, from, to) {
      const { rows } = await pool.query<{ data: ScheduleItem }>(
        'SELECT data FROM schedule_items WHERE channel_id = $1 AND start < $2 AND "end" > $3 ORDER BY start',
        [channelId, to, from],
      );
      return rows.map(toItem);
    },
    async approvals(channelId, assetIds) {
      if (assetIds.length === 0) return [];
      const { rows } = await pool.query<{ data: MediaApproval }>(
        'SELECT data FROM media_approvals WHERE channel_id = $1 AND asset_id = ANY($2::text[])',
        [channelId, [...assetIds]],
      );
      return rows.map((r) => r.data);
    },
    async exportProfile(id) {
      const { rows } = await pool.query<{ data: ExportProfile }>(
        'SELECT data FROM export_profiles WHERE id = $1',
        [id],
      );
      return rows[0]?.data;
    },
    async exportProfiles(channelId) {
      const { rows } = await pool.query<{ data: ExportProfile }>(
        'SELECT data FROM export_profiles WHERE channel_id = $1 ORDER BY name, id',
        [channelId],
      );
      return rows.map((r) => r.data);
    },
    async exportRecord(id) {
      const { rows } = await pool.query<{ data: ExportRecord }>(
        'SELECT data FROM export_records WHERE id = $1',
        [id],
      );
      return rows[0]?.data;
    },
    async exportRecords(scheduleId, limit) {
      const { rows } = await pool.query<{ data: ExportRecord }>(
        `SELECT data FROM export_records WHERE schedule_id = $1
          ORDER BY created_at DESC, id DESC LIMIT $2`,
        [scheduleId, limit],
      );
      return rows.map((r) => r.data);
    },
    async exportsToHandOver(madeBefore, limit) {
      const { rows } = await pool.query<{ data: ExportRecord }>(
        `SELECT data FROM export_records WHERE to_hand AND created_at <= $1
          ORDER BY created_at, id LIMIT $2`,
        [madeBefore, limit],
      );
      return rows.map((r) => r.data);
    },
    async exportRequest(id) {
      const { rows } = await pool.query<{ request: string }>(
        'SELECT request FROM export_records WHERE id = $1',
        [id],
      );
      return rows[0]?.request;
    },
    async playlistGuids(scheduleId) {
      const { rows } = await pool.query<{ element: string; guid: string }>(
        'SELECT element, guid FROM playlist_guids WHERE schedule_id = $1',
        [scheduleId],
      );
      return new Map(rows.map((r) => [r.element, r.guid]));
    },
    async settings(filter) {
      return settings.list(pool, { area: SCHEDULING_SETTINGS_AREA, ...filter });
    },
    async setting(key, level, scopeId) {
      return settings.get(pool, SCHEDULING_SETTINGS_AREA, key, level, scopeId);
    },
    async configVersion() {
      const { rows } = await pool.query<{ v: string }>(sumVersions, [SCHEDULING_SETTINGS_AREA]);
      return Number(rows[0]?.v ?? 0);
    },
    async rundown(id) {
      const { rows } = await pool.query<{ data: KnownRundown }>(
        'SELECT data FROM schedule_rundowns WHERE id = $1',
        [id],
      );
      return rows[0]?.data;
    },
    async rightsWindow(id) {
      const { rows } = await pool.query<{ data: RightsWindow }>(
        'SELECT data FROM rights_windows WHERE id = $1',
        [id],
      );
      return rows[0]?.data;
    },
    async rightsWindows(channelId, subjects) {
      if (subjects === undefined) {
        const { rows } = await pool.query<{ data: RightsWindow }>(
          'SELECT data FROM rights_windows WHERE channel_id = $1 ORDER BY valid_from, id',
          [channelId],
        );
        return rows.map((r) => r.data);
      }
      const assets = [...(subjects.assetIds ?? [])];
      const categories = [...(subjects.categoryIds ?? [])];
      if (assets.length === 0 && categories.length === 0) return [];
      const { rows } = await pool.query<{ data: RightsWindow }>(
        `SELECT data FROM rights_windows
          WHERE channel_id = $1 AND (asset_id = ANY($2::text[]) OR category_id = ANY($3::text[]))
          ORDER BY valid_from, id`,
        [channelId, assets, categories],
      );
      return rows.map((r) => r.data);
    },
    async close() {
      await pool.end();
    },
  };
}

/** `date` columns come back as a JS Date at local midnight; the model wants YYYY-MM-DD. */
function dateOnly(d: Date | string): string {
  if (typeof d === 'string') return d.slice(0, 10);
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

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
import type { MediaState } from './media.ts';
import { dueAt } from './handoff.ts';
import type { Rundown } from './rundown.ts';
import { sizeOf, type Paragraph } from './script.ts';
import { NEWSROOM_SETTINGS_AREA } from './settings.ts';
import {
  presenceOf,
  scriptFrom,
  searchText,
  type FoundWire,
  type NewsroomStore,
  type NewsroomTx,
  type PresenceRow,
} from './store.ts';
import type { Story } from './story.ts';
import { nameKey, type RundownTemplate } from './template.ts';
import { sortedAt, type WireItem } from './wire.ts';

export const sqliteMigrations: Migration[] = [
  outboxMigration,
  outboxHeadersMigration,
  settingsMigration,
  {
    id: 'newsroom_rundowns_and_stories',
    up: `CREATE TABLE IF NOT EXISTS rundowns (
           id         TEXT PRIMARY KEY,
           channel_id TEXT NOT NULL,
           date       TEXT NOT NULL,
           slot_start TEXT NOT NULL,
           state      TEXT NOT NULL,
           version    INTEGER NOT NULL,
           data       TEXT NOT NULL
         );
         CREATE INDEX IF NOT EXISTS rundowns_slot_idx ON rundowns (channel_id, slot_start DESC, id DESC);
         CREATE INDEX IF NOT EXISTS rundowns_date_idx ON rundowns (channel_id, date);
         CREATE TABLE IF NOT EXISTS stories (
           id         TEXT PRIMARY KEY,
           channel_id TEXT NOT NULL,
           rundown_id TEXT,
           status     TEXT NOT NULL,
           search     TEXT NOT NULL,
           version    INTEGER NOT NULL,
           data       TEXT NOT NULL
         );
         CREATE INDEX IF NOT EXISTS stories_channel_idx ON stories (channel_id, id DESC);
         CREATE INDEX IF NOT EXISTS stories_rundown_idx ON stories (channel_id, rundown_id);`,
  },
  {
    id: 'newsroom_story_assignee',
    up: `ALTER TABLE stories ADD COLUMN assignee TEXT;
         CREATE INDEX IF NOT EXISTS stories_assignee_idx ON stories (channel_id, assignee);`,
  },
  {
    // `scripts` is the order, and the version one paragraph's change moves. Who is present is not
    // part of it: those rows are said again every few seconds and go by their age.
    id: 'newsroom_scripts',
    up: `CREATE TABLE IF NOT EXISTS scripts (
           story_id      TEXT PRIMARY KEY,
           channel_id    TEXT NOT NULL,
           version       INTEGER NOT NULL,
           paragraph_ids TEXT NOT NULL
         );
         CREATE TABLE IF NOT EXISTS paragraphs (
           id         TEXT PRIMARY KEY,
           story_id   TEXT NOT NULL,
           channel_id TEXT NOT NULL,
           words      INTEGER NOT NULL,
           clip_sec   REAL NOT NULL,
           version    INTEGER NOT NULL,
           data       TEXT NOT NULL
         );
         CREATE INDEX IF NOT EXISTS paragraphs_story_idx ON paragraphs (story_id);
         CREATE TABLE IF NOT EXISTS script_presence (
           story_id     TEXT NOT NULL,
           user_id      TEXT NOT NULL,
           session_id   TEXT NOT NULL,
           channel_id   TEXT NOT NULL,
           paragraph_id TEXT,
           at           TEXT NOT NULL,
           PRIMARY KEY (story_id, user_id, session_id)
         );
         CREATE INDEX IF NOT EXISTS script_presence_at_idx ON script_presence (at);`,
  },
  seenMigration,
  {
    id: 'newsroom_media_states',
    up: `CREATE TABLE IF NOT EXISTS media_states (
           asset_id   TEXT PRIMARY KEY,
           channel_id TEXT NOT NULL,
           data       TEXT NOT NULL
         );`,
  },
  {
    // `at` is what the list is by. `item_id` finds the other versions of one item (`newer` below).
    id: 'newsroom_wires',
    up: `CREATE TABLE IF NOT EXISTS wires (
           id               TEXT PRIMARY KEY,
           channel_id       TEXT NOT NULL,
           source           TEXT NOT NULL,
           item_id          TEXT,
           at               TEXT NOT NULL,
           used_in_story_id TEXT,
           search           TEXT NOT NULL,
           version          INTEGER NOT NULL,
           data             TEXT NOT NULL
         );
         CREATE INDEX IF NOT EXISTS wires_at_idx ON wires (channel_id, at DESC, id DESC);
         CREATE INDEX IF NOT EXISTS wires_item_idx ON wires (source, item_id, at, id);`,
  },
  {
    // Where a handed-over bulletin is, and when the clock moves it next (`dueAt`).
    id: 'newsroom_handoffs',
    up: `ALTER TABLE rundowns ADD COLUMN placed_in TEXT;
         ALTER TABLE rundowns ADD COLUMN due_at TEXT;
         CREATE INDEX IF NOT EXISTS rundowns_placed_idx ON rundowns (placed_in) WHERE placed_in IS NOT NULL;
         CREATE INDEX IF NOT EXISTS rundowns_due_idx ON rundowns (due_at) WHERE due_at IS NOT NULL;`,
  },
  {
    id: 'newsroom_rundown_templates',
    up: `CREATE TABLE IF NOT EXISTS rundown_templates (
           id         TEXT PRIMARY KEY,
           channel_id TEXT NOT NULL,
           name_key   TEXT NOT NULL,
           version    INTEGER NOT NULL,
           data       TEXT NOT NULL,
           UNIQUE (channel_id, name_key)
         );`,
  },
];

type Row = { data: string };
const read = <T>(row: Row): T => JSON.parse(row.data) as T;

/** The latest version of the item in `w`, unless that is it. */
const newer = `(SELECT n.id FROM wires n
  WHERE n.channel_id = w.channel_id AND n.source = w.source AND n.item_id = w.item_id
    AND (n.at, n.id) > (w.at, w.id)
  ORDER BY n.at DESC, n.id DESC LIMIT 1) AS newer_id`;
type WireRow = { data: string; newer_id: string | null };
const foundIn = (r: WireRow): FoundWire => ({
  wire: read<WireItem>(r),
  ...(r.newer_id !== null ? { newerId: r.newer_id } : {}),
});

export function sqliteNewsroomStore(path = ':memory:'): NewsroomStore & { db: Db } {
  const db = openDb(path);
  migrate(db, sqliteMigrations);
  const outbox = new SqliteOutboxStore(db);
  const seen = new SqliteSeenStore(db);
  const settings = new SqliteSettingsTable();
  const configVersion = (): number =>
    (
      db
        .prepare('SELECT COALESCE(SUM(version), 0) AS v FROM settings WHERE area = ?')
        .get(NEWSROOM_SETTINGS_AREA) as { v: number }
    ).v;
  const there = (sql: string, params: Param[]): boolean =>
    db.prepare(sql).get(...params) !== undefined;
  type Param = string | number | null;
  /** Whether the statement touched its one row. */
  const wrote = (sql: string, params: Param[]): boolean =>
    Number(db.prepare(sql).run(...params).changes) === 1;
  const all = <T>(sql: string, params: Param[]): T[] =>
    (db.prepare(sql).all(...params) as unknown as Row[]).map((r) => read<T>(r));

  const tx: NewsroomTx = {
    async putRundown(r, ifVersion) {
      const params = [
        r.channelId,
        r.date,
        r.slotStart,
        r.state,
        dueAt(r) === undefined ? null : r.handoff!.placed!.scheduleId,
        dueAt(r) ?? null,
        r.version,
        JSON.stringify(r),
        r.id,
      ];
      return ifVersion === undefined
        ? wrote(
            `INSERT INTO rundowns
               (channel_id, date, slot_start, state, placed_in, due_at, version, data, id)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT (id) DO NOTHING`,
            params,
          )
        : wrote(
            `UPDATE rundowns SET channel_id = ?, date = ?, slot_start = ?, state = ?, placed_in = ?,
               due_at = ?, version = ?, data = ? WHERE id = ? AND version = ?`,
            [...params, ifVersion],
          );
    },
    async deleteRundown(id, ifVersion) {
      return wrote('DELETE FROM rundowns WHERE id = ? AND version = ?', [id, ifVersion]);
    },
    async putStory(s, ifVersion) {
      const params = [
        s.channelId,
        s.rundownId ?? null,
        s.status,
        s.assignee ?? null,
        searchText(s.slug, s.title),
        s.version,
        JSON.stringify(s),
        s.id,
      ];
      return ifVersion === undefined
        ? wrote(
            `INSERT INTO stories
               (channel_id, rundown_id, status, assignee, search, version, data, id)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT (id) DO NOTHING`,
            params,
          )
        : wrote(
            `UPDATE stories SET channel_id = ?, rundown_id = ?, status = ?, assignee = ?, search = ?,
               version = ?, data = ? WHERE id = ? AND version = ?`,
            [...params, ifVersion],
          );
    },
    async deleteStory(id, ifVersion) {
      return wrote('DELETE FROM stories WHERE id = ? AND version = ?', [id, ifVersion]);
    },
    async holdStory(id, version) {
      return there('SELECT 1 FROM stories WHERE id = ? AND version = ?', [id, version]);
    },
    async putScript(s, ifVersion) {
      const params = [
        s.channelId,
        s.version,
        JSON.stringify(s.paragraphs.map((p) => p.id)),
        s.storyId,
      ];
      return ifVersion === undefined
        ? wrote(
            `INSERT INTO scripts (channel_id, version, paragraph_ids, story_id)
             VALUES (?, ?, ?, ?) ON CONFLICT (story_id) DO NOTHING`,
            params,
          )
        : wrote(
            `UPDATE scripts SET channel_id = ?, version = ?, paragraph_ids = ?
             WHERE story_id = ? AND version = ?`,
            [...params, ifVersion],
          );
    },
    async holdScript(storyId, version) {
      return version === 0
        ? !there('SELECT 1 FROM scripts WHERE story_id = ?', [storyId])
        : there('SELECT 1 FROM scripts WHERE story_id = ? AND version = ?', [storyId, version]);
    },
    async deleteScript(storyId, ifVersion) {
      if (!wrote('DELETE FROM scripts WHERE story_id = ? AND version = ?', [storyId, ifVersion])) {
        return false;
      }
      db.prepare('DELETE FROM paragraphs WHERE story_id = ?').run(storyId);
      return true;
    },
    async putParagraph(p, ifVersion) {
      const { words, clipSec } = sizeOf(p);
      const params = [p.storyId, p.channelId, words, clipSec, p.version, JSON.stringify(p), p.id];
      return ifVersion === undefined
        ? wrote(
            `INSERT INTO paragraphs (story_id, channel_id, words, clip_sec, version, data, id)
             VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT (id) DO NOTHING`,
            params,
          )
        : wrote(
            `UPDATE paragraphs SET story_id = ?, channel_id = ?, words = ?, clip_sec = ?,
               version = ?, data = ? WHERE id = ? AND version = ?`,
            [...params, ifVersion],
          );
    },
    async deleteParagraph(id, ifVersion) {
      return wrote('DELETE FROM paragraphs WHERE id = ? AND version = ?', [id, ifVersion]);
    },
    async putTemplate(t, ifVersion) {
      const params = [t.channelId, nameKey(t.name), t.version, JSON.stringify(t), t.id];
      try {
        return ifVersion === undefined
          ? wrote(
              `INSERT INTO rundown_templates (channel_id, name_key, version, data, id)
               VALUES (?, ?, ?, ?, ?) ON CONFLICT DO NOTHING`,
              params,
            )
          : wrote(
              `UPDATE rundown_templates SET channel_id = ?, name_key = ?, version = ?, data = ?
               WHERE id = ? AND version = ?`,
              [...params, ifVersion],
            );
      } catch (err) {
        if (/UNIQUE constraint failed: rundown_templates\./.test(String(err))) return false;
        throw err;
      }
    },
    async deleteTemplate(id, ifVersion) {
      return wrote('DELETE FROM rundown_templates WHERE id = ? AND version = ?', [id, ifVersion]);
    },
    async putWire(w, ifVersion) {
      const params = [
        w.channelId,
        w.source,
        w.itemId ?? null,
        sortedAt(w),
        w.usedInStoryId ?? null,
        searchText(w.headline, w.body),
        w.version,
        JSON.stringify(w),
        w.id,
      ];
      return ifVersion === undefined
        ? wrote(
            `INSERT INTO wires
               (channel_id, source, item_id, at, used_in_story_id, search, version, data, id)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT (id) DO NOTHING`,
            params,
          )
        : wrote(
            `UPDATE wires SET channel_id = ?, source = ?, item_id = ?, at = ?,
               used_in_story_id = ?, search = ?, version = ?, data = ? WHERE id = ? AND version = ?`,
            [...params, ifVersion],
          );
    },
    async markSeen(messageId) {
      return seen.mark(db, messageId);
    },
    async mediaForUpdate(assetId) {
      return all<MediaState>('SELECT data FROM media_states WHERE asset_id = ?', [assetId])[0];
    },
    async putMedia(m, existed) {
      return wrote(
        existed
          ? 'UPDATE media_states SET channel_id = ?, data = ? WHERE asset_id = ?'
          : `INSERT INTO media_states (channel_id, data, asset_id) VALUES (?, ?, ?)
             ON CONFLICT (asset_id) DO NOTHING`,
        [m.channelId, JSON.stringify(m), m.assetId],
      );
    },
    async putSetting(row, ifVersion) {
      settings.put(db, row, ifVersion);
      return configVersion();
    },
    async enqueue(record) {
      outbox.enqueue(record);
    },
  };

  return {
    db,
    async transaction(fn) {
      return await withTransactionAsync(db, () => fn(tx));
    },
    async rundown(id) {
      return all<Rundown>('SELECT data FROM rundowns WHERE id = ?', [id])[0];
    },
    async rundowns(channelId, query) {
      const params: Param[] = [channelId];
      const where = ['channel_id = ?'];
      const and = (sql: string, ...values: Param[]) => {
        where.push(sql);
        params.push(...values);
      };
      if (query.date !== undefined) and('date = ?', query.date);
      if (query.state !== undefined) and('state = ?', query.state);
      if (query.after !== undefined)
        and('(slot_start, id) < (?, ?)', query.after.at, query.after.id);
      return all<Rundown>(
        `SELECT data FROM rundowns WHERE ${where.join(' AND ')}
         ORDER BY slot_start DESC, id DESC LIMIT ?`,
        [...params, query.limit],
      );
    },
    async rundownsById(ids) {
      return all<Rundown>(
        'SELECT data FROM rundowns WHERE id IN (SELECT value FROM json_each(?))',
        [JSON.stringify(ids)],
      );
    },
    async template(id) {
      return all<RundownTemplate>('SELECT data FROM rundown_templates WHERE id = ?', [id])[0];
    },
    async templates(channelId) {
      return all<RundownTemplate>('SELECT data FROM rundown_templates WHERE channel_id = ?', [
        channelId,
      ]);
    },
    async rundownsPlacedIn(scheduleId) {
      return all<Rundown>('SELECT data FROM rundowns WHERE placed_in = ?', [scheduleId]);
    },
    async rundownsDue(by, limit) {
      return all<Rundown>(
        'SELECT data FROM rundowns WHERE due_at <= ? ORDER BY due_at, id LIMIT ?',
        [by, limit],
      );
    },
    async story(id) {
      return all<Story>('SELECT data FROM stories WHERE id = ?', [id])[0];
    },
    async storiesById(ids) {
      return all<Story>('SELECT data FROM stories WHERE id IN (SELECT value FROM json_each(?))', [
        JSON.stringify(ids),
      ]);
    },
    async stories(channelId, query) {
      const params: Param[] = [channelId];
      const where = ['channel_id = ?'];
      const and = (sql: string, ...values: Param[]) => {
        where.push(sql);
        params.push(...values);
      };
      if (query.rundownId === null) and('rundown_id IS NULL');
      else if (query.rundownId !== undefined) and('rundown_id = ?', query.rundownId);
      if (query.status !== undefined) and('status = ?', query.status);
      if (query.assignee !== undefined) and('assignee = ?', query.assignee);
      if (query.q !== undefined) and('instr(search, ?) > 0', query.q.toLowerCase());
      if (query.after !== undefined) and('id < ?', query.after);
      return all<Story>(
        `SELECT data FROM stories WHERE ${where.join(' AND ')} ORDER BY id DESC LIMIT ?`,
        [...params, query.limit],
      );
    },
    async script(storyId) {
      const row = db
        .prepare('SELECT channel_id, version, paragraph_ids FROM scripts WHERE story_id = ?')
        .get(storyId) as { channel_id: string; version: number; paragraph_ids: string } | undefined;
      if (row === undefined) return undefined;
      return scriptFrom(
        {
          storyId,
          channelId: row.channel_id,
          version: row.version,
          paragraphIds: JSON.parse(row.paragraph_ids) as string[],
        },
        all<Paragraph>('SELECT data FROM paragraphs WHERE story_id = ?', [storyId]),
      );
    },
    async scriptVersions(storyIds) {
      const rows = db
        .prepare(
          'SELECT story_id, version FROM scripts WHERE story_id IN (SELECT value FROM json_each(?))',
        )
        .all(JSON.stringify(storyIds)) as { story_id: string; version: number }[];
      return new Map(rows.map((r) => [r.story_id, r.version]));
    },
    async scriptSizes(storyIds) {
      const rows = db
        .prepare(
          `SELECT story_id, SUM(words) AS words, SUM(clip_sec) AS clip_sec FROM paragraphs
           WHERE story_id IN (SELECT value FROM json_each(?)) GROUP BY story_id`,
        )
        .all(JSON.stringify(storyIds)) as { story_id: string; words: number; clip_sec: number }[];
      return new Map(rows.map((r) => [r.story_id, { words: r.words, clipSec: r.clip_sec }]));
    },
    async clips(storyIds) {
      return all<Paragraph>(
        `SELECT p.data AS data FROM scripts s, json_each(s.paragraph_ids) o
         JOIN paragraphs p ON p.id = o.value
         WHERE s.story_id IN (SELECT value FROM json_each(?)) AND p.data ->> 'kind' = 'clip'
         ORDER BY s.story_id, o.key`,
        [JSON.stringify(storyIds)],
      );
    },
    async media(assetIds) {
      return all<MediaState>(
        'SELECT data FROM media_states WHERE asset_id IN (SELECT value FROM json_each(?))',
        [JSON.stringify(assetIds)],
      );
    },
    async wire(id) {
      const row = db.prepare(`SELECT w.data, ${newer} FROM wires w WHERE w.id = ?`).get(id);
      return row && foundIn(row as WireRow);
    },
    async wires(channelId, query) {
      const params: Param[] = [channelId];
      const where = ['w.channel_id = ?'];
      const and = (sql: string, ...values: Param[]) => {
        where.push(sql);
        params.push(...values);
      };
      if (query.source !== undefined) and('w.source = ?', query.source);
      if (query.unused === true) and('w.used_in_story_id IS NULL');
      if (query.q !== undefined) and('instr(w.search, ?) > 0', query.q.toLowerCase());
      if (query.after !== undefined) and('(w.at, w.id) < (?, ?)', query.after.at, query.after.id);
      const rows = db
        .prepare(
          `SELECT w.data, ${newer} FROM wires w WHERE ${where.join(' AND ')}
           ORDER BY w.at DESC, w.id DESC LIMIT ?`,
        )
        .all(...params, query.limit);
      return (rows as WireRow[]).map(foundIn);
    },
    async present(storyId, since) {
      const rows = db
        .prepare(
          `SELECT user_id, session_id, paragraph_id, at FROM script_presence
           WHERE story_id = ? AND at >= ? ORDER BY user_id, session_id`,
        )
        .all(storyId, since) as unknown as PresenceRow[];
      return rows.map(presenceOf);
    },
    async announce(channelId, storyId, here, since) {
      db.prepare('DELETE FROM script_presence WHERE at < ?').run(since);
      db.prepare(
        `INSERT INTO script_presence (story_id, user_id, session_id, channel_id, paragraph_id, at)
         VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT (story_id, user_id, session_id)
         DO UPDATE SET paragraph_id = excluded.paragraph_id, at = excluded.at`,
      ).run(storyId, here.userId, here.sessionId, channelId, here.paragraphId ?? null, here.at);
    },
    async leave(storyId, userId, sessionId) {
      db.prepare(
        'DELETE FROM script_presence WHERE story_id = ? AND user_id = ? AND session_id = ?',
      ).run(storyId, userId, sessionId);
    },
    async settings(filter) {
      return settings.list(db, { area: NEWSROOM_SETTINGS_AREA, ...filter });
    },
    async setting(key, level, scopeId) {
      return settings.get(db, NEWSROOM_SETTINGS_AREA, key, level, scopeId);
    },
    async configVersion() {
      return configVersion();
    },
  };
}

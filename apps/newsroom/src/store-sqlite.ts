// The node:sqlite adapter — the test double, held to the same conformance suite as Postgres.

import {
  migrate,
  openDb,
  outboxHeadersMigration,
  outboxMigration,
  settingsMigration,
  SqliteOutboxStore,
  withTransactionAsync,
  type Db,
  type Migration,
} from '@atlas/data';
import type { Rundown } from './rundown.ts';
import { searchText, type NewsroomStore, type NewsroomTx } from './store.ts';
import type { Story } from './story.ts';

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
];

type Row = { data: string };
const read = <T>(row: Row): T => JSON.parse(row.data) as T;

export function sqliteNewsroomStore(path = ':memory:'): NewsroomStore & { db: Db } {
  const db = openDb(path);
  migrate(db, sqliteMigrations);
  const outbox = new SqliteOutboxStore(db);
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
        r.version,
        JSON.stringify(r),
        r.id,
      ];
      return ifVersion === undefined
        ? wrote(
            `INSERT INTO rundowns (channel_id, date, slot_start, state, version, data, id)
             VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT (id) DO NOTHING`,
            params,
          )
        : wrote(
            `UPDATE rundowns SET channel_id = ?, date = ?, slot_start = ?, state = ?, version = ?,
               data = ? WHERE id = ? AND version = ?`,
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
        searchText(s),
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
        and('(slot_start, id) < (?, ?)', query.after.slotStart, query.after.id);
      return all<Rundown>(
        `SELECT data FROM rundowns WHERE ${where.join(' AND ')}
         ORDER BY slot_start DESC, id DESC LIMIT ?`,
        [...params, query.limit],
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
  };
}

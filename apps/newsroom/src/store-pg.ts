// The Postgres adapter — production. Same port, same conformance suite.
//
// A row is its JSON document plus the columns it is found by. A write names the version it was made
// over in its WHERE, so the check and the write are one statement.

import type { Migration } from '@atlas/data';
import {
  outboxHeadersMigration,
  outboxMigration,
  PgOutboxStore,
  settingsMigration,
  withTransaction,
  type PgPool,
} from '@atlas/data-pg';
import type { Rundown } from './rundown.ts';
import { searchText, type NewsroomStore, type NewsroomTx } from './store.ts';
import type { Story } from './story.ts';

export const pgMigrations: Migration[] = [
  outboxMigration,
  outboxHeadersMigration,
  settingsMigration,
  {
    // `stories.rundown_id` has no foreign key: the rundown's own order says the same thing, and the
    // service writes the two together. A key would only check half of it.
    id: 'newsroom_rundowns_and_stories',
    up: `CREATE TABLE IF NOT EXISTS rundowns (
           id         text PRIMARY KEY,
           channel_id text NOT NULL,
           date       date NOT NULL,
           slot_start timestamptz NOT NULL,
           state      text NOT NULL,
           version    integer NOT NULL,
           data       jsonb NOT NULL
         );
         CREATE INDEX IF NOT EXISTS rundowns_slot_idx ON rundowns (channel_id, slot_start DESC, id DESC);
         CREATE INDEX IF NOT EXISTS rundowns_date_idx ON rundowns (channel_id, date);
         CREATE TABLE IF NOT EXISTS stories (
           id         text PRIMARY KEY,
           channel_id text NOT NULL,
           rundown_id text,
           status     text NOT NULL,
           search     text NOT NULL,
           version    integer NOT NULL,
           data       jsonb NOT NULL
         );
         CREATE INDEX IF NOT EXISTS stories_channel_idx ON stories (channel_id, id DESC);
         CREATE INDEX IF NOT EXISTS stories_rundown_idx ON stories (channel_id, rundown_id);`,
  },
  {
    id: 'newsroom_story_assignee',
    up: `ALTER TABLE stories ADD COLUMN assignee text;
         CREATE INDEX IF NOT EXISTS stories_assignee_idx ON stories (channel_id, assignee);`,
  },
];

export function pgNewsroomStore(pool: PgPool): NewsroomStore {
  const outbox = new PgOutboxStore(pool);

  return {
    async transaction(fn) {
      return await withTransaction(pool, async (client) => {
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
            const result =
              ifVersion === undefined
                ? await client.query(
                    `INSERT INTO rundowns (channel_id, date, slot_start, state, version, data, id)
                     VALUES ($1, $2, $3, $4, $5, $6, $7) ON CONFLICT (id) DO NOTHING`,
                    params,
                  )
                : await client.query(
                    `UPDATE rundowns SET channel_id = $1, date = $2, slot_start = $3, state = $4,
                       version = $5, data = $6 WHERE id = $7 AND version = $8`,
                    [...params, ifVersion],
                  );
            return result.rowCount === 1;
          },
          async deleteRundown(id, ifVersion) {
            const result = await client.query(
              'DELETE FROM rundowns WHERE id = $1 AND version = $2',
              [id, ifVersion],
            );
            return result.rowCount === 1;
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
            const result =
              ifVersion === undefined
                ? await client.query(
                    `INSERT INTO stories
                       (channel_id, rundown_id, status, assignee, search, version, data, id)
                     VALUES ($1, $2, $3, $4, $5, $6, $7, $8) ON CONFLICT (id) DO NOTHING`,
                    params,
                  )
                : await client.query(
                    `UPDATE stories SET channel_id = $1, rundown_id = $2, status = $3, assignee = $4,
                       search = $5, version = $6, data = $7 WHERE id = $8 AND version = $9`,
                    [...params, ifVersion],
                  );
            return result.rowCount === 1;
          },
          async deleteStory(id, ifVersion) {
            const result = await client.query(
              'DELETE FROM stories WHERE id = $1 AND version = $2',
              [id, ifVersion],
            );
            return result.rowCount === 1;
          },
          async enqueue(record) {
            await outbox.enqueue(client, record);
          },
        };
        return await fn(tx);
      });
    },

    async rundown(id) {
      const { rows } = await pool.query<{ data: Rundown }>(
        'SELECT data FROM rundowns WHERE id = $1',
        [id],
      );
      return rows[0]?.data;
    },

    async rundowns(channelId, query) {
      const params: unknown[] = [channelId];
      const where = ['channel_id = $1'];
      const p = (v: unknown) => `$${params.push(v)}`;
      if (query.date !== undefined) where.push(`date = ${p(query.date)}`);
      if (query.state !== undefined) where.push(`state = ${p(query.state)}`);
      if (query.after !== undefined) {
        const { slotStart, id } = query.after;
        where.push(`(slot_start, id) < (${p(slotStart)}::timestamptz, ${p(id)})`);
      }
      const { rows } = await pool.query<{ data: Rundown }>(
        `SELECT data FROM rundowns WHERE ${where.join(' AND ')}
         ORDER BY slot_start DESC, id DESC LIMIT ${p(query.limit)}`,
        params,
      );
      return rows.map((r) => r.data);
    },

    async story(id) {
      const { rows } = await pool.query<{ data: Story }>('SELECT data FROM stories WHERE id = $1', [
        id,
      ]);
      return rows[0]?.data;
    },

    async storiesById(ids) {
      if (ids.length === 0) return [];
      const { rows } = await pool.query<{ data: Story }>(
        'SELECT data FROM stories WHERE id = ANY($1::text[])',
        [[...ids]],
      );
      return rows.map((r) => r.data);
    },

    async stories(channelId, query) {
      const params: unknown[] = [channelId];
      const where = ['channel_id = $1'];
      const p = (v: unknown) => `$${params.push(v)}`;
      if (query.rundownId === null) where.push('rundown_id IS NULL');
      else if (query.rundownId !== undefined) where.push(`rundown_id = ${p(query.rundownId)}`);
      if (query.status !== undefined) where.push(`status = ${p(query.status)}`);
      if (query.assignee !== undefined) where.push(`assignee = ${p(query.assignee)}`);
      if (query.q !== undefined) where.push(`strpos(search, ${p(query.q.toLowerCase())}) > 0`);
      if (query.after !== undefined) where.push(`id < ${p(query.after)}`);
      const { rows } = await pool.query<{ data: Story }>(
        `SELECT data FROM stories WHERE ${where.join(' AND ')} ORDER BY id DESC LIMIT ${p(query.limit)}`,
        params,
      );
      return rows.map((r) => r.data);
    },
  };
}

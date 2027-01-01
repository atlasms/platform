// The Postgres adapter — production. Same port, same conformance suite.
//
// A row is its JSON document plus the columns it is found by. A write names the version it was made
// over in its WHERE, so the check and the write are one statement.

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
  {
    // `scripts` is the order, and the version one paragraph's change moves. Who is present is not
    // part of it: those rows are said again every few seconds and go by their age.
    id: 'newsroom_scripts',
    up: `CREATE TABLE IF NOT EXISTS scripts (
           story_id      text PRIMARY KEY,
           channel_id    text NOT NULL,
           version       integer NOT NULL,
           paragraph_ids jsonb NOT NULL
         );
         CREATE TABLE IF NOT EXISTS paragraphs (
           id         text PRIMARY KEY,
           story_id   text NOT NULL,
           channel_id text NOT NULL,
           words      integer NOT NULL,
           clip_sec   double precision NOT NULL,
           version    integer NOT NULL,
           data       jsonb NOT NULL
         );
         CREATE INDEX IF NOT EXISTS paragraphs_story_idx ON paragraphs (story_id);
         CREATE TABLE IF NOT EXISTS script_presence (
           story_id     text NOT NULL,
           user_id      text NOT NULL,
           session_id   text NOT NULL,
           channel_id   text NOT NULL,
           paragraph_id text,
           at           text NOT NULL,
           PRIMARY KEY (story_id, user_id, session_id)
         );
         CREATE INDEX IF NOT EXISTS script_presence_at_idx ON script_presence (at);`,
  },
  seenMigration,
  {
    id: 'newsroom_media_states',
    up: `CREATE TABLE IF NOT EXISTS media_states (
           asset_id   text PRIMARY KEY,
           channel_id text NOT NULL,
           data       jsonb NOT NULL
         );`,
  },
  {
    // `at` is what the list is by. `item_id` finds the other versions of one item (`newer` below).
    id: 'newsroom_wires',
    up: `CREATE TABLE IF NOT EXISTS wires (
           id               text PRIMARY KEY,
           channel_id       text NOT NULL,
           source           text NOT NULL,
           item_id          text,
           at               timestamptz NOT NULL,
           used_in_story_id text,
           search           text NOT NULL,
           version          integer NOT NULL,
           data             jsonb NOT NULL
         );
         CREATE INDEX IF NOT EXISTS wires_at_idx ON wires (channel_id, at DESC, id DESC);
         CREATE INDEX IF NOT EXISTS wires_item_idx ON wires (source, item_id, at, id);`,
  },
  {
    // Where a handed-over bulletin is, and when the clock moves it next (`dueAt`).
    id: 'newsroom_handoffs',
    up: `ALTER TABLE rundowns ADD COLUMN placed_in text;
         ALTER TABLE rundowns ADD COLUMN due_at timestamptz;
         CREATE INDEX IF NOT EXISTS rundowns_placed_idx ON rundowns (placed_in) WHERE placed_in IS NOT NULL;
         CREATE INDEX IF NOT EXISTS rundowns_due_idx ON rundowns (due_at) WHERE due_at IS NOT NULL;`,
  },
  {
    id: 'newsroom_rundown_templates',
    up: `CREATE TABLE IF NOT EXISTS rundown_templates (
           id         text PRIMARY KEY,
           channel_id text NOT NULL,
           name_key   text NOT NULL,
           version    integer NOT NULL,
           data       jsonb NOT NULL,
           UNIQUE (channel_id, name_key)
         );`,
  },
];

/** The latest version of the item in `w`, unless that is it. */
const newer = `(SELECT n.id FROM wires n
  WHERE n.channel_id = w.channel_id AND n.source = w.source AND n.item_id = w.item_id
    AND (n.at, n.id) > (w.at, w.id)
  ORDER BY n.at DESC, n.id DESC LIMIT 1) AS newer_id`;
type WireRow = { data: WireItem; newer_id: string | null };
const foundIn = (r: WireRow): FoundWire => ({
  wire: r.data,
  ...(r.newer_id !== null ? { newerId: r.newer_id } : {}),
});

export function pgNewsroomStore(pool: PgPool): NewsroomStore {
  const outbox = new PgOutboxStore(pool);
  const seen = new PgSeenStore(pool);
  const settings = new PgSettingsTable();
  const sumVersions = 'SELECT COALESCE(SUM(version), 0) AS v FROM settings WHERE area = $1';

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
              dueAt(r) === undefined ? null : r.handoff!.placed!.scheduleId,
              dueAt(r) ?? null,
              r.version,
              JSON.stringify(r),
              r.id,
            ];
            const result =
              ifVersion === undefined
                ? await client.query(
                    `INSERT INTO rundowns
                       (channel_id, date, slot_start, state, placed_in, due_at, version, data, id)
                     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9) ON CONFLICT (id) DO NOTHING`,
                    params,
                  )
                : await client.query(
                    `UPDATE rundowns SET channel_id = $1, date = $2, slot_start = $3, state = $4,
                       placed_in = $5, due_at = $6, version = $7, data = $8
                     WHERE id = $9 AND version = $10`,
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
              searchText(s.slug, s.title),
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
          // A share lock: writers of two paragraphs hold the story together, and whoever moves the
          // story waits for them, or they for it. Having waited, the version is looked at again.
          async holdStory(id, version) {
            const result = await client.query(
              'SELECT 1 FROM stories WHERE id = $1 AND version = $2 FOR SHARE',
              [id, version],
            );
            return result.rowCount === 1;
          },
          async putScript(s, ifVersion) {
            const params = [
              s.channelId,
              s.version,
              JSON.stringify(s.paragraphs.map((p) => p.id)),
              s.storyId,
            ];
            const result =
              ifVersion === undefined
                ? await client.query(
                    `INSERT INTO scripts (channel_id, version, paragraph_ids, story_id)
                     VALUES ($1, $2, $3, $4) ON CONFLICT (story_id) DO NOTHING`,
                    params,
                  )
                : await client.query(
                    `UPDATE scripts SET channel_id = $1, version = $2, paragraph_ids = $3
                     WHERE story_id = $4 AND version = $5`,
                    [...params, ifVersion],
                  );
            return result.rowCount === 1;
          },
          async holdScript(storyId, version) {
            if (version === 0) {
              const any = await client.query('SELECT 1 FROM scripts WHERE story_id = $1', [
                storyId,
              ]);
              return any.rowCount === 0;
            }
            const result = await client.query(
              'SELECT 1 FROM scripts WHERE story_id = $1 AND version = $2 FOR SHARE',
              [storyId, version],
            );
            return result.rowCount === 1;
          },
          async deleteScript(storyId, ifVersion) {
            const result = await client.query(
              'DELETE FROM scripts WHERE story_id = $1 AND version = $2',
              [storyId, ifVersion],
            );
            if (result.rowCount !== 1) return false;
            await client.query('DELETE FROM paragraphs WHERE story_id = $1', [storyId]);
            return true;
          },
          async putParagraph(p, ifVersion) {
            const { words, clipSec } = sizeOf(p);
            const params = [
              p.storyId,
              p.channelId,
              words,
              clipSec,
              p.version,
              JSON.stringify(p),
              p.id,
            ];
            const result =
              ifVersion === undefined
                ? await client.query(
                    `INSERT INTO paragraphs (story_id, channel_id, words, clip_sec, version, data, id)
                     VALUES ($1, $2, $3, $4, $5, $6, $7) ON CONFLICT (id) DO NOTHING`,
                    params,
                  )
                : await client.query(
                    `UPDATE paragraphs SET story_id = $1, channel_id = $2, words = $3, clip_sec = $4,
                       version = $5, data = $6 WHERE id = $7 AND version = $8`,
                    [...params, ifVersion],
                  );
            return result.rowCount === 1;
          },
          async deleteParagraph(id, ifVersion) {
            const result = await client.query(
              'DELETE FROM paragraphs WHERE id = $1 AND version = $2',
              [id, ifVersion],
            );
            return result.rowCount === 1;
          },
          async putTemplate(t, ifVersion) {
            const params = [t.channelId, nameKey(t.name), t.version, JSON.stringify(t), t.id];
            try {
              const result =
                ifVersion === undefined
                  ? await client.query(
                      `INSERT INTO rundown_templates (channel_id, name_key, version, data, id)
                       VALUES ($1, $2, $3, $4, $5) ON CONFLICT DO NOTHING`,
                      params,
                    )
                  : await client.query(
                      `UPDATE rundown_templates SET channel_id = $1, name_key = $2, version = $3,
                         data = $4 WHERE id = $5 AND version = $6`,
                      [...params, ifVersion],
                    );
              return result.rowCount === 1;
            } catch (err) {
              // The name was taken meanwhile. The transaction is lost, and whoever asked gives it up.
              if ((err as { code?: string }).code === '23505') return false;
              throw err;
            }
          },
          async deleteTemplate(id, ifVersion) {
            const result = await client.query(
              'DELETE FROM rundown_templates WHERE id = $1 AND version = $2',
              [id, ifVersion],
            );
            return result.rowCount === 1;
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
            const result =
              ifVersion === undefined
                ? await client.query(
                    `INSERT INTO wires
                       (channel_id, source, item_id, at, used_in_story_id, search, version, data, id)
                     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9) ON CONFLICT (id) DO NOTHING`,
                    params,
                  )
                : await client.query(
                    `UPDATE wires SET channel_id = $1, source = $2, item_id = $3, at = $4,
                       used_in_story_id = $5, search = $6, version = $7, data = $8
                     WHERE id = $9 AND version = $10`,
                    [...params, ifVersion],
                  );
            return result.rowCount === 1;
          },
          async markSeen(messageId) {
            return await seen.mark(client, messageId);
          },
          async mediaForUpdate(assetId) {
            const { rows } = await client.query<{ data: MediaState }>(
              'SELECT data FROM media_states WHERE asset_id = $1 FOR UPDATE',
              [assetId],
            );
            return rows[0]?.data;
          },
          async putMedia(m, existed) {
            const result = await client.query(
              existed
                ? 'UPDATE media_states SET channel_id = $1, data = $2 WHERE asset_id = $3'
                : `INSERT INTO media_states (channel_id, data, asset_id) VALUES ($1, $2, $3)
                   ON CONFLICT (asset_id) DO NOTHING`,
              [m.channelId, JSON.stringify(m), m.assetId],
            );
            return result.rowCount === 1;
          },
          async putSetting(row, ifVersion) {
            await settings.put(client, row, ifVersion);
            // On this client: the sum includes the row just written.
            const { rows } = await client.query<{ v: string }>(sumVersions, [
              NEWSROOM_SETTINGS_AREA,
            ]);
            return Number(rows[0]?.v ?? 0);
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
        const { at, id } = query.after;
        where.push(`(slot_start, id) < (${p(at)}::timestamptz, ${p(id)})`);
      }
      const { rows } = await pool.query<{ data: Rundown }>(
        `SELECT data FROM rundowns WHERE ${where.join(' AND ')}
         ORDER BY slot_start DESC, id DESC LIMIT ${p(query.limit)}`,
        params,
      );
      return rows.map((r) => r.data);
    },

    async rundownsById(ids) {
      if (ids.length === 0) return [];
      const { rows } = await pool.query<{ data: Rundown }>(
        'SELECT data FROM rundowns WHERE id = ANY($1::text[])',
        [[...ids]],
      );
      return rows.map((r) => r.data);
    },

    async template(id) {
      const { rows } = await pool.query<{ data: RundownTemplate }>(
        'SELECT data FROM rundown_templates WHERE id = $1',
        [id],
      );
      return rows[0]?.data;
    },

    async templates(channelId) {
      const { rows } = await pool.query<{ data: RundownTemplate }>(
        'SELECT data FROM rundown_templates WHERE channel_id = $1',
        [channelId],
      );
      return rows.map((r) => r.data);
    },

    async rundownsPlacedIn(scheduleId) {
      const { rows } = await pool.query<{ data: Rundown }>(
        'SELECT data FROM rundowns WHERE placed_in = $1',
        [scheduleId],
      );
      return rows.map((r) => r.data);
    },

    async rundownsDue(by, limit) {
      const { rows } = await pool.query<{ data: Rundown }>(
        'SELECT data FROM rundowns WHERE due_at <= $1 ORDER BY due_at, id LIMIT $2',
        [by, limit],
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

    // One statement, so one moment: the order and the paragraphs are never of two versions.
    async script(storyId) {
      const { rows } = await pool.query<{
        channel_id: string;
        version: number;
        paragraph_ids: string[];
        paragraphs: Paragraph[];
      }>(
        `SELECT s.channel_id, s.version, s.paragraph_ids,
                COALESCE((SELECT jsonb_agg(p.data) FROM paragraphs p WHERE p.story_id = s.story_id),
                         '[]'::jsonb) AS paragraphs
         FROM scripts s WHERE s.story_id = $1`,
        [storyId],
      );
      const row = rows[0];
      if (row === undefined) return undefined;
      const { channel_id: channelId, version, paragraph_ids: paragraphIds, paragraphs } = row;
      return scriptFrom({ storyId, channelId, version, paragraphIds }, paragraphs);
    },

    async scriptVersions(storyIds) {
      const { rows } = await pool.query<{ story_id: string; version: number }>(
        'SELECT story_id, version FROM scripts WHERE story_id = ANY($1::text[])',
        [[...storyIds]],
      );
      return new Map(rows.map((r) => [r.story_id, r.version]));
    },

    async scriptSizes(storyIds) {
      const { rows } = await pool.query<{ story_id: string; words: number; clip_sec: number }>(
        `SELECT story_id, SUM(words)::integer AS words, SUM(clip_sec) AS clip_sec FROM paragraphs
         WHERE story_id = ANY($1::text[]) GROUP BY story_id`,
        [[...storyIds]],
      );
      return new Map(rows.map((r) => [r.story_id, { words: r.words, clipSec: r.clip_sec }]));
    },

    async clips(storyIds) {
      const { rows } = await pool.query<{ data: Paragraph }>(
        `SELECT p.data FROM scripts s
         CROSS JOIN LATERAL jsonb_array_elements_text(s.paragraph_ids) WITH ORDINALITY AS o (id, n)
         JOIN paragraphs p ON p.id = o.id
         WHERE s.story_id = ANY($1::text[]) AND p.data ->> 'kind' = 'clip'
         ORDER BY s.story_id, o.n`,
        [[...storyIds]],
      );
      return rows.map((r) => r.data);
    },

    async media(assetIds) {
      if (assetIds.length === 0) return [];
      const { rows } = await pool.query<{ data: MediaState }>(
        'SELECT data FROM media_states WHERE asset_id = ANY($1::text[])',
        [[...assetIds]],
      );
      return rows.map((r) => r.data);
    },

    async wire(id) {
      const { rows } = await pool.query<WireRow>(
        `SELECT w.data, ${newer} FROM wires w WHERE w.id = $1`,
        [id],
      );
      return rows[0] && foundIn(rows[0]);
    },

    async wires(channelId, query) {
      const params: unknown[] = [channelId];
      const where = ['w.channel_id = $1'];
      const p = (v: unknown) => `$${params.push(v)}`;
      if (query.source !== undefined) where.push(`w.source = ${p(query.source)}`);
      if (query.unused === true) where.push('w.used_in_story_id IS NULL');
      if (query.q !== undefined) where.push(`strpos(w.search, ${p(query.q.toLowerCase())}) > 0`);
      if (query.after !== undefined) {
        const { at, id } = query.after;
        where.push(`(w.at, w.id) < (${p(at)}::timestamptz, ${p(id)})`);
      }
      const { rows } = await pool.query<WireRow>(
        `SELECT w.data, ${newer} FROM wires w WHERE ${where.join(' AND ')}
         ORDER BY w.at DESC, w.id DESC LIMIT ${p(query.limit)}`,
        params,
      );
      return rows.map(foundIn);
    },

    async present(storyId, since) {
      const { rows } = await pool.query<PresenceRow>(
        `SELECT user_id, session_id, paragraph_id, at FROM script_presence
         WHERE story_id = $1 AND at >= $2 ORDER BY user_id, session_id`,
        [storyId, since],
      );
      return rows.map(presenceOf);
    },

    async announce(channelId, storyId, here, since) {
      await pool.query('DELETE FROM script_presence WHERE at < $1', [since]);
      await pool.query(
        `INSERT INTO script_presence (story_id, user_id, session_id, channel_id, paragraph_id, at)
         VALUES ($1, $2, $3, $4, $5, $6) ON CONFLICT (story_id, user_id, session_id)
         DO UPDATE SET paragraph_id = excluded.paragraph_id, at = excluded.at`,
        [storyId, here.userId, here.sessionId, channelId, here.paragraphId ?? null, here.at],
      );
    },

    async leave(storyId, userId, sessionId) {
      await pool.query(
        'DELETE FROM script_presence WHERE story_id = $1 AND user_id = $2 AND session_id = $3',
        [storyId, userId, sessionId],
      );
    },

    async settings(filter) {
      return await settings.list(pool, { area: NEWSROOM_SETTINGS_AREA, ...filter });
    },

    async setting(key, level, scopeId) {
      return await settings.get(pool, NEWSROOM_SETTINGS_AREA, key, level, scopeId);
    },

    async configVersion() {
      const { rows } = await pool.query<{ v: string }>(sumVersions, [NEWSROOM_SETTINGS_AREA]);
      return Number(rows[0]?.v ?? 0);
    },
  };
}

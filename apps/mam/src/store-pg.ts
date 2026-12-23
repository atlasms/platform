// The Postgres AssetStore — what actually gets deployed
// ([02-system-architecture.md §270](../../../docs/architecture/02-system-architecture.md)).
//
// Held to the same conformance suite as the sqlite adapter, because the properties MAM depends on
// (tenant isolation, outbox atomicity) are properties of the adapter, not of the service.

import type { ShotListItem } from './shotlist.ts';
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
import type { Asset } from './asset.ts';
import type { Category } from './category.ts';
import type { EditProject } from './edit-project.ts';
import type { FieldSchema } from './field-schema.ts';
import type { FileRef } from './file.ts';
import type { Verdict } from './verdict.ts';
import {
  CategoryPathTaken,
  StaleCategory,
  StaleEditProject,
  StaleFile,
  StalePerson,
  StaleSchema,
  StaleTerm,
  StaleWrite,
  TermKeyTaken,
  type AssetStore,
  type AssetTx,
} from './store.ts';
import type { Person } from './person.ts';
import type { MediaTypeRow } from './media-types.ts';
import type { VocabularyTerm } from './vocabulary.ts';
import type { Tag } from './tag.ts';

interface TagRow {
  id: string;
  channel_id: string;
  label: string;
  normalized: string;
}

/**
 * Neutralise LIKE's own wildcards in a user-supplied prefix.
 *
 * A query of `50%` must look for terms starting with "50%", not "terms starting with 50 followed by
 * anything" — and `_` is a single-character wildcard that is even easier to type by accident. The
 * tokenizer strips punctuation, so neither can reach here today; escaping anyway costs one line
 * and removes the dependency of one module's correctness on another module's character class.
 */
function escapeLikePrefix(prefix: string): string {
  return prefix.replace(/([\\%_])/g, '\\$1');
}

const toTag = (r: TagRow): Tag => ({
  id: r.id,
  channelId: r.channel_id,
  label: r.label,
  normalized: r.normalized,
});

/**
 * `channel_id` and `state` are real columns; everything else is the document.
 *
 * They are the two things every query filters on, and the two things that must never disagree with
 * the record — so they are written from the asset on every upsert rather than maintained
 * separately. Extensible per-media-type metadata (EP-17.2) will be its own document beside this.
 */
export const pgAssetsMigration: Migration = {
  id: 'mam_assets',
  up: `CREATE TABLE IF NOT EXISTS assets (
         id         text PRIMARY KEY,
         channel_id text NOT NULL,
         state      text NOT NULL,
         data       jsonb NOT NULL,
         updated_at timestamptz NOT NULL DEFAULT now()
       );
       CREATE INDEX IF NOT EXISTS assets_channel_idx ON assets (channel_id, state);`,
};

/**
 * The extensible document (EP-17.2), and the operator-defined schemas that govern it.
 *
 * `asset_extended` is its own table rather than a column on `assets`: it can grow without bound,
 * and most reads — a catalogue listing, a lifecycle check — do not want it.
 */
export const pgExtendedMigration: Migration = {
  id: 'mam_asset_extended',
  up: `CREATE TABLE IF NOT EXISTS asset_extended (
         asset_id   text PRIMARY KEY,
         channel_id text NOT NULL,
         data       jsonb NOT NULL,
         updated_at timestamptz NOT NULL DEFAULT now()
       );
       CREATE TABLE IF NOT EXISTS field_schemas (
         id            text PRIMARY KEY,
         channel_id    text NOT NULL,
         media_type    text NOT NULL,
         category_path text,
         fields        jsonb NOT NULL
       );
       CREATE INDEX IF NOT EXISTS field_schemas_channel_idx
         ON field_schemas (channel_id, media_type);`,
};

/**
 * Free-form tags and the asset join (EP-17.3).
 *
 * `(channel_id, normalized)` is UNIQUE and load-bearing: it is what makes "the same tag" a database
 * fact rather than a convention two adapters each implement. Without it, concurrent taggers mint
 * duplicate rows for one keyword and the tag cloud slowly fills with near-identical entries.
 *
 * `asset_tags` is indexed on `(tag_id, asset_id)` as well as its primary key — the reverse
 * direction, "which assets carry this tag", is what FR-TAX-6 asks for and what EP-17.4's query will
 * run. The index belongs with the table, not with the reader that arrives later.
 */
export const pgTagsMigration: Migration = {
  id: 'mam_tags',
  up: `CREATE TABLE IF NOT EXISTS tags (
         id         text PRIMARY KEY,
         channel_id text NOT NULL,
         label      text NOT NULL,
         normalized text NOT NULL
       );
       CREATE UNIQUE INDEX IF NOT EXISTS tags_identity_idx ON tags (channel_id, normalized);
       CREATE TABLE IF NOT EXISTS asset_tags (
         asset_id text NOT NULL,
         tag_id   text NOT NULL,
         PRIMARY KEY (asset_id, tag_id)
       );
       CREATE INDEX IF NOT EXISTS asset_tags_tag_idx ON asset_tags (tag_id, asset_id);`,
};

/**
 * The simple-search term index (EP-17.4).
 *
 * `(asset_id, term)` as PRIMARY KEY is load-bearing, not tidiness: the query counts matches per
 * asset to decide whether every term was found, and a duplicated row would let one term satisfy
 * that count twice.
 *
 * TWO indexes on `(channel_id, term)` deliberately. The first serves equality; the second carries
 * `text_pattern_ops`, which is what lets a prefix `LIKE 'foo%'` use a btree in a database whose
 * collation is not C. Without it Postgres falls back to a sequential scan on exactly the query an
 * editor types most — the half-finished word — and the failure shows up as latency at library
 * scale rather than as a wrong answer.
 */
/**
 * MAM's reference-data version (EP-04.8).
 *
 * ONE row, pinned by a CHECK — a version table that can grow rows is a version table that will,
 * and then "the" config version is a question about which row you read.
 */
export const pgConfigMigration: Migration = {
  id: 'mam_config',
  up: `CREATE TABLE IF NOT EXISTS mam_config (
         id      integer PRIMARY KEY CHECK (id = 1),
         version bigint NOT NULL
       );
       INSERT INTO mam_config (id, version) VALUES (1, 1) ON CONFLICT (id) DO NOTHING;`,
};

export const pgSearchMigration: Migration = {
  id: 'mam_search',
  up: `CREATE TABLE IF NOT EXISTS asset_search (
         asset_id   text NOT NULL,
         channel_id text NOT NULL,
         term       text NOT NULL,
         PRIMARY KEY (asset_id, term)
       );
       CREATE INDEX IF NOT EXISTS asset_search_term_idx
         ON asset_search (channel_id, term, asset_id);
       CREATE INDEX IF NOT EXISTS asset_search_prefix_idx
         ON asset_search (channel_id, term text_pattern_ops);`,
};

// The FileRef mirror (EP-17.8): one row per (asset, kind, variant), the document alongside the
// columns the reads and the uniqueness need. `channel_id` like every row.
export const pgFilesMigration: Migration = {
  id: 'mam_files',
  up: `CREATE TABLE IF NOT EXISTS asset_files (
         id         text PRIMARY KEY,
         channel_id text NOT NULL,
         asset_id   text NOT NULL,
         kind       text NOT NULL,
         variant    text NOT NULL DEFAULT '',
         data       jsonb NOT NULL,
         UNIQUE (asset_id, kind, variant)
       );
       CREATE INDEX IF NOT EXISTS asset_files_asset_idx ON asset_files (asset_id, kind, variant);`,
};

// The category tree (#260). `text_pattern_ops` so a subtree is an index range scan on the path
// prefix whatever the database collation; the assets' categoryId by expression for the browse tree.
export const pgCategoriesMigration: Migration = {
  id: 'mam_categories',
  up: `CREATE TABLE IF NOT EXISTS categories (
         id         text PRIMARY KEY,
         channel_id text NOT NULL,
         parent_id  text,
         path       text NOT NULL,
         data       jsonb NOT NULL,
         CONSTRAINT categories_channel_path_key UNIQUE (channel_id, path)
       );
       CREATE INDEX IF NOT EXISTS categories_path_idx
         ON categories (channel_id, path text_pattern_ops);
       CREATE INDEX IF NOT EXISTS assets_category_idx
         ON assets (channel_id, (data->>'categoryId'));`,
};

// Controlled vocabularies (EP-28.3): one table for every flat vocabulary, a key unique per
// (channel, vocabulary).
export const pgTermsMigration: Migration = {
  id: 'mam_vocabulary_terms',
  up: `CREATE TABLE IF NOT EXISTS vocabulary_terms (
         id         text PRIMARY KEY,
         channel_id text NOT NULL,
         vocabulary text NOT NULL,
         key        text NOT NULL,
         data       jsonb NOT NULL,
         CONSTRAINT vocabulary_terms_key UNIQUE (channel_id, vocabulary, key)
       );`,
};

// Faceted search (EP-28.6): each asset's effective values, one row per (facet, value).
export const pgFacetsMigration: Migration = {
  id: 'mam_facets',
  up: `CREATE TABLE IF NOT EXISTS asset_facets (
         asset_id   text NOT NULL,
         channel_id text NOT NULL,
         facet      text NOT NULL,
         value      text NOT NULL,
         PRIMARY KEY (asset_id, facet, value)
       );
       CREATE INDEX IF NOT EXISTS asset_facets_value_idx
         ON asset_facets (channel_id, facet, value, asset_id);`,
};

// The people register (EP-28.5): a name and an optional image reference, by design (FR-PPL-2).
export const pgPeopleMigration: Migration = {
  id: 'mam_people',
  up: `CREATE TABLE IF NOT EXISTS people (
         id         text PRIMARY KEY,
         channel_id text NOT NULL,
         data       jsonb NOT NULL
       );
       CREATE INDEX IF NOT EXISTS people_channel_idx ON people (channel_id);`,
};

/** EP-24.5: the expiry sweep reads approved assets only; a partial index keeps it off the rest. */
export const pgApprovedMigration: Migration = {
  id: 'mam_assets_approved_idx',
  up: `CREATE INDEX IF NOT EXISTS assets_approved_idx ON assets (id) WHERE state = 'approved';`,
};

/** EP-24.6: the purge sweep reads rejected assets only; a partial index keeps it off the rest. */
export const pgRejectedMigration: Migration = {
  id: 'mam_assets_rejected_idx',
  up: `CREATE INDEX IF NOT EXISTS assets_rejected_idx ON assets (id) WHERE state = 'rejected';`,
};

// The retained verdict history (EP-24.4; review-lifecycle plan WS-A2, FR-APP-5): one row per
// approval or rejection, APPEND-ONLY by trigger — an update or a delete is refused by the
// database itself, whichever code tries it. No foreign key to `assets`: the history outlives a
// purged asset (EP-24.6), which is when it matters most.
export const pgVerdictsMigration: Migration = {
  id: 'mam_verdicts',
  up: `CREATE TABLE IF NOT EXISTS review_verdicts (
         id         text PRIMARY KEY,
         channel_id text NOT NULL,
         asset_id   text NOT NULL,
         decided_at timestamptz NOT NULL,
         data       jsonb NOT NULL
       );
       CREATE INDEX IF NOT EXISTS review_verdicts_asset_idx
         ON review_verdicts (asset_id, decided_at DESC, id DESC);
       CREATE OR REPLACE FUNCTION review_verdicts_refuse() RETURNS trigger LANGUAGE plpgsql AS $$
         BEGIN RAISE EXCEPTION '% is append-only', TG_TABLE_NAME; END;
       $$;
       DROP TRIGGER IF EXISTS review_verdicts_append_only ON review_verdicts;
       CREATE TRIGGER review_verdicts_append_only
         BEFORE UPDATE OR DELETE ON review_verdicts
         FOR EACH ROW EXECUTE FUNCTION review_verdicts_refuse();`,
};

/** EP-27.4: a field schema is written compare-and-set; one stored before reads as version 1. */
export const pgSchemaVersionMigration: Migration = {
  id: 'mam_field_schemas_version',
  up: `ALTER TABLE field_schemas ADD COLUMN IF NOT EXISTS version integer NOT NULL DEFAULT 1;`,
};

/** Everything MAM's database needs, in order. Applied at startup under an advisory lock. */
/** EP-27.3: an asset's shot list — one row per segment, read in timeline order. */
export const pgShotlistMigration: Migration = {
  id: 'mam_shotlist',
  up: `CREATE TABLE IF NOT EXISTS shotlist_items (
         id         text PRIMARY KEY,
         channel_id text NOT NULL,
         asset_id   text NOT NULL,
         start_ms   integer NOT NULL,
         end_ms     integer NOT NULL,
         data       jsonb NOT NULL
       );
       CREATE INDEX IF NOT EXISTS shotlist_items_asset_idx
         ON shotlist_items (asset_id, start_ms, end_ms, id);`,
};

/** EP-26.2: a media-editor project — a timeline over one source asset, the whole document in `data`. */
export const pgEditProjectsMigration: Migration = {
  id: 'mam_edit_projects',
  up: `CREATE TABLE IF NOT EXISTS edit_projects (
         id              text PRIMARY KEY,
         channel_id      text NOT NULL,
         source_asset_id text NOT NULL,
         version         integer NOT NULL,
         data            jsonb NOT NULL
       );
       CREATE INDEX IF NOT EXISTS edit_projects_asset_idx
         ON edit_projects (channel_id, source_asset_id, id);`,
};

// EP-33.4: the media-type registry's rows (configuration-and-reference-data.md §12).
export const pgMediaTypesMigration: Migration = {
  id: 'mam_media_types',
  up: `CREATE TABLE IF NOT EXISTS media_types (
         channel_id text NOT NULL,
         key        text NOT NULL,
         kind       text NOT NULL,
         version    integer NOT NULL,
         data       jsonb NOT NULL,
         PRIMARY KEY (channel_id, key)
       );`,
};

export const mamMigrations: Migration[] = [
  outboxMigration,
  pgAssetsMigration,
  pgExtendedMigration,
  pgTagsMigration,
  pgSearchMigration,
  // Appended, never inserted: migrations run in list order and a deployed database has already
  // recorded the ones above. Slotting this next to its table would re-order history.
  outboxHeadersMigration,
  pgConfigMigration,
  // EP-17.8: the first broker consumer in MAM brings the seen-mark, and the files it mirrors.
  seenMigration,
  pgFilesMigration,
  pgCategoriesMigration,
  pgTermsMigration,
  pgFacetsMigration,
  pgPeopleMigration,
  pgApprovedMigration,
  pgVerdictsMigration,
  pgShotlistMigration,
  pgSchemaVersionMigration,
  pgEditProjectsMigration,
  pgRejectedMigration,
  // EP-33.2: the Tier-3 settings rows every service is given (@atlas/data-pg).
  settingsMigration,
  pgMediaTypesMigration,
];

export function pgAssetStore(pool: PgPool): AssetStore {
  const outbox = new PgOutboxStore(pool);
  const seen = new PgSeenStore(pool);
  const settings = new PgSettingsTable();

  return {
    async get(id) {
      const { rows } = await pool.query<{ data: Asset }>('SELECT data FROM assets WHERE id = $1', [
        id,
      ]);
      return rows[0]?.data;
    },

    async listByChannel(channelId, options = {}) {
      // Ordered by id (a ULID, so chronological). That total order is what makes the keyset cursor
      // work at all: `id > after` means nothing without it.
      const desc = options.order === 'desc';
      const params: unknown[] = [channelId];
      const p = (v: unknown): string => `$${params.push(v)}`;
      let sql = 'SELECT data FROM assets WHERE channel_id = $1';
      // The cursor comparison flips with the order: a keyset cursor only means "the next page"
      // relative to the direction it was produced in.
      if (options.after !== undefined) sql += ` AND id ${desc ? '<' : '>'} ${p(options.after)}`;
      if (options.categoryIds !== undefined) {
        // An empty set matches nothing — a subtree that turned out empty, not "every category".
        if (options.categoryIds.length === 0) return [];
        sql += ` AND data->>'categoryId' = ANY(${p([...options.categoryIds])}::text[])`;
      }
      if (options.states !== undefined) {
        if (options.states.length === 0) return [];
        sql += ` AND state = ANY(${p([...options.states])}::text[])`;
      }
      sql += desc ? ' ORDER BY id DESC' : ' ORDER BY id';
      if (options.limit !== undefined) sql += ` LIMIT ${p(options.limit)}`;

      const { rows } = await pool.query<{ data: Asset }>(sql, params);
      return rows.map((r) => r.data);
    },

    async lapsed(now, limit) {
      // As timestamps, not strings: an expiresAt given with an offset sorts wrongly as text.
      const { rows } = await pool.query<{ data: Asset }>(
        `SELECT data FROM assets
          WHERE state = 'approved' AND data ? 'expiresAt'
            AND (data->>'expiresAt')::timestamptz <= $1::timestamptz
          ORDER BY (data->>'expiresAt')::timestamptz, id
          LIMIT $2`,
        [now, limit],
      );
      return rows.map((r) => r.data);
    },
    async retentionLapsed(now, limit) {
      const { rows } = await pool.query<{ data: Asset }>(
        `SELECT data FROM assets
          WHERE state = 'rejected' AND data ? 'retainUntil'
            AND (data->>'retainUntil')::timestamptz <= $1::timestamptz
          ORDER BY (data->>'retainUntil')::timestamptz, id
          LIMIT $2`,
        [now, limit],
      );
      return rows.map((r) => r.data);
    },
    async countByState(channelId) {
      // The `state` COLUMN, not `data->>'state'`. Both give the same numbers; only one of them is
      // an index-only scan of `assets_channel_idx (channel_id, state)`, and a counts endpoint that
      // reads every row's jsonb is the thing it was built to avoid.
      //
      // COUNT(*) comes back from pg as a STRING — count is int8, and node-postgres refuses to
      // narrow int8 to a JS number silently because it does not fit. Number() here rather than a
      // type parser, so the coercion is visible at the one place it happens.
      const { rows } = await pool.query<{ state: string; n: string }>(
        'SELECT state, COUNT(*) AS n FROM assets WHERE channel_id = $1 GROUP BY state',
        [channelId],
      );
      return Object.fromEntries(rows.map((r) => [r.state, Number(r.n)]));
    },

    async extended(assetId) {
      const { rows } = await pool.query<{ data: Record<string, unknown> }>(
        'SELECT data FROM asset_extended WHERE asset_id = $1',
        [assetId],
      );
      return rows[0]?.data;
    },

    async schemas(channelId) {
      const { rows } = await pool.query<{
        id: string;
        channel_id: string;
        media_type: string;
        category_path: string | null;
        fields: FieldSchema['fields'];
        version: number;
      }>(
        `SELECT id, channel_id, media_type, category_path, fields, version
           FROM field_schemas WHERE channel_id = $1 ORDER BY id`,
        [channelId],
      );
      return rows.map((r) => ({
        id: r.id,
        channelId: r.channel_id,
        mediaType: r.media_type,
        // Omit rather than set null: `categoryPath: null` is not the same value as absent, and
        // absent is what "applies channel-wide" means.
        ...(r.category_path !== null ? { categoryPath: r.category_path } : {}),
        fields: r.fields,
        version: r.version,
      }));
    },

    async tagsOf(assetId) {
      const { rows } = await pool.query<TagRow>(
        `SELECT t.id, t.channel_id, t.label, t.normalized
           FROM asset_tags a JOIN tags t ON t.id = a.tag_id
          WHERE a.asset_id = $1 ORDER BY t.normalized`,
        [assetId],
      );
      return rows.map(toTag);
    },

    async listTags(channelId) {
      const { rows } = await pool.query<TagRow>(
        'SELECT id, channel_id, label, normalized FROM tags WHERE channel_id = $1 ORDER BY normalized',
        [channelId],
      );
      return rows.map(toTag);
    },

    async search(channelId, query, limit) {
      const params: unknown[] = [channelId];
      const p = (v: unknown): string => `$${params.push(v)}`;

      const clauses: string[] = [];
      const having: string[] = [];

      if (query.exact.length > 0) {
        const list = query.exact.map((t) => p(t)).join(', ');
        clauses.push(`term IN (${list})`);
        // Same placeholders reused — the values are already bound, so this costs no extra params.
        having.push(`count(*) FILTER (WHERE term IN (${list})) >= ${p(query.exact.length)}`);
      }
      if (query.prefix !== undefined) {
        // `LIKE prefix || '%'` rather than the sqlite adapter's range, because the
        // `text_pattern_ops` index above is built precisely for this and the planner recognises
        // the pattern. Same semantics, different route to the index — which is exactly the kind of
        // divergence the conformance suite exists to hold to one behaviour.
        const like = p(escapeLikePrefix(query.prefix) + '%');
        clauses.push(`term LIKE ${like}`);
        having.push(`count(*) FILTER (WHERE term LIKE ${like}) >= 1`);
      }
      if (clauses.length === 0) return [];

      const { rows } = await pool.query<{ asset_id: string; score: string }>(
        `SELECT asset_id, count(*) AS score
           FROM asset_search
          WHERE channel_id = $1 AND (${clauses.join(' OR ')})
          GROUP BY asset_id
         HAVING ${having.join(' AND ')}
          ORDER BY score DESC, asset_id DESC
          LIMIT ${p(limit)}`,
        params,
      );
      // `count(*)` comes back as a STRING from pg — bigint does not fit a JS number, so the driver
      // refuses to guess. Scoring on a string sorts "10" before "9".
      return rows.map((r) => ({ assetId: r.asset_id, score: Number(r.score) }));
    },

    async settings(filter) {
      return settings.list(pool, { area: 'mam', ...filter });
    },
    async setting(key, level, scopeId) {
      return settings.get(pool, 'mam', key, level, scopeId);
    },
    async configVersion() {
      const { rows } = await pool.query<{ version: string }>(
        'SELECT version FROM mam_config WHERE id = 1',
      );
      // bigint arrives as a STRING from node-postgres — it does not fit a JS number in general, so
      // the driver refuses to guess. Number() is safe here because a version counter will not pass
      // 2^53 before the heat death of the newsroom.
      return Number(rows[0]?.version ?? 1);
    },
    async transaction(fn) {
      return withTransaction(pool, async (client) => {
        // The tx handle is built per transaction and closes over THIS client. That is the point:
        // a write that reached for the pool instead would land in a different transaction, and the
        // atomicity the outbox exists for would be gone without a single error.

        /**
         * Advance the reference-data version (EP-04.8), on THIS client so it commits with the
         * change that caused it.
         *
         * A closure rather than a method on `AssetTx`: the service never bumps by hand — the store
         * bumps on the writes that change reference data — and putting it on the port would invite
         * a caller to bump without changing anything, or to change something without bumping.
         */
        const bumpConfig = async (): Promise<void> => {
          await client.query('UPDATE mam_config SET version = version + 1 WHERE id = 1');
        };

        const tx: AssetTx = {
          async put(asset, ifVersion) {
            // Under READ COMMITTED a second writer on the same base blocks on the first's row
            // lock, then re-evaluates its WHERE against the committed row — whose version has
            // moved — and updates nothing. That zero is the StaleWrite.
            const written =
              ifVersion === undefined
                ? await client.query(
                    `INSERT INTO assets (id, channel_id, state, data, updated_at)
                     VALUES ($1, $2, $3, $4, now())
                     ON CONFLICT (id) DO NOTHING`,
                    [asset.id, asset.channelId, asset.state, JSON.stringify(asset)],
                  )
                : await client.query(
                    `UPDATE assets SET channel_id = $2, state = $3, data = $4, updated_at = now()
                     WHERE id = $1 AND (data->>'version')::int = $5`,
                    [asset.id, asset.channelId, asset.state, JSON.stringify(asset), ifVersion],
                  );
            if (written.rowCount !== 1) throw new StaleWrite(asset.id, ifVersion);
          },
          async putExtended(assetId, channelId, values) {
            await client.query(
              `INSERT INTO asset_extended (asset_id, channel_id, data, updated_at)
               VALUES ($1, $2, $3, now())
               ON CONFLICT (asset_id) DO UPDATE SET channel_id = excluded.channel_id,
                                                    data       = excluded.data,
                                                    updated_at = now()`,
              [assetId, channelId, JSON.stringify(values)],
            );
          },
          async putSchema(schema, ifVersion) {
            const version = schema.version ?? 1;
            const written =
              ifVersion === undefined
                ? await client.query(
                    `INSERT INTO field_schemas (id, channel_id, media_type, category_path, fields, version)
                     VALUES ($1, $2, $3, $4, $5, $6) ON CONFLICT (id) DO NOTHING`,
                    [
                      schema.id,
                      schema.channelId,
                      schema.mediaType,
                      schema.categoryPath ?? null,
                      JSON.stringify(schema.fields),
                      version,
                    ],
                  )
                : await client.query(
                    `UPDATE field_schemas
                        SET media_type = $2, category_path = $3, fields = $4, version = $5
                      WHERE id = $1 AND version = $6`,
                    [
                      schema.id,
                      schema.mediaType,
                      schema.categoryPath ?? null,
                      JSON.stringify(schema.fields),
                      version,
                      ifVersion,
                    ],
                  );
            if (written.rowCount !== 1) throw new StaleSchema(schema.id, ifVersion);
          },
          async setShotlist(assetId, channelId, items) {
            // Replace, not merge — the list is small and arrives whole.
            await client.query('DELETE FROM shotlist_items WHERE asset_id = $1', [assetId]);
            for (const i of items)
              await client.query(
                `INSERT INTO shotlist_items (id, channel_id, asset_id, start_ms, end_ms, data)
                 VALUES ($1, $2, $3, $4, $5, $6)`,
                [i.id, channelId, assetId, i.startMs, i.endMs, JSON.stringify(i)],
              );
          },
          async setTags(assetId, channelId, candidates) {
            const resolved: Tag[] = [];
            for (const c of candidates) {
              // `DO UPDATE`, not `DO NOTHING`, and that is the whole trick: `DO NOTHING` returns
              // ZERO rows on conflict, so RETURNING would hand back nothing for every tag that
              // already existed. Writing the column back to itself makes the conflicting row an
              // updated row, which RETURNING then yields — and keeps the FIRST spelling, so a later
              // `football` does not silently rewrite everyone's `Football`.
              const { rows } = await client.query<{ id: string; label: string }>(
                `INSERT INTO tags (id, channel_id, label, normalized) VALUES ($1, $2, $3, $4)
                 ON CONFLICT (channel_id, normalized) DO UPDATE SET label = tags.label
                 RETURNING id, label`,
                [c.id, channelId, c.label, c.normalized],
              );
              const row = rows[0];
              if (!row) throw new Error(`tag upsert returned no row for "${c.normalized}"`);
              resolved.push({ id: row.id, channelId, label: row.label, normalized: c.normalized });
            }

            // Replace, not merge. Delete-then-insert rather than a diff: the set is tiny, and a
            // diff is more code to get subtly wrong for no measurable gain.
            await client.query('DELETE FROM asset_tags WHERE asset_id = $1', [assetId]);
            for (const tag of resolved) {
              await client.query('INSERT INTO asset_tags (asset_id, tag_id) VALUES ($1, $2)', [
                assetId,
                tag.id,
              ]);
            }

            // Bumped on ANY tag write, not only when a label is genuinely new. Over-bumping costs
            // a client one wasted revalidation; under-bumping serves a vocabulary missing the tag
            // somebody just created. For a cache validator those are not comparable risks.
            await bumpConfig();
            return resolved;
          },
          async indexFacets(assetId, channelId, facets) {
            await client.query('DELETE FROM asset_facets WHERE asset_id = $1', [assetId]);
            if (facets.length === 0) return;
            const params: unknown[] = [];
            const rows = facets.map(
              (f) =>
                `($${params.push(assetId)}, $${params.push(channelId)}, $${params.push(f.facet)}, $${params.push(f.value)})`,
            );
            await client.query(
              `INSERT INTO asset_facets (asset_id, channel_id, facet, value) VALUES ${rows.join(', ')}
               ON CONFLICT DO NOTHING`,
              params,
            );
          },
          async indexTerms(assetId, channelId, terms) {
            await client.query('DELETE FROM asset_search WHERE asset_id = $1', [assetId]);
            if (terms.length === 0) return;
            // One statement with an unnested array rather than a loop: an asset can carry a few
            // hundred terms, and that many round trips inside a transaction holds the connection
            // far longer than the write deserves.
            await client.query(
              `INSERT INTO asset_search (asset_id, channel_id, term)
               SELECT $1, $2, unnest($3::text[])`,
              [assetId, channelId, terms],
            );
          },
          async enqueue(record) {
            await outbox.enqueue(client, record);
          },
          async markSeen(messageId) {
            return seen.mark(client, messageId);
          },
          async putCategory(category, ifVersion) {
            try {
              const written =
                ifVersion === undefined
                  ? await client.query(
                      `INSERT INTO categories (id, channel_id, parent_id, path, data)
                       VALUES ($1, $2, $3, $4, $5) ON CONFLICT (id) DO NOTHING`,
                      [
                        category.id,
                        category.channelId,
                        category.parentId ?? null,
                        category.path,
                        JSON.stringify(category),
                      ],
                    )
                  : await client.query(
                      `UPDATE categories SET parent_id = $2, path = $3, data = $4
                       WHERE id = $1 AND (data->>'version')::int = $5`,
                      [
                        category.id,
                        category.parentId ?? null,
                        category.path,
                        JSON.stringify(category),
                        ifVersion,
                      ],
                    );
              if (written.rowCount !== 1) throw new StaleCategory(category.id, ifVersion);
              // The tree is in the reference snapshot: a new snapshot version, with the change.
              await bumpConfig();
            } catch (err) {
              const e = err as { code?: string; constraint?: string };
              if (e.code === '23505' && e.constraint === 'categories_channel_path_key') {
                throw new CategoryPathTaken(category.path);
              }
              throw err;
            }
          },
          async putPerson(person, ifVersion) {
            const written =
              ifVersion === undefined
                ? await client.query(
                    `INSERT INTO people (id, channel_id, data) VALUES ($1, $2, $3)
                     ON CONFLICT (id) DO NOTHING`,
                    [person.id, person.channelId, JSON.stringify(person)],
                  )
                : await client.query(
                    `UPDATE people SET data = $2 WHERE id = $1 AND (data->>'version')::int = $3`,
                    [person.id, JSON.stringify(person), ifVersion],
                  );
            if (written.rowCount !== 1) throw new StalePerson(person.id, ifVersion);
          },
          async putEditProject(project, ifVersion) {
            const written =
              ifVersion === undefined
                ? await client.query(
                    `INSERT INTO edit_projects (id, channel_id, source_asset_id, version, data)
                     VALUES ($1, $2, $3, $4, $5) ON CONFLICT (id) DO NOTHING`,
                    [
                      project.id,
                      project.channelId,
                      project.sourceAssetId,
                      project.version,
                      JSON.stringify(project),
                    ],
                  )
                : await client.query(
                    `UPDATE edit_projects SET version = $2, data = $3 WHERE id = $1 AND version = $4`,
                    [project.id, project.version, JSON.stringify(project), ifVersion],
                  );
            if (written.rowCount !== 1) throw new StaleEditProject(project.id, ifVersion);
          },
          async putTerm(term, ifVersion) {
            try {
              const written =
                ifVersion === undefined
                  ? await client.query(
                      `INSERT INTO vocabulary_terms (id, channel_id, vocabulary, key, data)
                       VALUES ($1, $2, $3, $4, $5) ON CONFLICT (id) DO NOTHING`,
                      [term.id, term.channelId, term.vocabulary, term.key, JSON.stringify(term)],
                    )
                  : await client.query(
                      `UPDATE vocabulary_terms SET data = $2
                       WHERE id = $1 AND (data->>'version')::int = $3`,
                      [term.id, JSON.stringify(term), ifVersion],
                    );
              if (written.rowCount !== 1) throw new StaleTerm(term.id, ifVersion);
              await bumpConfig(); // the terms are in the reference snapshot
            } catch (err) {
              const e = err as { code?: string; constraint?: string };
              if (e.code === '23505' && e.constraint === 'vocabulary_terms_key') {
                throw new TermKeyTaken(term.vocabulary, term.key);
              }
              throw err;
            }
          },
          async putMediaType(row, ifVersion) {
            const params = [row.kind, row.version, JSON.stringify(row), row.channelId, row.key];
            const written =
              ifVersion === undefined
                ? await client.query(
                    `INSERT INTO media_types (kind, version, data, channel_id, key)
                     VALUES ($1, $2, $3, $4, $5) ON CONFLICT (channel_id, key) DO NOTHING`,
                    params,
                  )
                : await client.query(
                    `UPDATE media_types SET kind = $1, version = $2, data = $3
                     WHERE channel_id = $4 AND key = $5 AND version = $6`,
                    [...params, ifVersion],
                  );
            if (written.rowCount !== 1) return undefined;
            // The entries are in the reference snapshot: bumped and read back on THIS client.
            const { rows } = await client.query<{ version: string }>(
              'UPDATE mam_config SET version = version + 1 WHERE id = 1 RETURNING version',
            );
            return Number(rows[0]?.version);
          },
          async putFile(file, ifVersion) {
            // As `put`: a second writer on the same base blocks on the first's row (or on its
            // uncommitted key, for an insert), then finds it moved and writes nothing — a StaleFile.
            const params = [
              file.id,
              file.channelId,
              file.assetId,
              file.kind,
              file.variant ?? '',
              JSON.stringify(file),
            ];
            const written =
              ifVersion === undefined
                ? await client.query(
                    `INSERT INTO asset_files (id, channel_id, asset_id, kind, variant, data) VALUES ($1, $2, $3, $4, $5, $6)
                     ON CONFLICT (asset_id, kind, variant) DO NOTHING`,
                    params,
                  )
                : await client.query(
                    `UPDATE asset_files SET id = $1, channel_id = $2, data = $6
                     WHERE asset_id = $3 AND kind = $4 AND variant = $5 AND (data->>'version')::int = $7`,
                    [...params, ifVersion],
                  );
            if (written.rowCount !== 1) throw new StaleFile(file, ifVersion);
          },
          async putSetting(row, ifVersion) {
            await settings.put(client, { ...row, area: 'mam' }, ifVersion);
            // On THIS client: the bump commits with the row, and RETURNING reads it in the
            // transaction that made it rather than from a connection that cannot see it yet.
            const { rows } = await client.query<{ version: string }>(
              'UPDATE mam_config SET version = version + 1 WHERE id = 1 RETURNING version',
            );
            return Number(rows[0]?.version);
          },
          async appendVerdict(verdict) {
            await client.query(
              `INSERT INTO review_verdicts (id, channel_id, asset_id, decided_at, data)
               VALUES ($1, $2, $3, $4, $5)`,
              [
                verdict.id,
                verdict.channelId,
                verdict.assetId,
                verdict.decidedAt,
                JSON.stringify(verdict),
              ],
            );
          },
        };
        return fn(tx);
      });
    },

    async facetSearch(channelId, filters, limit, within) {
      const params: unknown[] = [channelId];
      const p = (v: unknown): string => `$${params.push(v)}`;
      const where: string[] = ['a.channel_id = $1'];
      for (const f of filters) {
        if (f.values.length === 0) continue;
        where.push(
          `EXISTS (SELECT 1 FROM asset_facets x WHERE x.asset_id = a.id AND x.facet = ${p(f.facet)}
                    AND x.value = ANY(${p([...f.values])}::text[]))`,
        );
      }
      if (within !== undefined) {
        if (within.length === 0) return [];
        where.push(`a.id = ANY(${p([...within])}::text[])`);
      }
      const { rows } = await pool.query<{ id: string }>(
        `SELECT a.id FROM assets a WHERE ${where.join(' AND ')} ORDER BY a.id DESC LIMIT ${p(limit)}`,
        params,
      );
      return rows.map((r) => r.id);
    },

    async facetsOf(assetIds) {
      const unique = [...new Set(assetIds)];
      if (unique.length === 0) return [];
      const { rows } = await pool.query<{ asset_id: string; facet: string; value: string }>(
        'SELECT asset_id, facet, value FROM asset_facets WHERE asset_id = ANY($1::text[])',
        [unique],
      );
      return rows.map((r) => ({ assetId: r.asset_id, facet: r.facet, value: r.value }));
    },

    async categories(channelId) {
      const { rows } = await pool.query<{ data: Category }>(
        'SELECT data FROM categories WHERE channel_id = $1 ORDER BY path',
        [channelId],
      );
      return rows.map((r) => r.data);
    },

    async terms(channelId, vocabulary) {
      const { rows } = await pool.query<{ data: VocabularyTerm }>(
        `SELECT data FROM vocabulary_terms WHERE channel_id = $1 AND vocabulary = $2
         ORDER BY (data->>'sortOrder')::int, key`,
        [channelId, vocabulary],
      );
      return rows.map((r) => r.data);
    },

    async mediaTypes(channelId) {
      // COLLATE "C": byte order, as sqlite sorts — the adapters list alike.
      const { rows } = await pool.query<{ data: MediaTypeRow }>(
        'SELECT data FROM media_types WHERE channel_id = $1 ORDER BY key COLLATE "C"',
        [channelId],
      );
      return rows.map((r) => r.data);
    },
    async people(channelId) {
      const { rows } = await pool.query<{ data: Person }>(
        `SELECT data FROM people WHERE channel_id = $1 ORDER BY data->>'name', id`,
        [channelId],
      );
      return rows.map((r) => r.data);
    },

    async person(id) {
      const { rows } = await pool.query<{ data: Person }>('SELECT data FROM people WHERE id = $1', [
        id,
      ]);
      return rows[0]?.data;
    },

    async term(id) {
      const { rows } = await pool.query<{ data: VocabularyTerm }>(
        'SELECT data FROM vocabulary_terms WHERE id = $1',
        [id],
      );
      return rows[0]?.data;
    },

    async editProject(id) {
      const { rows } = await pool.query<{ data: EditProject }>(
        'SELECT data FROM edit_projects WHERE id = $1',
        [id],
      );
      return rows[0]?.data;
    },

    async editProjectsOf(channelId, sourceAssetId) {
      const { rows } = await pool.query<{ data: EditProject }>(
        `SELECT data FROM edit_projects
          WHERE channel_id = $1 AND source_asset_id = $2
          ORDER BY id DESC`,
        [channelId, sourceAssetId],
      );
      return rows.map((r) => r.data);
    },

    async category(id) {
      const { rows } = await pool.query<{ data: Category }>(
        'SELECT data FROM categories WHERE id = $1',
        [id],
      );
      return rows[0]?.data;
    },

    async categoryPaths(ids) {
      const unique = [...new Set(ids)];
      if (unique.length === 0) return new Map();
      const { rows } = await pool.query<{ id: string; path: string }>(
        'SELECT id, path FROM categories WHERE id = ANY($1::text[])',
        [unique],
      );
      return new Map(rows.map((r) => [r.id, r.path]));
    },

    async filesOf(assetId) {
      const { rows } = await pool.query<{ data: FileRef }>(
        'SELECT data FROM asset_files WHERE asset_id = $1 ORDER BY kind, variant',
        [assetId],
      );
      return rows.map((r) => r.data);
    },

    async shotlistOf(assetId) {
      const { rows } = await pool.query<{ data: ShotListItem }>(
        'SELECT data FROM shotlist_items WHERE asset_id = $1 ORDER BY start_ms, end_ms, id',
        [assetId],
      );
      return rows.map((r) => r.data);
    },

    async verdictsOf(assetId) {
      // Newest first; the id (a ULID, minted in order) breaks a tie inside one millisecond.
      const { rows } = await pool.query<{ data: Verdict }>(
        `SELECT data FROM review_verdicts WHERE asset_id = $1
         ORDER BY decided_at DESC, id DESC`,
        [assetId],
      );
      return rows.map((r) => r.data);
    },

    async close() {
      await pool.end();
    },
  };
}

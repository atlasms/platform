// The `node:sqlite` AssetStore — tests and single-node dev.
//
// Same schema shape as the Postgres adapter (typed columns for what is queried, the record itself
// as a JSON document) so the two differ in driver, not in design.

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
import type { ShotListItem } from './shotlist.ts';
import type { EditProject } from './edit-project.ts';
import type { Asset } from './asset.ts';
import type { Category } from './category.ts';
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
import { prefixUpperBound } from './search.ts';
import type { Tag } from './tag.ts';

export const sqliteAssetsMigration: Migration = {
  id: 'mam_assets',
  up: `CREATE TABLE IF NOT EXISTS assets (
         id         TEXT PRIMARY KEY,
         channel_id TEXT NOT NULL,
         state      TEXT NOT NULL,
         data       TEXT NOT NULL
       );
       CREATE INDEX IF NOT EXISTS assets_channel_idx ON assets (channel_id, state);`,
};

export const sqliteExtendedMigration: Migration = {
  id: 'mam_asset_extended',
  up: `CREATE TABLE IF NOT EXISTS asset_extended (
         asset_id   TEXT PRIMARY KEY,
         channel_id TEXT NOT NULL,
         data       TEXT NOT NULL
       );
       CREATE TABLE IF NOT EXISTS field_schemas (
         id            TEXT PRIMARY KEY,
         channel_id    TEXT NOT NULL,
         media_type    TEXT NOT NULL,
         category_path TEXT,
         fields        TEXT NOT NULL
       );
       CREATE INDEX IF NOT EXISTS field_schemas_channel_idx
         ON field_schemas (channel_id, media_type);`,
};

/**
 * MAM's reference-data version (EP-04.8).
 *
 * ONE row, pinned by a CHECK — a version table that can grow rows is a version table that will,
 * and then "the" config version is a question about which row you read.
 */
export const sqliteConfigMigration: Migration = {
  id: 'mam_config',
  up: `CREATE TABLE IF NOT EXISTS mam_config (
         id      INTEGER PRIMARY KEY CHECK (id = 1),
         version INTEGER NOT NULL
       );
       INSERT OR IGNORE INTO mam_config (id, version) VALUES (1, 1);`,
};

export const sqliteTagsMigration: Migration = {
  id: 'mam_tags',
  up: `CREATE TABLE IF NOT EXISTS tags (
         id         TEXT PRIMARY KEY,
         channel_id TEXT NOT NULL,
         label      TEXT NOT NULL,
         normalized TEXT NOT NULL
       );
       CREATE UNIQUE INDEX IF NOT EXISTS tags_identity_idx ON tags (channel_id, normalized);
       CREATE TABLE IF NOT EXISTS asset_tags (
         asset_id TEXT NOT NULL,
         tag_id   TEXT NOT NULL,
         PRIMARY KEY (asset_id, tag_id)
       );
       CREATE INDEX IF NOT EXISTS asset_tags_tag_idx ON asset_tags (tag_id, asset_id);`,
};

export const sqliteSearchMigration: Migration = {
  id: 'mam_search',
  up: `CREATE TABLE IF NOT EXISTS asset_search (
         asset_id   TEXT NOT NULL,
         channel_id TEXT NOT NULL,
         term       TEXT NOT NULL,
         PRIMARY KEY (asset_id, term)
       );
       CREATE INDEX IF NOT EXISTS asset_search_term_idx
         ON asset_search (channel_id, term, asset_id);`,
};

// The FileRef mirror (EP-17.8): one row per (asset, kind, variant), the document alongside the
// columns the reads and the uniqueness need. `channel_id` like every row.
export const sqliteFilesMigration: Migration = {
  id: 'mam_files',
  up: `CREATE TABLE IF NOT EXISTS asset_files (
         id         TEXT PRIMARY KEY,
         channel_id TEXT NOT NULL,
         asset_id   TEXT NOT NULL,
         kind       TEXT NOT NULL,
         variant    TEXT NOT NULL DEFAULT '',
         data       TEXT NOT NULL,
         UNIQUE (asset_id, kind, variant)
       );
       CREATE INDEX IF NOT EXISTS asset_files_asset_idx ON asset_files (asset_id, kind, variant);`,
};

// The category tree (#260): the document beside the columns the reads, the prefix match and the
// uniqueness need. A path is unique per channel — a key unique among its siblings — and the
// assets' categoryId is matched by expression for the browse tree.
export const sqliteCategoriesMigration: Migration = {
  id: 'mam_categories',
  up: `CREATE TABLE IF NOT EXISTS categories (
         id         TEXT PRIMARY KEY,
         channel_id TEXT NOT NULL,
         parent_id  TEXT,
         path       TEXT NOT NULL,
         data       TEXT NOT NULL,
         UNIQUE (channel_id, path)
       );
       CREATE INDEX IF NOT EXISTS assets_category_idx
         ON assets (channel_id, json_extract(data, '$.categoryId'));`,
};

// Controlled vocabularies (EP-28.3): one table for every flat vocabulary — the set is Tier 0, the
// terms are rows. A key is unique per (channel, vocabulary).
export const sqliteTermsMigration: Migration = {
  id: 'mam_vocabulary_terms',
  up: `CREATE TABLE IF NOT EXISTS vocabulary_terms (
         id         TEXT PRIMARY KEY,
         channel_id TEXT NOT NULL,
         vocabulary TEXT NOT NULL,
         key        TEXT NOT NULL,
         data       TEXT NOT NULL,
         UNIQUE (channel_id, vocabulary, key)
       );`,
};

// Faceted search (EP-28.6): each asset's EFFECTIVE values — inherited ones included — projected
// one row per (facet, value), replaced whole with the asset and re-projected for a category's
// subtree when the category changes.
export const sqliteFacetsMigration: Migration = {
  id: 'mam_facets',
  up: `CREATE TABLE IF NOT EXISTS asset_facets (
         asset_id   TEXT NOT NULL,
         channel_id TEXT NOT NULL,
         facet      TEXT NOT NULL,
         value      TEXT NOT NULL,
         PRIMARY KEY (asset_id, facet, value)
       );
       CREATE INDEX IF NOT EXISTS asset_facets_value_idx
         ON asset_facets (channel_id, facet, value, asset_id);`,
};

// The people register (EP-28.5): a name and an optional image reference, by design (FR-PPL-2).
export const sqlitePeopleMigration: Migration = {
  id: 'mam_people',
  up: `CREATE TABLE IF NOT EXISTS people (
         id         TEXT PRIMARY KEY,
         channel_id TEXT NOT NULL,
         data       TEXT NOT NULL
       );
       CREATE INDEX IF NOT EXISTS people_channel_idx ON people (channel_id);`,
};

/** EP-27.4: a field schema is written compare-and-set; one stored before reads as version 1. */
export const sqliteSchemaVersionMigration: Migration = {
  id: 'mam_field_schemas_version',
  up: `ALTER TABLE field_schemas ADD COLUMN version INTEGER NOT NULL DEFAULT 1;`,
};

// The retained verdict history (EP-24.4): append-only by trigger, as in Postgres — the double
// refuses what production refuses, so a test that tried to edit history would fail here too.
export const sqliteVerdictsMigration: Migration = {
  id: 'mam_verdicts',
  up: `CREATE TABLE IF NOT EXISTS review_verdicts (
         id         TEXT PRIMARY KEY,
         channel_id TEXT NOT NULL,
         asset_id   TEXT NOT NULL,
         decided_at TEXT NOT NULL,
         data       TEXT NOT NULL
       );
       CREATE INDEX IF NOT EXISTS review_verdicts_asset_idx
         ON review_verdicts (asset_id, decided_at DESC, id DESC);
       CREATE TRIGGER IF NOT EXISTS review_verdicts_no_update BEFORE UPDATE ON review_verdicts
         BEGIN SELECT RAISE(ABORT, 'review_verdicts is append-only'); END;
       CREATE TRIGGER IF NOT EXISTS review_verdicts_no_delete BEFORE DELETE ON review_verdicts
         BEGIN SELECT RAISE(ABORT, 'review_verdicts is append-only'); END;`,
};

/** EP-27.3: an asset's shot list — one row per segment, read in timeline order. */
export const sqliteShotlistMigration: Migration = {
  id: 'mam_shotlist',
  up: `CREATE TABLE IF NOT EXISTS shotlist_items (
         id         TEXT PRIMARY KEY,
         channel_id TEXT NOT NULL,
         asset_id   TEXT NOT NULL,
         start_ms   INTEGER NOT NULL,
         end_ms     INTEGER NOT NULL,
         data       TEXT NOT NULL
       );
       CREATE INDEX IF NOT EXISTS shotlist_items_asset_idx
         ON shotlist_items (asset_id, start_ms, end_ms, id);`,
};

/** EP-24.5: the expiry sweep reads approved assets only; a partial index keeps it off the rest. */
export const sqliteApprovedMigration: Migration = {
  id: 'mam_assets_approved_idx',
  up: `CREATE INDEX IF NOT EXISTS assets_approved_idx ON assets (id) WHERE state = 'approved';`,
};

/** EP-24.6: the purge sweep reads rejected assets only; a partial index keeps it off the rest. */
export const sqliteRejectedMigration: Migration = {
  id: 'mam_assets_rejected_idx',
  up: `CREATE INDEX IF NOT EXISTS assets_rejected_idx ON assets (id) WHERE state = 'rejected';`,
};

/** EP-26.2: a media-editor project — a timeline over one source asset, the whole document in `data`. */
export const sqliteEditProjectsMigration: Migration = {
  id: 'mam_edit_projects',
  up: `CREATE TABLE IF NOT EXISTS edit_projects (
         id              TEXT PRIMARY KEY,
         channel_id      TEXT NOT NULL,
         source_asset_id TEXT NOT NULL,
         version         INTEGER NOT NULL,
         data            TEXT NOT NULL
       );
       CREATE INDEX IF NOT EXISTS edit_projects_asset_idx
         ON edit_projects (channel_id, source_asset_id, id);`,
};

// EP-33.4: the media-type registry's rows — a channel's overrides of the built-ins and its own
// entries (configuration-and-reference-data.md §12). The built-ins themselves are code.
export const sqliteMediaTypesMigration: Migration = {
  id: 'mam_media_types',
  up: `CREATE TABLE IF NOT EXISTS media_types (
         channel_id TEXT NOT NULL,
         key        TEXT NOT NULL,
         kind       TEXT NOT NULL,
         version    INTEGER NOT NULL,
         data       TEXT NOT NULL,
         PRIMARY KEY (channel_id, key)
       );`,
};

export function sqliteAssetStore(path = ':memory:'): AssetStore & { db: Db } {
  const db = openDb(path);
  migrate(db, [
    outboxMigration,
    sqliteAssetsMigration,
    sqliteExtendedMigration,
    sqliteTagsMigration,
    sqliteSearchMigration,
    // Appended, never inserted: migrations run in list order and a deployed database has already
    // recorded the ones above. Slotting these next to their tables would re-order history.
    outboxHeadersMigration,
    sqliteConfigMigration,
    // EP-17.8: the first broker consumer in MAM brings the seen-mark, and the files it mirrors.
    seenMigration,
    sqliteFilesMigration,
    sqliteCategoriesMigration,
    sqliteTermsMigration,
    sqliteFacetsMigration,
    sqlitePeopleMigration,
    sqliteApprovedMigration,
    sqliteVerdictsMigration,
    sqliteShotlistMigration,
    sqliteSchemaVersionMigration,
    sqliteEditProjectsMigration,
    sqliteRejectedMigration,
    // EP-33.2: the Tier-3 settings rows every service is given (@atlas/data).
    settingsMigration,
    sqliteMediaTypesMigration,
  ]);
  const outbox = new SqliteOutboxStore(db);
  const seen = new SqliteSeenStore(db);
  const settings = new SqliteSettingsTable();

  const read = (row: { data: string } | undefined): Asset | undefined =>
    row ? (JSON.parse(row.data) as Asset) : undefined;

  /**
   * Advance the reference-data version (EP-04.8).
   *
   * `version + 1` read and written in one statement, and it runs inside the caller's transaction —
   * so the bump commits with the change that caused it. Bumping afterwards would leave a window
   * where the new tag is readable at the OLD version, and a client that revalidated in that window
   * would cache an incomplete vocabulary against a version that never changes again.
   */
  const bump = (): void => {
    db.prepare('UPDATE mam_config SET version = version + 1 WHERE id = 1').run();
  };

  const tx: AssetTx = {
    async put(asset, ifVersion) {
      const written =
        ifVersion === undefined
          ? db
              .prepare(
                `INSERT INTO assets (id, channel_id, state, data) VALUES (?, ?, ?, ?)
                 ON CONFLICT(id) DO NOTHING`,
              )
              .run(asset.id, asset.channelId, asset.state, JSON.stringify(asset))
          : db
              .prepare(
                `UPDATE assets SET channel_id = ?, state = ?, data = ?
                 WHERE id = ? AND json_extract(data, '$.version') = ?`,
              )
              .run(asset.channelId, asset.state, JSON.stringify(asset), asset.id, ifVersion);
      if (Number(written.changes) !== 1) throw new StaleWrite(asset.id, ifVersion);
    },
    async putExtended(assetId, channelId, values) {
      db.prepare(
        `INSERT INTO asset_extended (asset_id, channel_id, data) VALUES (?, ?, ?)
         ON CONFLICT(asset_id) DO UPDATE SET channel_id = excluded.channel_id,
                                             data       = excluded.data`,
      ).run(assetId, channelId, JSON.stringify(values));
    },
    async putSchema(schema, ifVersion) {
      const version = schema.version ?? 1;
      const written =
        ifVersion === undefined
          ? db
              .prepare(
                `INSERT INTO field_schemas (id, channel_id, media_type, category_path, fields, version)
                 VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT (id) DO NOTHING`,
              )
              .run(
                schema.id,
                schema.channelId,
                schema.mediaType,
                schema.categoryPath ?? null,
                JSON.stringify(schema.fields),
                version,
              )
          : db
              .prepare(
                `UPDATE field_schemas SET media_type = ?, category_path = ?, fields = ?, version = ?
                  WHERE id = ? AND version = ?`,
              )
              .run(
                schema.mediaType,
                schema.categoryPath ?? null,
                JSON.stringify(schema.fields),
                version,
                schema.id,
                ifVersion,
              );
      if (Number(written.changes) !== 1) throw new StaleSchema(schema.id, ifVersion);
    },
    async setShotlist(assetId, channelId, items) {
      // Replace, not merge — the list is small and arrives whole.
      db.prepare('DELETE FROM shotlist_items WHERE asset_id = ?').run(assetId);
      const insert = db.prepare(
        `INSERT INTO shotlist_items (id, channel_id, asset_id, start_ms, end_ms, data)
         VALUES (?, ?, ?, ?, ?, ?)`,
      );
      for (const i of items)
        insert.run(i.id, channelId, assetId, i.startMs, i.endMs, JSON.stringify(i));
    },
    async setTags(assetId, channelId, candidates) {
      const resolved = candidates.map((c) => {
        // `DO UPDATE`, not `DO NOTHING`, and that is the whole trick: `DO NOTHING` returns ZERO
        // rows on conflict, so RETURNING would hand back nothing for every tag that already
        // existed. Writing the column back to itself makes the conflicting row an updated row,
        // which RETURNING then yields — and keeps the FIRST spelling, so a later `football` does
        // not silently rewrite everyone's `Football`.
        const row = db
          .prepare(
            `INSERT INTO tags (id, channel_id, label, normalized) VALUES (?, ?, ?, ?)
             ON CONFLICT (channel_id, normalized) DO UPDATE SET label = tags.label
             RETURNING id, label`,
          )
          .get(c.id, channelId, c.label, c.normalized) as { id: string; label: string };
        return { id: row.id, channelId, label: row.label, normalized: c.normalized };
      });

      // Replace, not merge. Delete-then-insert rather than a diff: the set is tiny, and a diff is
      // more code to get subtly wrong for no measurable gain.
      db.prepare('DELETE FROM asset_tags WHERE asset_id = ?').run(assetId);
      const link = db.prepare('INSERT INTO asset_tags (asset_id, tag_id) VALUES (?, ?)');
      for (const tag of resolved) link.run(assetId, tag.id);

      // Bumped on ANY tag write, not only when a label is genuinely new. Over-bumping costs a
      // client one wasted revalidation; under-bumping serves a vocabulary that is missing the tag
      // somebody just created. For a cache validator those are not comparable risks.
      bump();
      return resolved;
    },
    async indexFacets(assetId, channelId, facets) {
      db.prepare('DELETE FROM asset_facets WHERE asset_id = ?').run(assetId);
      const add = db.prepare(
        `INSERT INTO asset_facets (asset_id, channel_id, facet, value) VALUES (?, ?, ?, ?)
         ON CONFLICT DO NOTHING`,
      );
      for (const f of facets) add.run(assetId, channelId, f.facet, f.value);
    },
    async indexTerms(assetId, channelId, terms) {
      db.prepare('DELETE FROM asset_search WHERE asset_id = ?').run(assetId);
      const add = db.prepare(
        'INSERT INTO asset_search (asset_id, channel_id, term) VALUES (?, ?, ?)',
      );
      for (const term of terms) add.run(assetId, channelId, term);
    },
    async enqueue(record) {
      outbox.enqueue(record);
    },
    async markSeen(messageId) {
      return seen.mark(db, messageId);
    },
    async putCategory(category, ifVersion) {
      try {
        const written =
          ifVersion === undefined
            ? db
                .prepare(
                  `INSERT INTO categories (id, channel_id, parent_id, path, data) VALUES (?, ?, ?, ?, ?)
                   ON CONFLICT (id) DO NOTHING`,
                )
                .run(
                  category.id,
                  category.channelId,
                  category.parentId ?? null,
                  category.path,
                  JSON.stringify(category),
                )
            : db
                .prepare(
                  `UPDATE categories SET parent_id = ?, path = ?, data = ?
                   WHERE id = ? AND json_extract(data, '$.version') = ?`,
                )
                .run(
                  category.parentId ?? null,
                  category.path,
                  JSON.stringify(category),
                  category.id,
                  ifVersion,
                );
        if (Number(written.changes) !== 1) throw new StaleCategory(category.id, ifVersion);
        // The tree is in the reference snapshot, so a change to it is a new snapshot version —
        // committed with the change, like a minted tag.
        bump();
      } catch (err) {
        if (
          /UNIQUE constraint failed: categories\.channel_id, categories\.path/.test(String(err))
        ) {
          throw new CategoryPathTaken(category.path);
        }
        throw err;
      }
    },
    async putPerson(person, ifVersion) {
      const written =
        ifVersion === undefined
          ? db
              .prepare(
                'INSERT INTO people (id, channel_id, data) VALUES (?, ?, ?) ON CONFLICT (id) DO NOTHING',
              )
              .run(person.id, person.channelId, JSON.stringify(person))
          : db
              .prepare(
                `UPDATE people SET data = ? WHERE id = ? AND json_extract(data, '$.version') = ?`,
              )
              .run(JSON.stringify(person), person.id, ifVersion);
      if (Number(written.changes) !== 1) throw new StalePerson(person.id, ifVersion);
    },
    async putEditProject(project, ifVersion) {
      const written =
        ifVersion === undefined
          ? db
              .prepare(
                `INSERT INTO edit_projects (id, channel_id, source_asset_id, version, data)
                 VALUES (?, ?, ?, ?, ?) ON CONFLICT (id) DO NOTHING`,
              )
              .run(
                project.id,
                project.channelId,
                project.sourceAssetId,
                project.version,
                JSON.stringify(project),
              )
          : db
              .prepare(
                `UPDATE edit_projects SET version = ?, data = ? WHERE id = ? AND version = ?`,
              )
              .run(project.version, JSON.stringify(project), project.id, ifVersion);
      if (Number(written.changes) !== 1) throw new StaleEditProject(project.id, ifVersion);
    },
    async putTerm(term, ifVersion) {
      try {
        const written =
          ifVersion === undefined
            ? db
                .prepare(
                  `INSERT INTO vocabulary_terms (id, channel_id, vocabulary, key, data) VALUES (?, ?, ?, ?, ?)
                   ON CONFLICT (id) DO NOTHING`,
                )
                .run(term.id, term.channelId, term.vocabulary, term.key, JSON.stringify(term))
            : db
                .prepare(
                  `UPDATE vocabulary_terms SET data = ?
                   WHERE id = ? AND json_extract(data, '$.version') = ?`,
                )
                .run(JSON.stringify(term), term.id, ifVersion);
        if (Number(written.changes) !== 1) throw new StaleTerm(term.id, ifVersion);
        bump(); // the terms are in the reference snapshot
      } catch (err) {
        if (/UNIQUE constraint failed: vocabulary_terms\./.test(String(err))) {
          throw new TermKeyTaken(term.vocabulary, term.key);
        }
        throw err;
      }
    },
    async putMediaType(row, ifVersion) {
      const params = [row.kind, row.version, JSON.stringify(row), row.channelId, row.key];
      const written =
        ifVersion === undefined
          ? db
              .prepare(
                `INSERT INTO media_types (kind, version, data, channel_id, key) VALUES (?, ?, ?, ?, ?)
                 ON CONFLICT (channel_id, key) DO NOTHING`,
              )
              .run(...params)
          : db
              .prepare(
                `UPDATE media_types SET kind = ?, version = ?, data = ?
                 WHERE channel_id = ? AND key = ? AND version = ?`,
              )
              .run(...params, ifVersion);
      if (Number(written.changes) !== 1) return undefined;
      // The entries are in the reference snapshot: bumped, and read back, on this connection.
      const bumped = db
        .prepare('UPDATE mam_config SET version = version + 1 WHERE id = 1 RETURNING version')
        .get() as { version: number };
      return Number(bumped.version);
    },
    async putFile(file, ifVersion) {
      const written =
        ifVersion === undefined
          ? db
              .prepare(
                `INSERT INTO asset_files (id, channel_id, asset_id, kind, variant, data) VALUES (?, ?, ?, ?, ?, ?)
                 ON CONFLICT (asset_id, kind, variant) DO NOTHING`,
              )
              .run(
                file.id,
                file.channelId,
                file.assetId,
                file.kind,
                file.variant ?? '',
                JSON.stringify(file),
              )
          : db
              .prepare(
                `UPDATE asset_files SET id = ?, channel_id = ?, data = ?
                 WHERE asset_id = ? AND kind = ? AND variant = ? AND json_extract(data, '$.version') = ?`,
              )
              .run(
                file.id,
                file.channelId,
                JSON.stringify(file),
                file.assetId,
                file.kind,
                file.variant ?? '',
                ifVersion,
              );
      if (Number(written.changes) !== 1) throw new StaleFile(file, ifVersion);
    },
    async putSetting(row, ifVersion) {
      settings.put(db, { ...row, area: 'mam' }, ifVersion);
      // Read back through the SAME connection, inside the transaction — the bump this write made.
      const bumped = db
        .prepare('UPDATE mam_config SET version = version + 1 WHERE id = 1 RETURNING version')
        .get() as { version: number };
      return Number(bumped.version);
    },
    async appendVerdict(verdict) {
      db.prepare(
        `INSERT INTO review_verdicts (id, channel_id, asset_id, decided_at, data)
         VALUES (?, ?, ?, ?, ?)`,
      ).run(
        verdict.id,
        verdict.channelId,
        verdict.assetId,
        verdict.decidedAt,
        JSON.stringify(verdict),
      );
    },
  };

  const toTag = (r: {
    id: string;
    channel_id: string;
    label: string;
    normalized: string;
  }): Tag => ({
    id: r.id,
    channelId: r.channel_id,
    label: r.label,
    normalized: r.normalized,
  });

  return {
    db,
    async get(id) {
      return read(db.prepare('SELECT data FROM assets WHERE id = ?').get(id) as never);
    },
    async extended(assetId) {
      const row = db.prepare('SELECT data FROM asset_extended WHERE asset_id = ?').get(assetId) as
        { data: string } | undefined;
      return row ? (JSON.parse(row.data) as Record<string, unknown>) : undefined;
    },
    async schemas(channelId) {
      const rows = db
        .prepare(
          `SELECT id, channel_id, media_type, category_path, fields, version
             FROM field_schemas WHERE channel_id = ? ORDER BY id`,
        )
        .all(channelId) as {
        id: string;
        channel_id: string;
        media_type: string;
        category_path: string | null;
        fields: string;
        version: number;
      }[];
      return rows.map((r) => ({
        id: r.id,
        channelId: r.channel_id,
        mediaType: r.media_type,
        // Omit rather than set null: `categoryPath: null` is not the same value as absent, and
        // absent is what "applies channel-wide" means.
        ...(r.category_path !== null ? { categoryPath: r.category_path } : {}),
        fields: JSON.parse(r.fields) as FieldSchema['fields'],
        version: r.version,
      }));
    },
    async tagsOf(assetId) {
      const rows = db
        .prepare(
          `SELECT t.id, t.channel_id, t.label, t.normalized
             FROM asset_tags a JOIN tags t ON t.id = a.tag_id
            WHERE a.asset_id = ? ORDER BY t.normalized`,
        )
        .all(assetId) as { id: string; channel_id: string; label: string; normalized: string }[];
      return rows.map(toTag);
    },
    async listTags(channelId) {
      const rows = db
        .prepare(
          'SELECT id, channel_id, label, normalized FROM tags WHERE channel_id = ? ORDER BY normalized',
        )
        .all(channelId) as { id: string; channel_id: string; label: string; normalized: string }[];
      return rows.map(toTag);
    },
    async search(channelId, query, limit) {
      const clauses: string[] = [];
      const params: unknown[] = [channelId];

      if (query.exact.length > 0) {
        clauses.push(`term IN (${query.exact.map(() => '?').join(', ')})`);
        params.push(...query.exact);
      }
      if (query.prefix !== undefined) {
        // A RANGE, not `LIKE 'p%'`. SQLite only uses an index for LIKE when case-sensitivity is
        // enabled globally, which is a pragma this store has no business setting for the whole
        // connection. `>= p AND < bound` is an index scan unconditionally.
        clauses.push('(term >= ? AND term < ?)');
        params.push(query.prefix, prefixUpperBound(query.prefix));
      }
      if (clauses.length === 0) return [];

      // AND semantics, and the arithmetic is only sound because `(asset_id, term)` is the PRIMARY
      // KEY: each term appears at most once per asset, so summing the matches of the exact set
      // counts DISTINCT terms without a DISTINCT. A duplicate row would silently satisfy the
      // HAVING with one term matched twice.
      const having: string[] = [];
      if (query.exact.length > 0) {
        having.push(
          `SUM(CASE WHEN term IN (${query.exact.map(() => '?').join(', ')}) THEN 1 ELSE 0 END) >= ?`,
        );
        params.push(...query.exact, query.exact.length);
      }
      if (query.prefix !== undefined) {
        having.push('SUM(CASE WHEN term >= ? AND term < ? THEN 1 ELSE 0 END) >= 1');
        params.push(query.prefix, prefixUpperBound(query.prefix));
      }

      params.push(limit);
      const rows = db
        .prepare(
          `SELECT asset_id, COUNT(*) AS score
             FROM asset_search
            WHERE channel_id = ? AND (${clauses.join(' OR ')})
            GROUP BY asset_id
           HAVING ${having.join(' AND ')}
            ORDER BY score DESC, asset_id DESC
            LIMIT ?`,
        )
        .all(...(params as never[])) as { asset_id: string; score: number }[];
      return rows.map((r) => ({ assetId: r.asset_id, score: Number(r.score) }));
    },
    async listByChannel(channelId, options = {}) {
      // Ordered by id, which is a ULID and therefore chronological — a stable order without a
      // second column, and the one a catalogue listing wants anyway. It is also what makes the
      // keyset cursor work: `id > after` is meaningless without a total order on the same column.
      const desc = options.order === 'desc';
      const where = ['channel_id = ?'];
      const params: unknown[] = [channelId];
      if (options.after !== undefined) {
        // The comparison flips with the order: a keyset cursor only means "the next page"
        // relative to the direction it was produced in, so `id > after` under DESC would page
        // backwards into rows the caller has already seen.
        where.push(desc ? 'id < ?' : 'id > ?');
        params.push(options.after);
      }
      if (options.categoryIds !== undefined) {
        // An empty set matches nothing — a subtree that turned out empty, not "every category".
        if (options.categoryIds.length === 0) return [];
        where.push(
          `json_extract(data, '$.categoryId') IN (${options.categoryIds.map(() => '?').join(', ')})`,
        );
        params.push(...options.categoryIds);
      }
      if (options.states !== undefined) {
        if (options.states.length === 0) return [];
        where.push(`state IN (${options.states.map(() => '?').join(', ')})`);
        params.push(...options.states);
      }
      let sql =
        `SELECT data FROM assets WHERE ${where.join(' AND ')} ORDER BY id` + (desc ? ' DESC' : '');
      if (options.limit !== undefined) {
        sql += ' LIMIT ?';
        params.push(options.limit);
      }
      const rows = db.prepare(sql).all(...(params as never[])) as { data: string }[];
      return rows.map((r) => JSON.parse(r.data) as Asset);
    },

    async lapsed(now, limit) {
      // julianday() reads an offset; a text comparison would not.
      const rows = db
        .prepare(
          `SELECT data FROM assets
            WHERE state = 'approved' AND json_extract(data, '$.expiresAt') IS NOT NULL
              AND julianday(json_extract(data, '$.expiresAt')) <= julianday(?)
            ORDER BY julianday(json_extract(data, '$.expiresAt')), id
            LIMIT ?`,
        )
        .all(now, limit) as { data: string }[];
      return rows.map((r) => JSON.parse(r.data) as Asset);
    },
    async retentionLapsed(now, limit) {
      const rows = db
        .prepare(
          `SELECT data FROM assets
            WHERE state = 'rejected' AND json_extract(data, '$.retainUntil') IS NOT NULL
              AND julianday(json_extract(data, '$.retainUntil')) <= julianday(?)
            ORDER BY julianday(json_extract(data, '$.retainUntil')), id
            LIMIT ?`,
        )
        .all(now, limit) as { data: string }[];
      return rows.map((r) => JSON.parse(r.data) as Asset);
    },
    async countByState(channelId) {
      // The `state` COLUMN, not `json_extract(data, '$.state')`. Both would return the same
      // numbers; only one of them uses `assets_channel_idx (channel_id, state)`, and the whole
      // reason this is an endpoint rather than a client-side tally is that it must not scan.
      const rows = db
        .prepare('SELECT state, COUNT(*) AS n FROM assets WHERE channel_id = ? GROUP BY state')
        .all(channelId) as { state: string; n: number }[];
      return Object.fromEntries(rows.map((r) => [r.state, r.n]));
    },
    async settings(filter) {
      return settings.list(db, { area: 'mam', ...filter });
    },
    async setting(key, level, scopeId) {
      return settings.get(db, 'mam', key, level, scopeId);
    },
    async configVersion() {
      const row = db.prepare('SELECT version FROM mam_config WHERE id = 1').get() as
        { version: number } | undefined;
      return row?.version ?? 1;
    },
    async filesOf(assetId) {
      const rows = db
        .prepare('SELECT data FROM asset_files WHERE asset_id = ? ORDER BY kind, variant')
        .all(assetId) as { data: string }[];
      return rows.map((r) => JSON.parse(r.data) as FileRef);
    },
    async shotlistOf(assetId) {
      const rows = db
        .prepare('SELECT data FROM shotlist_items WHERE asset_id = ? ORDER BY start_ms, end_ms, id')
        .all(assetId) as { data: string }[];
      return rows.map((r) => JSON.parse(r.data) as ShotListItem);
    },
    async verdictsOf(assetId) {
      const rows = db
        .prepare(
          'SELECT data FROM review_verdicts WHERE asset_id = ? ORDER BY decided_at DESC, id DESC',
        )
        .all(assetId) as { data: string }[];
      return rows.map((r) => JSON.parse(r.data) as Verdict);
    },
    async facetSearch(channelId, filters, limit, within) {
      const params: (string | number)[] = [channelId];
      const where: string[] = ['a.channel_id = ?'];
      for (const f of filters) {
        if (f.values.length === 0) continue;
        where.push(
          `EXISTS (SELECT 1 FROM asset_facets x WHERE x.asset_id = a.id AND x.facet = ?
                    AND x.value IN (${f.values.map(() => '?').join(', ')}))`,
        );
        params.push(f.facet, ...f.values);
      }
      if (within !== undefined) {
        if (within.length === 0) return [];
        where.push(`a.id IN (${within.map(() => '?').join(', ')})`);
        params.push(...within);
      }
      params.push(limit);
      const rows = db
        .prepare(
          `SELECT a.id FROM assets a WHERE ${where.join(' AND ')} ORDER BY a.id DESC LIMIT ?`,
        )
        .all(...params) as { id: string }[];
      return rows.map((r) => r.id);
    },
    async facetsOf(assetIds) {
      const unique = [...new Set(assetIds)];
      if (unique.length === 0) return [];
      const rows = db
        .prepare(
          `SELECT asset_id, facet, value FROM asset_facets
            WHERE asset_id IN (${unique.map(() => '?').join(', ')})`,
        )
        .all(...unique) as { asset_id: string; facet: string; value: string }[];
      return rows.map((r) => ({ assetId: r.asset_id, facet: r.facet, value: r.value }));
    },
    async categories(channelId) {
      const rows = db
        .prepare('SELECT data FROM categories WHERE channel_id = ? ORDER BY path')
        .all(channelId) as { data: string }[];
      return rows.map((r) => JSON.parse(r.data) as Category);
    },
    async category(id) {
      const row = db.prepare('SELECT data FROM categories WHERE id = ?').get(id) as
        { data: string } | undefined;
      return row ? (JSON.parse(row.data) as Category) : undefined;
    },
    async terms(channelId, vocabulary) {
      const rows = db
        .prepare(
          `SELECT data FROM vocabulary_terms WHERE channel_id = ? AND vocabulary = ?
           ORDER BY json_extract(data, '$.sortOrder'), key`,
        )
        .all(channelId, vocabulary) as { data: string }[];
      return rows.map((r) => JSON.parse(r.data) as VocabularyTerm);
    },
    async mediaTypes(channelId) {
      const rows = db
        .prepare('SELECT data FROM media_types WHERE channel_id = ? ORDER BY key')
        .all(channelId) as { data: string }[];
      return rows.map((r) => JSON.parse(r.data) as MediaTypeRow);
    },
    async people(channelId) {
      const rows = db
        .prepare(
          `SELECT data FROM people WHERE channel_id = ? ORDER BY json_extract(data, '$.name'), id`,
        )
        .all(channelId) as { data: string }[];
      return rows.map((r) => JSON.parse(r.data) as Person);
    },
    async person(id) {
      const row = db.prepare('SELECT data FROM people WHERE id = ?').get(id) as
        { data: string } | undefined;
      return row ? (JSON.parse(row.data) as Person) : undefined;
    },
    async term(id) {
      const row = db.prepare('SELECT data FROM vocabulary_terms WHERE id = ?').get(id) as
        { data: string } | undefined;
      return row ? (JSON.parse(row.data) as VocabularyTerm) : undefined;
    },
    async editProject(id) {
      const row = db.prepare('SELECT data FROM edit_projects WHERE id = ?').get(id) as
        { data: string } | undefined;
      return row ? (JSON.parse(row.data) as EditProject) : undefined;
    },
    async editProjectsOf(channelId, sourceAssetId) {
      // Newest first by id: a ULID sorts by creation time. The (channel, source, id) index serves it.
      const rows = db
        .prepare(
          'SELECT data FROM edit_projects WHERE channel_id = ? AND source_asset_id = ? ORDER BY id DESC',
        )
        .all(channelId, sourceAssetId) as { data: string }[];
      return rows.map((r) => JSON.parse(r.data) as EditProject);
    },
    async categoryPaths(ids) {
      const unique = [...new Set(ids)];
      if (unique.length === 0) return new Map();
      const rows = db
        .prepare(
          `SELECT id, path FROM categories WHERE id IN (${unique.map(() => '?').join(', ')})`,
        )
        .all(...unique) as { id: string; path: string }[];
      return new Map(rows.map((r) => [r.id, r.path]));
    },
    async transaction(fn) {
      return withTransactionAsync(db, () => fn(tx));
    },
    async close() {
      db.close();
    },
  };
}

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
import type { InboundFeed } from './feed.ts';
import type { IntegrationStore, IntegrationTx } from './store.ts';

export const sqliteMigrations: Migration[] = [
  outboxMigration,
  outboxHeadersMigration,
  // The Tier-3 settings table every service with an outbox is given (EP-33.2) — none declared yet.
  settingsMigration,
  {
    id: 'integration_inbound_feeds',
    up: `CREATE TABLE IF NOT EXISTS inbound_feeds (
           id         TEXT PRIMARY KEY,
           channel_id TEXT NOT NULL,
           name       TEXT NOT NULL,
           version    INTEGER NOT NULL,
           data       TEXT NOT NULL
         );
         CREATE INDEX IF NOT EXISTS inbound_feeds_channel_idx ON inbound_feeds (channel_id, name, id);`,
  },
];

const toFeed = (row: { data: string }): InboundFeed => JSON.parse(row.data) as InboundFeed;

export function sqliteIntegrationStore(path = ':memory:'): IntegrationStore & { db: Db } {
  const db = openDb(path);
  migrate(db, sqliteMigrations);
  const outbox = new SqliteOutboxStore(db);

  const tx: IntegrationTx = {
    async putInboundFeed(feed, ifVersion) {
      const params = [feed.channelId, feed.name, feed.version, JSON.stringify(feed), feed.id];
      const result =
        ifVersion !== undefined
          ? db
              .prepare(
                `UPDATE inbound_feeds SET channel_id = ?, name = ?, version = ?, data = ?
                 WHERE id = ? AND version = ?`,
              )
              .run(...params, ifVersion)
          : db
              .prepare(
                `INSERT INTO inbound_feeds (channel_id, name, version, data, id)
                 VALUES (?, ?, ?, ?, ?) ON CONFLICT (id) DO NOTHING`,
              )
              .run(...params);
      return Number(result.changes) === 1;
    },
    async enqueue(record) {
      outbox.enqueue(record);
    },
  };

  return {
    db,
    async transaction(fn) {
      return withTransactionAsync(db, () => fn(tx));
    },
    async inboundFeed(id) {
      const row = db.prepare('SELECT data FROM inbound_feeds WHERE id = ?').get(id) as
        { data: string } | undefined;
      return row ? toFeed(row) : undefined;
    },
    async inboundFeeds(channelId) {
      const rows = db
        .prepare('SELECT data FROM inbound_feeds WHERE channel_id = ? ORDER BY name, id')
        .all(channelId) as { data: string }[];
      return rows.map(toFeed);
    },
    async close() {
      db.close();
    },
  };
}

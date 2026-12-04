// The Postgres adapter — production. Same port, same conformance suite.

import type { Migration } from '@atlas/data';
import {
  outboxHeadersMigration,
  outboxMigration,
  PgOutboxStore,
  settingsMigration,
  withTransaction,
  type PgPool,
} from '@atlas/data-pg';
import type { InboundFeed } from './feed.ts';
import type { IntegrationStore, IntegrationTx } from './store.ts';

export const pgMigrations: Migration[] = [
  outboxMigration,
  outboxHeadersMigration,
  // The Tier-3 settings table every service with an outbox is given (EP-33.2) — none declared yet.
  settingsMigration,
  {
    id: 'integration_inbound_feeds',
    up: `CREATE TABLE IF NOT EXISTS inbound_feeds (
           id         text PRIMARY KEY,
           channel_id text NOT NULL,
           name       text NOT NULL,
           version    integer NOT NULL,
           data       jsonb NOT NULL
         );
         CREATE INDEX IF NOT EXISTS inbound_feeds_channel_idx ON inbound_feeds (channel_id, name, id);`,
  },
];

export function pgIntegrationStore(pool: PgPool): IntegrationStore {
  const outbox = new PgOutboxStore(pool);

  return {
    async transaction(fn) {
      return withTransaction(pool, async (client) => {
        const tx: IntegrationTx = {
          async putInboundFeed(feed, ifVersion) {
            const params = [feed.channelId, feed.name, feed.version, JSON.stringify(feed), feed.id];
            const result =
              ifVersion !== undefined
                ? await client.query(
                    `UPDATE inbound_feeds SET channel_id = $1, name = $2, version = $3, data = $4
                     WHERE id = $5 AND version = $6`,
                    [...params, ifVersion],
                  )
                : await client.query(
                    `INSERT INTO inbound_feeds (channel_id, name, version, data, id)
                     VALUES ($1, $2, $3, $4, $5) ON CONFLICT (id) DO NOTHING`,
                    params,
                  );
            return result.rowCount === 1;
          },
          async enqueue(record) {
            await outbox.enqueue(client, record);
          },
        };
        return fn(tx);
      });
    },
    async inboundFeed(id) {
      const { rows } = await pool.query<{ data: InboundFeed }>(
        'SELECT data FROM inbound_feeds WHERE id = $1',
        [id],
      );
      return rows[0]?.data;
    },
    async inboundFeeds(channelId) {
      // `COLLATE "C"`: byte order, which is what sqlite's default BINARY gives — the two adapters
      // must list in the same order, and a database's locale collation would not.
      const { rows } = await pool.query<{ data: InboundFeed }>(
        'SELECT data FROM inbound_feeds WHERE channel_id = $1 ORDER BY name COLLATE "C", id',
        [channelId],
      );
      return rows.map((r) => r.data);
    },
    async close() {
      await pool.end();
    },
  };
}

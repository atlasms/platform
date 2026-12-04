// The integration store conformance suite against node:sqlite. store-pg.test.ts runs the SAME suite
// against Postgres.

import { SqliteOutboxStore } from '@atlas/data';
import { integrationStoreConformance } from '../src/store-conformance.ts';
import { sqliteIntegrationStore } from '../src/store-sqlite.ts';

integrationStoreConformance('sqliteIntegrationStore', {
  make: async () => {
    const store = sqliteIntegrationStore();
    return { store, outbox: new SqliteOutboxStore(store.db) };
  },
});

// The newsroom store conformance suite against node:sqlite. store-pg.test.ts runs the SAME suite
// against Postgres.

import { SqliteOutboxStore } from '@atlas/data';
import { newsroomStoreConformance } from '../src/store-conformance.ts';
import { sqliteNewsroomStore } from '../src/store-sqlite.ts';

newsroomStoreConformance('sqliteNewsroomStore', {
  make: async () => {
    const store = sqliteNewsroomStore();
    return { store, outbox: new SqliteOutboxStore(store.db) };
  },
});

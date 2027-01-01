// The newsroom store conformance suite against a REAL Postgres: two writers at once are two
// connections there, which node:sqlite cannot have.
//
// CI runs this — the workflow declares a Postgres service and sets ATLAS_PG_URL. Locally it skips
// unless you point it at one:
//
//   ATLAS_PG_URL=postgres://atlas:atlas@localhost:55432/atlas npm test -w @atlas/newsroom

import test from 'node:test';
import { migrate, openPool, PgOutboxStore } from '@atlas/data-pg';
import { newsroomStoreConformance } from '../src/store-conformance.ts';
import { pgMigrations, pgNewsroomStore } from '../src/store-pg.ts';

const URL = process.env['ATLAS_PG_URL'];

if (!URL) {
  if (process.env['CI']) {
    throw new Error(
      'ATLAS_PG_URL is unset in CI: the Postgres newsroom-store conformance would skip, leaving the ' +
        'deployed adapter unexercised. Restore the postgres service in .github/workflows/ci.yml.',
    );
  }
  test(
    'Postgres newsroom store conformance',
    { skip: 'set ATLAS_PG_URL to run against a real database' },
    () => {},
  );
} else {
  const connectionString = URL;
  let n = 0;
  newsroomStoreConformance('pgNewsroomStore', {
    make: async () => {
      const schema = `news_${Date.now().toString(36)}_${n++}`;
      const pool = openPool({ connectionString, schema });
      await pool.query(`CREATE SCHEMA ${schema}`);
      await migrate(pool, pgMigrations);
      return {
        store: pgNewsroomStore(pool),
        outbox: new PgOutboxStore(pool),
        cleanup: async () => {
          await pool.query(`DROP SCHEMA ${schema} CASCADE`).catch(() => undefined);
          // Every suite shares one server and its 100 connections: an idle pool keeps its own for 10 s.
          await pool.end();
        },
      };
    },
  });
}

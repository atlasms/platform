// #711 — the first administrator: made without an administrator, refused once one exists, and
// written like any other account — the events and the audit, through the outbox.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { SqliteOutboxStore } from '@atlas/data';
import { migrate, openPool } from '@atlas/data-pg';
import { validateMessage, type Envelope } from '@atlas/contracts';
import { canEnforce } from '@atlas/policy';
import {
  BOOTSTRAP_ACTOR,
  IamAdmin,
  IamService,
  KeyRing,
  pgIamStore,
  pgMigrations,
  seedStarterRoles,
  sqliteIamStore,
} from '../src/index.ts';

const PASSWORD = 'a long enough passphrase';

async function harness({ roles = true } = {}) {
  const store = sqliteIamStore();
  const service = new IamService({ keyRing: await KeyRing.create('k1'), store });
  if (roles) await seedStarterRoles(store);
  const admin = new IamAdmin({ service, store });
  const outbox = new SqliteOutboxStore(store.db);
  const emitted = async () =>
    (await outbox.listUnsent(1000)).map((r) => r.message.body as Envelope);
  return { store, service, admin, emitted };
}

test('the first administrator holds the administrator role, reaching every channel', async () => {
  const h = await harness();
  const user = await h.admin.bootstrapAdministrator({
    username: ' admin ',
    password: PASSWORD,
    channelId: 'ch1',
  });
  assert.equal(user.username, 'admin');
  assert.equal(user.channelId, 'ch1');
  assert.equal(user.version, 2, 'created, then granted: two audited revisions');

  const assignments = await h.store.assignments(user.id);
  assert.deepEqual(
    assignments.map((a) => a.roleId),
    ['administrator'],
  );
  const policy = await h.service.effectivePolicy(user.id);
  for (const channelId of ['ch1', 'ch99']) {
    assert.ok(canEnforce(policy, 'user:admin', { type: 'user', channelId }));
  }
  // The password works: this is an account a person signs in with.
  const login = await h.service.login('admin', PASSWORD);
  assert.ok(login.accessToken);
});

test('it writes what any account creation writes, as the bootstrap service', async () => {
  const h = await harness();
  const user = await h.admin.bootstrapAdministrator({
    username: 'admin',
    password: PASSWORD,
    channelId: 'ch1',
  });
  const events = await h.emitted();
  assert.deepEqual(
    events.map((e) => e.type),
    ['user.created', 'audit.recorded', 'permissions.changed', 'audit.recorded'],
  );
  for (const e of events) {
    assert.deepEqual(validateMessage(e), { valid: true, errors: [] });
    assert.deepEqual(e.actor, { kind: 'service', id: BOOTSTRAP_ACTOR });
    assert.equal(e.channelId, 'ch1');
  }
  const audits = events.filter((e) => e.type === 'audit.recorded');
  const payloads = audits.map(
    (e) => e.payload as { entityId: string; revision: number; action: string; delta: object },
  );
  assert.deepEqual(
    payloads.map((p) => [p.entityId, p.revision, p.action]),
    [
      [user.id, 1, 'user.created'],
      [user.id, 2, 'user.updated'],
    ],
  );
  assert.ok('assignments' in payloads[1]!.delta, 'the grant is in the second revision');
  assert.ok(
    !JSON.stringify(events).includes(PASSWORD),
    'the password is in no event, delta or audit',
  );
});

test('refused once an administrator exists, directly or through a group', async () => {
  const h = await harness();
  await h.admin.bootstrapAdministrator({ username: 'admin', password: PASSWORD, channelId: 'ch1' });
  await assert.rejects(
    h.admin.bootstrapAdministrator({ username: 'second', password: PASSWORD, channelId: 'ch1' }),
    /an administrator already exists/,
  );
  assert.equal(await h.store.userByUsername('second'), undefined, 'nothing was written');

  const g = await harness();
  const member = await g.service.createUser({ username: 'jo', password: PASSWORD });
  await g.store.transaction(async (tx) => {
    await tx.putGroup({ id: 'admins', name: 'Admins', roleIds: ['administrator'], version: 1 });
    await tx.putMembership({ groupId: 'admins', userId: member.id });
  });
  await assert.rejects(
    g.admin.bootstrapAdministrator({ username: 'admin', password: PASSWORD, channelId: 'ch1' }),
    /an administrator already exists/,
  );
});

test('refused without a usable username, channel or password, or before the roles exist', async () => {
  const h = await harness();
  const ok = { username: 'admin', password: PASSWORD, channelId: 'ch1' };
  await assert.rejects(h.admin.bootstrapAdministrator({ ...ok, username: '  ' }), /username/);
  await assert.rejects(h.admin.bootstrapAdministrator({ ...ok, channelId: 'Ch 1' }), /channel/);
  await assert.rejects(h.admin.bootstrapAdministrator({ ...ok, password: 'short' }), /12/);
  assert.equal(await h.store.userByUsername('admin'), undefined);

  const bare = await harness({ roles: false });
  await assert.rejects(bare.admin.bootstrapAdministrator(ok), /role is not registered/);
});

// The command an operator runs, against a REAL database: `ATLAS_PG_URL` as CI's workflow sets it.
const PG_URL = process.env['ATLAS_PG_URL'];
const SCRIPT = fileURLToPath(new URL('../src/bootstrap-admin.ts', import.meta.url));

// The operator runs it as SOURCE, with plain `node` (no build, no loader): IAM's controllers carry
// decorators since ADR-0014, which strip-only TypeScript refuses, so they must stay out of this
// script's import graph. No database needed to prove it loads: with no arguments it prints usage.
test('bootstrap-admin.ts loads under plain node (strip-only), so the documented command works', () => {
  const run = spawnSync(process.execPath, ['--no-warnings', SCRIPT], { encoding: 'utf8' });
  assert.equal(run.status, 1, run.stderr);
  assert.match(run.stderr, /usage: bootstrap-admin\.ts/);
});

test(
  'bootstrap-admin.ts: reads the password from stdin, creates once, then refuses',
  { skip: PG_URL ? false : 'set ATLAS_PG_URL to run' },
  async () => {
    const schema = `iam_boot_${Date.now().toString(36)}`;
    const pool = openPool({ connectionString: PG_URL!, schema });
    try {
      await migrate(pool, pgMigrations);
      await seedStarterRoles(pgIamStore(pool));
      const run = (username: string, input: string) =>
        spawnSync(process.execPath, [SCRIPT, username, 'ch1'], {
          input,
          encoding: 'utf8',
          env: { ...process.env, ATLAS_PG_URL: PG_URL!, ATLAS_PG_SCHEMA: schema },
        });

      const first = run('admin', `${PASSWORD}\n`);
      assert.equal(first.status, 0, first.stderr);
      assert.match(first.stdout, /created administrator admin/);
      const store = pgIamStore(pool);
      const user = await store.userByUsername('admin');
      assert.ok(user);
      // The trailing newline was the terminal's: the password is the line without it.
      const service = new IamService({ keyRing: await KeyRing.create('k1'), store });
      assert.ok((await service.login('admin', PASSWORD)).accessToken);
      const { rows } = await pool.query<{ n: string }>(
        'SELECT count(*) AS n FROM outbox WHERE sent_at IS NULL',
      );
      assert.equal(Number(rows[0]?.n), 4, 'four events wait for the running relay');

      const second = run('other', `${PASSWORD}\n`);
      assert.equal(second.status, 1);
      assert.match(second.stderr, /refused: an administrator already exists/);
    } finally {
      await pool.query(`DROP SCHEMA ${schema} CASCADE`).catch(() => undefined);
      await pool.end();
    }
  },
);

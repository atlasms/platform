// Service principals (ADR-0013; iam.md §13f): a user of kind `service`, named svc-…, with no
// password; client secrets issued once, stored hashed, two live at most, audited; and
// `POST /auth/token`, which trades a live secret for a five-minute token in ONE channel — every
// refusal the same 401.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { SqliteOutboxStore } from '@atlas/data';
import type { Envelope } from '@atlas/contracts';
import {
  buildIamApp,
  IamAdmin,
  IamService,
  KeyRing,
  seedStarterRoles,
  sqliteIamStore,
  type User,
} from '../src/index.ts';
import { hashClientSecret, newClientSecret, prefixOfSecret } from '../src/client-secrets.ts';

const PASSWORD = 'correct horse battery';

async function harness() {
  const store = sqliteIamStore();
  const keyRing = await KeyRing.create('k1');
  const service = new IamService({ keyRing, store });
  await seedStarterRoles(store);
  const root = await service.createUser({ username: 'root', password: PASSWORD });
  const chAdmin = await service.createUser({
    username: 'admin12',
    password: PASSWORD,
    channelId: 'ch12',
  });
  await store.transaction(async (tx) => {
    await tx.putAssignment({
      id: 'root-admin',
      userId: root.id,
      rule: { id: 'root-admin', permissions: ['user:admin'] },
    });
    await tx.putAssignment({
      id: 'ch12-admin',
      userId: chAdmin.id,
      rule: { id: 'ch12-admin', permissions: ['user:admin'], scope: { channelIds: ['ch12'] } },
    });
  });
  const admin = new IamAdmin({ service, store });
  const app = await buildIamApp({ service, keyRing, admin });
  const outbox = new SqliteOutboxStore(store.db);
  const as = (user: User) => ({
    'x-atlas-user': user.id,
    ...(user.channelId ? { 'x-atlas-channel': user.channelId } : {}),
    'content-type': 'application/json',
  });
  const post = (user: User, url: string, payload?: unknown) =>
    app.inject({
      method: 'POST',
      url,
      headers: as(user),
      ...(payload !== undefined ? { payload: payload as object } : {}),
    });
  /** svc-integration in ch12, granted approved-asset reads there, with one live secret. */
  const principal = async () => {
    const created = await post(chAdmin, '/api/v1/users', {
      username: 'svc-integration',
      kind: 'service',
    });
    assert.equal(created.statusCode, 201, created.body);
    const user = created.json<User>();
    const grant = await post(chAdmin, `/api/v1/users/${user.id}/assignments`, {
      rule: {
        id: 'feeds-read',
        permissions: ['asset:read'],
        scope: { channelIds: ['ch12'], states: ['approved'] },
      },
    });
    assert.equal(grant.statusCode, 201, grant.body);
    const issued = await post(chAdmin, `/api/v1/users/${user.id}/client-secrets`, {
      label: 'integration Secret',
    });
    assert.equal(issued.statusCode, 201, issued.body);
    return { user, issued };
  };
  const token = (payload: unknown) =>
    app.inject({ method: 'POST', url: '/auth/token', payload: payload as object });
  const audits = async () =>
    (await outbox.listUnsent(1000))
      .map((r) => r.message.body as Envelope)
      .filter((e) => e.type === 'audit.recorded')
      .map(
        (e) =>
          e.payload as { entityType: string; entityId: string; revision: number; delta: object },
      );
  return { store, service, app, root, chAdmin, post, principal, token, audits };
}

const claimsOf = (jwt: string) =>
  JSON.parse(Buffer.from(jwt.split('.')[1] ?? '', 'base64url').toString('utf8')) as Record<
    string,
    unknown
  >;

test('a service principal is kind service, named svc-, and never holds a password', async () => {
  const h = await harness();
  const { user } = await h.principal();
  assert.equal(user.kind, 'service');
  assert.equal(user.channelId, 'ch12');

  const refusals: Array<[Record<string, unknown>, RegExp]> = [
    [{ username: 'svc-other', kind: 'service', password: PASSWORD }, /no password/],
    [{ username: 'integration', kind: 'service' }, /named svc-/],
    [{ username: 'svc-person' }, /svc- names are for service principals/],
    [{ username: 'x', kind: 'robot' }, /kind must be user or service/],
  ];
  for (const [payload, why] of refusals) {
    const res = await h.post(h.chAdmin, '/api/v1/users', payload);
    assert.equal(res.statusCode, 422, JSON.stringify(payload));
    assert.match(res.body, why);
  }

  const patched = await h.app.inject({
    method: 'PATCH',
    url: `/api/v1/users/${user.id}`,
    headers: { 'x-atlas-user': h.chAdmin.id, 'x-atlas-channel': 'ch12' },
    payload: { password: PASSWORD },
  });
  assert.equal(patched.statusCode, 422);
  assert.equal(await h.store.credential(user.id), undefined);

  const login = await h.app.inject({
    method: 'POST',
    url: '/auth/login',
    payload: { username: 'svc-integration', password: PASSWORD },
  });
  assert.equal(login.statusCode, 401);
});

test('a client secret is shown once, stored as its hash, two live at most, revoked and kept — each audited', async () => {
  const h = await harness();
  const { user, issued } = await h.principal();
  assert.equal(issued.headers['cache-control'], 'no-store');
  const { secret, clientSecret } = issued.json<{
    secret: { id: string; prefix: string; label?: string; createdBy: string };
    clientSecret: string;
  }>();
  assert.match(clientSecret, /^asc_[A-Za-z0-9_-]{43}$/);
  assert.equal(secret.prefix, clientSecret.slice(4, 12));
  assert.equal(secret.label, 'integration Secret');
  assert.equal(secret.createdBy, h.chAdmin.id);
  assert.equal('hash' in secret, false);
  const [stored] = await h.store.clientSecrets(user.id);
  assert.ok(
    stored && stored.hash !== clientSecret && !JSON.stringify(stored).includes(clientSecret),
  );

  const listed = await h.app.inject({
    method: 'GET',
    url: `/api/v1/users/${user.id}/client-secrets`,
    headers: { 'x-atlas-user': h.chAdmin.id, 'x-atlas-channel': 'ch12' },
  });
  assert.equal(listed.statusCode, 200);
  assert.ok(!listed.body.includes('"hash"') && !listed.body.includes(clientSecret));

  const second = await h.post(h.chAdmin, `/api/v1/users/${user.id}/client-secrets`);
  assert.equal(second.statusCode, 201);
  assert.equal(
    (await h.post(h.chAdmin, `/api/v1/users/${user.id}/client-secrets`)).statusCode,
    409,
  );

  const revoke = `/api/v1/users/${user.id}/client-secrets/${secret.id}/revoke`;
  const revoked = await h.post(h.chAdmin, revoke);
  assert.equal(revoked.statusCode, 200, revoked.body);
  assert.ok(revoked.json<{ revokedAt?: string }>().revokedAt);
  assert.equal((await h.post(h.chAdmin, revoke)).statusCode, 409);
  assert.equal((await h.store.clientSecrets(user.id)).length, 2, 'revoked, never deleted');

  const trail = (await h.audits()).filter(
    (a) => a.entityType === 'client-secret' && a.entityId === secret.id,
  );
  assert.deepEqual(
    trail.map((a) => a.revision),
    [1, 2],
  );
  assert.ok(
    trail.every((a) => !JSON.stringify(a.delta).includes(stored!.hash)),
    'no hash in a delta',
  );
});

test('only a service principal has secrets, and another channel’s principal is not found', async () => {
  const h = await harness();
  const { user } = await h.principal();
  const res = await h.post(h.chAdmin, `/api/v1/users/${h.chAdmin.id}/client-secrets`);
  assert.equal(res.statusCode, 422);
  assert.match(res.body, /only a service principal/);

  const elsewhere = await h.service.createUser({
    username: 'admin99',
    password: PASSWORD,
    channelId: 'ch99',
  });
  await h.store.transaction((tx) =>
    tx.putAssignment({
      id: 'ch99-admin',
      userId: elsewhere.id,
      rule: { id: 'ch99-admin', permissions: ['user:admin'], scope: { channelIds: ['ch99'] } },
    }),
  );
  assert.equal(
    (await h.post(elsewhere, `/api/v1/users/${user.id}/client-secrets`)).statusCode,
    404,
  );
});

test('a live secret buys a five-minute service token for one channel; no refresh token', async () => {
  const h = await harness();
  const { user, issued } = await h.principal();
  const { clientSecret } = issued.json<{ clientSecret: string }>();
  const res = await h.token({ clientId: user.id, clientSecret, channelId: 'ch12' });
  assert.equal(res.statusCode, 200, res.body);
  const body = res.json<{
    accessToken: string;
    expiresIn: string;
    permVersion: number;
    refreshToken?: string;
  }>();
  assert.equal(body.expiresIn, '5m');
  assert.equal(body.refreshToken, undefined);
  const claims = claimsOf(body.accessToken);
  assert.equal(claims['sub'], user.id);
  assert.equal(claims['kind'], 'service');
  assert.equal(claims['channelId'], 'ch12');
  assert.deepEqual(claims['permissions'], ['asset:read']);
  assert.equal(Number(claims['exp']) - Number(claims['iat']), 300);

  const [event] = await h.store.loginEvents({ userId: user.id, limit: 1 });
  assert.deepEqual([event?.result, event?.reason], ['success', 'client credentials']);
});

test('every refusal of a token is the same 401; a malformed request is a 422', async () => {
  const h = await harness();
  const { user, issued } = await h.principal();
  const { clientSecret, secret } = issued.json<{ clientSecret: string; secret: { id: string } }>();
  const second = (await h.post(h.chAdmin, `/api/v1/users/${user.id}/client-secrets`)).json<{
    clientSecret: string;
  }>().clientSecret;

  const unheld = `asc_${'A'.repeat(43)}`;
  const cases: Array<[string, Record<string, unknown>]> = [
    ['an unknown id', { clientId: '01J00000000000000000000000', clientSecret, channelId: 'ch12' }],
    ['a person', { clientId: h.chAdmin.id, clientSecret, channelId: 'ch12' }],
    ['a wrong secret', { clientId: user.id, clientSecret: unheld, channelId: 'ch12' }],
    ['no grant in the channel', { clientId: user.id, clientSecret, channelId: 'ch99' }],
  ];
  const messages = new Set<string>();
  for (const [why, payload] of cases) {
    const res = await h.token(payload);
    assert.equal(res.statusCode, 401, why);
    messages.add(res.json<{ message: string }>().message);
  }

  // Revoked: the first secret opens nothing; the second still does.
  await h.post(h.chAdmin, `/api/v1/users/${user.id}/client-secrets/${secret.id}/revoke`);
  const revoked = await h.token({ clientId: user.id, clientSecret, channelId: 'ch12' });
  assert.equal(revoked.statusCode, 401);
  messages.add(revoked.json<{ message: string }>().message);
  assert.equal(
    (await h.token({ clientId: user.id, clientSecret: second, channelId: 'ch12' })).statusCode,
    200,
  );

  // Disabled: no token, whatever the secret.
  await h.app.inject({
    method: 'PATCH',
    url: `/api/v1/users/${user.id}`,
    headers: { 'x-atlas-user': h.chAdmin.id, 'x-atlas-channel': 'ch12' },
    payload: { state: 'disabled' },
  });
  const disabled = await h.token({ clientId: user.id, clientSecret: second, channelId: 'ch12' });
  assert.equal(disabled.statusCode, 401);
  messages.add(disabled.json<{ message: string }>().message);
  assert.equal(messages.size, 1, 'nothing tells the refusals apart');

  for (const payload of [
    {},
    { clientId: user.id, clientSecret: second },
    { clientId: user.id, clientSecret: second, channelId: 'no spaces' },
    { clientId: user.id, clientSecret: second, channelId: 'ch12', extra: 1 },
  ]) {
    assert.equal((await h.token(payload)).statusCode, 422, JSON.stringify(payload));
  }
  const failures = (await h.store.loginEvents({ userId: user.id })).filter(
    (e) => e.result === 'failure',
  );
  assert.ok(failures.length >= 3, 'refusals are in the login history');
});

test('an unscoped grant reaches every channel; a scoped one only its own', async () => {
  const h = await harness();
  const created = await h.post(h.root, '/api/v1/users', {
    username: 'svc-platform',
    kind: 'service',
    channelId: null,
  });
  assert.equal(created.statusCode, 201, created.body);
  const user = created.json<User>();
  await h.post(h.root, `/api/v1/users/${user.id}/assignments`, {
    rule: { id: 'everywhere', permissions: ['asset:read'] },
  });
  const { clientSecret } = (await h.post(h.root, `/api/v1/users/${user.id}/client-secrets`)).json<{
    clientSecret: string;
  }>();
  for (const channelId of ['ch12', 'ch99']) {
    const res = await h.token({ clientId: user.id, clientSecret, channelId });
    assert.equal(res.statusCode, 200, `${channelId}: ${res.body}`);
    assert.equal(claimsOf(res.json<{ accessToken: string }>().accessToken)['channelId'], channelId);
  }
});

test('a secret that somehow belongs to a PERSON opens nothing: the token is for service principals only', async () => {
  // The API never issues one (422 above). This is the check behind it: a row written by any other
  // path — a restore, a hand edit — still buys a person no token.
  const h = await harness();
  const clientSecret = newClientSecret();
  await h.store.transaction((tx) =>
    tx.insertClientSecret({
      id: '01J00000000000000000000001',
      userId: h.chAdmin.id,
      prefix: prefixOfSecret(clientSecret),
      hash: hashClientSecret(clientSecret),
      createdBy: 'test',
      createdAt: '2026-12-19T00:00:00.000Z',
    }),
  );
  const res = await h.token({ clientId: h.chAdmin.id, clientSecret, channelId: 'ch12' });
  assert.equal(res.statusCode, 401);
});

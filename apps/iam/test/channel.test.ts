// EP-30.4 — moving a session to another channel (studio-frontend §3a; decided 2026-12-05: IAM
// re-issues the token). The token's channel IS tenant isolation (authorization-model §5b), so the
// rule is conservative: home always, a platform principal anywhere, otherwise only a channel a rule
// NAMES and only when no rule is unscoped — an unscoped role must never follow a person somewhere new.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createLocalJWKSet, decodeJwt, jwtVerify } from 'jose';
import type { Rule } from '@atlas/policy';
import {
  buildIamApp,
  channelSwitchRefusal,
  IamService,
  KeyRing,
  seedStarterRoles,
} from '../src/index.ts';

const PASSWORD = 'correct horse battery';

async function iam() {
  const keyRing = await KeyRing.create('k1');
  const service = new IamService({ keyRing, issuer: 'atlas-iam', audience: 'atlas' });
  await seedStarterRoles(service.store);
  /** A person homed in ch12 whose grants are channel-scoped — one in ch12, one in ch99. */
  const scoped = await service.createUser({
    username: 'sam',
    password: PASSWORD,
    channelId: 'ch12',
  });
  await service.store.transaction(async (tx) => {
    await tx.putAssignment({
      id: 'a-12',
      userId: scoped.id,
      rule: { id: 'r12', permissions: ['asset:write'], scope: { channelIds: ['ch12'] } },
    });
    await tx.putAssignment({
      id: 'a-99',
      userId: scoped.id,
      rule: { id: 'r99', permissions: ['asset:read'], scope: { channelIds: ['ch99'] } },
    });
  });
  /** A person homed in ch12 holding a starter role — unscoped, as every role assignment is. */
  const editor = await service.createUser({
    username: 'jo',
    password: PASSWORD,
    channelId: 'ch12',
  });
  await service.store.transaction((tx) =>
    tx.putAssignment({ id: 'a-editor', userId: editor.id, roleId: 'editor' }),
  );
  const jwks = createLocalJWKSet(keyRing.jwks() as Parameters<typeof createLocalJWKSet>[0]);
  const channelOf = async (accessToken: string) =>
    (await jwtVerify(accessToken, jwks, { issuer: 'atlas-iam', audience: 'atlas' })).payload[
      'channelId'
    ];
  return { keyRing, service, channelOf };
}

test('the rule: home, a platform principal, or a NAMED channel with no unscoped rule anywhere', () => {
  const named = (id: string, ...channelIds: string[]): Rule => ({
    id,
    permissions: ['asset:read'],
    scope: { channelIds },
  });
  const unscoped: Rule = { id: 'u', permissions: ['asset:write'] };
  assert.equal(channelSwitchRefusal('ch12', [unscoped], 'ch12'), undefined, 'home');
  assert.equal(channelSwitchRefusal(undefined, [unscoped], 'ch99'), undefined, 'platform-wide');
  assert.equal(channelSwitchRefusal('ch12', [named('a', 'ch12', 'ch99')], 'ch99'), undefined);
  assert.match(
    channelSwitchRefusal('ch12', [named('a', 'ch99'), unscoped], 'ch99')!,
    /not bounded to channels/,
    'one unscoped rule would follow the person into ch99',
  );
  assert.match(
    channelSwitchRefusal('ch12', [named('a', 'ch12')], 'ch99')!,
    /no grant in channel ch99/,
  );
  assert.match(
    channelSwitchRefusal('ch12', [named('a')], 'ch99')!,
    /no grant/,
    'channelIds: [] names no channel — as @atlas/policy reads it',
  );
});

test('a switch re-issues the token for the channel; refreshes stay there; the old token is spent', async () => {
  const { service, channelOf } = await iam();
  const first = await service.login('sam', PASSWORD);
  assert.equal(await channelOf(first.accessToken), 'ch12', 'a session starts at home');

  const moved = await service.switchChannel(first.refreshToken, 'ch99');
  assert.equal(await channelOf(moved.accessToken), 'ch99');
  const later = await service.refresh(moved.refreshToken);
  assert.equal(await channelOf(later.accessToken), 'ch99', 'a refresh carries the channel forward');

  // Rotation is a refresh's: the token a switch consumed is a reuse, and revokes the family.
  await assert.rejects(service.refresh(first.refreshToken), /reuse detected/);
  await assert.rejects(service.refresh(later.refreshToken), /invalid|reuse|revoked/);
});

test('a refused switch consumes nothing — the session goes on where it was', async () => {
  const { service, channelOf } = await iam();
  const pair = await service.login('sam', PASSWORD);
  await assert.rejects(service.switchChannel(pair.refreshToken, 'ch50'), {
    status: 403,
    message: /no grant in channel ch50/,
  });
  await assert.rejects(service.switchChannel(pair.refreshToken, '../ch12'), { status: 422 });
  await assert.rejects(service.switchChannel(pair.refreshToken, undefined), { status: 422 });
  const still = await service.refresh(pair.refreshToken);
  assert.equal(await channelOf(still.accessToken), 'ch12');
});

test('SECURITY: an unscoped role never follows its holder into another channel', async () => {
  const { service, channelOf } = await iam();
  const pair = await service.login('jo', PASSWORD);
  // jo is an editor — unscoped, so in a ch99 token it would be an editor of ch99.
  await assert.rejects(service.switchChannel(pair.refreshToken, 'ch99'), {
    status: 403,
    message: /not bounded to channels/,
  });
  const home = await service.switchChannel(pair.refreshToken, 'ch12');
  assert.equal(await channelOf(home.accessToken), 'ch12', 'home is always allowed');
});

test('over HTTP: POST /auth/channel — 200 with the pair, 403 and 401 as problems', async () => {
  const { service, keyRing } = await iam();
  const app = await buildIamApp({ service, keyRing });
  try {
    const login = await app.inject({
      method: 'POST',
      url: '/auth/login',
      payload: { username: 'sam', password: PASSWORD },
    });
    const { refreshToken } = login.json<{ refreshToken: string }>();
    const refused = await app.inject({
      method: 'POST',
      url: '/auth/channel',
      payload: { refreshToken, channelId: 'ch50' },
    });
    assert.equal(refused.statusCode, 403, refused.body);
    const moved = await app.inject({
      method: 'POST',
      url: '/auth/channel',
      payload: { refreshToken, channelId: 'ch99' },
    });
    assert.equal(moved.statusCode, 200, moved.body);
    assert.equal(decodeJwt(moved.json<{ accessToken: string }>().accessToken)['channelId'], 'ch99');
    const noToken = await app.inject({
      method: 'POST',
      url: '/auth/channel',
      payload: { channelId: 'ch99' },
    });
    assert.equal(noToken.statusCode, 401);
  } finally {
    await app.close();
  }
});

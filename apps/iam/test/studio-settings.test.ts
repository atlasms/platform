// EP-30.5 — the `studio` settings area IAM serves: a channel's brand accents. Open to read (every
// signed-in person needs their channel's look), written by `config:admin` in the channel; a colour
// that would be illegible where Studio puts it is refused; every write commits its row, its
// `audit.recorded` and its `config.changed` together.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { validatePayload } from '@atlas/contracts';
import {
  brandProblem,
  buildIamApp,
  contrastRatio,
  IamService,
  KeyRing,
  sqliteIamStore,
  StudioSettings,
} from '../src/index.ts';

async function iam() {
  const keyRing = await KeyRing.create('k1');
  const store = sqliteIamStore();
  const service = new IamService({ keyRing, store, issuer: 'atlas-iam', audience: 'atlas' });
  const admin = await service.createUser({
    username: 'ada',
    password: 'pw-pw-pw-pw',
    channelId: 'ch12',
  });
  const plain = await service.createUser({
    username: 'bo',
    password: 'pw-pw-pw-pw',
    channelId: 'ch12',
  });
  await store.transaction((tx) =>
    tx.putAssignment({
      id: 'a-config',
      userId: admin.id,
      rule: { id: 'c', permissions: ['config:admin'], scope: { channelIds: ['ch12'] } },
    }),
  );
  const outbox = () =>
    (
      store.db.prepare('SELECT subject, body FROM outbox ORDER BY rowid').all() as {
        subject: string;
        body: string;
      }[]
    ).map((r) => ({
      subject: r.subject,
      body: JSON.parse(r.body) as { type: string; payload: never },
    }));
  const studio = new StudioSettings({ service, store });
  return { keyRing, service, store, studio, outbox, admin, plain };
}

const accent = (view: { settings: { key: string; resolved: { value?: unknown } }[] }) =>
  view.settings.find((s) => s.key === 'brand.accentLight')?.resolved.value;

test('contrast: WCAG ratios, and the brand rule built on them', () => {
  assert.equal(contrastRatio('#ffffff', '#000000').toFixed(1), '21.0');
  assert.equal(contrastRatio('#0b5fa5', '#0b5fa5'), 1);
  assert.equal(brandProblem('brand.accentLight', '#0b5fa5'), undefined, "Studio's own accent");
  assert.match(brandProblem('brand.accentLight', '#ffd400')!, /contrast against #ffffff/);
  assert.equal(brandProblem('brand.accentDark', '#ffd400'), undefined, 'yellow reads on dark');
  assert.match(brandProblem('brand.accentDark', '#0b2a4a')!, /against #1f1f1f/);
  assert.equal(brandProblem('brand.accentLight', null), undefined, 'a cleared value is no colour');
});

test('anyone signed in reads the area; only config:admin in the channel writes its brand', async () => {
  const { studio, admin, plain, outbox } = await iam();
  const bo = { userId: plain.id, channelId: 'ch12' };
  const ada = { userId: admin.id, channelId: 'ch12' };

  const before = await studio.view(bo);
  assert.equal(before.area, 'studio');
  assert.equal(accent(before), null, "unset: Studio's own palette");
  assert.deepEqual(before.settings.find((s) => s.key === 'brand.accentLight')?.writable, []);

  await assert.rejects(
    studio.put(bo, 'brand.accentLight', { level: 'channel', value: '#7a1fa2' }, undefined),
    { status: 403 },
  );
  const set = await studio.put(
    ada,
    'brand.accentLight',
    { level: 'channel', value: '#7a1fa2' },
    undefined,
  );
  assert.equal(set.resolved.value, '#7a1fa2');
  assert.equal(set.resolved.origin, 'channel');
  assert.equal(accent(await studio.view(bo)), '#7a1fa2', 'everyone in the channel sees it');
  assert.equal(accent(await studio.view({ userId: plain.id, channelId: 'ch99' })), null);

  // The row, its audit delta and its config.changed — in the SAME transaction.
  const [audit, changed] = outbox().slice(-2);
  assert.equal(audit?.body.type, 'audit.recorded');
  assert.equal(audit?.subject, 'atlas.ch12.audit.recorded');
  assert.deepEqual((audit?.body.payload as { delta: unknown }).delta, {
    value: { after: '#7a1fa2' },
  });
  assert.equal(changed?.body.type, 'config.changed');
  assert.equal(validatePayload('config.changed', changed!.body.payload).valid, true);
});

test('an illegible accent, a malformed one and a stale version are all refused', async () => {
  const { studio, admin } = await iam();
  const ada = { userId: admin.id, channelId: 'ch12' };
  await assert.rejects(
    studio.put(ada, 'brand.accentLight', { level: 'channel', value: '#ffd400' }, undefined),
    (err: { status: number; details?: { problems?: { message: string }[] } }) =>
      err.status === 422 && /contrast/.test(err.details?.problems?.[0]?.message ?? ''),
  );
  await assert.rejects(
    studio.put(ada, 'brand.accentLight', { level: 'channel', value: 'red; --x: 1' }, undefined),
    { status: 422 },
  );
  await studio.put(ada, 'brand.accentDark', { level: 'channel', value: '#ffd400' }, undefined);
  await assert.rejects(
    studio.put(ada, 'brand.accentDark', { level: 'channel', value: '#ffcc00' }, undefined),
    { status: 409 },
    'a row that exists is named by its version',
  );
  const moved = await studio.put(
    ada,
    'brand.accentDark',
    { level: 'channel', value: '#ffcc00' },
    1,
  );
  assert.equal(moved.resolved.value, '#ffcc00');
  const reset = await studio.reset(ada, 'brand.accentDark', 'channel', 2);
  assert.equal(reset.resolved.value, null);
  assert.equal(reset.resolved.origin, 'default');
});

test('EP-45.11 — the language of a channel’s own text: a tag, everyone’s to read, its administrator’s to set', async () => {
  const { studio, admin, plain } = await iam();
  const bo = { userId: plain.id, channelId: 'ch12' };
  const ada = { userId: admin.id, channelId: 'ch12' };
  const language = async (caller: { userId: string; channelId: string }) =>
    (await studio.view(caller)).settings.find((s) => s.key === 'content.language')?.resolved.value;

  assert.equal(await language(bo), null, 'unset: nothing is said of the text');
  const set = (value: string) =>
    studio.put(ada, 'content.language', { level: 'channel', value }, undefined);
  // What a screen reader could not use is refused — a name, an underscore.
  for (const bad of ['English', 'fa_IR', 'f', 'fa-', `en${'-abcdefgh'.repeat(4)}`]) {
    await assert.rejects(set(bad), { status: 422 }, bad);
  }
  await assert.rejects(
    studio.put(bo, 'content.language', { level: 'channel', value: 'fa' }, undefined),
    { status: 403 },
  );
  await set('fa-IR');
  assert.equal(await language(bo), 'fa-IR');
  assert.equal(
    await language({ userId: plain.id, channelId: 'ch99' }),
    null,
    'this channel’s only',
  );
});

test('a session with no channel cannot write a channel value', async () => {
  const { studio, store, plain } = await iam();
  await store.transaction((tx) =>
    tx.putAssignment({
      id: 'a-p',
      userId: plain.id,
      rule: { id: 'p', permissions: ['config:admin'] },
    }),
  );
  await assert.rejects(
    studio.put(
      { userId: plain.id },
      'brand.accentLight',
      { level: 'channel', value: '#7a1fa2' },
      undefined,
    ),
    { status: 422 },
  );
  const platform = await studio.put(
    { userId: plain.id },
    'brand.accentLight',
    { level: 'deployment', value: '#7a1fa2' },
    undefined,
  );
  assert.equal(platform.resolved.origin, 'deployment');
});

test('over HTTP: /api/v1/settings/studio — 200 to read, 403 and 422 as problems', async () => {
  const { service, keyRing, plain, admin } = await iam();
  const app = await buildIamApp({ service, keyRing });
  const as = (userId: string) => ({ 'x-atlas-user': userId, 'x-atlas-channel': 'ch12' });
  try {
    const read = await app.inject({
      method: 'GET',
      url: '/api/v1/settings/studio',
      headers: as(plain.id),
    });
    assert.equal(read.statusCode, 200, read.body);
    const refused = await app.inject({
      method: 'PUT',
      url: '/api/v1/settings/studio/brand.accentLight',
      headers: as(plain.id),
      payload: { level: 'channel', value: '#7a1fa2' },
    });
    assert.equal(refused.statusCode, 403);
    const set = await app.inject({
      method: 'PUT',
      url: '/api/v1/settings/studio/brand.accentLight',
      headers: as(admin.id),
      payload: { level: 'channel', value: '#7a1fa2' },
    });
    assert.equal(set.statusCode, 200, set.body);
    const badVersion = await app.inject({
      method: 'DELETE',
      url: '/api/v1/settings/studio/brand.accentLight?level=channel&version=x',
      headers: as(admin.id),
    });
    assert.equal(badVersion.statusCode, 422);
    const reset = await app.inject({
      method: 'DELETE',
      url: '/api/v1/settings/studio/brand.accentLight?level=channel&version=1',
      headers: as(admin.id),
    });
    assert.equal(reset.statusCode, 200, reset.body);
    const anonymous = await app.inject({ method: 'GET', url: '/api/v1/settings/studio' });
    assert.equal(anonymous.statusCode, 401);
  } finally {
    await app.close();
  }
});

test("EP-30.6 — a person's theme is their own: no grant to set it, nobody else's to see, the same in every channel", async () => {
  const { studio, admin, plain } = await iam();
  const bo = { userId: plain.id, channelId: 'ch12' };
  const mode = async (caller: { userId: string; channelId?: string }) =>
    (await studio.view(caller)).settings.find((s) => s.key === 'theme.mode');

  const before = await mode(bo);
  assert.equal(before?.resolved.value, 'system', 'the default follows the OS');
  assert.deepEqual(before?.writable, ['user'], 'a person with no grant still owns their theme');

  const set = await studio.put(
    bo,
    'theme.mode',
    { level: 'user', value: 'high-contrast' },
    undefined,
  );
  assert.equal(set.resolved.value, 'high-contrast');
  assert.equal(set.resolved.origin, 'user');
  await assert.rejects(studio.put(bo, 'theme.mode', { level: 'user', value: 'sepia' }, 1), {
    status: 422,
  });
  await assert.rejects(
    studio.put(bo, 'theme.mode', { level: 'user', scopeId: admin.id, value: 'dark' }, undefined),
    { status: 403 },
    "nobody writes another person's",
  );

  // The same person in another channel: their theme came with them.
  assert.equal(
    (await mode({ userId: plain.id, channelId: 'ch99' }))?.resolved.value,
    'high-contrast',
  );
  // Another person in the same channel: the default, and no sight of bo's row.
  const other = await mode({ userId: admin.id, channelId: 'ch12' });
  assert.equal(other?.resolved.value, 'system');
  assert.equal(other?.levels.user, undefined);

  // A channel administrator sets the channel's default; a person's own choice still wins.
  const ada = { userId: admin.id, channelId: 'ch12' };
  await studio.put(ada, 'theme.mode', { level: 'channel', value: 'dark' }, undefined);
  assert.equal((await mode(ada))?.resolved.value, 'dark');
  assert.equal((await mode(bo))?.resolved.value, 'high-contrast');

  // #763: the design kit's fourth palette, VS Code's Light High Contrast.
  const light = await studio.put(
    bo,
    'theme.mode',
    { level: 'user', value: 'high-contrast-light' },
    (await mode(bo))?.levels.user?.version,
  );
  assert.equal(light.resolved.value, 'high-contrast-light');
});

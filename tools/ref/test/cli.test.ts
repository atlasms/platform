// The commands end to end: export from one environment, import into another, diff — against the
// stateful fake gateway, through the same `run` the binary calls.

import assert from 'node:assert/strict';
import { beforeEach, test } from 'node:test';
import { generateKeys } from '../src/bundle.ts';
import type { Bundle } from '../src/bundle.ts';
import { run } from '../src/cli.ts';
import type { Io } from '../src/cli.ts';
import { FakeEnvironment } from './fake-gateway.ts';

const files = new Map<string, string>();
const dirs = new Map<string, string[]>();

function io(env: FakeEnvironment, extra: Record<string, string> = {}) {
  const out: string[] = [];
  const err: string[] = [];
  const value: Io = {
    env: { ATLAS_TOKEN: env.token, ATLAS_BASE_URL: 'http://gw.test', ...extra },
    fetch: env.fetch as typeof fetch,
    now: () => new Date('2026-11-30T12:00:00Z'),
    out: (t) => void out.push(t),
    err: (t) => void err.push(t),
    readFile: async (p) => {
      const text = files.get(p);
      if (text === undefined) throw new Error(`ENOENT ${p}`);
      return text;
    },
    writeFile: async (p, t) => void files.set(p, t),
    listJson: async (p) => dirs.get(p),
  };
  return { io: value, out: () => out.join(''), err: () => err.join('') };
}

/** A staging environment holding something in every area. */
function staging(): FakeEnvironment {
  const env = new FakeEnvironment();
  env.settings.set('review.rejectedRetention@deployment', { value: 'P30D', set: true, version: 2 });
  env.settings.set('review.rejectedRetention@channel', { value: 'P7D', set: true, version: 1 });
  // A level that was reset: present with a version, but not an entry.
  env.settings.set('search.pageSize@channel', { value: undefined, set: false, version: 3 });
  env.terms.push(
    {
      id: '01JDRAMA00000000000000000A',
      vocabulary: 'genre',
      key: 'drama',
      labels: { en: 'Drama', fa: 'درام' },
      sortOrder: 1,
      version: 1,
    },
    {
      id: '01JSOAP000000000000000000A',
      vocabulary: 'genre',
      key: 'soap',
      labels: { en: 'Soap' },
      sortOrder: 2,
      version: 3,
      deprecatedAt: 'x',
      replacedById: '01JDRAMA00000000000000000A',
    },
    {
      id: '01JOLD0000000000000000000A',
      vocabulary: 'genre',
      key: 'old',
      labels: { en: 'Old' },
      sortOrder: 3,
      version: 2,
      deprecatedAt: 'x',
    },
    {
      id: '01JHOST000000000000000000A',
      vocabulary: 'cast-role',
      key: 'host',
      labels: { en: 'Host' },
      sortOrder: 0,
      version: 1,
      roleClass: 'on-screen',
    },
  );
  env.overrides.set('transcode.failed', {
    severity: 'critical',
    enabled: true,
    defaultOn: true,
    mandatory: true,
    title: { en: 'Failed: {{reason}}' },
    version: 1,
  });
  env.profiles.set('ch12/web', {
    id: 'web',
    channelId: 'ch12',
    name: 'Web',
    kind: 'proxy',
    container: 'mp4',
    video: { codec: 'h264', width: 1280, height: 720 },
    enabled: true,
    version: 4,
  });
  env.profiles.set('platform/house', {
    id: 'house',
    channelId: null,
    name: 'House',
    kind: 'broadcast',
    container: 'mxf',
    video: { codec: 'mpeg2', width: 1920, height: 1080 },
    enabled: false,
    version: 1,
  });
  return env;
}

async function exported(env: FakeEnvironment, args: string[] = []): Promise<Bundle> {
  const r = io(env);
  assert.equal(await run(['export', '--out', 'b.json', ...args], r.io), 0, r.err());
  return JSON.parse(files.get('b.json')!) as Bundle;
}

beforeEach(() => {
  files.clear();
  dirs.clear();
});

test('export carries every area in portable form — keys, not ids; no versions or timestamps', async () => {
  const bundle = await exported(staging());
  assert.deepEqual(Object.keys(bundle.areas), [
    'notification-types',
    'settings.mam',
    'transcode-profiles',
    'vocabularies',
  ]);
  assert.deepEqual(bundle.areas['settings.mam'], {
    'review.rejectedRetention@channel': 'P7D',
    'review.rejectedRetention@deployment': 'P30D',
  });
  assert.deepEqual(bundle.areas['vocabularies']!['genre/soap'], {
    deprecated: true,
    labels: { en: 'Soap' },
    replacedBy: 'drama',
    sortOrder: 2,
  });
  assert.deepEqual(Object.keys(bundle.areas['transcode-profiles']!), [
    'channel/web',
    'platform/house',
  ]);
  assert.deepEqual(Object.keys(bundle.areas['notification-types']!), ['transcode.failed']);
  assert.doesNotMatch(JSON.stringify(bundle.areas), /01J|"version"|createdAt/);
  assert.equal(bundle.source, 'http://gw.test');
});

test('import into an empty environment reproduces it — and a second import writes nothing', async () => {
  const bundle = await exported(staging());
  const prod = new FakeEnvironment();
  const first = io(prod);
  assert.equal(await run(['import', 'b.json'], first.io), 0, first.out());
  assert.match(first.out(), /vocabularies: 4 to create/);
  // The merge went through MAM's merge (not a PATCH), after the term it points at existed.
  const soap = prod.terms.find((t) => t.key === 'soap')!;
  assert.equal(soap.replacedById, prod.terms.find((t) => t.key === 'drama')!.id);
  assert.ok(
    prod.writes.indexOf(`POST /api/v1/vocabularies/genre/${soap.id}/merge`) >
      prod.writes.indexOf('POST /api/v1/vocabularies/genre'),
  );

  const again = await exported(prod);
  assert.deepEqual(again.areas, bundle.areas);
  assert.equal(
    again.digest,
    bundle.digest,
    'the same data has the same digest in either environment',
  );

  const writes = prod.writes.length;
  const second = io(prod);
  files.set('b.json', JSON.stringify(bundle));
  assert.equal(await run(['import', 'b.json'], second.io), 0);
  assert.equal(prod.writes.length, writes, 'idempotent: nothing to write the second time');
  assert.match(second.out(), /0 to create, 0 to update, 4 unchanged/);
});

test('import is additive: a differing live value is kept unless --update; live-only is never deleted', async () => {
  const bundle = await exported(staging());
  const prod = staging();
  prod.settings.set('review.rejectedRetention@channel', { value: 'P90D', set: true, version: 5 });
  prod.terms.push({
    id: '01JLOCAL00000000000000000A',
    vocabulary: 'genre',
    key: 'local',
    labels: { en: 'Local' },
    sortOrder: 9,
    version: 1,
  });
  files.set('b.json', JSON.stringify(bundle));

  const kept = io(prod);
  assert.equal(await run(['import', 'b.json'], kept.io), 0);
  assert.match(kept.out(), /1 differ and are kept/);
  assert.match(kept.out(), /kept {4}review\.rejectedRetention@channel/);
  assert.equal(prod.settings.get('review.rejectedRetention@channel')!.value, 'P90D');

  const updated = io(prod);
  assert.equal(await run(['import', 'b.json', '--update'], updated.io), 0, updated.out());
  assert.equal(prod.settings.get('review.rejectedRetention@channel')!.value, 'P7D');
  assert.equal(
    prod.settings.get('review.rejectedRetention@channel')!.version,
    6,
    'a compare-and-set over the version read',
  );
  assert.ok(
    prod.terms.some((t) => t.key === 'local'),
    'never deleted',
  );
  assert.ok(!prod.writes.some((w) => w.startsWith('DELETE')));
});

test('--update changes only the fields that differ, and deprecates or restores', async () => {
  const bundle = await exported(staging());
  const prod = staging();
  const drama = prod.terms.find((t) => t.key === 'drama')!;
  drama.labels = { en: 'DRAMA' };
  delete prod.terms.find((t) => t.key === 'old')!.deprecatedAt;
  files.set('b.json', JSON.stringify(bundle));
  const r = io(prod);
  assert.equal(
    await run(['import', 'b.json', '--update', '--area', 'vocabularies'], r.io),
    0,
    r.out(),
  );
  assert.deepEqual(drama.labels, { en: 'Drama', fa: 'درام' });
  assert.ok(prod.terms.find((t) => t.key === 'old')!.deprecatedAt);
});

test('a bundle that would un-merge a term fails that term, and the rest still lands', async () => {
  const bundle = await exported(staging());
  const soap = bundle.areas['vocabularies']!['genre/soap'] as Record<string, unknown>;
  delete soap['replacedBy'];
  (bundle.areas['vocabularies']!['genre/drama'] as { sortOrder: number }).sortOrder = 5;
  delete bundle.digest;
  files.set('b.json', JSON.stringify(bundle));
  const prod = staging();
  const r = io(prod);
  assert.equal(await run(['import', 'b.json', '--update', '--area', 'vocabularies'], r.io), 1);
  assert.match(r.out(), /FAILED {2}genre\/soap — .*merge cannot be undone/);
  assert.equal(prod.terms.find((t) => t.key === 'drama')!.sortOrder, 5);
});

test('a concurrent administrator: the stale write is a reported 409, not an overwrite', async () => {
  const bundle = await exported(staging());
  const prod = staging();
  prod.overrides.set('transcode.failed', {
    severity: 'info',
    enabled: true,
    defaultOn: true,
    mandatory: false,
    title: { en: 'x' },
    version: 1,
  });
  files.set('b.json', JSON.stringify(bundle));
  const r = io(prod);
  // Someone else writes between the import's read and its write.
  const original = prod.fetch;
  r.io.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    if (init?.method === 'PUT') prod.overrides.get('transcode.failed')!.version = 2;
    return original(input, init);
  }) as typeof fetch;
  assert.equal(
    await run(['import', 'b.json', '--update', '--area', 'notification-types'], r.io),
    1,
  );
  assert.match(r.out(), /FAILED {2}transcode\.failed — 409: stale/);
  assert.equal(prod.overrides.get('transcode.failed')!['severity'], 'info');
});

test('--dry-run says what it would do and writes nothing', async () => {
  const bundle = await exported(staging());
  files.set('b.json', JSON.stringify(bundle));
  const prod = new FakeEnvironment();
  const r = io(prod);
  assert.equal(await run(['import', 'b.json', '--dry-run'], r.io), 0);
  assert.match(r.out(), /would create {2}genre\/drama/);
  assert.match(r.out(), /dry run: nothing was written/);
  assert.deepEqual(prod.writes, []);
});

test('signed bundles: verified with --verify; tampered or unsigned refused; unverified is said so', async () => {
  const keys = generateKeys();
  files.set('k.private.pem', keys.privateKeyPem);
  files.set('k.public.pem', keys.publicKeyPem);
  const bundle = await exported(staging(), ['--sign', 'k.private.pem']);
  const prod = new FakeEnvironment();

  const ok = io(prod);
  assert.equal(
    await run(['import', 'b.json', '--verify', 'k.public.pem', '--dry-run'], ok.io),
    0,
    ok.err(),
  );
  assert.match(ok.err(), /signature verified/);

  const unverified = io(prod);
  assert.equal(await run(['import', 'b.json', '--dry-run'], unverified.io), 0);
  assert.match(unverified.err(), /NOT verified/);

  (bundle.areas['settings.mam'] as Record<string, unknown>)['review.rejectedRetention@deployment'] =
    'P1D';
  files.set('b.json', JSON.stringify(bundle));
  const tampered = io(prod, { ATLAS_REF_PUBLIC_KEY: 'k.public.pem' });
  assert.equal(await run(['import', 'b.json'], tampered.io), 1);
  assert.match(tampered.err(), /refused: b\.json: digest mismatch/);
  assert.deepEqual(prod.writes, []);

  files.set(
    'u.json',
    JSON.stringify({ format: 'atlas.reference-bundle', formatVersion: 1, areas: {} }),
  );
  const unsigned = io(prod);
  assert.equal(await run(['import', 'u.json', '--verify', 'k.public.pem'], unsigned.io), 1);
  assert.match(unsigned.err(), /not signed/);
});

test('diff: a seed directory vs live, only the areas the seed declares; --fail-on-drift and --json', async () => {
  const env = staging();
  dirs.set('seed', ['seed/a.json', 'seed/b.json']);
  files.set(
    'seed/a.json',
    JSON.stringify({
      format: 'atlas.reference-bundle',
      formatVersion: 1,
      areas: { 'settings.mam': { 'review.rejectedRetention@deployment': 'P30D' } },
    }),
  );
  files.set(
    'seed/b.json',
    JSON.stringify({
      format: 'atlas.reference-bundle',
      formatVersion: 1,
      areas: { 'notification-types': {} },
    }),
  );

  const md = io(env);
  assert.equal(await run(['diff', 'seed'], md.io), 0, 'a report, not a failure, by default');
  assert.match(md.out(), /## Reference drift — `seed` vs http:\/\/gw\.test/);
  assert.match(md.out(), /`review\.rejectedRetention@channel` \| not in the seed/);
  assert.match(md.out(), /`transcode\.failed` \| not in the seed/);
  assert.doesNotMatch(
    md.out(),
    /vocabularies|transcode-profiles/,
    'undeclared areas are not under the seed',
  );

  const failing = io(env);
  assert.equal(await run(['diff', 'seed', '--fail-on-drift', '--json'], failing.io), 1);
  const report = JSON.parse(failing.out()) as {
    drift: boolean;
    areas: { area: string; liveOnly: string[] }[];
  };
  assert.equal(report.drift, true);
  assert.deepEqual(
    report.areas.map((a) => a.area),
    ['settings.mam', 'notification-types'],
  );

  const clean = io(new FakeEnvironment());
  assert.equal(await run(['drift', 'seed/b.json', '--fail-on-drift'], clean.io), 0);
  assert.match(clean.out(), /No drift/);
});

test('credentials: a login through the gateway, or a usage error naming what is missing', async () => {
  const env = staging();
  const viaLogin = io(env, { ATLAS_USER: 'dev', ATLAS_PASSWORD: 'pw' });
  delete viaLogin.io.env['ATLAS_TOKEN'];
  assert.equal(await run(['export', '--area', 'settings.mam'], viaLogin.io), 0);
  assert.match(viaLogin.out(), /"settings\.mam"/);

  const none = io(env);
  delete none.io.env['ATLAS_TOKEN'];
  assert.equal(await run(['export'], none.io), 2);
  assert.match(none.err(), /no credentials/);

  const wrong = io(env, { ATLAS_USER: 'dev', ATLAS_PASSWORD: 'nope' });
  delete wrong.io.env['ATLAS_TOKEN'];
  assert.equal(await run(['export'], wrong.io), 1);
  assert.match(wrong.err(), /refused: no/);
});

test('usage: unknown command or area is 2; an unknown area in a bundle is refused; keygen writes a pair', async () => {
  const env = new FakeEnvironment();
  assert.equal(await run(['frobnicate'], io(env).io), 2);
  assert.equal(await run(['export', '--area', 'nope'], io(env).io), 2);
  assert.equal(await run([], io(env).io), 2);
  assert.equal(await run(['--help'], io(env).io), 0);
  files.set(
    'x.json',
    JSON.stringify({ format: 'atlas.reference-bundle', formatVersion: 1, areas: { roles: {} } }),
  );
  const r = io(env);
  assert.equal(await run(['import', 'x.json'], r.io), 1);
  assert.match(r.err(), /does not know: "roles"/);
  assert.equal(await run(['keygen', '--out', 'k'], io(env).io), 0);
  assert.match(files.get('k.private.pem')!, /BEGIN PRIVATE KEY/);
  assert.match(files.get('k.public.pem')!, /BEGIN PUBLIC KEY/);
});

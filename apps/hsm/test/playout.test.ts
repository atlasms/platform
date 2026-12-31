// EP-31.8 ◆ — a file's path as the playout host opens it: made by one rule from the place HSM
// copies the file to, named by the file's content, and asked for over a signed read.

import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { ulid } from '@atlas/contracts';
import { compile } from '@atlas/policy';
import { signInternal } from '@atlas/service-kit';
import {
  buildHsmApp,
  driverFactory,
  exportKey,
  HsmService,
  playoutPath,
  sqliteHsmStore,
  type FileKind,
  type PlayoutFile,
} from '../src/index.ts';

const KEY = 'k'.repeat(40);
const READ_KEY = 'r'.repeat(40);
const EXPORT_KEY = 'e'.repeat(40);
const PATH = '/internal/v1/playout/files';
const EXPORTS = '/internal/v1/playout/exports';

const SHA = 'ab12cd34ef56ab78'.repeat(4);
const file = (over: object = {}) => ({
  channelId: 'ch12',
  assetId: '01J0000000000000000000000A',
  kind: 'broadcast' as const,
  checksum: { algorithm: 'sha256' as const, value: SHA },
  technical: { fileType: 'mxf' },
  ...over,
});

test('a file’s place at a destination names its channel, its asset, its content and its type', () => {
  assert.equal(exportKey(file()), 'ch12/01J0000000000000000000000A-broadcast-ab12cd34ef56ab78.mxf');
  assert.equal(
    exportKey(file({ variant: 'en' })),
    'ch12/01J0000000000000000000000A-broadcast.en-ab12cd34ef56ab78.mxf',
  );
  const again = exportKey(file({ checksum: { algorithm: 'sha256', value: 'f'.repeat(64) } }));
  assert.notEqual(again, exportKey(file()), 'made again, it is another file beside the old one');
  // No type recorded, or one that is no extension: no place, rather than a file no playout opens.
  for (const technical of [
    undefined,
    {},
    { fileType: '../x' },
    { fileType: 'MXF' },
    { fileType: 7 },
  ]) {
    assert.equal(exportKey(file({ technical })), undefined);
  }
});

test('the playout’s path is the same place under its own root, in its own separator', () => {
  const key = exportKey(file())!;
  const name = '01J0000000000000000000000A-broadcast-ab12cd34ef56ab78.mxf';
  const windows = (playoutRoot: string) => playoutPath({ playoutRoot, pathStyle: 'windows' }, key);
  assert.equal(windows('\\\\playout\\media'), `\\\\playout\\media\\ch12\\${name}`);
  assert.equal(windows('D:\\Atlas\\in'), `D:\\Atlas\\in\\ch12\\${name}`);
  assert.equal(windows('D:\\'), `D:\\ch12\\${name}`, 'a drive’s root has its separator already');
  const posix = (playoutRoot: string) => playoutPath({ playoutRoot, pathStyle: 'posix' }, key);
  assert.equal(posix('/mnt/atlas'), `/mnt/atlas/ch12/${name}`);
  assert.equal(posix('/'), `/ch12/${name}`);
});

test('a path Windows cannot open is refused before a playlist names it', () => {
  const key = exportKey(file())!;
  const rootFor = (length: number) => `D:\\${'x'.repeat(length - key.length - 1 - 3)}`;
  const at = (length: number) =>
    playoutPath({ playoutRoot: rootFor(length), pathStyle: 'windows' }, key);
  assert.equal(at(259).length, 259);
  assert.throws(() => at(260), /260 characters, and Windows opens 259/);
  assert.equal(
    playoutPath({ playoutRoot: `/${'x'.repeat(250)}`, pathStyle: 'posix' }, key).length > 259,
    true,
    'a posix host has no such limit',
  );
});

async function harness() {
  const base = await mkdtemp(join(tmpdir(), 'hsm-playout-'));
  const service = new HsmService({
    store: sqliteHsmStore(),
    drivers: driverFactory({ credentialsDir: base }),
    fsBase: '/storage',
  });
  await service.bootstrapTarget(base);
  const policy = compile({
    subjectId: 'ops',
    permVersion: 1,
    rules: [{ id: 'r', permissions: ['config:admin'] }],
    roles: [],
    groups: [],
  });
  await service.putSetting(
    { userId: 'ops', channelId: 'ch12', policy },
    'export.destinations',
    {
      level: 'deployment',
      value: 'mcr-a /storage/export/mcr-a ch12\nmcr-b /storage/export/mcr-b ch99',
    },
    undefined,
  );
  const app = await buildHsmApp({
    service,
    policyFor: () => policy,
    internalKeys: [KEY],
    readKeys: [READ_KEY],
    exportKeys: [EXPORT_KEY],
    fsBase: base,
  });
  const place = async (
    assetId: string,
    kind: FileKind,
    technical?: Record<string, unknown>,
    channelId = 'ch12',
  ) =>
    (
      await service.place(
        { channelId, assetId, kind, producedBy: 'transcode', ...(technical ? { technical } : {}) },
        Readable.from([Buffer.from(`${assetId} ${kind}`)]),
        () => true,
      )
    ).file;
  const ask = (body: object, key = READ_KEY, path = PATH) => {
    const payload = JSON.stringify(body);
    return app.inject({
      method: 'POST',
      url: path,
      headers: {
        'content-type': 'application/json',
        'x-atlas-internal': signInternal(key, { method: 'POST', path, body: payload }),
      },
      payload,
    });
  };
  return {
    place,
    ask,
    close: async () => {
      await app.close();
      await rm(base, { recursive: true, force: true });
    },
  };
}

const request = (files: object[], over: object = {}) => ({
  channelId: 'ch12',
  destination: 'mcr-a',
  pathRewrite: { playoutRoot: '\\\\playout\\media', pathStyle: 'windows' },
  files,
  ...over,
});

test('what a playlist may say of each file: its path there, its time, its content, what was measured', async () => {
  const h = await harness();
  try {
    const [film, old, theirs, none] = [ulid(), ulid(), ulid(), ulid()];
    const technical = { fileType: 'mxf', frameRate: 25, audioTracks: [2] };
    const placed = await h.place(film, 'broadcast', technical);
    await h.place(old, 'broadcast', { durationSec: 12 });
    await h.place(theirs, 'broadcast', technical, 'ch99');

    const res = await h.ask(
      request([film, old, theirs, none].map((assetId) => ({ assetId, kind: 'broadcast' }))),
    );
    assert.equal(res.statusCode, 200, res.body);
    const files = (res.json() as { files: PlayoutFile[] }).files;
    assert.deepEqual(files[0], {
      assetId: film,
      kind: 'broadcast',
      found: true,
      fileId: placed.id,
      tier: 'online',
      status: 'available',
      path: `\\\\playout\\media\\ch12\\${film}-broadcast-${placed.checksum.value.slice(0, 16)}.mxf`,
      modifiedAt: placed.createdAt,
      sha256: placed.checksum.value,
      sizeBytes: placed.sizeBytes,
      technical,
    });
    assert.equal(files[1]!.found, true);
    assert.equal(files[1]!.path, undefined, 'its type was never recorded: no path to give');
    assert.deepEqual(files[2], { assetId: theirs, kind: 'broadcast', found: false }, 'ch99’s');
    assert.deepEqual(files[3], { assetId: none, kind: 'broadcast', found: false });
    assert.doesNotMatch(res.body, /\/storage/, 'where HSM writes stays in HSM');
  } finally {
    await h.close();
  }
});

test('refused: a destination that is not the channel’s, a rewrite that is no path, an unsigned ask', async () => {
  const h = await harness();
  try {
    const files = [{ assetId: ulid(), kind: 'broadcast' }];
    const refusals: [object, RegExp][] = [
      [request(files, { destination: 'mcr-b' }), /mcr-b is not an export destination/],
      [request(files, { destination: 'nowhere' }), /nowhere is not an export destination/],
      [request(files, { channelId: '' }), /channelId/],
      [request(files, { pathRewrite: undefined }), /playoutRoot/],
      [request(files, { pathRewrite: { playoutRoot: 'D:\\', pathStyle: 'mac' } }), /pathStyle/],
      [request(files, { pathRewrite: { playoutRoot: 'D:\\a\nb', pathStyle: 'windows' } }), /path/],
      [request([]), /files/],
    ];
    for (const [body, reason] of refusals) {
      const res = await h.ask(body);
      assert.equal(res.statusCode, 422, res.body);
      assert.match(res.body, reason);
    }
    assert.equal((await h.ask(request(files), 'x'.repeat(40))).statusCode, 401);
    assert.equal((await h.ask(request(files), KEY)).statusCode, 200, 'a producer key reads it too');
  } finally {
    await h.close();
  }
});

// --- EP-31.7 ◆: the export route -----------------------------------------------------------------------

test('an export is taken with an export key alone, and that key opens nothing else', async () => {
  const h = await harness();
  try {
    const film = ulid();
    await h.place(film, 'broadcast', { fileType: 'mxf' });
    const { files } = (await h.ask(request([{ assetId: film, kind: 'broadcast' }]))).json() as {
      files: PlayoutFile[];
    };
    const body = {
      id: ulid(),
      channelId: 'ch12',
      scheduleId: ulid(),
      destination: 'mcr-a',
      format: 'mcrlist',
      pathRewrite: { playoutRoot: '\\\\playout\\media', pathStyle: 'windows' },
      // Over a megabyte: more than a route takes unless it says so.
      playlist: { name: 'ch12-2026-10-02.MCRlist', text: `<a>${'x'.repeat(2_000_000)}</a>` },
      files: files.map(({ assetId, kind, sha256, path }) => ({ assetId, kind, sha256, path })),
    };
    for (const key of [KEY, READ_KEY]) {
      assert.equal((await h.ask(body, key, EXPORTS)).statusCode, 401, 'neither of the others');
    }
    const accepted = await h.ask(body, EXPORT_KEY, EXPORTS);
    assert.equal(accepted.statusCode, 202, accepted.body);
    const view = accepted.json() as Record<string, unknown>;
    assert.equal(view['state'], 'copying');
    assert.equal(view['playlistKey'], 'ch12/ch12-2026-10-02.MCRlist');
    assert.equal((view['files'] as object[]).length, 1);
    assert.doesNotMatch(accepted.body, /\/storage|xxx/, 'neither the directory nor the playlist');
    const again = await h.ask(body, EXPORT_KEY, EXPORTS);
    assert.deepEqual([again.statusCode, again.json()], [202, view], 'asked again: the same export');

    const elsewhere: [string, object][] = [
      [PATH, request([{ assetId: film, kind: 'broadcast' }])],
      ['/internal/v1/availability', { files: [{ assetId: film, kind: 'broadcast' }] }],
      ['/internal/v1/files/operations', { kind: 'delete', fileId: ulid() }],
    ];
    for (const [path, asked] of elsewhere) {
      assert.equal((await h.ask(asked, EXPORT_KEY, path)).statusCode, 401, path);
    }
  } finally {
    await h.close();
  }
});

test('an export that says nothing usable is a 422, and one too large a 413', async () => {
  const h = await harness();
  try {
    const good = {
      id: ulid(),
      channelId: 'ch12',
      scheduleId: ulid(),
      destination: 'mcr-a',
      format: 'mcrlist',
      pathRewrite: { playoutRoot: 'D:\\atlas', pathStyle: 'windows' },
      playlist: { name: 'a.MCRlist', text: '<a/>' },
      files: [{ assetId: ulid(), kind: 'broadcast', sha256: 'a'.repeat(64), path: 'D:\\x' }],
    };
    const refused: [object, RegExp][] = [
      [{ id: 'x' }, /id must be a ULID/],
      [{ scheduleId: undefined }, /scheduleId/],
      [{ playlist: { name: '..\\a.MCRlist', text: 'x' } }, /playlist must be/],
      [{ playlist: { name: '.hidden', text: 'x' } }, /playlist must be/],
      [{ playlist: { name: 'a.MCRlist', text: '' } }, /playlist must be/],
      [{ files: [] }, /files must be/],
      [{ files: [{ ...good.files[0], sha256: 'A'.repeat(64) }] }, /sha256/],
      [{ files: [{ ...good.files[0], kind: 'film' }] }, /kind/],
      [{ format: 'MCR List' }, /format/],
      [{ pathRewrite: { playoutRoot: 'D:\\atlas' } }, /pathStyle/],
    ];
    for (const [over, reason] of refused) {
      const res = await h.ask({ ...good, ...over }, EXPORT_KEY, EXPORTS);
      assert.equal(res.statusCode, 422, `${reason} — ${res.body}`);
      assert.match(res.body, reason);
    }
    const large = { ...good, playlist: { name: 'a.MCRlist', text: 'x'.repeat(17 * 1024 * 1024) } };
    assert.equal((await h.ask(large, EXPORT_KEY, EXPORTS)).statusCode, 413);
    assert.equal((await h.ask(good, EXPORT_KEY, EXPORTS)).statusCode, 409, 'no such file');
  } finally {
    await h.close();
  }
});

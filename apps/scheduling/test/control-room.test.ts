// A schedule reaches a control room (EP-31.7) ◆: Scheduling and HSM, each as it is deployed but in
// one process: the real routes and signatures between them, each one's events relayed over one
// broker to the other, and real files. What the playout would then do is done here: read the
// playlist, open every path it names, and find the bytes that were approved.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readdir, readFile, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { buildEnvelope, subjectFor, ulid } from '@atlas/contracts';
import { SqliteOutboxStore } from '@atlas/data';
import {
  buildHsmApp,
  driverFactory,
  fsDriver,
  HsmService,
  sqliteHsmStore,
  type FileKind,
} from '@atlas/hsm';
import { InMemoryBroker, OutboxRelay } from '@atlas/messaging';
import { compile } from '@atlas/policy';
import {
  hsmAvailability,
  hsmDestinations,
  hsmPlayout,
  SchedulingService,
  sqliteScheduleStore,
  startPlayoutConsumer,
  type ServiceCaller,
} from '../src/index.ts';

const CH = 'ch12';
const READ = 'r'.repeat(40);
const EXPORT = 'e'.repeat(40);
const PLAYOUT_ROOT = '\\\\PLAYOUT01\\atlas';

const technical = {
  fileType: 'mxf',
  durationSec: 1800,
  width: 1920,
  height: 1080,
  aspectRatio: '16:9',
  frameRate: 25,
  progressive: false,
  audioTracks: [2, 2],
};

const policy = compile({
  subjectId: 'operator',
  permVersion: 1,
  rules: [
    {
      id: 'r',
      permissions: [
        'schedule:read',
        'schedule:write',
        'schedule:send',
        'schedule:admin',
        'config:admin',
      ],
    },
  ],
  roles: [],
  groups: [],
});
const operator: ServiceCaller = { userId: 'operator', channelId: CH, policy };

async function deployment() {
  const base = await mkdtemp(join(tmpdir(), 'atlas-air-'));
  const online = join(base, 'online');
  const share = join(base, 'control-room');
  await mkdir(online);
  await mkdir(share);

  const hsmStore = sqliteHsmStore();
  const hsm = new HsmService({
    store: hsmStore,
    drivers: driverFactory({ credentialsDir: base }),
    exportDrivers: () => fsDriver(share),
  });
  await hsm.bootstrapTarget(online);
  const destinations = 'export.destinations';
  const allowed = { level: 'deployment', value: `mcr-a /storage/export/mcr-a ${CH}` };
  await hsm.putSetting(operator, destinations, allowed, undefined);
  const hsmApp = await buildHsmApp({
    service: hsm,
    policyFor: () => policy,
    internalKeys: ['p'.repeat(40)],
    readKeys: [READ],
    exportKeys: [EXPORT],
    fsBase: base,
  });

  // The network between them: HSM's own routes. A test may cut it: for every question, for the
  // delivery alone, or after HSM took the delivery and before Scheduling heard so.
  let cut: 'none' | 'all' | 'delivery' | 'answer' = 'none';
  const fetchImpl: typeof fetch = async (url, init) => {
    const path = new URL(String(url)).pathname;
    const delivery = path.endsWith('/playout/exports');
    if (cut === 'all' || (cut === 'delivery' && delivery)) throw new Error('ECONNREFUSED');
    const res = await hsmApp.inject({
      method: (init?.method ?? 'GET') as 'GET' | 'POST',
      url: path,
      headers: init?.headers as Record<string, string>,
      ...(init?.body ? { payload: String(init.body) } : {}),
    });
    if (cut === 'answer' && delivery) throw new Error('ECONNRESET');
    return new Response(res.body, { status: res.statusCode });
  };
  const hsmAt = { origin: 'http://hsm:3000', fetchImpl };

  const clock = { ms: Date.parse('2026-09-11T12:00:00.000Z') };
  const store = sqliteScheduleStore();
  const scheduling = new SchedulingService({
    store,
    availability: hsmAvailability({ ...hsmAt, key: READ }),
    destinations: hsmDestinations({ ...hsmAt, key: READ }),
    playout: hsmPlayout({ ...hsmAt, readKey: READ, exportKey: EXPORT }),
    now: () => new Date(clock.ms),
  });
  const broker = new InMemoryBroker();
  startPlayoutConsumer({ broker, service: scheduling });
  const relays = [
    new OutboxRelay(new SqliteOutboxStore(hsmStore.db), broker),
    new OutboxRelay(new SqliteOutboxStore(store.db), broker),
  ];

  /** HSM's worker and both relays, until nothing moves. */
  const settle = async (): Promise<void> => {
    for (let i = 0; i < 10; i++) {
      const worked = await hsm.work('worker', 4, 'export');
      const { completed, failed } = await hsm.settleExports();
      let relayed = 0;
      for (const relay of relays) relayed += await relay.drain();
      if (worked + completed + failed + relayed === 0) return;
    }
    assert.fail('it never settled');
  };

  /** A film: its bytes in HSM as MTS places them, and MAM's approval. */
  const film = async (content: string, over: object = {}) => {
    const assetId = ulid();
    await hsm.place(
      {
        channelId: CH,
        assetId,
        kind: 'broadcast' as FileKind,
        producedBy: 'transcode',
        technical: { ...technical, ...over },
      },
      Readable.from([Buffer.from(content)]),
      () => true,
    );
    const type = 'asset.approved';
    const envelope = buildEnvelope({
      type,
      channelId: CH,
      payload: { assetId, approver: 'u-2' },
      actor: { kind: 'user', id: 'u-2' },
    });
    const message = { id: envelope.messageId, subject: subjectFor(CH, type), body: envelope };
    assert.equal(await scheduling.applyAssetEvent(message), 'applied');
    return assetId;
  };

  /** A validated day of these films, and what sending it takes. */
  const day = async (films: string[]) => {
    const s = await scheduling.create(operator, { broadcastDate: '2026-09-12', timezone: 'UTC' });
    const t0 = Date.parse('2026-09-12T06:00:00.000Z');
    await scheduling.replaceItems(
      operator,
      s.id,
      films.map((mediaId, seq) => ({
        seq,
        start: new Date(t0 + seq * 1_800_000).toISOString(),
        durationSec: 1800,
        fixed: false,
        itemType: 'media',
        mediaId,
        mediaTitle: `Film ${seq}`,
        description: '',
        repeat: false,
        featured: false,
      })),
    );
    const report = await scheduling.validate(operator, s.id);
    assert.equal(report.state, 'validated', JSON.stringify(report.issues));
    const profile = await scheduling.createExportProfile(operator, {
      name: 'Main',
      format: 'mcrlist',
      destination: 'mcr-a',
      pathRewrite: { playoutRoot: PLAYOUT_ROOT, pathStyle: 'windows' },
    });
    const format = { level: 'channel', value: '1920x1080 16:9 25i' };
    await scheduling.putSetting(operator, 'playout.tvFormat', format, undefined);
    return { id: s.id, input: { profileId: profile.id, version: report.version } };
  };

  return {
    hsm,
    scheduling,
    share,
    clock,
    settle,
    film,
    day,
    network: (is: typeof cut) => {
      cut = is;
    },
    forbid: () =>
      hsm.putSetting(operator, destinations, { ...allowed, value: 'mcr-b /storage/b ch99' }, 1),
    close: async () => {
      await hsmApp.close();
      await rm(base, { recursive: true, force: true });
    },
  };
}

/** What a playout opens: every file the list names, on its own side of the share. */
async function opened(share: string, playlist: string): Promise<string[]> {
  const xml = await readFile(join(share, CH, playlist), 'utf8');
  const named = [...xml.matchAll(/<src_path>([^<]+)|<quality src="([^"]+)"/g)];
  const paths = named.map((m) => (m[1] ?? m[2])!);
  assert.ok(paths.length > 0, xml.slice(0, 2000));
  const contents = new Map<string, string>();
  for (const path of paths) {
    assert.ok(path.startsWith(`${PLAYOUT_ROOT}\\`), path);
    const local = join(share, ...path.slice(PLAYOUT_ROOT.length + 1).split('\\'));
    contents.set(path, await readFile(local, 'utf8'));
  }
  return [...contents.values()];
}

test('a validated day is sent, and the playout finds every file its playlist names, byte for byte', async () => {
  const d = await deployment();
  try {
    const films = [await d.film('the first film'), await d.film('the second film')];
    const { id, input } = await d.day([films[0]!, films[1]!, films[0]!]);

    const record = await d.scheduling.sendToAir(operator, id, input);
    assert.ok(record.acceptedAt, 'HSM took it');
    assert.deepEqual([record.itemCount, record.fileCount], [3, 2], 'aired twice, copied once');
    assert.deepEqual(await readdir(d.share), [], 'nothing is there before HSM works');

    await d.settle();
    assert.equal((await d.scheduling.get(operator, id)).state, 'sent');
    const [sent] = await d.scheduling.exportsOf(operator, id);
    assert.equal(sent!.state, 'sent');
    assert.equal(sent!.playlist, 'ch12-2026-09-12.MCRlist');
    assert.deepEqual(await opened(d.share, sent!.playlist), ['the first film', 'the second film']);

    // The files carry the time the playlist states of them: the playout compares the two.
    const names = await readdir(join(d.share, CH));
    const xml = await readFile(join(d.share, CH, sent!.playlist), 'utf8');
    for (const name of names.filter((n) => n.endsWith('.mxf'))) {
      const { mtime } = await stat(join(d.share, CH, name));
      assert.ok(xml.includes(mtime.toISOString().replace('.000Z', 'Z')), `${name}'s time`);
    }

    // Sent again after an edit: one playlist still, and it is the new one.
    const digest = (text: string): string => createHash('sha256').update(text).digest('hex');
    await d.scheduling.updateItem(operator, id, (await d.scheduling.items(operator, id))[0]!.id, {
      mediaTitle: 'A New Name',
    });
    const { version } = await d.scheduling.validate(operator, id);
    await d.scheduling.sendToAir(operator, id, { ...input, version });
    await d.settle();
    const after = await readFile(join(d.share, CH, sent!.playlist), 'utf8');
    assert.notEqual(digest(after), digest(xml));
    assert.match(after, /A New Name/);
    assert.deepEqual((await readdir(join(d.share, CH))).sort(), names.sort());
    const guid = (text: string): string => /<guid>([^<]+)/.exec(text)![1]!;
    assert.equal(guid(after), guid(xml), 'the same playlist to the playout');
  } finally {
    await d.close();
  }
});

test('HSM away: nothing begins without it, and what was begun is carried out when it is back, once', async () => {
  const d = await deployment();
  try {
    const { id, input } = await d.day([await d.film('a film')]);
    d.network('all');
    await assert.rejects(d.scheduling.sendToAir(operator, id, input), /HSM cannot say/);
    assert.equal((await d.scheduling.get(operator, id)).state, 'validated');

    // There for every question, gone for the delivery.
    d.network('delivery');
    const record = await d.scheduling.sendToAir(operator, id, input);
    assert.deepEqual([record.state, record.acceptedAt], ['sending', undefined]);
    d.clock.ms += 60_000;
    assert.deepEqual(await d.scheduling.handOverDue(), { accepted: 0, failed: 0, waiting: 1 });

    // HSM takes it, and its answer is lost: it is asked again, and it is the same export.
    d.network('answer');
    assert.deepEqual(await d.scheduling.handOverDue(), { accepted: 0, failed: 0, waiting: 1 });
    d.network('none');
    assert.deepEqual(await d.scheduling.handOverDue(), { accepted: 1, failed: 0, waiting: 0 });
    await d.settle();
    assert.equal((await d.scheduling.get(operator, id)).state, 'sent');
    const exports = await d.scheduling.exportsOf(operator, id);
    assert.deepEqual([exports.length, exports[0]!.id], [1, record.id]);
    assert.deepEqual(await opened(d.share, record.playlist), ['a film']);
  } finally {
    await d.close();
  }
});

test('HSM done before Scheduling heard it had begun: the schedule is sent all the same', async () => {
  const d = await deployment();
  try {
    const { id, input } = await d.day([await d.film('a film')]);
    d.network('answer');
    const record = await d.scheduling.sendToAir(operator, id, input);
    assert.equal(record.acceptedAt, undefined);
    await d.settle();
    assert.equal((await d.scheduling.get(operator, id)).state, 'sent');
    d.network('none');
    d.clock.ms += 60_000;
    const pass = await d.scheduling.handOverDue();
    assert.deepEqual(pass, { accepted: 0, failed: 0, waiting: 0 }, 'it is over: not asked again');
  } finally {
    await d.close();
  }
});

test('a destination taken off the allow-list since the profile was saved is refused, and nothing is sent', async () => {
  const d = await deployment();
  try {
    const { id, input } = await d.day([await d.film('a film')]);
    await d.forbid();
    await assert.rejects(
      d.scheduling.sendToAir(operator, id, input),
      /HSM refused: .*mcr-a is not an export destination/,
    );
    assert.equal((await d.scheduling.get(operator, id)).state, 'validated');
    assert.deepEqual(await d.scheduling.exportsOf(operator, id), []);
    assert.deepEqual(await readdir(d.share), []);
  } finally {
    await d.close();
  }
});

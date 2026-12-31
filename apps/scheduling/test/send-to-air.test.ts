// Send-to-air at the edges (EP-31.7) ◆: the route, the two signed calls to HSM, and HSM's word off
// the bus. What it decides, and what it commits, is the conformance suite's (store-conformance.ts),
// against both stores.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildEnvelope, subjectFor, ulid } from '@atlas/contracts';
import { InMemoryBroker } from '@atlas/messaging';
import { compile } from '@atlas/policy';
import { HealthRegistry, verifyInternal } from '@atlas/service-kit';
import {
  buildSchedulingApp,
  fakeDestinations,
  fakePlayout,
  hsmPlayout,
  INTERNAL_HEADERS,
  parseSendToAir,
  playoutMedia,
  PlayoutRefusal,
  SchedulingService,
  sqliteScheduleStore,
  startPlayoutConsumer,
  type PlayoutTransport,
} from '../src/index.ts';

const CH = 'ch12';
const EVERYTHING = [
  'schedule:read',
  'schedule:write',
  'schedule:send',
  'schedule:admin',
  'config:admin',
];

async function harness(options: { permissions?: string[]; playout?: PlayoutTransport } = {}) {
  let permissions = EVERYTHING;
  const store = sqliteScheduleStore();
  const service = new SchedulingService({
    store,
    destinations: fakeDestinations([{ name: 'mcr-a', channels: [CH] }]),
    availability: {
      check: async (queries) =>
        queries.map((q) => ({
          ...q,
          found: true,
          channelId: CH,
          tier: 'online',
          status: 'available',
        })),
    },
    ...(options.playout ? { playout: options.playout } : {}),
  });
  const app = await buildSchedulingApp({
    service,
    policyFor: () =>
      compile({
        subjectId: 'user-1',
        permVersion: 1,
        rules: permissions.map((p) => ({
          id: p,
          permissions: [p],
          scope: { channelIds: [CH] },
        })),
        roles: [],
        groups: [],
      }),
    health: new HealthRegistry(),
  });
  const headers = {
    [INTERNAL_HEADERS.user]: 'user-1',
    [INTERNAL_HEADERS.channel]: CH,
    'content-type': 'application/json',
  };
  const call = async (method: 'GET' | 'POST' | 'PUT' | 'DELETE', url: string, payload?: object) => {
    const res = await app.inject({
      method,
      url: `/api/v1${url}`,
      headers,
      ...(payload ? { payload } : {}),
    });
    return { status: res.statusCode, body: res.body === '' ? undefined : res.json() };
  };
  const may = (...now: string[]) => {
    permissions = now;
  };
  /** A film in a validated schedule, a profile, and the playout's format. */
  const ready = async () => {
    const assetId = ulid();
    const envelope = buildEnvelope({
      type: 'asset.approved',
      channelId: CH,
      payload: { assetId, approver: 'u-2' },
      actor: { kind: 'user', id: 'u' },
    });
    const subject = subjectFor(CH, 'asset.approved');
    await service.applyAssetEvent({ id: envelope.messageId, subject, body: envelope });
    const { id } = (
      await call('POST', '/schedules', { broadcastDate: '2026-09-12', timezone: 'UTC' })
    ).body as { id: string };
    await call('POST', `/schedules/${id}/items`, {
      seq: 0,
      start: '2026-09-12T06:00:00.000Z',
      durationSec: 1800,
      itemType: 'media',
      mediaId: assetId,
    });
    const profile = await call('POST', '/export-profiles', {
      name: 'Main',
      format: 'mcrlist',
      destination: 'mcr-a',
      pathRewrite: { playoutRoot: '\\\\PLAYOUT01\\media', pathStyle: 'windows' },
    });
    assert.equal(profile.status, 201, JSON.stringify(profile.body));
    const set = await call('PUT', '/settings/scheduling/playout.tvFormat', {
      level: 'channel',
      value: '1920x1080 16:9 25i',
    });
    assert.equal(set.status, 200, JSON.stringify(set.body));
    const report = await call('POST', `/schedules/${id}/validate`);
    assert.equal(report.body.state, 'validated', JSON.stringify(report.body));
    return { id, input: { profileId: profile.body.id, version: report.body.version } };
  };
  return { app, service, call, may, ready };
}

test('POST /send-to-air is a 202 with the record, under schedule:send alone; GET /exports reads it back', async () => {
  const playout = fakePlayout();
  const { app, call, may, ready } = await harness({ playout });
  const { id, input } = await ready();

  may('schedule:read', 'schedule:write', 'schedule:admin');
  assert.equal((await call('POST', `/schedules/${id}/send-to-air`, input)).status, 403);
  assert.equal(playout.asked.length, 0, 'refused before HSM hears of it');

  may('schedule:read', 'schedule:send');
  for (const wrong of [
    {},
    { ...input, version: 0 },
    { ...input, profileId: 'x' },
    { ...input, a: 1 },
  ]) {
    assert.equal((await call('POST', `/schedules/${id}/send-to-air`, wrong)).status, 422);
  }
  const sent = await call('POST', `/schedules/${id}/send-to-air`, input);
  assert.equal(sent.status, 202, JSON.stringify(sent.body));
  assert.equal(sent.body.state, 'sending');
  assert.equal('correlationId' in sent.body, false);
  const again = await call('POST', `/schedules/${id}/send-to-air`, input);
  assert.equal(again.status, 409);

  may('schedule:read');
  const exports = await call('GET', `/schedules/${id}/exports`);
  assert.deepEqual(exports.body, [sent.body]);
  assert.equal((await call('GET', `/schedules/${ulid()}/exports`)).status, 404);
  await app.close();
});

test('no key for HSM: send-to-air is a 503 that says so, and the schedule stays as it was', async () => {
  const { app, call, ready } = await harness();
  const { id, input } = await ready();
  const res = await call('POST', `/schedules/${id}/send-to-air`, input);
  assert.equal(res.status, 503);
  assert.match(res.body.detail, /HSM is not configured/);
  assert.equal((await call('GET', `/schedules/${id}`)).body.state, 'validated');
  await app.close();
});

test("the channel's playout is a setting: read with config:read, set under compare-and-set, bounded", async () => {
  const { app, call, may } = await harness();
  const list = await call('GET', '/settings/scheduling');
  assert.equal(list.status, 200);
  const keys = (list.body.settings as { key: string }[]).map((s) => s.key);
  assert.deepEqual(keys.sort(), ['playout.audioOutputs', 'playout.tvFormat']);
  const put = (value: unknown, version = '') =>
    call('PUT', `/settings/scheduling/playout.audioOutputs${version}`, { level: 'channel', value });
  assert.equal((await put(0)).status, 422);
  assert.equal((await put(16)).status, 200);
  assert.equal((await put(2)).status, 409, 'a row is there now: its version must be named');
  assert.equal((await put(2, '?version=1')).status, 200);
  const reset = '/settings/scheduling/playout.audioOutputs?level=channel&version=2';
  assert.equal((await call('DELETE', reset)).status, 200);
  may('schedule:read');
  assert.equal((await call('GET', '/settings/scheduling')).status, 403);
  await app.close();
});

test('the send names a profile and a version, and nothing else', () => {
  const profileId = ulid();
  assert.deepEqual(parseSendToAir({ profileId, version: 3 }), { profileId, version: 3 });
  for (const wrong of [undefined, [], { profileId }, { version: 3 }, { profileId, version: '3' }]) {
    assert.throws(() => parseSendToAir(wrong));
  }
});

// --- HSM, over the wire ----------------------------------------------------------------------------------

const READ = 'r'.repeat(40);
const EXPORT = 'e'.repeat(40);

test('hsmPlayout signs each question with the key for it, and asks for 1000 files at a time', async () => {
  const asked: { path: string; key: string; body: string }[] = [];
  const hsm = hsmPlayout({
    origin: 'http://hsm:3000',
    readKey: READ,
    exportKey: EXPORT,
    fetchImpl: async (url, init) => {
      const body = String(init?.body);
      const path = new URL(String(url)).pathname;
      const signature = (init?.headers as Record<string, string>)['x-atlas-internal'];
      const key = [READ, EXPORT].find(
        (k) => verifyInternal([k], { method: 'POST', path, body }, signature).ok,
      );
      asked.push({ path, key: key ?? 'none', body });
      const { files } = JSON.parse(body) as { files: object[] };
      return new Response(JSON.stringify({ files: files.map((f) => ({ ...f, found: false })) }));
    },
  });
  const answers = await hsm.files({
    channelId: CH,
    destination: 'mcr-a',
    pathRewrite: { playoutRoot: '/mnt/playout', pathStyle: 'posix' },
    files: Array.from({ length: 1001 }, () => ({ assetId: ulid(), kind: 'broadcast' })),
  });
  assert.equal(answers.length, 1001);
  const request = '{"id":"x","files":[]}';
  await hsm.deliver(request);
  assert.deepEqual(
    asked.map(({ path, key }) => [path, key]),
    [
      ['/internal/v1/playout/files', READ],
      ['/internal/v1/playout/files', READ],
      ['/internal/v1/playout/exports', EXPORT],
    ],
  );
  assert.equal(asked[2]!.body, request, 'the stored request, byte for byte');
});

test('a refusal is HSM’s word on this playlist; anything else is worth asking again', async () => {
  const answering = (status: number, body: string) =>
    hsmPlayout({
      origin: 'http://hsm:3000',
      readKey: READ,
      exportKey: EXPORT,
      fetchImpl: async () => new Response(body, { status }),
    }).deliver('{}');
  const refusal = async (status: number, body: string): Promise<string | undefined> => {
    const err = await answering(status, body).then(
      () => assert.fail('it was refused'),
      (e: unknown) => e,
    );
    return err instanceof PlayoutRefusal ? err.message : undefined;
  };
  assert.equal(
    await refusal(409, '{"title":"Conflict","detail":"a file has moved"}'),
    'a file has moved',
  );
  assert.equal(await refusal(422, 'not json'), 'not json');
  // This deployment's keys, or HSM's bad minute: neither says anything of the playlist.
  for (const status of [401, 429, 500, 503]) assert.equal(await refusal(status, '{}'), undefined);
});

test('what HSM measured reaches the playlist only as what it should be', () => {
  const file = { assetId: ulid(), kind: 'broadcast', found: true, path: 'p', modifiedAt: 'm' };
  assert.deepEqual(
    playoutMedia({
      ...file,
      technical: { durationSec: 10, width: '1920', progressive: 'no', audioTracks: [2, 'x'] },
    }),
    { path: 'p', modifiedAt: 'm', durationSec: 10 },
  );
});

test('the playout consumer takes HSM’s envelopes off the bus, and a refused one is thrown', async () => {
  const { app, service, call, ready } = await harness({ playout: fakePlayout() });
  const { id, input } = await ready();
  const { body: record } = await call('POST', `/schedules/${id}/send-to-air`, input);
  const broker = new InMemoryBroker();
  const outcomes: string[] = [];
  startPlayoutConsumer({
    broker,
    service,
    maxAttempts: 1,
    onHandled: (subject, outcome) => outcomes.push(`${outcome} ${subject}`),
    onError: (_err, msg) => outcomes.push(`refused ${msg.subject}`),
  });
  const publish = async (type: string, payload: Record<string, unknown>) => {
    const envelope = buildEnvelope({
      type,
      channelId: CH,
      payload,
      actor: { kind: 'service', id: 'hsm' },
    });
    const message = { id: envelope.messageId, subject: subjectFor(CH, type), body: envelope };
    await broker.publish(message).catch(() => undefined);
  };
  await publish('playout.export.completed', { scheduleId: id }); // no destination
  const said = { scheduleId: id, exportId: record.id, destination: 'mcr-a' };
  await publish('playout.export.completed', said);
  assert.deepEqual(outcomes, [
    `refused atlas.${CH}.playout.export.completed`,
    `applied atlas.${CH}.playout.export.completed`,
  ]);
  assert.equal((await call('GET', `/schedules/${id}`)).body.state, 'sent');
  await app.close();
});

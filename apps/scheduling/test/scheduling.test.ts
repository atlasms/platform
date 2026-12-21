// The shape every Atlas service shares (generated with the scaffold, and kept), plus the program
// table's HTTP surface: every route in the contract, its authorization, and the thin write path
// seen from the wire.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildEnvelope, isUlid, subjectFor, ulid } from '@atlas/contracts';
import { InMemoryBroker } from '@atlas/messaging';
import { compile, type EffectivePolicy, type Rule } from '@atlas/policy';
import { HealthRegistry, verifyInternal, type AccessRecord } from '@atlas/service-kit';
import { contractDrift } from '@atlas/service-nest/contract';
import {
  buildSchedulingApp,
  fakeAvailability,
  hsmAvailability,
  INTERNAL_HEADERS,
  renditionKey,
  SchedulingService,
  sqliteScheduleStore,
  startApprovalConsumer,
  type AvailabilitySource,
  parseItemInput,
} from '../src/index.ts';

const CH = 'ch12';

function policyFor(permissions: string[]): EffectivePolicy {
  const rules: Rule[] = permissions.map((p) => ({ id: `r-${p}`, permissions: [p] }));
  return compile({ subjectId: 'user-1', permVersion: 1, rules, roles: [], groups: [] });
}

async function harness(
  opts: {
    permissions?: string[];
    health?: HealthRegistry;
    noPolicy?: boolean;
    availability?: AvailabilitySource;
  } = {},
) {
  const logs: AccessRecord[] = [];
  const errors: { correlationId: string; url: string }[] = [];
  const availabilityErrors: unknown[] = [];
  const store = sqliteScheduleStore();
  const service = new SchedulingService({
    store,
    ...(opts.availability !== undefined ? { availability: opts.availability } : {}),
    onAvailabilityError: (err) => availabilityErrors.push(err),
  });
  const app = await buildSchedulingApp({
    service,
    policyFor: () =>
      opts.noPolicy
        ? undefined
        : policyFor(opts.permissions ?? ['schedule:read', 'schedule:write']),
    health: opts.health ?? new HealthRegistry(),
    onAccessLog: (r) => logs.push(r),
    onError: (_err, ctx) => errors.push(ctx),
  });
  const caller = {
    [INTERNAL_HEADERS.user]: 'user-1',
    [INTERNAL_HEADERS.channel]: CH,
    'content-type': 'application/json',
  };
  return { app, store, service, logs, errors, availabilityErrors, caller };
}

const T0 = '2026-09-12T06:00:00.000Z';
const at = (min: number): string => new Date(Date.parse(T0) + min * 60_000).toISOString();
const item = (
  seq: number,
  startMin: number,
  durationMin: number,
  extra: Record<string, unknown> = {},
) => ({
  seq,
  start: at(startMin),
  durationSec: durationMin * 60,
  itemType: 'media',
  mediaId: ulid(),
  ...extra,
});

// --- the shared shape --------------------------------------------------------------------------

test('health routes need no caller, and readiness reflects a critical failure', async () => {
  const health = new HealthRegistry().register('iam', () => false, { critical: true });
  const { app } = await harness({ health });
  assert.equal((await app.inject({ method: 'GET', url: '/healthz' })).statusCode, 200);
  assert.equal((await app.inject({ method: 'GET', url: '/readyz' })).statusCode, 503);
  await app.close();
});

test('/metrics is scrapeable and carries the golden signals for this service', async () => {
  const { app } = await harness();
  await app.inject({ method: 'GET', url: '/healthz' });
  const res = await app.inject({ method: 'GET', url: '/metrics' });
  assert.match(res.body, /atlas_http_requests_total\{[^}]*service="scheduling"/);
  await app.close();
});

test('a 5xx is the RFC 9457 problem document, logged where it is raised, opaque to the caller', async () => {
  const { app, errors, service, caller } = await harness();
  service.list = async () => {
    throw new Error('the database said something unrepeatable');
  };
  const res = await app.inject({ method: 'GET', url: '/api/v1/schedules', headers: caller });
  assert.equal(res.statusCode, 500);
  assert.match(res.headers['content-type'] as string, /^application\/problem\+json/);
  const p = res.json<{ code: string; message: string; correlationId: string; type: string }>();
  assert.equal(p.code, 'INTERNAL');
  assert.equal(p.message, 'Internal error');
  assert.equal(p.type, 'https://atlas.example/problems/internal');
  assert.equal(errors[0]?.correlationId, p.correlationId);
  assert.ok(isUlid(p.correlationId));
  await app.close();
});

// --- the program table -----------------------------------------------------------------------------

test('create → read back with its reel → list, all channel-scoped', async () => {
  const { app, caller } = await harness();
  const created = await app.inject({
    method: 'POST',
    url: '/api/v1/schedules',
    headers: caller,
    payload: { broadcastDate: '2026-09-12', timezone: 'Europe/London' },
  });
  assert.equal(created.statusCode, 201, created.body);
  const schedule = created.json<{
    id: string;
    state: string;
    version: number;
    channelId: string;
  }>();
  assert.equal(schedule.state, 'draft');
  assert.equal(schedule.channelId, CH);

  const got = await app.inject({
    method: 'GET',
    url: `/api/v1/schedules/${schedule.id}`,
    headers: caller,
  });
  assert.equal(got.statusCode, 200);
  assert.deepEqual(got.json<{ items: unknown[] }>().items, [], 'a new schedule has an empty reel');

  const listed = await app.inject({
    method: 'GET',
    url: '/api/v1/schedules?broadcastDate=2026-09-12',
    headers: caller,
  });
  assert.deepEqual(
    listed.json<{ items: { id: string }[] }>().items.map((s) => s.id),
    [schedule.id],
  );

  const other = { ...caller, [INTERNAL_HEADERS.channel]: 'ch99' };
  const cross = await app.inject({
    method: 'GET',
    url: `/api/v1/schedules/${schedule.id}`,
    headers: other,
  });
  assert.equal(cross.statusCode, 404, "another channel's schedule is not found — not forbidden");
  await app.close();
});

test('one schedule per channel per broadcast day is a 409 problem', async () => {
  const { app, caller } = await harness();
  const body = { broadcastDate: '2026-09-12', timezone: 'UTC' };
  await app.inject({ method: 'POST', url: '/api/v1/schedules', headers: caller, payload: body });
  const again = await app.inject({
    method: 'POST',
    url: '/api/v1/schedules',
    headers: caller,
    payload: body,
  });
  assert.equal(again.statusCode, 409);
  assert.equal(again.json<{ code: string }>().code, 'CONFLICT');
  await app.close();
});

test("PUT /items is the editor's save: the reel as given, overlaps included, ids kept", async () => {
  const { app, caller } = await harness();
  const { id } = (
    await app.inject({
      method: 'POST',
      url: '/api/v1/schedules',
      headers: caller,
      payload: { broadcastDate: '2026-09-12', timezone: 'UTC' },
    })
  ).json<{ id: string }>();

  const keep = ulid();
  const saved = await app.inject({
    method: 'PUT',
    url: `/api/v1/schedules/${id}/items`,
    headers: caller,
    payload: [
      item(0, 0, 30, { id: keep, fixed: true, mediaTitle: 'News' }),
      item(1, 20, 30),
      item(2, 90, 10),
    ],
  });
  assert.equal(saved.statusCode, 200, saved.body);
  const reel =
    saved.json<{ id: string; seq: number; end: string; fixed: boolean; mediaTitle?: string }[]>();
  assert.deepEqual(
    reel.map((i) => i.seq),
    [0, 1, 2],
    'an overlap (0–30 vs 20–50) and a gap were stored as given',
  );
  assert.equal(reel[0]?.id, keep);
  assert.equal(reel[0]?.fixed, true);
  assert.equal(reel[0]?.mediaTitle, 'News');
  assert.equal(reel[0]?.end, at(30), 'end is computed, never sent');
  await app.close();
});

test('a bad row in a reel of many names itself in the 422', async () => {
  const { app, caller } = await harness();
  const { id } = (
    await app.inject({
      method: 'POST',
      url: '/api/v1/schedules',
      headers: caller,
      payload: { broadcastDate: '2026-09-12', timezone: 'UTC' },
    })
  ).json<{ id: string }>();
  const res = await app.inject({
    method: 'PUT',
    url: `/api/v1/schedules/${id}/items`,
    headers: caller,
    payload: [item(0, 0, 10), { ...item(1, 10, 10), itemType: 'live' }],
  });
  assert.equal(res.statusCode, 422);
  assert.match(res.json<{ message: string }>().message, /^items\[1\]: .*live item has no mediaId/);
  await app.close();
});

test('POST, PATCH and DELETE one item; a PATCH is validated as the merged whole item', async () => {
  const { app, caller } = await harness();
  const { id } = (
    await app.inject({
      method: 'POST',
      url: '/api/v1/schedules',
      headers: caller,
      payload: { broadcastDate: '2026-09-12', timezone: 'UTC' },
    })
  ).json<{ id: string }>();

  const added = await app.inject({
    method: 'POST',
    url: `/api/v1/schedules/${id}/items`,
    headers: caller,
    payload: item(0, 0, 10),
  });
  assert.equal(added.statusCode, 201, added.body);
  const itemId = added.json<{ id: string }>().id;

  const patched = await app.inject({
    method: 'PATCH',
    url: `/api/v1/schedules/${id}/items/${itemId}`,
    headers: caller,
    payload: { durationSec: 1200, description: 'longer' },
  });
  assert.equal(patched.statusCode, 200, patched.body);
  assert.equal(
    patched.json<{ end: string; description: string }>().end,
    at(20),
    'end follows the new duration',
  );
  assert.equal(patched.json<{ description: string }>().description, 'longer');

  // Turning a media item into a live one without dropping its mediaId is refused — the merged
  // item is what is checked, not the patch alone.
  const bad = await app.inject({
    method: 'PATCH',
    url: `/api/v1/schedules/${id}/items/${itemId}`,
    headers: caller,
    payload: { itemType: 'live' },
  });
  assert.equal(bad.statusCode, 422);

  const removed = await app.inject({
    method: 'DELETE',
    url: `/api/v1/schedules/${id}/items/${itemId}`,
    headers: caller,
  });
  assert.equal(removed.statusCode, 204);
  assert.deepEqual(
    (
      await app.inject({ method: 'GET', url: `/api/v1/schedules/${id}/items`, headers: caller })
    ).json(),
    [],
  );
  assert.equal(
    (
      await app.inject({
        method: 'DELETE',
        url: `/api/v1/schedules/${id}/items/${itemId}`,
        headers: caller,
      })
    ).statusCode,
    404,
  );
  await app.close();
});

test('PATCH /schedules/{id}: the header, and state is not writable here', async () => {
  const { app, caller } = await harness();
  const { id, version } = (
    await app.inject({
      method: 'POST',
      url: '/api/v1/schedules',
      headers: caller,
      payload: { broadcastDate: '2026-09-12', timezone: 'UTC' },
    })
  ).json<{ id: string; version: number }>();
  const ok = await app.inject({
    method: 'PATCH',
    url: `/api/v1/schedules/${id}`,
    headers: caller,
    payload: { notes: 'evening block' },
  });
  assert.equal(ok.statusCode, 200);
  assert.equal(ok.json<{ version: number; notes: string }>().version, version + 1);
  const refused = await app.inject({
    method: 'PATCH',
    url: `/api/v1/schedules/${id}`,
    headers: caller,
    payload: { state: 'sent' },
  });
  assert.equal(refused.statusCode, 422);
  assert.match(refused.json<{ message: string }>().message, /not writable/);
  await app.close();
});

test('SECURITY: schedule:read for reads, schedule:write for writes; no policy is 401', async () => {
  const reader = await harness({ permissions: ['schedule:read'] });
  const res = await reader.app.inject({
    method: 'POST',
    url: '/api/v1/schedules',
    headers: reader.caller,
    payload: { broadcastDate: '2026-09-12', timezone: 'UTC' },
  });
  assert.equal(res.statusCode, 403);
  assert.equal(res.json<{ code: string }>().code, 'FORBIDDEN');
  assert.equal(
    (await reader.app.inject({ method: 'GET', url: '/api/v1/schedules', headers: reader.caller }))
      .statusCode,
    200,
  );
  await reader.app.close();

  const nobody = await harness({ noPolicy: true });
  assert.equal(
    (await nobody.app.inject({ method: 'GET', url: '/api/v1/schedules', headers: nobody.caller }))
      .statusCode,
    401,
  );
  assert.equal(
    (await nobody.app.inject({ method: 'GET', url: '/api/v1/schedules' })).statusCode,
    401,
    'no caller at all',
  );
  await nobody.app.close();
});

test('POST /validate: the report over the wire, counted by outcome and by cause', async () => {
  const { app, caller } = await harness();
  const created = await app.inject({
    method: 'POST',
    url: '/api/v1/schedules',
    headers: caller,
    payload: { broadcastDate: '2026-09-12', timezone: 'UTC' },
  });
  const id = created.json().id as string;
  // Two items overlapping by 10 min, neither of them approved (no MAM event has arrived).
  await app.inject({
    method: 'PUT',
    url: `/api/v1/schedules/${id}/items`,
    headers: caller,
    payload: [item(0, 0, 30), item(1, 20, 30)],
  });

  const res = await app.inject({
    method: 'POST',
    url: `/api/v1/schedules/${id}/validate`,
    headers: caller,
  });
  assert.equal(res.statusCode, 200);
  const report = res.json();
  assert.equal(report.valid, false);
  assert.equal(report.state, 'draft');
  assert.deepEqual(report.unchecked, ['availability']);
  assert.deepEqual(
    report.issues.map((i: { kind: string }) => i.kind),
    ['overlap', 'approval', 'approval'],
  );

  const metrics = (await app.inject({ method: 'GET', url: '/metrics' })).body;
  assert.match(metrics, /atlas_scheduling_validations_total\{valid="false"\} 1/);
  assert.match(metrics, /atlas_scheduling_validation_issues_total\{kind="approval"\} 2/);
  assert.match(metrics, /atlas_scheduling_validation_issues_total\{kind="overlap"\} 1/);

  const missing = await app.inject({
    method: 'POST',
    url: `/api/v1/schedules/${ulid()}/validate`,
    headers: caller,
  });
  assert.equal(missing.statusCode, 404);
});

test('POST /validate asks HSM where each rendition is — once per (asset, kind) — and says when it could not', async () => {
  const offline = ulid();
  const online = ulid();
  const hsm = fakeAvailability({
    [renditionKey(online, 'broadcast')]: { channelId: CH, tier: 'online', status: 'available' },
    [renditionKey(offline, 'broadcast')]: { channelId: CH, tier: 'offline', status: 'available' },
  });
  const { app, caller } = await harness({ availability: hsm });
  const id = (
    await app.inject({
      method: 'POST',
      url: '/api/v1/schedules',
      headers: caller,
      payload: { broadcastDate: '2026-09-12', timezone: 'UTC' },
    })
  ).json().id as string;
  await app.inject({
    method: 'PUT',
    url: `/api/v1/schedules/${id}/items`,
    headers: caller,
    payload: [
      item(0, 0, 10, { mediaId: offline }),
      item(1, 10, 10, { mediaId: online }),
      item(2, 20, 10, { mediaId: offline }), // a repeat: asked once
    ],
  });
  const report = (
    await app.inject({ method: 'POST', url: `/api/v1/schedules/${id}/validate`, headers: caller })
  ).json();
  assert.deepEqual(report.unchecked, []);
  assert.equal(hsm.asked.length, 1);
  assert.equal(hsm.asked[0]!.length, 2);
  const availability = report.issues.filter((i: { kind: string }) => i.kind === 'availability');
  assert.equal(availability.length, 2, 'both airings of the offline asset');
  assert.match(availability[0].message, /is on offline storage and must be restored before air/);
  await app.close();

  // HSM away: no verdict, named as unchecked, the cause logged.
  const down = await harness({
    availability: {
      check: async () => {
        throw new Error('connect ECONNREFUSED');
      },
    },
  });
  const sid = (
    await down.app.inject({
      method: 'POST',
      url: '/api/v1/schedules',
      headers: down.caller,
      payload: { broadcastDate: '2026-09-12', timezone: 'UTC' },
    })
  ).json().id as string;
  await down.app.inject({
    method: 'PUT',
    url: `/api/v1/schedules/${sid}/items`,
    headers: down.caller,
    payload: [item(0, 0, 10)],
  });
  const res = await down.app.inject({
    method: 'POST',
    url: `/api/v1/schedules/${sid}/validate`,
    headers: down.caller,
  });
  assert.equal(res.statusCode, 200);
  assert.deepEqual(res.json().unchecked, ['availability']);
  assert.equal(down.availabilityErrors.length, 1);
  await down.app.close();
});

test('hsmAvailability signs its question with the read key, batches it, and refuses an answer it cannot read', async () => {
  const KEY = 's'.repeat(40);
  const bodies: string[] = [];
  const source = hsmAvailability({
    origin: 'http://hsm:3000',
    key: KEY,
    fetchImpl: async (url, init) => {
      const body = String(init?.body);
      bodies.push(body);
      const verdict = verifyInternal(
        [KEY],
        { method: 'POST', path: new URL(String(url)).pathname, body },
        (init?.headers as Record<string, string>)['x-atlas-internal'],
      );
      assert.ok(verdict.ok, 'signed over the body as sent');
      const { files } = JSON.parse(body) as { files: { assetId: string; kind: string }[] };
      return new Response(JSON.stringify({ files: files.map((f) => ({ ...f, found: false })) }));
    },
  });
  const queries = Array.from({ length: 1001 }, () => ({ assetId: ulid(), kind: 'broadcast' }));
  const answers = await source.check(queries);
  assert.equal(answers.length, 1001);
  assert.equal(bodies.length, 2, 'HSM takes 1000 per request');

  const refused = hsmAvailability({
    origin: 'http://hsm:3000',
    key: KEY,
    fetchImpl: async () => new Response('{"code":"UNAUTHORIZED"}', { status: 401 }),
  });
  await assert.rejects(refused.check(queries.slice(0, 1)), /401/);
});

test('the approval consumer takes MAM’s envelopes off the bus — one subscription over every asset event', async () => {
  const store = sqliteScheduleStore();
  const service = new SchedulingService({ store });
  const broker = new InMemoryBroker();
  const outcomes: string[] = [];
  startApprovalConsumer({
    broker,
    service,
    onApplied: (subject) => outcomes.push(`applied ${subject}`),
    onSkipped: (subject, outcome) => outcomes.push(`${outcome} ${subject}`),
  });
  const assetId = ulid();
  const publish = async (type: string, payload: Record<string, unknown>) => {
    // Exactly what MAM's outbox sends: the ENVELOPE is the body, the payload inside it.
    const envelope = buildEnvelope({
      type,
      channelId: CH,
      payload,
      actor: { kind: 'user', id: 'u' },
    });
    await broker.publish({ id: envelope.messageId, subject: subjectFor(CH, type), body: envelope });
  };
  await publish('asset.ready', { assetId });
  await publish('asset.approved', { assetId, approver: 'u-2' });
  assert.deepEqual(outcomes, [
    `ignored atlas.${CH}.asset.ready`,
    `applied atlas.${CH}.asset.approved`,
  ]);
  assert.equal((await store.approvals(CH, [assetId]))[0]?.state, 'approved');
});

test('rights windows over the wire: the rights group to write, the version to change, a 422 that names the rule', async () => {
  const { app, caller } = await harness({
    permissions: ['schedule:read', 'schedule:write', 'asset:read', 'asset:write'],
  });
  const created = await app.inject({
    method: 'POST',
    url: '/api/v1/rights-windows',
    headers: caller,
    payload: { categoryId: 'films', validFrom: at(0), validTo: at(60), territory: 'GB' },
  });
  assert.equal(created.statusCode, 201, created.body);
  const w = created.json();
  assert.equal(w.version, 1);

  const both = await app.inject({
    method: 'POST',
    url: '/api/v1/rights-windows',
    headers: caller,
    payload: { categoryId: 'films', assetId: ulid(), validFrom: at(0), validTo: at(60) },
  });
  assert.equal(both.statusCode, 422);
  assert.match(both.json().message, /exactly one of assetId or categoryId/);

  const unversioned = await app.inject({
    method: 'PUT',
    url: `/api/v1/rights-windows/${w.id}`,
    headers: caller,
    payload: { categoryId: 'films', validFrom: at(0), validTo: at(90) },
  });
  assert.equal(unversioned.statusCode, 422, 'a change names the version it was read at');
  const put = await app.inject({
    method: 'PUT',
    url: `/api/v1/rights-windows/${w.id}?version=1`,
    headers: caller,
    payload: { categoryId: 'films', validFrom: at(0), validTo: at(90) },
  });
  assert.equal(put.statusCode, 200, put.body);
  const stale = await app.inject({
    method: 'DELETE',
    url: `/api/v1/rights-windows/${w.id}?version=1`,
    headers: caller,
  });
  assert.equal(stale.statusCode, 409);
  const gone = await app.inject({
    method: 'DELETE',
    url: `/api/v1/rights-windows/${w.id}?version=2`,
    headers: caller,
  });
  assert.equal(gone.statusCode, 204);
  const list = await app.inject({ method: 'GET', url: '/api/v1/rights-windows', headers: caller });
  assert.deepEqual(list.json(), []);
});

test('EP-37.10: an item’s web overrides are trimmed, never empty, and bounded like the profile', () => {
  const base = {
    seq: 1,
    start: '2026-09-13T18:00:00.000Z',
    durationSec: 60,
    itemType: 'media',
    mediaId: '01J00000000000000000000MED',
  };
  const item = parseItemInput({ ...base, webTitle: '  The final  ', webSummary: 'Cup.' });
  assert.deepEqual(
    [item.webTitle, item.webSummary, item.webDescription],
    ['The final', 'Cup.', undefined],
  );
  for (const [field, value] of [
    ['webTitle', '   '],
    ['webTitle', 'x'.repeat(201)],
    ['webSummary', 'x'.repeat(501)],
    ['webDescription', 'x'.repeat(5001)],
  ] as const) {
    assert.throws(
      () => parseItemInput({ ...base, [field]: value }),
      new RegExp(`${field} must be 1`),
    );
  }
  assert.throws(() => parseItemInput({ ...base, webTitle: 3 }), /webTitle must be a string/);
});

// --- the served document (ADR-0014 §5) ---------------------------------------------------------------

test('the served document is held to the stub: every operation served is the contract’s', async () => {
  const { app } = await harness();
  const stub = new URL('../../../docs/architecture/openapi/scheduling.yaml', import.meta.url);
  assert.deepEqual(await contractDrift(app, stub), []);
  await app.close();
});

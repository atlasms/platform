// The shape every Atlas service shares (generated with the scaffold, and kept), plus the Newsroom's
// HTTP surface: each route held to the contract, its authorization, and what it refuses. What the
// service does behind them is store-conformance.ts, on both databases.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { isUlid, ulid } from '@atlas/contracts';
import { compile } from '@atlas/policy';
import { HealthRegistry, type AccessRecord } from '@atlas/service-kit';
import { contractDrift } from '@atlas/service-nest/contract';
import {
  buildNewsroomApp,
  INTERNAL_HEADERS,
  NewsroomService,
  sqliteNewsroomStore,
} from '../src/index.ts';

const CH = 'ch12';
const URL_RUNDOWNS = '/api/v1/rundowns';
const URL_STORIES = '/api/v1/stories';

async function harness(
  options: { permissions?: string[]; health?: HealthRegistry; noPolicy?: boolean } = {},
) {
  const logs: AccessRecord[] = [];
  const errors: { correlationId: string; url: string }[] = [];
  const permissions = options.permissions ?? ['news:read', 'news:write'];
  const policyFor = (userId: string) =>
    options.noPolicy
      ? undefined
      : compile({ subjectId: userId, permVersion: 1, rules: [{ id: 'r', permissions }] });
  const service = new NewsroomService({ store: sqliteNewsroomStore(), policyFor });
  const app = await buildNewsroomApp({
    service,
    policyFor,
    health: options.health ?? new HealthRegistry(),
    onAccessLog: (r) => logs.push(r),
    onError: (_err, ctx) => errors.push(ctx),
  });
  const headers = { [INTERNAL_HEADERS.user]: 'user-1', [INTERNAL_HEADERS.channel]: CH };
  const call = async (method: string, url: string, body?: unknown) => {
    const res = await app.inject({
      method: method as 'GET',
      url,
      headers: { ...headers, 'content-type': 'application/json' },
      ...(body !== undefined ? { payload: JSON.stringify(body) } : {}),
    });
    return { status: res.statusCode, body: res.body === '' ? undefined : res.json() };
  };
  return { app, service, logs, errors, headers, call };
}

const bulletin = {
  title: 'News at six',
  date: '2027-01-15',
  slotStart: '2027-01-15T18:00:00Z',
  plannedSec: 1800,
};

// --- the shared shape --------------------------------------------------------------------------

test('an EMPTY body with a JSON content type is not an error', async () => {
  // Fastify's default parser refuses it, which turned every body-less request a client sent with
  // `content-type: application/json` into a 500. The shell's lenient parser treats it as no body.
  const { app } = await harness();
  const res = await app.inject({
    method: 'GET',
    url: '/healthz',
    headers: { 'content-type': 'application/json' },
  });
  assert.equal(res.statusCode, 200);
  await app.close();
});

test('health routes need no caller, and readiness reflects a critical failure', async () => {
  const health = new HealthRegistry().register('iam', () => false, { critical: true });
  const { app } = await harness({ health });

  assert.equal((await app.inject({ method: 'GET', url: '/healthz' })).statusCode, 200);
  const ready = await app.inject({ method: 'GET', url: '/readyz' });
  assert.equal(ready.statusCode, 503, 'a critical dependency down must fail readiness');
  assert.equal(ready.json().status, 'not_ready');
  await app.close();
});

test('/metrics is scrapeable and carries the golden signals for this service', async () => {
  const { app } = await harness();
  await app.inject({ method: 'GET', url: '/healthz' });
  const res = await app.inject({ method: 'GET', url: '/metrics' });
  assert.equal(res.statusCode, 200);
  assert.match(res.body, /atlas_http_requests_total\{[^}]*service="newsroom"/);
  await app.close();
});

test('a correlation id is a ULID, adopted only when the caller sent a well-formed one', async () => {
  const { app, logs } = await harness();
  const url = URL_RUNDOWNS; // 401 without a caller, so it is always logged

  const mine = ulid();
  await app.inject({ method: 'GET', url, headers: { [INTERNAL_HEADERS.correlation]: mine } });
  assert.equal(logs[0]?.requestId, mine, 'a well-formed id is adopted');

  const forged = 'not-a-ulid-' + 'x'.repeat(100);
  await app.inject({ method: 'GET', url, headers: { [INTERNAL_HEADERS.correlation]: forged } });
  assert.ok(isUlid(logs[1]?.requestId ?? ''), 'a malformed id is replaced with a minted ULID');
  assert.notEqual(logs[1]?.requestId, forged);
  await app.close();
});

test('an unauthenticated call is the platform problem document, and is access-logged', async () => {
  const { app, logs } = await harness();
  const res = await app.inject({ method: 'GET', url: `${URL_RUNDOWNS}/${ulid()}` });
  assert.equal(res.statusCode, 401);
  const problem = res.json<{ code: string; correlationId: string }>();
  assert.equal(problem.code, 'UNAUTHORIZED');
  // Non-2xx is always logged (the default policy), with the route TEMPLATE and the same id.
  assert.equal(logs.length, 1);
  assert.equal(logs[0]?.status, 401);
  assert.equal(logs[0]?.requestId, problem.correlationId);
  assert.equal(logs[0]?.route, `${URL_RUNDOWNS}/:id`);
  await app.close();
});

test('a 5xx is logged where it is raised, with the correlation id, and stays opaque', async () => {
  const { app, errors, service, headers } = await harness();
  service.listRundowns = async () => {
    throw new Error('the database said something unrepeatable');
  };
  const res = await app.inject({ method: 'GET', url: URL_RUNDOWNS, headers });
  assert.equal(res.statusCode, 500);
  assert.match(res.headers['content-type'] as string, /^application\/problem\+json/);
  const problem = res.json<{ code: string; message: string; correlationId: string }>();
  assert.equal(problem.code, 'INTERNAL');
  assert.equal(problem.message, 'Internal error', 'the caller never sees the internals');
  assert.equal(errors[0]?.correlationId, problem.correlationId, 'but the operator does');
  await app.close();
});

// --- the contract ------------------------------------------------------------------------------------

test('the served document is held to the stub', async () => {
  const { app } = await harness();
  const stub = new URL('../../../docs/architecture/openapi/newsroom.yaml', import.meta.url);
  assert.deepEqual(await contractDrift(app, stub), []);
  await app.close();
});

test('a rundown and its stories, over HTTP', async () => {
  const { app, call } = await harness();
  const made = await call('POST', URL_RUNDOWNS, bulletin);
  assert.equal(made.status, 201);
  const url = `${URL_RUNDOWNS}/${made.body.id}`;
  assert.equal(made.body.slotStart, '2027-01-15T18:00:00.000Z');

  const a = await call('POST', URL_STORIES, { slug: ' STRIKE ', rundownId: made.body.id });
  assert.equal(a.status, 201);
  assert.equal(a.body.slug, 'STRIKE');
  assert.equal(a.body.status, 'assigned');
  const b = await call('POST', URL_STORIES, { slug: 'WEATHER', estDurationSec: 90 });

  const ordered = await call('PATCH', `${url}/order`, {
    version: 2,
    orderedStoryIds: [b.body.id, a.body.id],
  });
  assert.equal(ordered.status, 200);
  assert.deepEqual(
    ordered.body.stories.map((s: { slug: string }) => s.slug),
    ['WEATHER', 'STRIKE'],
  );
  assert.deepEqual((await call('GET', url)).body, ordered.body, 'the answer is what is read back');
  assert.equal(ordered.body.timing.untimedStories, 1);

  const renamed = await call('PATCH', url, { version: 3, title: 'Six' });
  assert.equal(renamed.body.title, 'Six');
  const stale = await call('PATCH', url, { version: 3, title: 'Seven' });
  assert.equal(stale.status, 409);
  assert.equal(stale.body.code, 'CONFLICT');
  assert.deepEqual(stale.body.details, { version: 4 });

  const listed = await call('GET', `${URL_STORIES}?rundownId=none`);
  assert.deepEqual(listed.body, { items: [] });
  const found = await call('GET', `${URL_STORIES}?rundownId=${made.body.id}&q=strike&limit=1`);
  assert.equal(found.body.items[0].id, a.body.id);
  assert.equal((await call('GET', `${URL_STORIES}?q=`)).body.items.length, 2);
  assert.equal((await call('GET', `${URL_STORIES}/${a.body.id}`)).body.rundownId, made.body.id);

  const story = await call('PATCH', `${URL_STORIES}/${a.body.id}`, { version: 1, title: 'Port' });
  assert.equal(story.body.title, 'Port');
  assert.equal((await call('DELETE', `${URL_STORIES}/${a.body.id}?version=2`)).status, 204);
  assert.equal((await call('DELETE', `${url}?version=5`)).status, 204);
  assert.equal((await call('GET', url)).status, 404);
  assert.deepEqual((await call('GET', `${URL_RUNDOWNS}?date=2027-01-15&state=draft`)).body, {
    items: [],
  });
  await app.close();
});

test('reading takes news:read and changing news:write; no policy is a 401', async () => {
  const everything = async (h: Awaited<ReturnType<typeof harness>>) => {
    const id = ulid();
    const reads = [
      await h.call('GET', URL_RUNDOWNS),
      await h.call('GET', `${URL_RUNDOWNS}/${id}`),
      await h.call('GET', URL_STORIES),
      await h.call('GET', `${URL_STORIES}/${id}`),
    ];
    const writes = [
      await h.call('POST', URL_RUNDOWNS, bulletin),
      await h.call('PATCH', `${URL_RUNDOWNS}/${id}`, { version: 1, title: 'x' }),
      await h.call('PATCH', `${URL_RUNDOWNS}/${id}/order`, { version: 1, orderedStoryIds: [] }),
      await h.call('DELETE', `${URL_RUNDOWNS}/${id}?version=1`),
      await h.call('POST', URL_STORIES, { slug: 'x' }),
      await h.call('PATCH', `${URL_STORIES}/${id}`, { version: 1, slug: 'x' }),
      await h.call('DELETE', `${URL_STORIES}/${id}?version=1`),
    ];
    await h.app.close();
    return { reads: reads.map((r) => r.status), writes: writes.map((r) => r.status) };
  };
  assert.deepEqual(await everything(await harness({ permissions: ['news:read'] })), {
    reads: [200, 404, 200, 404],
    writes: Array(7).fill(403),
  });
  assert.deepEqual(await everything(await harness({ permissions: ['news:write'] })), {
    reads: Array(4).fill(403),
    writes: [201, 404, 404, 404, 201, 404, 404],
  });
  // Producing the news is not running the schedule, nor the other way round.
  assert.deepEqual(
    await everything(await harness({ permissions: ['schedule:*', 'asset:*', 'news:send'] })),
    { reads: Array(4).fill(403), writes: Array(7).fill(403) },
  );
  assert.deepEqual(await everything(await harness({ noPolicy: true })), {
    reads: Array(4).fill(401),
    writes: Array(7).fill(401),
  });
});

test('a story is assigned, moved and approved, over HTTP', async () => {
  const { app, call } = await harness({ permissions: ['news:read', 'news:write', 'news:approve'] });
  const reporter = ulid();
  const made = await call('POST', URL_STORIES, {
    slug: 'STRIKE',
    assignee: reporter,
    assignedRole: 'reporter',
    dueAt: '2027-01-15T18:00:00+01:00',
  });
  assert.equal(made.status, 201);
  assert.equal(made.body.dueAt, '2027-01-15T17:00:00.000Z');
  const url = `${URL_STORIES}/${made.body.id}`;
  const held = await call('GET', `${URL_STORIES}?assignee=${reporter}`);
  assert.equal(held.body.items.length, 1);
  assert.deepEqual((await call('GET', `${URL_STORIES}?assignee=me`)).body.items, []);

  let version = 1;
  for (const [to, reason] of [
    ['writing'],
    ['review'],
    ['writing', 'No second source'],
    ['review'],
    ['ready'],
  ]) {
    const moved = await call('POST', `${url}/status`, { version, to, reason });
    assert.equal(moved.status, 200, JSON.stringify(moved.body));
    assert.equal(moved.body.status, to);
    version = moved.body.version;
  }
  const back = await call('POST', `${url}/status`, { version, to: 'writing' });
  assert.equal(back.status, 422);
  const skipped = await call('POST', `${url}/status`, { version, to: 'review' });
  assert.equal(skipped.status, 409);
  const air = await call('POST', `${url}/status`, { version, to: 'onair', reason: 'x' });
  assert.equal(air.status, 422, 'nobody puts a story on air by hand');
  const free = await call('PATCH', url, { version, assignee: null });
  assert.deepEqual([free.status, 'assignee' in free.body], [200, false]);
  await app.close();
});

test('approving takes news:approve, and that alone', async () => {
  const id = ulid();
  const attempt = async (permissions: string[], to: string) => {
    const { app, call } = await harness({ permissions });
    const { status } = await call('POST', `${URL_STORIES}/${id}/status`, { version: 1, to });
    await app.close();
    return status;
  };
  // 404: allowed to ask, and there is no such story.
  assert.equal(await attempt(['news:read', 'news:write'], 'ready'), 403);
  assert.equal(await attempt(['news:approve'], 'ready'), 404);
  assert.equal(await attempt(['news:approve'], 'review'), 403);
  assert.equal(await attempt(['news:write'], 'review'), 404);
});

test('a grant for another channel is no grant in this one', async () => {
  const policyFor = (userId: string) =>
    compile({
      subjectId: userId,
      permVersion: 1,
      rules: [{ id: 'r', permissions: ['news:*'], scope: { channelIds: ['ch99'] } }],
    });
  const service = new NewsroomService({ store: sqliteNewsroomStore(), policyFor });
  const app = await buildNewsroomApp({ service, policyFor });
  const headers = { [INTERNAL_HEADERS.user]: 'user-1', [INTERNAL_HEADERS.channel]: CH };
  assert.equal((await app.inject({ method: 'GET', url: URL_RUNDOWNS, headers })).statusCode, 403);
  await app.close();
});

test('what a request may not say is a 422 that names it', async () => {
  const { app, call } = await harness();
  const refused: [string, string, unknown, RegExp][] = [
    ['POST', URL_RUNDOWNS, [], /body must be an object/],
    ['POST', URL_RUNDOWNS, { ...bulletin, title: '  ' }, /title must not be empty/],
    ['POST', URL_RUNDOWNS, { ...bulletin, title: 'x'.repeat(201) }, /title is longer than 200/],
    ['POST', URL_RUNDOWNS, { ...bulletin, date: '2027-02-30' }, /date must be a date/],
    ['POST', URL_RUNDOWNS, { ...bulletin, slotStart: '2027-01-15T18:00' }, /with its offset/],
    ['POST', URL_RUNDOWNS, { ...bulletin, slotStart: '2027-01-15' }, /with its offset/],
    ['POST', URL_RUNDOWNS, { ...bulletin, slotStart: '2027-01-22T18:00:00Z' }, /not on 2027-01-15/],
    ['POST', URL_RUNDOWNS, { ...bulletin, plannedSec: 0 }, /plannedSec must be a whole number/],
    ['POST', URL_RUNDOWNS, { ...bulletin, plannedSec: '60' }, /plannedSec must be a whole number/],
    ['POST', URL_RUNDOWNS, { ...bulletin, state: 'ready' }, /unknown field: state/],
    ['POST', URL_RUNDOWNS, { title: 'x' }, /date is required/],
    ['PATCH', `${URL_RUNDOWNS}/${ulid()}`, { title: 'x' }, /version .*is required/],
    ['PATCH', `${URL_RUNDOWNS}/x/order`, { version: 1 }, /orderedStoryIds must be a list/],
    [
      'PATCH',
      `${URL_RUNDOWNS}/x/order`,
      { version: 1, orderedStoryIds: ['x'] },
      /\[0\] is not an id/,
    ],
    ['DELETE', `${URL_RUNDOWNS}/${ulid()}`, undefined, /version is required/],
    ['DELETE', `${URL_RUNDOWNS}/${ulid()}?version=0`, undefined, /positive integer/],
    ['GET', `${URL_RUNDOWNS}?state=gone`, undefined, /state must be one of draft/],
    ['GET', `${URL_RUNDOWNS}?limit=-1`, undefined, /limit must be a positive integer/],
    ['POST', URL_STORIES, {}, /slug is required/],
    ['POST', URL_STORIES, { slug: 'x', status: 'ready' }, /unknown field: status/],
    ['POST', URL_STORIES, { slug: 'x', rundownId: 'y' }, /rundownId is not an id/],
    ['PATCH', `${URL_STORIES}/${ulid()}`, { version: 1, slug: null }, /slug must be text/],
    ['PATCH', `${URL_STORIES}/${ulid()}`, { version: 1, rundownId: ulid() }, /unknown field/],
    ['GET', `${URL_STORIES}?rundownId=x`, undefined, /rundownId is not an id/],
    ['GET', `${URL_STORIES}?assignee=ana`, undefined, /assignee is not an id/],
    ['POST', URL_STORIES, { slug: 'x', assignee: 'ana' }, /assignee is not an id/],
    ['POST', URL_STORIES, { slug: 'x', dueAt: 'tomorrow' }, /dueAt must be a date and time/],
    ['POST', `${URL_STORIES}/x/status`, { version: 1, to: 'gone' }, /to must be one of/],
    ['POST', `${URL_STORIES}/x/status`, { to: 'review' }, /version .*is required/],
  ];
  const twice = ulid();
  refused.push([
    'PATCH',
    `${URL_RUNDOWNS}/x/order`,
    { version: 1, orderedStoryIds: [twice, twice] },
    /in the order twice/,
  ]);
  for (const [method, url, body, message] of refused) {
    const res = await call(method, url, body);
    assert.equal(res.status, 422, `${method} ${url} ${JSON.stringify(body)}`);
    assert.equal(res.body.code, 'VALIDATION');
    assert.match(res.body.message, message);
  }
  await app.close();
});

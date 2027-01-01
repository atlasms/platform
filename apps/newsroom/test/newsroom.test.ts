// The shape every Atlas service shares (generated with the scaffold, and kept), plus the Newsroom's
// HTTP surface: each route held to the contract, its authorization, and what it refuses. What the
// service does behind them is store-conformance.ts, on both databases.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildEnvelope, isUlid, subjectFor, ulid } from '@atlas/contracts';
import { InMemoryBroker } from '@atlas/messaging';
import { compile } from '@atlas/policy';
import { HealthRegistry, type AccessRecord } from '@atlas/service-kit';
import { contractDrift } from '@atlas/service-nest/contract';
import {
  buildNewsroomApp,
  FEED_ITEMS_PATTERN,
  INTERNAL_HEADERS,
  MEDIA_EVENTS_PATTERN,
  NewsroomService,
  sqliteNewsroomStore,
  startConsumer,
  type Rundown,
  type StoryView,
} from '../src/index.ts';
import { clipsIn, MAX_CLIPS, problemsOf, type Lined } from '../src/handoff.ts';
import { timingOf } from '../src/rundown.ts';
import { wordsIn } from '../src/script.ts';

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
    const handoff = await h.call('POST', `${URL_RUNDOWNS}/${id}/handoff`, { version: 1 });
    await h.app.close();
    return {
      reads: reads.map((r) => r.status),
      writes: writes.map((r) => r.status),
      handoff: handoff.status,
    };
  };
  assert.deepEqual(await everything(await harness({ permissions: ['news:read'] })), {
    reads: [200, 404, 200, 404],
    writes: Array(7).fill(403),
    handoff: 403,
  });
  assert.deepEqual(await everything(await harness({ permissions: ['news:write'] })), {
    reads: Array(4).fill(403),
    writes: [201, 404, 404, 404, 201, 404, 404],
    handoff: 403,
  });
  // Producing the news is not running the schedule, nor the other way round.
  assert.deepEqual(
    await everything(await harness({ permissions: ['schedule:*', 'asset:*', 'news:send'] })),
    { reads: Array(4).fill(403), writes: Array(7).fill(403), handoff: 404 },
  );
  assert.deepEqual(await everything(await harness({ noPolicy: true })), {
    reads: Array(4).fill(401),
    writes: Array(7).fill(401),
    handoff: 401,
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

// --- scripts (EP-38.3) -----------------------------------------------------------------------------

test('a script over HTTP: added to, changed, moved, closed by approval', async () => {
  const { app, call } = await harness({ permissions: ['news:read', 'news:write', 'news:approve'] });
  const story = await call('POST', URL_STORIES, { slug: 'STRIKE' });
  const url = `/api/v1/scripts/${story.body.id}`;
  const added = await call('POST', `${url}/paragraphs`, { kind: 'read', text: 'One\r\ntwo ' });
  assert.deepEqual([added.status, added.body.text, added.body.version], [201, 'One\ntwo ', 1]);
  const one = `${url}/paragraphs/${added.body.id}`;
  const first = await call('POST', `${url}/paragraphs`, { kind: 'note', afterId: null });
  assert.deepEqual([first.status, first.body.text], [201, '']);
  const moved = await call('PATCH', one, { version: 1, afterId: null });
  assert.deepEqual([moved.status, moved.body.version], [200, 1]);
  const changed = await call('PATCH', one, { version: 1, text: 'One two three' });
  assert.deepEqual([changed.status, changed.body.durationSec], [200, 1]);

  const stale = await call('PATCH', one, { version: 1, text: 'Mine' });
  assert.equal(stale.status, 409);
  assert.equal(stale.body.details.current.text, 'One two three');
  const script = await call('GET', url);
  assert.deepEqual(
    [script.status, script.body.version, script.body.paragraphs.map((p: { id: string }) => p.id)],
    [200, 4, [added.body.id, first.body.id]],
  );
  assert.equal((await call('DELETE', one)).status, 422, 'the version is asked for');
  assert.equal((await call('DELETE', `${one}?version=2`)).status, 204);
  assert.equal((await call('PATCH', one, { version: 2, text: 'x' })).status, 404);

  const status = (to: string, version: number, scriptVersion?: number) =>
    call('POST', `${URL_STORIES}/${story.body.id}/status`, { to, version, scriptVersion });
  assert.equal((await status('writing', 1, 5)).status, 422, 'only an approval names the script');
  await status('writing', 1);
  await status('review', 2);
  assert.equal((await status('ready', 3)).status, 422);
  assert.equal((await status('ready', 3, 4)).body.details.scriptVersion, 5);
  assert.equal((await status('ready', 3, 5)).status, 200);
  assert.equal((await call('POST', `${url}/paragraphs`, { kind: 'read' })).status, 409);
  await app.close();
});

test('who is in a script, over HTTP', async () => {
  const { app, call } = await harness({ permissions: ['news:read', 'news:write'] });
  const story = await call('POST', URL_STORIES, { slug: 'STRIKE' });
  const url = `/api/v1/scripts/${story.body.id}/presence`;
  const here = await call('POST', url, { sessionId: 'window-1' });
  assert.equal(here.status, 200);
  assert.deepEqual([here.body.length, here.body[0].userId], [1, 'user-1']);
  const gone = await call('POST', url, { sessionId: 'window-1', leaving: true });
  assert.deepEqual([gone.status, gone.body], [200, []]);
  for (const body of [
    {},
    { sessionId: 'short' },
    { sessionId: 'x'.repeat(65) },
    { sessionId: 'window 1' },
    { sessionId: 'window-1', leaving: 'yes' },
    { sessionId: 'window-1', paragraphId: 'p' },
  ])
    // prettier-ignore
    assert.equal((await call('POST', url, body)).status, 422, JSON.stringify(body));
  await app.close();
});

test('a paragraph that says something else is refused, naming the field', async () => {
  const { app, call } = await harness();
  const story = await call('POST', URL_STORIES, { slug: 'STRIKE' });
  const url = `/api/v1/scripts/${story.body.id}/paragraphs`;
  const assetId = ulid();
  for (const [body, says] of [
    [{}, /kind is required/],
    [{ kind: 'speech' }, /kind must be one of/],
    [{ kind: 'read', text: 7 }, /text must be text/],
    [{ kind: 'read', text: 'x'.repeat(20_001) }, /longer than 20000/],
    [{ kind: 'read', text: 'a\u0000b' }, /no text holds/],
    [{ kind: 'read', text: 'a\ud83d' }, /no text holds/],
    [{ kind: 'read', html: '<b>' }, /unknown field: html/],
    [{ kind: 'note', presenterId: ulid() }, /only a read paragraph/],
    [{ kind: 'read', mediaRef: { assetId, inSec: 0, outSec: 1 } }, /only a clip/],
    [{ kind: 'clip', mediaRef: { assetId, inSec: 4, outSec: 4 } }, /outSec must be after/],
    [{ kind: 'clip', mediaRef: { assetId, inSec: -1, outSec: 4 } }, /mediaRef.inSec/],
    [{ kind: 'clip', mediaRef: { inSec: 0, outSec: 4 } }, /mediaRef.assetId is required/],
    [{ kind: 'clip', mediaRef: 'x' }, /mediaRef must be an object/],
    [{ kind: 'read', afterId: 'x' }, /afterId is not an id/],
  ] as const) {
    const res = await call('POST', url, body);
    assert.equal(res.status, 422, JSON.stringify(body));
    assert.match(res.body.detail ?? res.body.message, says);
  }
  // A slug is a line of text like any other.
  const slug = await call('POST', URL_STORIES, { slug: 'A\u0000B' });
  assert.equal(slug.status, 422);
  const emoji = await call('POST', url, { kind: 'read', text: '👩‍🚀 up' });
  assert.equal(emoji.status, 201);
  await app.close();
});

test('words are what a presenter says, in any language', () => {
  for (const [text, n] of [
    ['', 0],
    ['  \n ', 0],
    ['The port is closed, for 3 days.', 7],
    ['— “Don’t,” they said.', 3],
    ['أُغلق الميناء أمس', 3],
    // A joiner inside a word does not part it.
    ['می‌خواهم بروم', 2],
  ] as const)
    assert.equal(wordsIn(text), n, text);
});

test('lengths to a tenth add up to a tenth', () => {
  const of = (...lengths: number[]) =>
    timingOf(
      { plannedSec: 1 } as Rundown,
      lengths.map((durationSec) => ({ durationSec }) as StoryView),
    );
  // 0.1 + 0.2 is 0.30000000000000004, and 0.3 - 1 is -0.7 only when rounded.
  assert.deepEqual(of(0.1, 0.2), {
    plannedSec: 1,
    totalSec: 0.3,
    differenceSec: -0.7,
    untimedStories: 0,
  });
});

test('the reading speed over HTTP', async () => {
  const { app, call } = await harness({ permissions: ['config:admin'] });
  const url = '/api/v1/settings/newsroom';
  const set = await call('PUT', `${url}/readingSpeed`, { level: 'channel', value: 150 });
  assert.deepEqual([set.status, set.body.resolved.value], [200, 150]);
  const all = await call('GET', url);
  assert.deepEqual([all.status, all.body.configVersion, all.body.settings.length], [200, 1, 1]);
  assert.equal((await call('PUT', `${url}/nothing`, { level: 'channel', value: 1 })).status, 404);
  assert.equal((await call('PUT', `${url}/readingSpeed`, { value: 150 })).status, 422);
  assert.equal((await call('DELETE', `${url}/readingSpeed`)).status, 422);
  const reset = await call('DELETE', `${url}/readingSpeed?level=channel&version=1`);
  assert.deepEqual([reset.status, reset.body.resolved.value], [200, 180]);
  await app.close();
});

test('MAM’s events come off the bus: one subscription over every asset event', async () => {
  const { app, service, call } = await harness();
  const broker = new InMemoryBroker();
  const handled: string[] = [];
  const errors: unknown[] = [];
  startConsumer({
    broker,
    pattern: MEDIA_EVENTS_PATTERN,
    handle: (msg) => service.clips.apply(msg),
    onHandled: (subject, outcome) => handled.push(`${outcome} ${subject}`),
    onError: (err) => errors.push(err),
    maxAttempts: 1,
  });
  const assetId = ulid();
  const story = await call('POST', URL_STORIES, { slug: 'STRIKE' });
  const url = `/api/v1/scripts/${story.body.id}`;
  const mediaRef = { assetId, inSec: 0, outSec: 4 };
  await call('POST', `${url}/paragraphs`, { kind: 'clip', mediaRef });
  assert.equal((await call('GET', url)).body.issues[0].kind, 'not-approved');
  const publish = (type: string, payload: object) => {
    const actor = { kind: 'service' as const, id: 'mam' };
    const envelope = buildEnvelope({ type, channelId: CH, payload, actor });
    return broker.publish({
      id: envelope.messageId,
      subject: subjectFor(CH, type),
      body: envelope,
    });
  };
  await publish('asset.ready', { assetId });
  await publish('asset.approved', { assetId, approver: 'user-9' });
  assert.deepEqual(handled, [
    'ignored atlas.ch12.asset.ready',
    'applied atlas.ch12.asset.approved',
  ]);
  assert.deepEqual((await call('GET', url)).body.issues, []);
  await publish('asset.approved', { assetId: 'x' });
  assert.deepEqual([errors.length, broker.deadLetters.length], [1, 1], 'given back to the broker');
  await app.close();
});

test('the wires over HTTP: a feed’s items, one of them, and a story from it', async () => {
  const { app, service, call } = await harness();
  const broker = new InMemoryBroker();
  startConsumer({
    broker,
    pattern: FEED_ITEMS_PATTERN,
    handle: (msg) => service.wires.take(msg),
  });
  const feedId = ulid();
  const arrives = async (headline: string): Promise<string> => {
    const mappedWireId = ulid();
    const type = 'feed.item.received';
    const envelope = buildEnvelope({
      type,
      channelId: CH,
      payload: {
        feedId,
        itemId: headline,
        targetType: 'wire',
        mappedWireId,
        fields: { headline, body: 'Text.', embargoUntil: '2027-01-15T12:00:00Z' },
        receivedAt: new Date().toISOString(),
      },
      actor: { kind: 'service', id: 'integration' },
    });
    const subject = subjectFor(CH, type);
    await broker.publish({ id: envelope.messageId, subject, body: envelope });
    return mappedWireId;
  };
  const strike = await arrives('Port strike');
  const storm = await arrives('Storm');
  const url = '/api/v1/wires';
  const found = async (query: string) => {
    const res = await call('GET', `${url}${query}`);
    assert.equal(res.status, 200, JSON.stringify(res.body));
    return (res.body.items as { id: string }[]).map((w) => w.id).sort();
  };
  assert.deepEqual(await found(''), [strike, storm].sort(), 'all');
  assert.deepEqual(await found('?q=%20port%20'), [strike], '?q=%20port%20');
  assert.deepEqual(await found('?q='), [strike, storm].sort(), '?q=');
  assert.deepEqual(await found(`?source=${ulid()}`), []);
  const first = await call('GET', `${url}?limit=1`);
  const next = await call(
    'GET',
    `${url}?limit=1&after=${encodeURIComponent(first.body.nextCursor)}`,
  );
  assert.deepEqual([first.body.items[0].id, next.body.items[0].id].sort(), [strike, storm].sort());

  const rundown = await call('POST', URL_RUNDOWNS, bulletin);
  const promote = (id: string, body?: unknown) => call('POST', `${url}/${id}/promote`, body);
  const made = await promote(strike, { slug: 'STRIKE', rundownId: rundown.body.id });
  assert.equal(made.status, 201, JSON.stringify(made.body));
  assert.deepEqual(
    [made.body.slug, made.body.title, made.body.wireId, made.body.embargoUntil],
    ['STRIKE', 'Port strike', strike, '2027-01-15T12:00:00.000Z'],
  );
  const twice = await promote(strike, {});
  assert.deepEqual([twice.status, twice.body.details.storyId], [409, made.body.id]);
  assert.equal((await promote(storm)).status, 201, 'with nothing to say, no body is needed');
  assert.deepEqual(await found('?unused=true'), [], '?unused=true');
  assert.deepEqual(await found('?unused=false'), [strike, storm].sort(), '?unused=false');
  assert.equal((await call('GET', `${url}/${strike}`)).body.usedInStoryId, made.body.id);
  assert.equal((await call('GET', `${url}/${ulid()}`)).status, 404);

  for (const query of ['?unused=yes', '?source=x', '?after=x', '?limit=0']) {
    assert.equal((await call('GET', `${url}${query}`)).status, 422, query);
  }
  for (const body of [{ title: 'x' }, { slug: '' }, { rundownId: 'x' }]) {
    assert.equal((await promote(ulid(), body)).status, 422, JSON.stringify(body));
  }
  const set = { slug: 'RELEASE', embargoUntil: '2027-01-15T12:00:00+02:00' };
  const byHand = await call('POST', URL_STORIES, set);
  assert.equal(byHand.body.embargoUntil, '2027-01-15T10:00:00.000Z', 'set by hand as well');
  const change = (embargoUntil: string | null) =>
    call('PATCH', `${URL_STORIES}/${byHand.body.id}`, { version: 1, embargoUntil });
  assert.equal((await change('noon')).status, 422);
  const lifted = await change(null);
  assert.deepEqual([lifted.status, 'embargoUntil' in lifted.body], [200, false]);
  await app.close();
});

test('a hand-off over HTTP: 202 with what became of it, or a 409 with everything in the way', async () => {
  const { app, call } = await harness({ permissions: ['news:*'] });
  const slotStart = new Date(Date.now() + 3_600_000).toISOString();
  const rundown = await call('POST', URL_RUNDOWNS, {
    ...bulletin,
    date: slotStart.slice(0, 10),
    slotStart,
  });
  const url = `${URL_RUNDOWNS}/${rundown.body.id}`;
  const story = await call('POST', URL_STORIES, { slug: 'PORT', rundownId: rundown.body.id });
  const refused = await call('POST', `${url}/handoff`, { version: 2 });
  assert.deepEqual([refused.status, refused.body.code], [409, 'CONFLICT']);
  assert.match(refused.body.message, /^News at six cannot be handed over: PORT is assigned/);
  assert.deepEqual(refused.body.details, {
    problems: [{ kind: 'not-ready', storyId: story.body.id, status: 'assigned' }],
  });
  for (const body of [undefined, {}, { version: 'x' }, { version: 2, force: true }]) {
    assert.equal((await call('POST', `${url}/handoff`, body)).status, 422, JSON.stringify(body));
  }

  for (const [version, to] of [
    [1, 'writing'],
    [2, 'review'],
    [3, 'ready'],
  ] as const) {
    const moved = await call('POST', `${URL_STORIES}/${story.body.id}/status`, {
      version,
      to,
      ...(to === 'ready' ? { scriptVersion: 0 } : {}),
    });
    assert.equal(moved.status, 200, JSON.stringify(moved.body));
  }
  const handed = await call('POST', `${url}/handoff`, { version: 2 });
  assert.equal(handed.status, 202, JSON.stringify(handed.body));
  const { at, ...handoff } = handed.body.handoff;
  assert.ok(at);
  assert.deepEqual(
    [handed.body.state, handed.body.version, handoff],
    ['ready', 3, { state: 'sent', rundownVersion: 3, by: 'user-1', changed: false }],
  );
  assert.deepEqual((await call('GET', url)).body.handoff, handed.body.handoff);
  await app.close();
});

test('a bulletin holds clips up to its very end, and up to a number', () => {
  const lineup = (clips: number) =>
    [
      {
        story: { id: 's', slug: 'S', status: 'ready' },
        script: {
          paragraphs: Array.from({ length: clips }, (_, i) => ({
            id: `p${i}`,
            kind: 'clip',
            text: '',
            mediaRef: { assetId: 'a', inSec: 0, outSec: 0.1 },
          })),
        },
        issues: [],
      },
    ] as never as Lined[];
  const rundown = (plannedSec: number) =>
    ({ slotStart: '2027-01-15T18:00:00.000Z', plannedSec }) as Rundown;
  const problems = (clips: number, plannedSec: number) => {
    const stories = lineup(clips);
    return problemsOf(rundown(plannedSec), stories, clipsIn(stories, 180));
  };
  // Tenths of a second add up to what they are, and not to a little more.
  for (let n = 1; n <= 300; n++) assert.deepEqual(problems(n, n / 10), [], `${n}`);
  assert.deepEqual(problems(301, 30), [{ kind: 'past-slot', storyId: 's', paragraphId: 'p300' }]);
  assert.deepEqual(problems(MAX_CLIPS, 1800), []);
  assert.deepEqual(problems(MAX_CLIPS + 1, 1800), [{ kind: 'too-many-clips', most: MAX_CLIPS }]);
});

test('rundown templates over HTTP, and a rundown from one', async () => {
  const { app, call } = await harness({ permissions: ['news:read', 'news:write', 'config:admin'] });
  const url = '/api/v1/rundown-templates';
  const six = {
    name: ' News at six ',
    slotTime: '18:00',
    timezone: 'Europe/London',
    plannedSec: 1800,
    stories: [{ slug: 'HEADLINES', estDurationSec: 45 }],
  };
  const made = await call('POST', url, six);
  assert.equal(made.status, 201, JSON.stringify(made.body));
  const { id, channelId, version, createdBy, createdAt, updatedAt, ...rest } = made.body;
  assert.deepEqual([channelId, version, createdBy, createdAt], [CH, 1, 'user-1', updatedAt]);
  assert.deepEqual(rest, { ...six, name: 'News at six', nextDay: false });
  assert.deepEqual((await call('GET', url)).body, [made.body]);
  assert.deepEqual((await call('GET', `${url}/${id}`)).body, made.body);

  const rundown = await call('POST', URL_RUNDOWNS, { templateId: id, date: '2027-07-15' });
  assert.equal(rundown.status, 201, JSON.stringify(rundown.body));
  assert.deepEqual(
    [rundown.body.title, rundown.body.slotStart, rundown.body.orderedStoryIds.length],
    ['News at six', '2027-07-15T17:00:00.000Z', 1],
  );
  const none = await call('POST', URL_RUNDOWNS, { templateId: ulid(), date: '2027-07-15' });
  assert.equal(none.status, 404);
  for (const body of [
    { templateId: id },
    { templateId: 'x', date: '2027-07-15' },
    { date: '2027-07-15' },
  ]) {
    assert.equal((await call('POST', URL_RUNDOWNS, body)).status, 422, JSON.stringify(body));
  }

  const refused: [object, RegExp][] = [
    [{ name: '' }, /name must not be empty/],
    [{ slotTime: '24:00' }, /slotTime must be a time/],
    [{ slotTime: undefined }, /slotTime must be a time/],
    [{ timezone: 'Europe/Nowhere' }, /timezone must be an IANA zone/],
    [{ timezone: undefined }, /timezone must be an IANA zone/],
    [{ plannedSec: 0 }, /plannedSec must be/],
    [{ nextDay: 'yes' }, /nextDay must be true or false/],
    [{ nextDay: true }, /nextDay is for a slot after midnight/],
    [{ nextDay: true, slotTime: '12:00' }, /nextDay is for a slot after midnight/],
    [{ stories: undefined }, /stories must be a list/],
    [{ stories: [{}] }, /stories\[0\]: slug is required/],
    [
      { stories: [{ slug: 'A' }, { slug: 'B', estDurationSec: -1 }] },
      /stories\[1\]: estDurationSec/,
    ],
    [{ stories: [{ slug: 'A', status: 'ready' }] }, /unknown field: status/],
    [{ stories: Array.from({ length: 51 }, () => ({ slug: 'A' })) }, /at most 50 stories/],
    [{ id }, /unknown field: id/],
  ];
  for (const [over, message] of refused) {
    const res = await call('POST', url, { ...six, name: 'Other', ...over });
    assert.equal(res.status, 422, JSON.stringify(over));
    assert.match(res.body.message, message);
  }
  const replaced = await call('PUT', `${url}/${id}`, { ...six, nextDay: true, slotTime: '11:59', version: 1 }); // prettier-ignore
  assert.deepEqual([replaced.status, replaced.body.version, replaced.body.nextDay], [200, 2, true]);
  assert.equal((await call('PUT', `${url}/${id}`, six)).status, 422, 'over which version?');
  assert.equal((await call('PUT', `${url}/${id}`, { ...six, version: 1 })).status, 409);
  assert.equal((await call('DELETE', `${url}/${id}`)).status, 422);
  assert.equal((await call('DELETE', `${url}/${id}?version=2`)).status, 204);
  assert.equal((await call('GET', `${url}/${id}`)).status, 404);
  await app.close();
});

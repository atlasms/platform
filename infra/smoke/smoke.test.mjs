// EP-13.4 — the smoke suite, run against a DEPLOYED environment.
//
//   kubectl apply -k infra/k8s/overlays/dev
//   npm run smoke                                  # defaults to the kind NodePort
//   ATLAS_BASE_URL=https://atlas.example npm run smoke
//
// Deliberately outside the workspace and outside `nx`, so no CI job can pick it up by accident:
// every other test in this repository runs with no infrastructure at all, and that property is
// worth protecting. This one asserts the opposite — that a real deployment answers.
//
// Plain .mjs, no TypeScript and no @atlas/* imports: a smoke test that shares code with the thing
// it is testing can pass because both sides are wrong in the same way. It talks HTTP and nothing
// else, exactly like a real client.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { y4m } from './media.mjs';

const BASE = process.env.ATLAS_BASE_URL ?? 'http://localhost:30080';
const TIMEOUT = Number(process.env.ATLAS_SMOKE_TIMEOUT_MS ?? 10_000);
/** How long the FIRST request waits for the origin to start serving at all. See below. */
const REACHABLE_BUDGET = Number(process.env.ATLAS_SMOKE_REACHABLE_BUDGET_MS ?? 30_000);

// A SECOND origin, because the socket does not go through the gateway: the gateway proxies with
// `fetch`, which cannot perform a protocol upgrade, so `/ws` is routed straight to the service.
// Production puts both behind one ingress and the browser sees one origin; kind has no ingress
// controller, hence the second NodePort.
const WS_BASE = process.env.ATLAS_WS_URL ?? 'ws://localhost:30081';

/** Poll until `condition` holds or the deadline passes. Returns whether it held. */
async function waitFor(condition, timeoutMs = TIMEOUT) {
  const deadline = Date.now() + timeoutMs;
  while (!condition()) {
    if (Date.now() > deadline) return false;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  return true;
}

/** How many times one request waits out the gateway's rate limit before the 429 is the answer. */
const RATE_LIMIT_RETRIES = 4;

/**
 * One request. A 429 is the gateway's rate limit, refused BEFORE anything was proxied — so retrying
 * it, even a POST, repeats nothing. The suite is ~80 tests as ONE principal, and on a fast runner it
 * outran the gateway's 300-a-minute principal quota: "asset create: 429 rate limit exceeded
 * (principal)" failed #688's and #689's smoke while main's passed on the same code. A client is
 * TOLD how long to wait (`Retry-After`, seconds, at least 1); the suite now waits it, as a
 * well-behaved client does, rather than loosening the quota production runs with. No test asserts a
 * 429, so honouring it hides nothing; after RATE_LIMIT_RETRIES waits, the 429 is returned as is.
 */
async function get(path, init = {}) {
  for (let attempt = 0; ; attempt++) {
    const response = await fetch(new URL(path, BASE), {
      ...init,
      signal: AbortSignal.timeout(TIMEOUT),
    });
    const text = await response.text();
    if (response.status === 429 && attempt < RATE_LIMIT_RETRIES) {
      const seconds = Number(response.headers.get('retry-after'));
      const waitMs = (Number.isFinite(seconds) && seconds > 0 ? Math.min(seconds, 65) : 1) * 1000;
      await new Promise((resolve) => setTimeout(resolve, waitMs));
      continue;
    }
    return { status: response.status, headers: response.headers, text };
  }
}

/**
 * `get`, retried while the origin refuses the CONNECTION — the first request of the run only.
 *
 * Deliberately narrow: an HTTP response of any status ends the wait, because a service that
 * answers 503 is a service that is answering and that is the suite's business to judge. Only a
 * transport failure (connection refused, reset, DNS) is retried, and only until the budget runs
 * out, at which point the original error is thrown rather than swallowed into a timeout with no
 * cause. Here rather than in the workflow because `npm run smoke` straight after `npm run k8s:up`
 * has exactly the same race on a laptop.
 */
async function getWhenServing(path, init = {}, budgetMs = REACHABLE_BUDGET) {
  const deadline = Date.now() + budgetMs;
  for (;;) {
    try {
      return await get(path, init);
    } catch (err) {
      if (Date.now() > deadline) throw err;
      await new Promise((resolve) => setTimeout(resolve, 250));
    }
  }
}

const json = (result) => {
  try {
    return JSON.parse(result.text);
  } catch {
    assert.fail(`expected JSON, got: ${result.text.slice(0, 200)}`);
  }
};

/**
 * Log in as the dev seed account and return a bearer token, or `undefined` where no such account
 * exists — a real environment has none by design, so those tests skip rather than fail.
 */
async function seedToken() {
  const login = await get('/auth/login', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      username: process.env.ATLAS_SMOKE_USER ?? 'dev',
      password: process.env.ATLAS_SMOKE_PASSWORD ?? 'dev-password',
    }),
  });
  if (login.status === 401) return undefined;
  assert.equal(login.status, 200, `login failed: ${login.text}`);
  return json(login).accessToken;
}

/**
 * A program table on a day of its own. One schedule per channel per day, and locally the cluster
 * outlives a run — after enough runs a random day is already taken, and the create is a 409 that
 * says nothing about the code. So a taken day is skipped, a few times, and anything else is
 * returned for the caller to judge.
 */
async function scheduleOnFreeDay(headers, body, fromDays, spanDays) {
  let created;
  let day;
  for (let attempt = 0; attempt < 8; attempt++) {
    day = new Date(Date.now() + (fromDays + Math.floor(Math.random() * spanDays)) * 86_400_000)
      .toISOString()
      .slice(0, 10);
    created = await get('/api/v1/schedules', {
      method: 'POST',
      headers,
      body: JSON.stringify({ broadcastDate: day, ...body }),
    });
    if (created.status !== 409) break;
  }
  return { day, created };
}

/**
 * The category smoke files its assets under. Since #260 a `categoryId` must name a real, addable
 * category of the channel — the made-up `'cat-1'` every test used to send is a 422 now. Found by
 * its path, or created once, through the gateway like everything else here.
 */
let smokeCategory;
async function categoryFor(token, key = 'smoke') {
  smokeCategory ??= (async () => {
    const headers = { authorization: `Bearer ${token}`, 'content-type': 'application/json' };
    const list = await get('/api/v1/categories', { headers });
    assert.equal(list.status, 200, `categories: ${list.text}`);
    const found = json(list).find((c) => c.path === `/${key}/`);
    if (found) return found.id;
    const made = await get('/api/v1/categories', {
      method: 'POST',
      headers,
      body: JSON.stringify({ key, labels: { en: 'Smoke' } }),
    });
    assert.equal(made.status, 201, `category create: ${made.text}`);
    return json(made).id;
  })();
  return smokeCategory;
}

test(`smoke: ${BASE} is reachable and live`, async () => {
  // WAIT FOR THE ORIGIN ITSELF, not just for what it answers.
  //
  // The third test below absorbs the gap between "pod Ready" and "kube-proxy has programmed the
  // endpoint" for each upstream BEHIND the gateway. The same gap exists one hop earlier, between
  // the runner and the gateway's own Service, and nothing was absorbing it: `rollout status`
  // returns when the pod is Ready, and the NodePort starts serving a moment later.
  //
  // Measured on CI: the gateway rolled out at 18:29:54.756, this suite's first request left at
  // 18:29:55.168, and the six tests that run before the upstream gate all died on `fetch failed`
  // / ECONNRESET — 412ms of not-yet-serving, on a commit that changed nothing deployable. A
  // transport error is not an answer, so it is not a verdict either.
  const res = await getWhenServing('/healthz');
  assert.equal(res.status, 200, `gateway not live: ${res.text}`);
  assert.equal(json(res).status, 'ok');
});

test('smoke: the gateway is READY, meaning its dependencies answer', async () => {
  // Liveness only proves the process is up. Readiness is the one that proves the deployment is
  // wired together — for the gateway that means it can reach IAM, without which no token can be
  // verified and the whole surface is useless.
  const res = await get('/readyz');
  assert.equal(res.status, 200, `gateway not ready: ${res.text}`);

  const body = json(res);
  assert.equal(body.status, 'ready');
  const iam = body.checks?.find((c) => c.name === 'iam');
  assert.ok(iam, `no IAM check in readiness report: ${res.text}`);
  assert.equal(iam.ok, true, 'the gateway cannot reach IAM');
});

test('smoke: every PROXIED upstream answers through the gateway before anything depends on it', async () => {
  // "Deployment Available" and "reachable through the Service" are two different moments. The
  // workflow's `kubectl rollout status` returns at the first: the pod is Ready. The gateway's
  // `fetch` needs the second: the endpoints controller has added the pod and kube-proxy has
  // programmed it — a few hundred milliseconds to a couple of seconds later. In between, a request
  // to that Service is refused, and the gateway reports it as `502 upstream "mam" unreachable`.
  //
  // That window is exactly where this suite's first three MAM-bound requests landed on `main`
  // (MAM listening at :10.995, the suite's first request at :11.978), on a commit that changed
  // nothing deployable — three 502s, then every later MAM test green. Pods: 0 restarts.
  //
  // The gateway's own readiness (above) is IAM only, on purpose: MAM being down must not make the
  // gateway refuse traffic it can still serve. So the gate for "MAM is reachable through the
  // gateway" has to be here, and it has to be here rather than only in the workflow because
  // `npm run smoke` after `k8s:up` has the same race on a laptop.
  const token = await seedToken();
  if (!token) return;

  // One probe per proxied upstream. IAM is proven by /readyz and by the login above; the socket
  // service is its own origin and is proven by the EP-13.2 test. Adding a routed service means
  // adding its cheapest authenticated GET here.
  const upstreams = [
    ['mam', '/api/v1/assets?limit=1'],
    ['logging', '/api/v1/history/asset/01H000000000000000000000'],
    ['scheduling', '/api/v1/schedules?limit=1'],
    ['rim', '/api/v1/uploads/01H00000000000000000000000'],
    ['mts', '/api/v1/jobs?limit=1'],
    // HSM (EP-14): the location of an asset nobody has — an empty list, through the suffix route.
    ['hsm', '/api/v1/assets/01H00000000000000000000000/location'],
    // BMS (EP-22.2): the channel's workflow definitions.
    ['bms', '/api/v1/workflows?limit=1'],
    // Notifications (EP-25.1): the caller's own inbox.
    ['notifications', '/api/v1/inbox'],
    // Integration (EP-32.1): the channel's inbound feeds.
    ['integration', '/api/v1/feeds/in'],
    // Newsroom (EP-38.1): the channel's rundowns.
    ['newsroom', '/api/v1/rundowns?limit=1'],
  ];
  const budgetMs = Number(process.env.ATLAS_SMOKE_UPSTREAM_BUDGET_MS ?? 30_000);

  for (const [name, path] of upstreams) {
    const deadline = Date.now() + budgetMs;
    let last;
    for (;;) {
      last = await get(path, { headers: { authorization: `Bearer ${token}` } });
      // The gateway's OWN 404 — no route — is not the upstream answering, and no amount of waiting
      // changes it. Fail now and say what to do: EP-19.1 spent a run discovering that
      // apps/api-gateway/src/routing.ts is a fixture and main.ts is the table.
      if (last.status === 404 && /no route/.test(last.text)) {
        assert.fail(
          `the gateway has no route for ${path} — the production table is apps/api-gateway/src/main.ts, not routing.ts: ${last.text}`,
        );
      }
      if (last.status !== 502) break;
      if (Date.now() > deadline) break;
      await new Promise((resolve) => setTimeout(resolve, 250));
    }
    assert.notEqual(
      last.status,
      502,
      `upstream "${name}" never became reachable through the gateway within ${budgetMs}ms: ${last.text}`,
    );
  }
});

test('smoke: a request through the gateway reaches IAM in another pod', async () => {
  // Deliberately wrong credentials: this asserts the PATH works, not that a password does. A 401
  // from IAM's own error taxonomy proves the request crossed the service boundary — a routing or
  // DNS failure would surface as 404 or 502 instead.
  const res = await get('/auth/login', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ username: 'smoke-test', password: 'deliberately-wrong' }),
  });

  assert.equal(res.status, 401, `expected IAM to answer with 401, got ${res.status}: ${res.text}`);
  const body = json(res);
  assert.equal(body.code, 'UNAUTHORIZED');
  assert.ok(body.correlationId, 'IAM must return a correlation id');
});

test('smoke: a real token is minted and then VERIFIED against IAM’s remote JWKS', async () => {
  // The most valuable assertion in this file. It is the only one that exercises the gateway
  // fetching IAM's JWKS and verifying a signature — a path that stayed silently broken through a
  // healthy-looking deployment, because health checks and public routes never touch it.
  //
  // Requires the dev seed account; skipped rather than failed elsewhere, since a real environment
  // has no such user by design.
  const login = await get('/auth/login', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      username: process.env.ATLAS_SMOKE_USER ?? 'dev',
      password: process.env.ATLAS_SMOKE_PASSWORD ?? 'dev-password',
    }),
  });

  if (login.status === 401) {
    console.log('    (no seed account in this environment — skipping the authenticated path)');
    return;
  }
  assert.equal(login.status, 200, `login failed: ${login.text}`);

  const token = json(login).accessToken;
  assert.ok(token, 'no accessToken in the login response');

  const authed = await get('/api/v1/users/me/effective-permissions', {
    headers: { authorization: `Bearer ${token}` },
  });
  assert.equal(authed.status, 200, `a valid token was refused: ${authed.text}`);
  assert.ok(json(authed).subjectId, 'the effective policy must name its subject');

  // The same route without a token, and with a syntactically broken one, must both be refused —
  // otherwise "it returned 200" proves nothing about verification.
  const anonymous = await get('/api/v1/users/me/effective-permissions');
  assert.equal(anonymous.status, 401, 'a protected route answered without a token');

  const garbage = await get('/api/v1/users/me/effective-permissions', {
    headers: { authorization: 'Bearer not.a.token' },
  });
  assert.equal(garbage.status, 401, 'a malformed token was accepted');
});

// =============================================================================
// MAM — a domain service behind the gateway
// =============================================================================

test('smoke: MAM is routed, and refuses an unauthenticated caller', async () => {
  // 401 and not 404 is the assertion: 404 would mean the gateway has no route for /api/v1/assets,
  // which is indistinguishable from a working deployment if you only check that it isn't 200.
  const res = await get('/api/v1/assets');
  assert.equal(res.status, 401, `expected 401 from a routed but protected path: ${res.text}`);
  assert.equal(json(res).code, 'UNAUTHORIZED');
});

test('smoke: the full write path — gateway → MAM → Postgres → outbox', async () => {
  // This is the assertion that a domain service actually WORKS in the cluster: the token is
  // verified at the gateway, identity is forwarded as internal headers, MAM fetches the caller's
  // compiled policy from IAM, authorizes against it, and commits to a real database. Every one of
  // those hops is a separate pod.
  const token = await seedToken();
  if (!token) {
    console.log('    (no seed account in this environment — skipping the MAM path)');
    return;
  }
  const auth = { authorization: `Bearer ${token}`, 'content-type': 'application/json' };

  const created = await get('/api/v1/assets', {
    method: 'POST',
    headers: auth,
    body: JSON.stringify({
      title: 'Smoke clip',
      mediaType: 'video',
      fileType: 'mxf',
      categoryId: await categoryFor(token),
    }),
  });
  assert.equal(created.status, 201, `create failed: ${created.text}`);

  const asset = json(created);
  assert.ok(asset.id, 'the created asset must have an id');
  assert.equal(asset.state, 'created');
  assert.ok(asset.channelId, 'the asset must be scoped to a channel');

  // Read it back in a SEPARATE request. Anything less would also pass against a service that
  // echoed the request body without persisting it.
  const fetched = await get(`/api/v1/assets/${asset.id}`, { headers: auth });
  assert.equal(fetched.status, 200, `read-back failed: ${fetched.text}`);
  assert.equal(json(fetched).title, 'Smoke clip');

  // EP-17.7: the second read may be MAM's cache; a read that says `no-cache` is the store's, and
  // the header has to survive the gateway hop for that to be true in a deployment.
  const again = await get(`/api/v1/assets/${asset.id}`, { headers: auth });
  assert.equal(again.status, 200);
  const fresh = await get(`/api/v1/assets/${asset.id}`, {
    headers: { ...auth, 'cache-control': 'no-cache' },
  });
  assert.equal(fresh.status, 200, `no-cache read failed: ${fresh.text}`);
  assert.deepEqual(json(fresh), json(again), 'cached and fresh reads agree on an unchanged asset');

  // The mandatory gate, enforced by the deployment and not just by a unit test: an asset with no
  // renditions cannot be marked ready, whatever its metadata says.
  await get(`/api/v1/assets/${asset.id}/process`, { method: 'POST', headers: auth });
  const ready = await get(`/api/v1/assets/${asset.id}/ready`, { method: 'POST', headers: auth });
  assert.equal(ready.status, 409, `expected the mandatory gate to refuse: ${ready.text}`);
  assert.match(json(ready).message, /rendition/i);
});

test('smoke: SECURITY — state cannot be set over the wire in a real deployment', async () => {
  // The type that omits `state` is erased at runtime; only the service's allowlist holds this
  // line, and it is worth asserting where the JSON actually crosses a network.
  const token = await seedToken();
  if (!token) return;
  const auth = { authorization: `Bearer ${token}`, 'content-type': 'application/json' };

  const created = await get('/api/v1/assets', {
    method: 'POST',
    headers: auth,
    body: JSON.stringify({ title: 'Tamper', mediaType: 'video', fileType: 'mxf' }),
  });
  assert.equal(created.status, 201, created.text);
  const { id, channelId } = json(created);

  const patched = await get(`/api/v1/assets/${id}`, {
    method: 'PATCH',
    headers: auth,
    body: JSON.stringify({ title: 'Renamed', state: 'approved', channelId: 'ch99', version: 999 }),
  });
  assert.equal(patched.status, 200, patched.text);

  const after = json(patched);
  assert.equal(after.title, 'Renamed');
  assert.equal(after.state, 'created', 'state was settable over the wire');
  assert.equal(after.channelId, channelId, 'channel was settable over the wire');
  assert.equal(after.version, 2, 'version must be the service’s, not the caller’s');
});

test('smoke: an unknown asset is a problem document, not a stack trace', async () => {
  const token = await seedToken();
  if (!token) return;

  const res = await get('/api/v1/assets/01H000000000000000000000', {
    headers: { authorization: `Bearer ${token}` },
  });
  assert.equal(res.status, 404);
  assert.equal(json(res).code, 'NOT_FOUND');
  assert.doesNotMatch(res.text, /\s+at\s+.*\(/, 'a stack trace must never reach a client');
});

test('smoke: a correlation id survives the gateway → MAM hop', async () => {
  // One id across two pods is what makes a distributed trace readable. The service that answers is
  // not the one the client called, so this only holds if the header is forwarded and adopted.
  const token = await seedToken();
  if (!token) return;

  // A ULID, because that is what the gateway adopts (EP-08.6) — a literal, since this file
  // deliberately imports nothing from the code it tests.
  const mine = '01SM0KEMAMTRACE00000000000';
  const res = await get('/api/v1/assets/01H000000000000000000000', {
    headers: { authorization: `Bearer ${token}`, 'x-correlation-id': mine },
  });
  assert.equal(json(res).correlationId, mine);
});

test('smoke: every response carries a correlation id', async () => {
  const res = await get('/healthz');
  const id = res.headers.get('x-correlation-id');
  assert.ok(id, 'no x-correlation-id header');

  // A well-formed id supplied by the caller must be adopted, not replaced — that is what lets a
  // trace span a client, the gateway and every service behind it.
  const mine = '01SM0KETRACE00000000000001';
  const supplied = await get('/healthz', { headers: { 'x-correlation-id': mine } });
  assert.equal(supplied.headers.get('x-correlation-id'), mine);

  // And a MALFORMED one must be replaced, not adopted (EP-08.6): this is the one internal header a
  // client can set, and it lands in every service's log line. Asserted here, against the deployed
  // gateway, because it is an edge property and the edge is what a smoke test is for.
  const forged = await get('/healthz', { headers: { 'x-correlation-id': 'smoke-trace-1' } });
  const issued = forged.headers.get('x-correlation-id');
  assert.ok(issued && issued !== 'smoke-trace-1', `a malformed id was adopted: ${issued}`);
  assert.match(issued, /^[0-9A-HJKMNP-TV-Z]{26}$/, 'the replacement is a ULID');
});

test('smoke: an unrouted path is a clean problem document, not a stack trace', async () => {
  const res = await get('/definitely-not-a-route');
  assert.equal(res.status, 404);

  const body = json(res);
  assert.equal(body.code, 'NOT_FOUND');
  assert.ok(body.correlationId, 'even a 404 must be traceable');
  assert.doesNotMatch(res.text, /\s+at\s+.*\(/, 'a stack trace must never reach a client');

  // RFC 9457 (EP-04.6), on the deployed gateway: the problem media type, and the RFC members
  // derived from the platform's keys so a client may switch on either.
  assert.match(res.headers.get('content-type') ?? '', /^application\/problem\+json/);
  assert.equal(body.type, 'https://atlas.example/problems/not_found');
  assert.equal(body.status, 404);
  assert.equal(body.detail, body.message);
  assert.equal(body.instance, `urn:atlas:correlation:${body.correlationId}`);
});

test('smoke: /metrics is scrapeable and reports golden signals', async () => {
  const res = await get('/metrics');
  assert.equal(res.status, 200);
  assert.match(res.headers.get('content-type') ?? '', /text\/plain/);
  assert.match(res.text, /# TYPE atlas_http_requests_total counter/);
  assert.match(res.text, /atlas_http_requests_total\{service="api-gateway"/);
});

test('smoke: metric labels carry no identifiers', async () => {
  // Cardinality is the thing that kills a metrics store, and a deployed environment is where a
  // route template regression would actually show up.
  await get('/api/v1/assets/01H2XKZQ4E5N6P7R8S9T0V1W2X');
  const res = await get('/metrics');

  assert.doesNotMatch(res.text, /01H2XKZQ/, 'a resource id leaked into a metric label');
});

test('smoke: EP-13.2 — a write becomes a live update on a real socket, and the socket answers a heartbeat', async () => {
  // THE walking-skeleton assertion, and the one no unit test can make: a POST through the gateway
  // commits in MAM's transaction, lands in its outbox, is relayed to JetStream, is consumed by the
  // WebSocket service's bridge in a different pod, is permission-filtered per connection, and
  // arrives as a frame on a socket this test is holding open. Six processes.
  //
  // The socket does NOT go through the gateway — `fetch` cannot perform a protocol upgrade, so
  // `/ws` is routed straight to the service (an ingress path rule in production, the NodePort in
  // kind). That is why this reads a second base URL.
  const token = await seedToken();
  if (!token) {
    console.log('    (no seed account in this environment — skipping the live-update path)');
    return;
  }

  // The channel from the token's own claims, which is what a client does — the subscription has to
  // exist BEFORE the write, so there is nothing to read it off an asset from yet.
  const claims = JSON.parse(Buffer.from(token.split('.')[1], 'base64url').toString('utf8'));
  assert.ok(claims.channelId, 'the access token must carry a channel');

  const socket = new WebSocket(`${WS_BASE}/ws?token=${encodeURIComponent(token)}`);
  const frames = [];
  socket.addEventListener('message', (event) => frames.push(JSON.parse(String(event.data))));

  try {
    await new Promise((resolve, reject) => {
      socket.addEventListener('open', resolve, { once: true });
      socket.addEventListener('error', () => reject(new Error(`no socket at ${WS_BASE}/ws`)), {
        once: true,
      });
      setTimeout(() => reject(new Error('socket did not open')), TIMEOUT).unref?.();
    });

    const pattern = `atlas.${claims.channelId}.asset.>`;
    socket.send(JSON.stringify({ type: 'subscribe', pattern }));
    await waitFor(() => frames.some((f) => f.type === 'subscribed' && f.subject === pattern));
    assert.ok(
      frames.some((f) => f.type === 'subscribed'),
      `subscribe was not confirmed: ${JSON.stringify(frames)}`,
    );

    const created = await get('/api/v1/assets', {
      method: 'POST',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify({
        title: 'Smoke live-update clip',
        mediaType: 'video',
        fileType: 'mxf',
        categoryId: await categoryFor(token),
      }),
    });
    assert.equal(created.status, 201, `create failed: ${created.text}`);
    const assetId = json(created).id;

    // Generous, and deliberately so: the relay polls on an interval (250 ms by default) and JetStream
    // delivery is asynchronous. A tight bound here would make this the flakiest test in the suite
    // for no extra assurance — it either arrives or the path is broken.
    const arrived = await waitFor(
      () =>
        frames.some(
          (f) => f.type === 'event' && f.subject.startsWith(`atlas.${claims.channelId}.asset.`),
        ),
      30_000,
    );
    assert.ok(
      arrived,
      `no event frame arrived within 30s for asset ${assetId}: ${JSON.stringify(frames)}`,
    );

    // EP-09.4: the client's heartbeat over the deployed server. A `ping` carries no pattern and
    // must be answered with `pong`, not "frame has no pattern" — this is what lets a page notice
    // a server that died with the TCP connection still open, and reconnect.
    socket.send(JSON.stringify({ type: 'ping' }));
    const ponged = await waitFor(() => frames.some((f) => f.type === 'pong'));
    assert.ok(ponged, `no pong for a ping: ${JSON.stringify(frames)}`);
  } finally {
    socket.close();
  }
});

test('smoke: EP-19.1 — a write is in the audit history, with its delta, through the whole spine', async () => {
  // The longest path in the platform, asserted on a live cluster: gateway → MAM → Postgres →
  // outbox → relay → JetStream → the sink → Postgres → gateway → this read. Every hop is async
  // past the outbox, so this polls; the budget is generous because it is the relay's tick plus
  // the sink's consumer, not because any of it should be slow.
  const token = await seedToken();
  if (!token) return;

  const created = await get('/api/v1/assets', {
    method: 'POST',
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    body: JSON.stringify({
      title: 'Audited clip',
      mediaType: 'video',
      fileType: 'mxf',
      categoryId: await categoryFor(token),
    }),
  });
  assert.equal(created.status, 201, `create failed: ${created.text}`);
  const asset = json(created);

  const deadline = Date.now() + 20_000;
  let history;
  for (;;) {
    const res = await get(`/api/v1/history/asset/${asset.id}`, {
      headers: { authorization: `Bearer ${token}` },
    });
    assert.equal(res.status, 200, `history read failed: ${res.text}`);
    history = json(res);
    if (history.revisions.length >= 1 || Date.now() > deadline) break;
    await new Promise((resolve) => setTimeout(resolve, 500));
  }

  assert.equal(history.entityId, asset.id);
  assert.ok(history.revisions.length >= 1, 'the creation never reached the audit sink');
  const first = history.revisions[0];
  assert.equal(first.revision, 1);
  assert.equal(first.action, 'asset.created');
  assert.deepEqual(first.delta.title, { after: 'Audited clip' }, 'the delta carries the value');
  assert.ok(first.messageId, 'and links back to the envelope in the log');

  // EP-41.2: the same revision as a difference, from before the asset was made.
  const res = await get(`/api/v1/history/asset/${asset.id}/diff?from=0&to=1`, {
    headers: { authorization: `Bearer ${token}` },
  });
  assert.equal(res.status, 200, `diff failed: ${res.text}`);
  const title = json(res).fields.find((f) => f.field === 'title');
  assert.deepEqual(title, { field: 'title', change: 'added', after: 'Audited clip' });
});

test('smoke: EP-41.1 — the reports count what the log holds, through the gateway', async () => {
  // EP-19.1's write, just above, is a change by a user. What only a cluster shows is the route, the
  // grant and the SQL against the Postgres that is deployed.
  const token = await seedToken();
  if (!token) return;
  const headers = { authorization: `Bearer ${token}` };
  const deadline = Date.now() + 20_000;
  let activity;
  for (;;) {
    const res = await get('/api/v1/reports/user-activity?timeZone=Europe/London', { headers });
    assert.equal(res.status, 200, `report failed: ${res.text}`);
    activity = json(res);
    if (activity.totals.changes > 0 || Date.now() > deadline) break;
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
  assert.ok(activity.totals.changes > 0, 'no change by a user was ever counted');
  assert.equal(
    activity.buckets.reduce((n, b) => n + b.values.changes, 0),
    activity.totals.changes,
    'the buckets add up to the total',
  );
  for (const path of [
    '/api/v1/reports/ingest-volume',
    '/api/v1/reports/transcode-throughput',
    '/api/v1/reports/restore-times',
    '/api/v1/metrics?bucket=day',
  ]) {
    const res = await get(path, { headers });
    assert.equal(res.status, 200, `${path} failed: ${res.text}`);
    assert.ok(json(res).buckets.length >= 30, `${path}: a bucket for every day`);
  }
});

test('smoke: EP-27.3 — a shot list through the gateway: replaced whole, read in order, in the asset’s history', async () => {
  const token = await seedToken();
  if (!token) return;
  const headers = { authorization: `Bearer ${token}`, 'content-type': 'application/json' };
  const created = await get('/api/v1/assets', {
    method: 'POST',
    headers,
    body: JSON.stringify({
      title: 'Shot-listed clip',
      mediaType: 'video',
      fileType: 'mxf',
      durationSec: 120,
      categoryId: await categoryFor(token),
    }),
  });
  assert.equal(created.status, 201, created.text);
  const asset = json(created);
  const url = `/api/v1/assets/${asset.id}/shotlist`;

  const put = await get(url, {
    method: 'PUT',
    headers,
    body: JSON.stringify({
      items: [
        { startMs: 90_000, endMs: 100_000, description: 'Interview' },
        { startMs: 0, endMs: 12_000, description: 'Opening' },
      ],
    }),
  });
  assert.equal(put.status, 200, put.text);
  const read = json(await get(url, { headers }));
  assert.deepEqual(
    read.items.map((i) => i.description),
    ['Opening', 'Interview'],
  );
  // Past the media's end is a 422 naming the item.
  const tooLong = await get(url, {
    method: 'PUT',
    headers,
    body: JSON.stringify({ items: [{ startMs: 0, endMs: 125_000, description: 'x' }] }),
  });
  assert.equal(tooLong.status, 422, tooLong.text);

  const deadline = Date.now() + 20_000;
  let revisions = [];
  for (;;) {
    const res = await get(`/api/v1/history/asset/${asset.id}`, { headers });
    assert.equal(res.status, 200, res.text);
    revisions = json(res).revisions;
    if (revisions.some((r) => r.delta.shotlist) || Date.now() > deadline) break;
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
  const revision = revisions.find((r) => r.delta.shotlist);
  assert.ok(revision, 'the shot-list change never reached the asset’s history');
  assert.equal(revision.delta.shotlist.after.length, 2);
});

test('smoke: EP-27.6 — a new version through the gateway: metadata copied, the chain read, both audited, its rights windows carried by Scheduling', async () => {
  const token = await seedToken();
  if (!token) return;
  const headers = { authorization: `Bearer ${token}`, 'content-type': 'application/json' };
  const make = async (body) => {
    const res = await get('/api/v1/assets', {
      method: 'POST',
      headers,
      body: JSON.stringify(body),
    });
    assert.equal(res.status, 201, res.text);
    return json(res);
  };
  const old = await make({
    title: 'Versioned bulletin',
    description: 'The first cut',
    mediaType: 'video',
    fileType: 'mxf',
    episodeNo: 7,
    categoryId: await categoryFor(token),
  });
  // The new media, as its own asset. Made here by a PERSON, so its title is theirs and the copy
  // keeps it (an upload's file-name title is `technical`, and is replaced — mam.md §13t); what it
  // never set — description, episode — comes from the old version.
  const next = await make({ title: 'Bulletin, recut', mediaType: 'video', fileType: 'mov' });

  // The old asset is licensed for an hour; Scheduling carries that to the new version.
  const from = new Date(Date.now() + 86_400_000).toISOString();
  const to = new Date(Date.now() + 90_000_000).toISOString();
  const licensed = await get('/api/v1/rights-windows', {
    method: 'POST',
    headers,
    body: JSON.stringify({ assetId: old.id, validFrom: from, validTo: to }),
  });
  assert.equal(licensed.status, 201, licensed.text);

  const made = await get(`/api/v1/assets/${old.id}/versions`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ assetId: next.id }),
  });
  assert.equal(made.status, 201, made.text);
  const version = json(made);
  assert.deepEqual(
    [version.id, version.title, version.description, version.episodeNo, version.fileType],
    [next.id, 'Bulletin, recut', 'The first cut', 7, 'mov'],
  );
  assert.equal(version.replacesId, old.id);
  const again = await get(`/api/v1/assets/${old.id}/versions`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ assetId: next.id }),
  });
  assert.equal(again.status, 409, 'an asset is replaced once; the next version is made from it');

  const chain = json(await get(`/api/v1/assets/${next.id}/versions`, { headers }));
  assert.deepEqual(
    chain.items.map((a) => a.id),
    [old.id, next.id],
  );
  assert.equal(chain.items[0].replacedById, next.id);

  const deadline = Date.now() + 20_000;
  let audited = false;
  let carried = [];
  for (;;) {
    const history = json(await get(`/api/v1/history/asset/${old.id}`, { headers }));
    audited = history.revisions.some((r) => r.action === 'asset.replaced');
    carried = json(await get(`/api/v1/rights-windows?assetId=${next.id}`, { headers }));
    if ((audited && carried.length > 0) || Date.now() > deadline) break;
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
  assert.ok(audited, 'the replacement never reached the old asset’s history');
  assert.equal(carried.length, 1, 'Scheduling never carried the rights window to the new version');
  assert.deepEqual(
    [carried[0].validFrom, carried[0].validTo],
    [json(licensed).validFrom, json(licensed).validTo],
  );
  for (const w of [json(licensed), carried[0]]) {
    const removed = await get(`/api/v1/rights-windows/${w.id}?version=${w.version}`, {
      method: 'DELETE',
      headers,
    });
    assert.equal(removed.status, 204, removed.text);
  }
});

test('smoke: EP-19.3 — the audit log browse finds a write by its correlation id', async () => {
  // The request view: everything one request caused, read back from the log. The create carries
  // its correlation id on the response; MAM wrote it into both envelopes — the domain event and
  // the audit record — and the browse filters on it. Permission-filtered: the seed user holds
  // asset:read, so both are visible.
  const token = await seedToken();
  if (!token) return;

  const created = await get('/api/v1/assets', {
    method: 'POST',
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    body: JSON.stringify({
      title: 'Browsed clip',
      mediaType: 'video',
      fileType: 'mxf',
      categoryId: await categoryFor(token),
    }),
  });
  assert.equal(created.status, 201, `create failed: ${created.text}`);
  const correlationId = created.headers.get('x-correlation-id');
  assert.ok(correlationId, 'the create carries its correlation id');

  // In the cluster this browse is answered by the OpenSearch index (EP-07.4): the sink appends to
  // Postgres, the projector copies the row into the index on its next tick, and only then does
  // the page show it. So this proves the projector end to end, not just the sink. A 503 is the
  // index saying "not yet" — retryable by definition — and is polled through like an empty page;
  // any other failure is a failure.
  const deadline = Date.now() + 20_000;
  let page;
  for (;;) {
    const res = await get(`/api/v1/logs?correlationId=${encodeURIComponent(correlationId)}`, {
      headers: { authorization: `Bearer ${token}` },
    });
    if (res.status !== 503) assert.equal(res.status, 200, `browse failed: ${res.text}`);
    page = res.status === 200 ? json(res) : { items: [] };
    if (page.items.length >= 2 || Date.now() > deadline) break;
    await new Promise((resolve) => setTimeout(resolve, 500));
  }

  const types = page.items.map((e) => e.type).sort();
  assert.deepEqual(types, ['asset.created', 'audit.recorded'], 'both envelopes the request caused');
  assert.ok(page.items.every((e) => e.correlationId === correlationId));
  assert.ok(
    page.items.every((e) => typeof e.hash === 'string' && e.hash.length === 64),
    'each is a link in the chain',
  );
});

test('smoke: EP-10.6 — a grant reaches the spine: permissions.changed and group.membership.changed are in the log', async () => {
  // IAM emits at last. An admin creates a group, puts the seeded user in it, and the events the
  // grant produced — in the SAME transaction as the membership row — travel outbox → broker → sink
  // and turn up in the audit log under the request's correlation id. This is the half of live
  // revocation that was missing: the consumers were built long before the producer.
  const token = await seedToken();
  if (!token) return;
  const headers = { authorization: `Bearer ${token}`, 'content-type': 'application/json' };

  const me = await get('/api/v1/users/me/effective-permissions', { headers });
  assert.equal(me.status, 200, `policy failed: ${me.text}`);
  const before = json(me).permVersion;

  // A role of this run's own, in the seeded channel. The starter roles are platform-wide, and
  // the seed account administers ONE channel by design (apps/iam/src/main.ts says why) — so a
  // channel role is what this caller may both carry and inspect.
  const roleId = `smoke-${Date.now().toString(36)}`;
  const role = await get('/api/v1/roles', {
    method: 'POST',
    headers,
    body: JSON.stringify({ id: roleId, name: 'Smoke', rules: [] }),
  });
  assert.equal(role.status, 201, `role create failed: ${role.text}`);

  const group = await get('/api/v1/groups', {
    method: 'POST',
    headers,
    body: JSON.stringify({
      name: `smoke ${Date.now().toString(36)}`,
      roleIds: ['viewer', roleId],
    }),
  });
  assert.equal(group.status, 201, `group create failed: ${group.text}`);
  const groupId = json(group).id;

  const joined = await get(`/api/v1/groups/${groupId}/members`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ userId: json(me).subjectId }),
  });
  assert.equal(joined.status, 204, `add member failed: ${joined.text}`);
  const correlationId = joined.headers.get('x-correlation-id');
  assert.ok(correlationId);

  const after = await get('/api/v1/users/me/effective-permissions', { headers });
  assert.equal(json(after).permVersion, before + 1, 'the membership bumped permVersion');

  const deadline = Date.now() + 20_000;
  let page;
  for (;;) {
    const res = await get(`/api/v1/logs?correlationId=${encodeURIComponent(correlationId)}`, {
      headers,
    });
    if (res.status !== 503) assert.equal(res.status, 200, `browse failed: ${res.text}`);
    page = res.status === 200 ? json(res) : { items: [] };
    if (page.items.length >= 3 || Date.now() > deadline) break;
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
  const types = page.items.map((e) => e.type).sort();
  assert.deepEqual(
    types,
    ['audit.recorded', 'group.membership.changed', 'permissions.changed'],
    'the three envelopes one grant produces',
  );
  const changed = page.items.find((e) => e.type === 'permissions.changed');
  assert.equal(changed.payload.permVersion, before + 1);

  // The same grant, read back from the other end: who holds the role now includes this group and,
  // through it, the seeded user. A join across assignments, groups and memberships, answered by
  // the deployment rather than by a unit test's double.
  const holders = await get(`/api/v1/roles/${roleId}/holders`, { headers });
  assert.equal(holders.status, 200, `holders failed: ${holders.text}`);
  const held = json(holders);
  assert.ok(
    held.groups.some((g) => g.id === groupId),
    'the group that carries the role is listed',
  );
  const reached = held.users.find((u) => u.id === json(me).subjectId);
  assert.ok(reached, 'the member the role now reaches is listed');
  assert.ok(
    (reached.viaGroupIds ?? []).includes(groupId),
    'and the row says which group it comes through',
  );

  // A PLATFORM-WIDE role's holders span every channel, so a channel administrator is refused
  // them — 404, the same answer as for a role that does not exist, because "which roles exist
  // elsewhere" is itself a leak. This caller carries `viewer` through the group it just made and
  // still may not see who else does. The seed grant is channel-scoped precisely so that this
  // boundary is testable in a real deployment rather than only against a double.
  const platformWide = await get('/api/v1/roles/viewer/holders', { headers });
  assert.equal(platformWide.status, 404, `expected the tenant boundary: ${platformWide.text}`);

  // Leave the seed user as it was found: the next run bumps from wherever it is, but a group per
  // run would accumulate.
  const left = await get(`/api/v1/groups/${groupId}`, { method: 'DELETE', headers });
  assert.equal(left.status, 204, `group delete failed: ${left.text}`);

  const afterLeaving = await get(`/api/v1/roles/${roleId}/holders`, { headers });
  assert.equal(afterLeaving.status, 200);
  assert.deepEqual(
    json(afterLeaving),
    { users: [], groups: [] },
    'the deleted group takes its holders with it',
  );

  // Which is also the precondition for deleting the role: nothing holds it now, so this is a 204
  // rather than the 409 it would have been a moment ago.
  const removed = await get(`/api/v1/roles/${roleId}`, { method: 'DELETE', headers });
  assert.equal(removed.status, 204, `role delete failed: ${removed.text}`);
});

test('smoke: EP-15.1 — a chunked upload through the gateway: parts out of order, resumed, assembled, hashed, audited', async () => {
  // The upload path on a live cluster: the server sizes the parts, a real 8 MiB part crosses
  // the gateway's per-prefix cap, a part is sent again as a resume would, the assembled file's
  // checksum is the checksum of the bytes this test sent, and the job it became is in the audit
  // history the sink projected. Four services and a volume.
  const token = await seedToken();
  if (!token) return;
  const headers = { authorization: `Bearer ${token}`, 'content-type': 'application/json' };

  const { createHash, randomBytes } = await import('node:crypto');
  const started = await get('/api/v1/uploads', {
    method: 'POST',
    headers,
    body: JSON.stringify({
      filename: 'smoke.bin',
      sizeBytes: 1,
      contentType: 'application/octet-stream',
    }),
  });
  assert.equal(started.status, 201, `start failed: ${started.text}`);
  const probe = json(started);
  assert.ok(
    probe.partSizeBytes >= 1024 * 1024,
    `the server's part size is real: ${probe.partSizeBytes}`,
  );
  await get(`/api/v1/uploads/${probe.uploadId}`, { method: 'DELETE', headers });

  // One full part plus a remainder: the second part is the big one, sent first.
  const partSize = probe.partSizeBytes;
  const size = partSize + 12_345;
  const whole = randomBytes(size);
  const sha256 = createHash('sha256').update(whole).digest('hex');
  const upload = json(
    await get('/api/v1/uploads', {
      method: 'POST',
      headers,
      body: JSON.stringify({ filename: 'smoke.bin', sizeBytes: size }),
    }),
  );
  assert.equal(upload.partCount, 2);

  const put = (n, bytes) =>
    get(`/api/v1/uploads/${upload.uploadId}/parts/${n}`, {
      method: 'PUT',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/octet-stream' },
      body: bytes,
    });
  const tail = await put(2, whole.subarray(partSize));
  assert.equal(tail.status, 204, `part 2 failed: ${tail.text}`);
  const status = await get(`/api/v1/uploads/${upload.uploadId}`, { headers });
  assert.deepEqual(json(status).received, [2], 'a resume sees what the server holds');
  const head = await put(1, whole.subarray(0, partSize));
  assert.equal(head.status, 204, `part 1 (the full-size one) failed: ${head.text}`);
  assert.equal(
    (await put(1, whole.subarray(0, partSize))).status,
    204,
    'sent again, as a resume would',
  );

  const done = await get(`/api/v1/uploads/${upload.uploadId}/complete`, {
    method: 'POST',
    headers,
  });
  assert.equal(done.status, 202, `complete failed: ${done.text}`);
  const job = json(done);
  assert.equal(job.state, 'detected');
  assert.equal(job.sizeBytes, size);
  assert.equal(job.checksum, sha256, 'the checksum is of the bytes this test sent');
  assert.equal(job.receivedPath, undefined, 'a disk path does not cross the wire');

  // The job's creation is in the audit history, projected from audit.recorded through the spine.
  const deadline = Date.now() + 20_000;
  let history;
  for (;;) {
    const res = await get(`/api/v1/history/ingest/${job.id}`, { headers });
    assert.equal(res.status, 200, `history read failed: ${res.text}`);
    history = json(res);
    if (history.revisions.length >= 1 || Date.now() > deadline) break;
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
  assert.ok(history.revisions.length >= 1, 'the ingest job reached the audit history');
  assert.equal(history.revisions[0].action, 'ingest.detected');
  assert.deepEqual(history.revisions[0].delta.checksum, { after: sha256 });
});

/**
 * A real media file with no tools: `seconds` of 8 kHz mono 16-bit silence in a WAV — 44 bytes of
 * header and the samples. ffprobe reads it (EP-15.4), so an upload of it gets past the probe and
 * into the acceptance rules, where the tests want it.
 */
function silentWav(seconds) {
  const sampleRate = 8000;
  const pcm = Buffer.alloc(sampleRate * 2 * seconds);
  const wav = Buffer.alloc(44 + pcm.length);
  wav.write('RIFF', 0);
  wav.writeUInt32LE(36 + pcm.length, 4);
  wav.write('WAVE', 8);
  wav.write('fmt ', 12);
  wav.writeUInt32LE(16, 16);
  wav.writeUInt16LE(1, 20); // PCM
  wav.writeUInt16LE(1, 22); // mono
  wav.writeUInt32LE(sampleRate, 24);
  wav.writeUInt32LE(sampleRate * 2, 28);
  wav.writeUInt16LE(2, 32);
  wav.writeUInt16LE(16, 34);
  wav.write('data', 36);
  wav.writeUInt32LE(pcm.length, 40);
  pcm.copy(wav, 44);
  return wav;
}

test('smoke: EP-15.3/15.6 — an acceptance rule holds an upload; the queue lists it; an operator releases it; every step audited', async () => {
  // The whole ingest loop on a live cluster: a rule set written through the gateway, an upload
  // that fails it, the verdict committed after the request by the validation that follows,
  // the review queue listing it with the rule's reason, the operator override, and the audit
  // history holding all three revisions. The rule set is removed at the end whatever happens,
  // so the next run — and the EP-15.1 test's upload — starts from no rules.
  const token = await seedToken();
  if (!token) return;
  const headers = { authorization: `Bearer ${token}`, 'content-type': 'application/json' };

  const created = await get('/api/v1/acceptance-rules', {
    method: 'POST',
    headers,
    body: JSON.stringify({
      name: 'smoke: no stubs',
      scope: { sourceKind: 'upload' },
      rules: [
        { kind: 'minSizeBytes', onFail: 'quarantine', bytes: 1024 * 1024, label: 'smoke minimum' },
      ],
    }),
  });
  assert.equal(created.status, 201, `rule set failed: ${created.text}`);
  const ruleSet = json(created);
  try {
    // Real media (the probe reads it, EP-15.4) that is far too small for the rule.
    const stub = silentWav(1);
    const upload = json(
      await get('/api/v1/uploads', {
        method: 'POST',
        headers,
        body: JSON.stringify({ filename: 'smoke-stub.wav', sizeBytes: stub.length }),
      }),
    );
    const put = await get(`/api/v1/uploads/${upload.uploadId}/parts/1`, {
      method: 'PUT',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/octet-stream' },
      body: stub,
    });
    assert.equal(put.status, 204, `part failed: ${put.text}`);
    const done = await get(`/api/v1/uploads/${upload.uploadId}/complete`, {
      method: 'POST',
      headers,
    });
    assert.equal(done.status, 202, `complete failed: ${done.text}`);
    const job = json(done);
    assert.equal(job.state, 'detected', 'the request answers before the rules run');

    // The verdict follows the request; poll the job until it has one.
    const deadline = Date.now() + 20_000;
    let held;
    for (;;) {
      const res = await get(`/api/v1/ingest/${job.id}`, { headers });
      assert.equal(res.status, 200, `job read failed: ${res.text}`);
      held = json(res);
      if ((held.state !== 'detected' && held.state !== 'validating') || Date.now() > deadline)
        break;
      await new Promise((resolve) => setTimeout(resolve, 500));
    }
    assert.equal(held.state, 'quarantined', `the rule held it: ${JSON.stringify(held)}`);
    assert.equal(held.ruleId, ruleSet.rules[0].id);
    assert.equal(held.ruleSetId, ruleSet.id);
    assert.match(held.reason, /under the minimum/);
    assert.match(held.reason, /smoke minimum/);
    assert.equal(held.receivedPath, undefined, 'a disk path does not cross the wire');

    // The review queue: newest first, filtered to what needs a person.
    const queue = json(await get('/api/v1/ingest/queue?state=quarantined&limit=50', { headers }));
    assert.ok(Array.isArray(queue.items), 'the queue is a page');
    assert.ok(
      queue.items.some((j) => j.id === job.id),
      'the held job is in the review queue',
    );

    // The operator override.
    const accepted = await get(`/api/v1/ingest/${job.id}/accept`, { method: 'POST', headers });
    assert.equal(accepted.status, 200, `accept failed: ${accepted.text}`);
    assert.equal(json(accepted).state, 'accepted');
    assert.equal(json(accepted).reason, undefined, 'the reason moves to the history');
    assert.equal(
      (await get(`/api/v1/ingest/${job.id}/accept`, { method: 'POST', headers })).status,
      409,
    );

    // Three revisions in the audit history: detected, held by the rule, released by the operator.
    const historyDeadline = Date.now() + 20_000;
    let history;
    for (;;) {
      const res = await get(`/api/v1/history/ingest/${job.id}`, { headers });
      assert.equal(res.status, 200, `history read failed: ${res.text}`);
      history = json(res);
      if (history.revisions.length >= 4 || Date.now() > historyDeadline) break;
      await new Promise((resolve) => setTimeout(resolve, 500));
    }
    assert.deepEqual(
      history.revisions.slice(0, 4).map((r) => [r.revision, r.action]),
      [
        [1, 'ingest.detected'],
        [2, 'ingest.validating'],
        [3, 'ingest.rejected'],
        [4, 'ingest.accept'],
      ],
    );
    assert.deepEqual(history.revisions[2].delta.state, {
      before: 'validating',
      after: 'quarantined',
    });
    assert.equal(
      history.revisions[3].delta.reason?.before,
      held.reason,
      'the history keeps why it was held',
    );
  } finally {
    const removed = await get(`/api/v1/acceptance-rules/${ruleSet.id}`, {
      method: 'DELETE',
      headers,
    });
    assert.equal(removed.status, 204, `rule set cleanup failed: ${removed.text}`);
  }
});

test('smoke: EP-15.4 — the probe reads a real file: a WAV is accepted with its technical metadata, random bytes are held', async () => {
  // ffprobe in RIM's image (Dockerfile, APK_PACKAGES=ffmpeg), on a live cluster. The WAV is
  // built here — 44 bytes of header and a second of silence — so the runner needs no tools; the
  // job it becomes carries what the probe read, and bytes that are not media are quarantined
  // with the probe's own reason rather than passed.
  const token = await seedToken();
  if (!token) return;
  const headers = { authorization: `Bearer ${token}`, 'content-type': 'application/json' };
  const { randomBytes } = await import('node:crypto');

  const wav = silentWav(1);

  const send = async (filename, bytes) => {
    const upload = json(
      await get('/api/v1/uploads', {
        method: 'POST',
        headers,
        body: JSON.stringify({ filename, sizeBytes: bytes.length }),
      }),
    );
    const put = await get(`/api/v1/uploads/${upload.uploadId}/parts/1`, {
      method: 'PUT',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/octet-stream' },
      body: bytes,
    });
    assert.equal(put.status, 204, `part failed: ${put.text}`);
    const done = await get(`/api/v1/uploads/${upload.uploadId}/complete`, {
      method: 'POST',
      headers,
    });
    assert.equal(done.status, 202, `complete failed: ${done.text}`);
    return json(done);
  };
  const settled = async (id) => {
    const deadline = Date.now() + 30_000;
    for (;;) {
      const res = await get(`/api/v1/ingest/${id}`, { headers });
      assert.equal(res.status, 200, `job read failed: ${res.text}`);
      const job = json(res);
      if ((job.state !== 'detected' && job.state !== 'validating') || Date.now() > deadline)
        return job;
      await new Promise((resolve) => setTimeout(resolve, 500));
    }
  };

  const tone = await settled((await send('smoke-silence.wav', wav)).id);
  // Accepted — and, since EP-15.5, registered as an asset moments later; either is the WAV passing.
  assert.ok(['accepted', 'registered'].includes(tone.state), `the WAV: ${JSON.stringify(tone)}`);
  assert.equal(tone.technicalMetadata?.container, 'wav');
  assert.equal(tone.technicalMetadata?.audioCodec, 'pcm_s16le');
  assert.equal(tone.technicalMetadata?.audioChannels, 1);
  assert.ok(
    Math.abs(tone.technicalMetadata?.durationSec - 1) < 0.05,
    `duration ${tone.technicalMetadata?.durationSec}`,
  );
  assert.equal(tone.technicalMetadata?.videoCodec, undefined, 'no picture in a WAV');

  const junk = await settled((await send('smoke-noise.mxf', randomBytes(4096))).id);
  assert.equal(junk.state, 'quarantined', `random bytes: ${JSON.stringify(junk)}`);
  assert.match(junk.reason, /could not be probed/);
  assert.equal(junk.technicalMetadata, undefined);

  // The history shows the step: detected → validating → the verdict.
  const deadline = Date.now() + 20_000;
  let history;
  for (;;) {
    history = json(await get(`/api/v1/history/ingest/${tone.id}`, { headers }));
    if (history.revisions.length >= 3 || Date.now() > deadline) break;
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
  assert.deepEqual(
    history.revisions.slice(0, 3).map((r) => [r.revision, r.action]),
    [
      [1, 'ingest.detected'],
      [2, 'ingest.validating'],
      [3, 'ingest.validated'],
    ],
  );
  assert.equal(
    history.revisions[2].delta.technicalMetadata?.after?.audioCodec,
    'pcm_s16le',
    'what the probe read is in the trail',
  );
});

test("smoke: ADR-0008 — a service's internal routes are unreachable through the gateway", async () => {
  // `/internal/` is RIM and its recorder worker talking, signed. From outside it must not exist:
  // the gateway has no route for it, so the answer is the gateway's own 404 — never RIM's 401,
  // which would mean the request reached the service.
  const token = await seedToken();
  if (!token) return;
  const res = await get('/internal/v1/uploads/01H0000000000000000000000A', {
    headers: { authorization: `Bearer ${token}` },
  });
  assert.equal(res.status, 404, res.text);
  assert.match(res.text, /no route/i, 'the gateway answered, not RIM');
});

test('smoke: EP-39 — a recorder RECORDS: captured by FFmpeg on a worker, handed over signed, accepted as an ingest job', async () => {
  // The whole of ADR-0007 slice 1 on a live cluster. The dev overlay runs a test feed beside each
  // rim-recorder pod on 127.0.0.1:5000. A recorder with ONE-MINUTE files over that feed has its
  // current minute planned at once; a worker leases it, records to the end of the minute plus the
  // pad, hands the file to RIM through the signed internal routes, and RIM makes it an ingest job
  // that the probe reads — `sourceKind: recorder`. Disabled at the end whatever happens.
  const token = await seedToken();
  if (!token) return;
  const headers = { authorization: `Bearer ${token}`, 'content-type': 'application/json' };
  const now = new Date();
  const pad2 = (n) => String(n).padStart(2, '0');
  const from = `${pad2(now.getUTCHours())}:${pad2(now.getUTCMinutes())}`;
  const later = new Date(now.getTime() + 10 * 60_000);
  const to =
    later.getUTCDate() !== now.getUTCDate()
      ? '24:00'
      : `${pad2(later.getUTCHours())}:${pad2(later.getUTCMinutes())}`;
  const body = (over = {}) =>
    JSON.stringify({
      name: 'smoke recording',
      input: { url: 'udp://127.0.0.1:5000?fifo_size=1000000&overrun_nonfatal=1' },
      timezone: 'UTC',
      windows: [{ days: ['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'], from, to }],
      fileMinutes: 1,
      padSeconds: 5,
      ...over,
    });
  const created = await get('/api/v1/recorders', { method: 'POST', headers, body: body() });
  assert.equal(created.status, 201, `recorder failed: ${created.text}`);
  const recorder = json(created);
  try {
    // At most a minute and a pad to finish a file, then the hand-off: ~2 minutes is generous.
    let handed;
    let captures = [];
    const deadline = Date.now() + 150_000;
    for (;;) {
      const res = await get(
        `/api/v1/recorders/${recorder.id}/captures?from=${encodeURIComponent(new Date(now.getTime() - 120_000).toISOString())}`,
        { headers },
      );
      assert.equal(res.status, 200, res.text);
      captures = json(res);
      handed = captures.find((c) => c.jobId);
      if (handed || Date.now() > deadline) break;
      await new Promise((resolve) => setTimeout(resolve, 2_000));
    }
    assert.ok(
      handed,
      `no capture handed over in time: ${JSON.stringify(captures.map((c) => [c.fileStart, c.state, c.holder, c.reason]))}`,
    );
    assert.match(handed.holder, /^rim-recorder-[01]$/, 'recorded by a worker pod');
    assert.ok(['completed', 'partial'].includes(handed.state), handed.state);

    // The file is an ingest job like any other: probed, and accepted (no rules hold it).
    let job;
    const jobDeadline = Date.now() + 30_000;
    for (;;) {
      const res = await get(`/api/v1/ingest/${handed.jobId}`, { headers });
      assert.equal(res.status, 200, res.text);
      job = json(res);
      if ((job.state !== 'detected' && job.state !== 'validating') || Date.now() > jobDeadline)
        break;
      await new Promise((resolve) => setTimeout(resolve, 1_000));
    }
    assert.equal(job.sourceKind, 'recorder');
    assert.equal(job.source, recorder.id);
    assert.ok(['accepted', 'registered'].includes(job.state), JSON.stringify(job));
    assert.equal(job.technicalMetadata?.container, 'mpegts');
    assert.equal(job.technicalMetadata?.videoCodec, 'h264');
    // The current minute is planned at once, so the first file may begin when the recorder was
    // created, seconds before the minute ends: what it can hold is its own window, not a constant.
    // (A fixed `> 5` failed when the recorder was made at hh:mm:54 — 4.69 s, correctly recorded.)
    const window =
      (Date.parse(handed.captureTo) -
        Math.max(Date.parse(handed.captureFrom), Date.parse(recorder.createdAt))) /
      1000;
    const recorded = job.technicalMetadata?.durationSec;
    assert.ok(
      recorded > 1 && recorded <= window + 1,
      `recorded ${recorded} s of a ${window} s window`,
    );

    // Its health (EP-39 slice 2), through the gateway: the recorder is there, with its counts.
    const statuses = await get('/api/v1/recorders/status', { headers });
    assert.equal(statuses.status, 200, statuses.text);
    const status = json(statuses).find((s) => s.recorderId === recorder.id);
    assert.ok(status, 'the recorder has a status');
    assert.equal(typeof status.missed24h, 'number');
    assert.ok(Array.isArray(status.recording));
  } finally {
    const disabled = await get(`/api/v1/recorders/${recorder.id}`, {
      method: 'PUT',
      headers,
      body: body({ enabled: false }),
    });
    assert.equal(disabled.status, 200, `recorder cleanup failed: ${disabled.text}`);
  }
});

test('smoke: EP-39 — a recorder is planned at once: padded files, alternating slots; its history is readable', async () => {
  // The planning half of ADR-0007 on a live cluster: a recorder written through the gateway has
  // its next captures planned in the same request — each file padded 5 s on both sides, the slots
  // alternating so neighbouring files are two workers. The window is built around NOW so the plan
  // is never empty whenever this runs. Disabled at the end, which removes what had not started.
  const token = await seedToken();
  if (!token) return;
  const headers = { authorization: `Bearer ${token}`, 'content-type': 'application/json' };
  const now = new Date();
  const hh = (d) => String(d.getUTCHours()).padStart(2, '0');
  const start = hh(now);
  const end =
    now.getUTCHours() + 3 >= 24 ? '24:00' : `${hh(new Date(now.getTime() + 3 * 3600_000))}:00`;
  const body = (over = {}) =>
    JSON.stringify({
      name: 'smoke recorder',
      input: { url: 'udp://239.1.1.1:5000' },
      timezone: 'UTC',
      windows: [
        { days: ['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'], from: `${start}:00`, to: end },
      ],
      ...over,
    });

  // A credential in the feed's URL is refused before anything is written.
  const leaky = await get('/api/v1/recorders', {
    method: 'POST',
    headers,
    body: body({ input: { url: 'srt://user:secret@encoder:9000' } }),
  });
  assert.equal(leaky.status, 422, leaky.text);

  const created = await get('/api/v1/recorders', { method: 'POST', headers, body: body() });
  assert.equal(created.status, 201, `recorder failed: ${created.text}`);
  const recorder = json(created);
  try {
    const listed = await get(
      `/api/v1/recorders/${recorder.id}/captures?from=${encodeURIComponent(new Date(now.getTime() - 3600_000).toISOString())}`,
      { headers },
    );
    assert.equal(listed.status, 200, listed.text);
    const captures = json(listed);
    assert.ok(captures.length >= 1, `nothing planned: ${listed.text}`);
    for (const c of captures) {
      assert.equal(Date.parse(c.fileStart) - Date.parse(c.captureFrom), 5_000, 'padded before');
      assert.equal(Date.parse(c.captureTo) - Date.parse(c.fileEnd), 5_000, 'padded after');
    }
    // Slots alternate along the whole plan — across days too.
    for (let i = 1; i < captures.length; i += 1) {
      assert.notEqual(captures[i].slot, captures[i - 1].slot, 'neighbouring files are two workers');
    }
    // No gap WITHIN a window: today's files. (The 24 h plan also holds tomorrow's window, which
    // starts hours after today's ends — a gap by design, not a hole.)
    const today = captures.filter(
      (c) => c.fileStart.slice(0, 10) === captures[0].fileStart.slice(0, 10),
    );
    for (let i = 1; i < today.length; i += 1) {
      assert.equal(today[i].fileStart, today[i - 1].fileEnd, 'no gap between files of a window');
    }
  } finally {
    const disabled = await get(`/api/v1/recorders/${recorder.id}`, {
      method: 'PUT',
      headers,
      body: body({ enabled: false }),
    });
    assert.equal(disabled.status, 200, `recorder cleanup failed: ${disabled.text}`);
  }

  let history;
  const deadline = Date.now() + 20_000;
  for (;;) {
    const res = await get(`/api/v1/history/recorder/${recorder.id}`, { headers });
    assert.equal(res.status, 200, `recorder history: ${res.text}`);
    history = json(res);
    if (history.revisions.length >= 2 || Date.now() > deadline) break;
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
  assert.deepEqual(
    history.revisions.slice(0, 2).map((r) => r.action),
    ['recorder.created', 'recorder.replaced'],
  );
});

test('smoke: EP-32.1/32.3 — an inbound feed defined, replaced over its version, refused stale, a mapping previewed, and its history read back', async () => {
  // Integration on the cluster: the registry through the gateway, the compare-and-set, and the
  // audit records crossing outbox → relay → broker → Logging's sink, read back under feed:read.
  // Defined DISABLED: a feed cannot be deleted, and one left enabled would be fetched once 32.4
  // runs feeds — every run's leftover stays inert.
  const token = await seedToken();
  if (!token) return;
  const headers = { authorization: `Bearer ${token}`, 'content-type': 'application/json' };
  const body = (over = {}) =>
    JSON.stringify({
      name: 'smoke feed',
      format: 'json',
      source: { url: 'https://feeds.example/smoke.json' },
      enabled: false,
      ...over,
    });

  // A credential in the source URL is refused before anything is written.
  const leaky = await get('/api/v1/feeds/in', {
    method: 'POST',
    headers,
    body: body({ source: { url: 'https://user:secret@feeds.example/smoke.json' } }),
  });
  assert.equal(leaky.status, 422, leaky.text);

  const created = await get('/api/v1/feeds/in', { method: 'POST', headers, body: body() });
  assert.equal(created.status, 201, `feed failed: ${created.text}`);
  const feed = json(created);
  assert.equal(feed.version, 1);

  const replaced = await get(`/api/v1/feeds/in/${feed.id}`, {
    method: 'PUT',
    headers,
    body: JSON.stringify({ ...JSON.parse(body({ format: 'xml' })), version: 1 }),
  });
  assert.equal(replaced.status, 200, replaced.text);
  assert.equal(json(replaced).version, 2);

  const stale = await get(`/api/v1/feeds/in/${feed.id}`, {
    method: 'PUT',
    headers,
    body: JSON.stringify({ ...JSON.parse(body()), version: 1 }),
  });
  assert.equal(stale.status, 409, `a stale write must be refused: ${stale.text}`);

  const listed = json(await get('/api/v1/feeds/in', { headers }));
  const mine = listed.find((f) => f.id === feed.id);
  assert.equal(mine?.format, 'xml', 'the list carries the replaced definition');

  // EP-32.3: a mapping previewed on a pasted RSS sample — the strict XML parser, the restricted
  // paths and a stated-format date, on the deployed service. A preview writes nothing.
  const preview = await get('/api/v1/feeds/in/preview', {
    method: 'POST',
    headers,
    body: JSON.stringify({
      format: 'xml',
      mapping: {
        items: '/rss/channel/item',
        fields: [
          { source: 'title', target: 'title', transform: { kind: 'trim' } },
          // Constants (EP-32.5): every item of this feed is a video.
          { target: 'mediaType', transform: { kind: 'default', value: 'video' } },
          { target: 'fileType', transform: { kind: 'default', value: 'mp4' } },
          {
            source: 'pubDate',
            target: 'expiresAt',
            transform: { kind: 'date', format: 'rfc-2822' },
          },
          { source: 'enclosure/@url', target: 'extended.mediaUrl' },
        ],
      },
      sample:
        '<rss><channel><item><title> Smoke </title><pubDate>Thu, 03 Dec 2026 09:30:00 +0100</pubDate>' +
        '<enclosure url="https://cdn.example/s.mp4"/></item><item><pubDate>never</pubDate></item></channel></rss>',
    }),
  });
  assert.equal(preview.status, 200, `preview: ${preview.text}`);
  const run = json(preview);
  assert.equal(run.itemCount, 2);
  assert.deepEqual(run.items[0].fields, {
    title: 'Smoke',
    mediaType: 'video',
    fileType: 'mp4',
    expiresAt: '2026-12-03T08:30:00.000Z',
    'extended.mediaUrl': 'https://cdn.example/s.mp4',
  });
  assert.deepEqual(run.items[1].problems, [
    'expiresAt: "never" does not match the date format rfc-2822',
    'title: nothing was found for this item',
  ]);

  let history;
  const deadline = Date.now() + 20_000;
  for (;;) {
    const res = await get(`/api/v1/history/feed/${feed.id}`, { headers });
    assert.equal(res.status, 200, `feed history: ${res.text}`);
    history = json(res);
    if (history.revisions.length >= 2 || Date.now() > deadline) break;
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
  assert.deepEqual(
    history.revisions.slice(0, 2).map((r) => r.action),
    ['feed.created', 'feed.replaced'],
  );
});

test('smoke: EP-38.5 — a ready-made mapping reads an agency’s item, and Newsroom serves its wires', async () => {
  // What the cluster can show without an agency: the egress guard refuses every address inside it
  // (the next test), so no item can be fetched here. What becomes of one is Newsroom's own suite's.
  const token = await seedToken();
  if (!token) return;
  const headers = { authorization: `Bearer ${token}`, 'content-type': 'application/json' };

  const offered = await get('/api/v1/feeds/in/templates', { headers });
  assert.equal(offered.status, 200, offered.text);
  const ninjs = json(offered).find((t) => t.id === 'ninjs-2');
  assert.equal(ninjs?.targetType, 'wire', offered.text);
  const preview = await get('/api/v1/feeds/in/preview', {
    method: 'POST',
    headers,
    body: JSON.stringify({
      format: ninjs.format,
      targetType: ninjs.targetType,
      mapping: ninjs.mapping,
      sample: JSON.stringify({
        uri: 'urn:smoke:1',
        versioncreated: '2027-01-01T09:30:00+01:00',
        embargoed: '2027-01-01T18:00:00Z',
        urgency: 2,
        headlines: [{ value: 'Port <i>strike</i> ends' }],
        bodies: [{ value: '<p>It is over.</p><script>alert(1)</script><p>Ships sail.</p>' }],
      }),
    }),
  });
  assert.equal(preview.status, 200, preview.text);
  assert.deepEqual(json(preview).items[0].fields, {
    itemId: 'urn:smoke:1',
    headline: 'Port strike ends',
    body: 'It is over.\n\nShips sail.',
    publishedAt: '2027-01-01T08:30:00.000Z',
    embargoUntil: '2027-01-01T18:00:00.000Z',
    urgency: 2,
  });

  const wires = await get('/api/v1/wires?limit=1', { headers });
  assert.equal(wires.status, 200, wires.text);
  assert.ok(Array.isArray(json(wires).items), wires.text);
  const none = await get('/api/v1/wires/01H00000000000000000000000/promote', {
    method: 'POST',
    headers,
    body: '{}',
  });
  assert.equal(none.status, 404, none.text);
});

test('smoke: EP-32.4 — a run is worked on the cluster, and the egress guard refuses an internal host', async () => {
  // The dev account's config:admin is CHANNEL-scoped: it reads Integration's settings, but the
  // deployment's egress allowlist is an unscoped grant's to write — so it cannot open the egress.
  // Then a feed pointed at a service INSIDE the cluster is run: the worker must take the run and
  // fail it at the guard, having fetched nothing. Disabled at the end; it has no schedule.
  const token = await seedToken();
  if (!token) return;
  const headers = { authorization: `Bearer ${token}`, 'content-type': 'application/json' };

  const settings = await get('/api/v1/settings/integration', { headers });
  assert.equal(settings.status, 200, settings.text);
  assert.deepEqual(
    json(settings).settings.map((v) => v.key),
    ['feeds.egressAllowlist', 'feeds.receiptRetention', 'feeds.tvaAuthority'],
  );
  const opened = await get('/api/v1/settings/integration/feeds.egressAllowlist', {
    method: 'PUT',
    headers,
    body: JSON.stringify({ level: 'deployment', value: 'mam' }),
  });
  assert.equal(opened.status, 403, `a channel's admin must not open the egress: ${opened.text}`);

  const definition = {
    name: 'smoke internal feed',
    format: 'json',
    source: { url: 'http://mam:3000/api/v1/assets' },
    mapping: {
      items: '$.items[*]',
      key: '$.id',
      fields: [
        { source: '$.title', target: 'title' },
        { target: 'mediaType', transform: { kind: 'default', value: 'document' } },
        { target: 'fileType', transform: { kind: 'default', value: 'json' } },
      ],
    },
    enabled: true,
  };
  const created = await get('/api/v1/feeds/in', {
    method: 'POST',
    headers,
    body: JSON.stringify(definition),
  });
  assert.equal(created.status, 201, created.text);
  const feed = json(created);
  try {
    const queued = await get(`/api/v1/feeds/${feed.id}/run`, { method: 'POST', headers });
    assert.equal(queued.status, 202, queued.text);
    let run;
    const deadline = Date.now() + 30_000;
    for (;;) {
      const res = await get(`/api/v1/feeds/${feed.id}/runs`, { headers });
      assert.equal(res.status, 200, res.text);
      run = json(res)[0];
      if (run?.state === 'failed' || run?.state === 'succeeded' || Date.now() > deadline) break;
      await new Promise((resolve) => setTimeout(resolve, 500));
    }
    assert.equal(run?.state, 'failed', `the run never failed at the guard: ${JSON.stringify(run)}`);
    assert.match(run.error, /egress allowlist|private, loopback/);
    assert.equal(run.fetched, undefined, 'nothing was fetched');

    // EP-32.6: the delivery log is served through the gateway — and a run that fetched nothing
    // announced nothing.
    const log = await get(`/api/v1/feeds/${feed.id}/deliveries?runId=${run.id}`, { headers });
    assert.equal(log.status, 200, log.text);
    assert.deepEqual(json(log), { items: [], counts: { announced: 0, created: 0, rejected: 0 } });
  } finally {
    const off = await get(`/api/v1/feeds/in/${feed.id}`, {
      method: 'PUT',
      headers,
      body: JSON.stringify({ ...definition, enabled: false, version: 1 }),
    });
    assert.equal(off.status, 200, `feed cleanup failed: ${off.text}`);
  }
});

test('smoke: EP-15.2 — a folder watcher takes a settled file into ingest; its own history is readable', async () => {
  // The dev overlay renders `smoke-watch.wav` into ch12's watch folder (rim-watch-sample.yaml).
  // A watcher on it, scanned by the real loop in the pod, must turn the file into an ingest job —
  // copied into staging, hashed, `ingest.detected`, then the probe and the verdict — without any
  // request carrying the bytes. `keep` leaves the file for the next run; the ledger is per
  // watcher, so this run's watcher takes it exactly once. Disabled at the end whatever happens.
  const token = await seedToken();
  if (!token) return;
  const headers = { authorization: `Bearer ${token}`, 'content-type': 'application/json' };
  const body = (over = {}) =>
    JSON.stringify({
      name: 'smoke watcher',
      path: 'smoke-watch',
      settleSeconds: 1,
      extensions: ['wav'],
      afterPickup: 'keep',
      ...over,
    });

  // A path out of the channel's directory is refused before it is written.
  const escaping = await get('/api/v1/watchers', {
    method: 'POST',
    headers,
    body: body({ path: '../other-channel' }),
  });
  assert.equal(escaping.status, 422, escaping.text);

  const created = await get('/api/v1/watchers', { method: 'POST', headers, body: body() });
  assert.equal(created.status, 201, `watcher failed: ${created.text}`);
  const watcher = json(created);
  try {
    // `waitFor` takes a SYNCHRONOUS condition — an async one is a Promise, always truthy — so the
    // reads are polled by hand. Scans run every 5 s and the file must hold still for 1 s.
    let job;
    const deadline = Date.now() + 60_000;
    for (;;) {
      const page = json(await get('/api/v1/ingest/queue?limit=50', { headers }));
      job = page.items.find((j) => j.source === watcher.id);
      const done = job !== undefined && job.state !== 'detected' && job.state !== 'validating';
      if (done || Date.now() > deadline) break;
      await new Promise((resolve) => setTimeout(resolve, 1_000));
    }
    assert.ok(job, `no job from watcher ${watcher.id} within 60 s`);
    assert.equal(job.sourceKind, 'watch');
    assert.equal(job.filename, 'smoke-watch.wav');
    assert.ok(['accepted', 'registered'].includes(job.state), JSON.stringify(job));
    assert.equal(job.technicalMetadata?.container, 'wav');
    assert.match(job.checksum, /^[0-9a-f]{64}$/);
  } finally {
    const disabled = await get(`/api/v1/watchers/${watcher.id}`, {
      method: 'PUT',
      headers,
      body: body({ enabled: false }),
    });
    assert.equal(disabled.status, 200, `watcher cleanup failed: ${disabled.text}`);
  }

  // The watcher's own trail, read through the logging service under ingest:admin — before
  // EP-15.2 an administration entity's history was readable by nobody (no `watcher:read` exists).
  let history;
  const historyDeadline = Date.now() + 20_000;
  for (;;) {
    const res = await get(`/api/v1/history/watcher/${watcher.id}`, { headers });
    assert.equal(res.status, 200, `watcher history: ${res.text}`);
    history = json(res);
    if (history.revisions.length >= 2 || Date.now() > historyDeadline) break;
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
  assert.deepEqual(
    history.revisions.slice(0, 2).map((r) => r.action),
    ['watcher.created', 'watcher.replaced'],
  );
});

test('smoke: EP-19.4 — the retention policy is governance: the defaults until set, replaced whole, and audited into the log it governs', async () => {
  // Through the gateway to the logging service: the policy in force for the seed channel, a
  // replacement with legal hold, and the keeper's own mutation read back from the audit history
  // — appended directly, in the transaction of the change, not via the broker. The policy is
  // put back to the defaults' values at the end so the trim behaves the same on the next run.
  const token = await seedToken();
  if (!token) return;
  const headers = { authorization: `Bearer ${token}`, 'content-type': 'application/json' };

  const before = await get('/api/v1/retention-policies', { headers });
  assert.equal(before.status, 200, `read failed: ${before.text}`);
  const inForce = json(before);
  assert.equal(inForce.channelId, 'ch12');
  assert.ok(inForce.hotDays >= 1);
  assert.equal(typeof inForce.defaults, 'boolean');

  // Put back in `finally`: a run that fails between the two writes must not leave the channel on
  // legal hold for the next one — locally the cluster outlives a run, and the next run's delta
  // assertion would then see no change at all.
  // A value the policy does not have, so the write is a change whatever a previous run left.
  const hotDays = inForce.hotDays === 45 ? 46 : 45;
  try {
    const put = await get('/api/v1/retention-policies', {
      method: 'PUT',
      headers,
      body: JSON.stringify({ hotDays, coldDays: 3650, legalHold: true }),
    });
    assert.equal(put.status, 200, `write failed: ${put.text}`);
    const policy = json(put);
    assert.equal(policy.hotDays, hotDays);
    assert.equal(policy.legalHold, true);
    assert.equal(policy.defaults, false);
    assert.equal(policy.version, inForce.version + 1);

    const after = json(await get('/api/v1/retention-policies', { headers }));
    assert.equal(after.version, policy.version, 'replaced whole, and read back');
    assert.equal(after.legalHold, true);

    const history = json(await get('/api/v1/history/retention-policy/ch12', { headers }));
    const latest = history.revisions.find((r) => r.revision === policy.version);
    assert.ok(
      latest,
      `revision ${policy.version} in the audit history: ${JSON.stringify(history)}`,
    );
    assert.equal(latest.action, 'retention-policy.updated');
    assert.deepEqual(latest.delta.hotDays, {
      ...(inForce.defaults ? {} : { before: inForce.hotDays }),
      after: hotDays,
    });
  } finally {
    const reset = await get('/api/v1/retention-policies', {
      method: 'PUT',
      headers,
      body: JSON.stringify({
        hotDays: inForce.hotDays,
        coldDays: inForce.coldDays,
        legalHold: false,
      }),
    });
    assert.equal(reset.status, 200, `reset failed: ${reset.text}`);
  }
});

test('smoke: EP-18 — a program table is written thinly, read back in reel order, and audited', async () => {
  // Scheduling on a live cluster: create the day, save a reel through the thin write path — with
  // an overlap the backend must NOT refuse (data-model §3.4) — read it back in reel order through
  // the gateway, and find the writes in the audit history the sink projected from
  // audit.recorded. Three services, one spine.
  const token = await seedToken();
  if (!token) return;
  const headers = { authorization: `Bearer ${token}`, 'content-type': 'application/json' };

  // A unique broadcast day per run: one schedule per channel per day, and the cluster may not be
  // fresh when this runs locally.
  const { day, created } = await scheduleOnFreeDay(
    headers,
    { timezone: 'Europe/London', notes: 'smoke' },
    0,
    365,
  );
  assert.equal(created.status, 201, `create failed: ${created.text}`);
  const schedule = json(created);
  assert.equal(schedule.state, 'draft');

  const t0 = Date.parse(`${day}T06:00:00.000Z`);
  const at = (min) => new Date(t0 + min * 60_000).toISOString();
  // A ULID literal (26 Crockford chars): the reel checks the shape, not that MAM knows the id.
  const media = () => '01H00000000000000000000000';
  const saved = await get(`/api/v1/schedules/${schedule.id}/items`, {
    method: 'PUT',
    headers,
    body: JSON.stringify([
      {
        seq: 0,
        start: at(0),
        durationSec: 1800,
        itemType: 'title',
        fixed: true,
        description: 'opening',
      },
      { seq: 1, start: at(30), durationSec: 1800, itemType: 'media', mediaId: media() },
      { seq: 2, start: at(50), durationSec: 600, itemType: 'media', mediaId: media() }, // overlaps seq 1
      { seq: 3, start: at(60), durationSec: 3600, itemType: 'live', description: 'studio' },
    ]),
  });
  assert.equal(saved.status, 200, `reel save failed: ${saved.text}`);
  const reel = json(saved);
  assert.deepEqual(
    reel.map((i) => i.seq),
    [0, 1, 2, 3],
    'the overlap was stored, not refused',
  );
  assert.equal(reel[0].end, at(30), 'end is computed by the service');

  const read = await get(`/api/v1/schedules/${schedule.id}`, { headers });
  assert.equal(read.status, 200);
  assert.equal(json(read).items.length, 4);
  assert.equal(json(read).version, 2, 'a reel write bumps the schedule version');

  // And the audit: two revisions (create, reel), projected by the sink, read through the gateway.
  const deadline = Date.now() + 20_000;
  let history;
  for (;;) {
    const res = await get(`/api/v1/history/schedule/${schedule.id}`, { headers });
    assert.equal(res.status, 200, `history read failed: ${res.text}`);
    history = json(res);
    if (history.revisions.length >= 2 || Date.now() > deadline) break;
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
  assert.deepEqual(
    history.revisions.map((r) => [r.revision, r.action]),
    [
      [1, 'schedule.created'],
      [2, 'schedule.updated'],
    ],
    'the sink saw both writes',
  );
  assert.ok(history.revisions[1].delta.items, 'the reel change rode in the delta');
});

test('smoke: EP-22.2 — a workflow is authored, refused while invalid, published, and audited', async () => {
  // BMS on a live cluster: the canonical ingest-to-air preset from docs/ is created as a draft,
  // saved broken (a FEEL loop — outside the subset) and REFUSED at publish with the construct
  // named, saved whole again and published as version 1, read back immutable — and every write is
  // in the audit history the sink projected.
  const token = await seedToken();
  if (!token) return;
  const headers = { authorization: `Bearer ${token}`, 'content-type': 'application/json' };
  const preset = JSON.parse(
    readFileSync(
      new URL(
        '../../docs/architecture/workflows/presets/canonical-ingest-to-air.workflow.json',
        import.meta.url,
      ),
      'utf8',
    ),
  );
  // Its trigger never fires (EP-22.7): the copy published here would otherwise start on every
  // upload of the channel from now on — the EP-22.7 test runs one that does, on its own file only.
  const input = {
    name: `smoke ${Date.now()}`,
    vars: preset.vars,
    steps: preset.steps.map((s) =>
      s.kind === 'start'
        ? { ...s, config: { trigger: { ...s.config.trigger, filter: '= false' } } }
        : s,
    ),
    transitions: preset.transitions,
  };

  const created = await get('/api/v1/workflows', {
    method: 'POST',
    headers,
    body: JSON.stringify(input),
  });
  assert.equal(created.status, 201, `create failed: ${created.text}`);
  const w = json(created);
  assert.equal(w.draftVersion, 1);

  const broken = {
    ...input,
    transitions: input.transitions.map((t) =>
      t.when ? { ...t, when: '= for x in vars.xs return x' } : t,
    ),
  };
  const savedBroken = await get(`/api/v1/workflows/${w.id}/draft?revision=1`, {
    method: 'PUT',
    headers,
    body: JSON.stringify(broken),
  });
  assert.equal(savedBroken.status, 200, `a draft is work in progress: ${savedBroken.text}`);
  const refused = await get(`/api/v1/workflows/${w.id}/publish?revision=2`, {
    method: 'POST',
    headers,
  });
  assert.equal(refused.status, 422, refused.text);
  assert.ok(json(refused).details.issues.some((i) => i.code === 'FEEL_SUBSET'));

  const fixed = await get(`/api/v1/workflows/${w.id}/draft?revision=2`, {
    method: 'PUT',
    headers,
    body: JSON.stringify(input),
  });
  assert.equal(fixed.status, 200, fixed.text);
  const published = await get(`/api/v1/workflows/${w.id}/publish?revision=3`, {
    method: 'POST',
    headers,
  });
  assert.equal(published.status, 200, `publish failed: ${published.text}`);
  assert.equal(json(published).version, 1);
  const v1 = await get(`/api/v1/workflows/${w.id}/versions/1`, { headers });
  assert.equal(json(v1).status, 'published');

  const deadline = Date.now() + 20_000;
  let history;
  for (;;) {
    const res = await get(`/api/v1/history/workflow/${w.id}`, { headers });
    assert.equal(res.status, 200, `history read failed: ${res.text}`);
    history = json(res);
    if (history.revisions.length >= 4 || Date.now() > deadline) break;
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
  assert.deepEqual(
    history.revisions.map((r) => [r.revision, r.action]),
    [
      [1, 'workflow.created'],
      [2, 'workflow.draft-saved'],
      [3, 'workflow.draft-saved'],
      [4, 'workflow.published'],
    ],
    'the refused publish wrote nothing; every write is in the log',
  );
  // EP-34.3: one active flow per trigger and scope — this channel-wide copy (its filter never
  // fires) would otherwise be the twin the EP-22.7 test's own channel-wide flow is refused as.
  const off = await get(`/api/v1/workflows/${w.id}/deactivate?revision=4`, {
    method: 'POST',
    headers,
  });
  assert.equal(off.status, 200, off.text);
});

test('smoke: EP-22.3 — an instance runs on Temporal: a durable timer, a wait, a signal, its history', async () => {
  // The workflow runtime on a live cluster (ADR-0010): a published flow started through the gateway
  // runs on Temporal's worker inside BMS — past a durable timer into a wait, released by a signal,
  // to its end — and its mirror, history and audit say so.
  const token = await seedToken();
  if (!token) return;
  const headers = { authorization: `Bearer ${token}`, 'content-type': 'application/json' };
  const created = await get('/api/v1/workflows', {
    method: 'POST',
    headers,
    body: JSON.stringify({
      name: `smoke instance ${Date.now()}`,
      vars: [{ name: 'verdict', type: 'string' }],
      steps: [
        { id: 's_start', kind: 'start' },
        { id: 's_settle', kind: 'timer', config: { mode: 'duration', value: 'PT2S' } },
        {
          id: 's_wait',
          kind: 'wait-event',
          config: {
            event: 'asset.approved',
            correlate: '= incoming.assetId = vars.assetId',
            output: { 'vars.verdict': '= incoming.verdict' },
          },
        },
        { id: 's_end', kind: 'end', config: { status: 'done' } },
      ],
      transitions: [
        { id: 't1', from: 's_start', to: 's_settle' },
        { id: 't2', from: 's_settle', to: 's_wait' },
        { id: 't3', from: 's_wait', to: 's_end' },
      ],
    }),
  });
  assert.equal(created.status, 201, created.text);
  const w = json(created);
  const published = await get(`/api/v1/workflows/${w.id}/publish?revision=1`, {
    method: 'POST',
    headers,
  });
  assert.equal(published.status, 200, published.text);

  // BMS connects to Temporal in the background; on a fresh cluster the first start may be early.
  let started;
  const startBy = Date.now() + 60_000;
  for (;;) {
    started = await get('/api/v1/instances', {
      method: 'POST',
      headers,
      body: JSON.stringify({ workflowId: w.id }),
    });
    if (started.status !== 503 || Date.now() > startBy) break;
    await new Promise((resolve) => setTimeout(resolve, 2000));
  }
  assert.equal(started.status, 201, `start failed: ${started.text}`);
  const { id } = json(started);

  const until = async (what, ok) => {
    const deadline = Date.now() + 60_000;
    for (;;) {
      const res = await get(`/api/v1/instances/${id}`, { headers });
      assert.equal(res.status, 200, res.text);
      const instance = json(res);
      if (ok(instance)) return instance;
      if (Date.now() > deadline) assert.fail(`timed out waiting for ${what}: ${res.text}`);
      await new Promise((resolve) => setTimeout(resolve, 500));
    }
  };
  await until('the wait, past the timer', (i) => i.currentSteps.includes('s_wait'));
  const signalled = await get(`/api/v1/instances/${id}/signal`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ stepId: 's_wait', payload: { verdict: 'approved' } }),
  });
  assert.equal(signalled.status, 202, signalled.text);
  const done = await until('the end', (i) => i.state === 'completed');
  assert.equal(done.endStepId, 's_end');
  assert.equal(done.vars.verdict, 'approved', 'the signal reached the output mapping');
  assert.ok(done.history.some((h) => h.stepId === 's_settle' && h.event === 'completed'));
  // Its audit (`workflow-instance` started/completed) is in the log; reading it there waits on the
  // log's read rule for the entity type (a visibility change, held for review separately).
});

test('smoke: EP-25.1 — a workflow’s human step lands in its assignee’s inbox', async () => {
  // BMS → Notifications on a live cluster: a published workflow's human step names the smoke user;
  // BMS emits workflow.task.created, Notifications makes it a task (once, announced and audited),
  // and the user's own inbox — GET /inbox through the gateway — lists it. The step is then signalled
  // so the instance ends (task completion feeding back is EP-25.8).
  const token = await seedToken();
  if (!token) return;
  const headers = { authorization: `Bearer ${token}`, 'content-type': 'application/json' };
  const me = json(await get('/api/v1/users/me/effective-permissions', { headers })).subjectId;
  const created = await get('/api/v1/workflows', {
    method: 'POST',
    headers,
    body: JSON.stringify({
      name: `smoke task ${Date.now()}`,
      steps: [
        { id: 's_start', kind: 'start' },
        {
          id: 's_review',
          kind: 'human-task',
          config: { taskType: 'review', assignee: { userId: me } },
        },
        { id: 's_end', kind: 'end' },
      ],
      transitions: [
        { id: 't1', from: 's_start', to: 's_review' },
        { id: 't2', from: 's_review', to: 's_end' },
      ],
    }),
  });
  assert.equal(created.status, 201, created.text);
  const w = json(created);
  const published = await get(`/api/v1/workflows/${w.id}/publish?revision=1`, {
    method: 'POST',
    headers,
  });
  assert.equal(published.status, 200, published.text);
  let started;
  const startBy = Date.now() + 60_000;
  for (;;) {
    started = await get('/api/v1/instances', {
      method: 'POST',
      headers,
      body: JSON.stringify({ workflowId: w.id }),
    });
    if (started.status !== 503 || Date.now() > startBy) break;
    await new Promise((resolve) => setTimeout(resolve, 2000));
  }
  assert.equal(started.status, 201, started.text);
  const instanceId = json(started).id;

  const deadline = Date.now() + 60_000;
  let task;
  for (;;) {
    const res = await get('/api/v1/inbox', {
      headers: { ...headers, 'cache-control': 'no-cache' },
    });
    assert.equal(res.status, 200, res.text);
    task = json(res).tasks.find((t) => t.workflowInstanceId === instanceId);
    if (task) break;
    if (Date.now() > deadline) assert.fail(`the task never reached the inbox: ${res.text}`);
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
  assert.deepEqual(
    [task.assignee, task.assigneeKind, task.kind, task.state, task.createdBy],
    [me, 'user', 'review', 'open', 'bms'],
  );

  const signalled = await get(`/api/v1/instances/${instanceId}/signal`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ stepId: 's_review', payload: { outcome: 'done' } }),
  });
  assert.equal(signalled.status, 202, signalled.text);
});

test('smoke: EP-22.4 — a command step transcodes through MTS and MTS’s answer completes it; a refusal fails it', async () => {
  // The orchestration loop on a live cluster: a workflow's command step issues MTS's OWN command
  // (transcode.job.create, the asset's original in HSM as input), MTS runs FFmpeg and answers
  // under the command's correlation id, and BMS's completion router hands the answer to the
  // waiting step — renditions mapped into the instance's vars. A command MTS cannot honour is
  // answered at once (transcode.failed), so its instance fails with MTS's words instead of waiting.
  const token = await seedToken();
  if (!token) return;
  const headers = { authorization: `Bearer ${token}`, 'content-type': 'application/json' };
  const poll = async (fn, done, budgetMs, what) => {
    const deadline = Date.now() + budgetMs;
    for (;;) {
      const value = await fn();
      if (done(value)) return value;
      assert.ok(Date.now() < deadline, `${what}: ${JSON.stringify(value)}`);
      await new Promise((resolve) => setTimeout(resolve, 500));
    }
  };

  // An asset with an original in HSM: an accepted upload (EP-15.5).
  const wav = silentWav(2);
  const upload = json(
    await get('/api/v1/uploads', {
      method: 'POST',
      headers,
      body: JSON.stringify({ filename: 'Smoke Workflow.wav', sizeBytes: wav.length }),
    }),
  );
  const put = await get(`/api/v1/uploads/${upload.uploadId}/parts/1`, {
    method: 'PUT',
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/octet-stream' },
    body: wav,
  });
  assert.equal(put.status, 204, put.text);
  const completed = await get(`/api/v1/uploads/${upload.uploadId}/complete`, {
    method: 'POST',
    headers,
  });
  assert.equal(completed.status, 202, completed.text);
  const job = await poll(
    async () => json(await get(`/api/v1/ingest/${json(completed).id}`, { headers })),
    (j) => ['registered', 'rejected', 'quarantined'].includes(j.state),
    60_000,
    'the upload was never registered',
  );
  assert.equal(job.state, 'registered', JSON.stringify(job));
  const assetId = job.assetId;

  const flow = (name, presetId) => ({
    name,
    vars: [
      { name: 'assetId', type: 'string' },
      { name: 'renditions', type: 'array' },
    ],
    steps: [
      { id: 's_start', kind: 'start' },
      {
        id: 's_tx',
        kind: 'command',
        timeout: 'PT2M',
        config: {
          action: 'transcode',
          request: {
            event: 'transcode.job.create',
            input: {
              assetId: '= vars.assetId',
              presetIds: `= ["${presetId}"]`,
              'inputFile.kind': '= "original"',
            },
          },
          await: {
            event: 'transcode.completed',
            output: { 'vars.renditions': '= incoming.renditions' },
          },
        },
      },
      { id: 's_end', kind: 'end', config: { status: 'transcoded' } },
    ],
    transitions: [
      { id: 't1', from: 's_start', to: 's_tx' },
      { id: 't2', from: 's_tx', to: 's_end' },
    ],
  });
  const run = async (definition) => {
    const created = await get('/api/v1/workflows', {
      method: 'POST',
      headers,
      body: JSON.stringify(definition),
    });
    assert.equal(created.status, 201, created.text);
    const w = json(created);
    const published = await get(`/api/v1/workflows/${w.id}/publish?revision=1`, {
      method: 'POST',
      headers,
    });
    assert.equal(published.status, 200, published.text);
    const started = await poll(
      async () =>
        get('/api/v1/instances', {
          method: 'POST',
          headers,
          body: JSON.stringify({ workflowId: w.id, vars: { assetId } }),
        }),
      (res) => res.status !== 503,
      60_000,
      'BMS never reached Temporal',
    );
    assert.equal(started.status, 201, started.text);
    return poll(
      async () => json(await get(`/api/v1/instances/${json(started).id}`, { headers })),
      (i) => i.state === 'completed' || i.state === 'failed',
      150_000,
      'the instance never ended',
    );
  };

  const done = await run(flow(`smoke command ${Date.now()}`, 'audio-proxy'));
  assert.equal(done.state, 'completed', JSON.stringify(done));
  assert.equal(done.endStepId, 's_end');
  assert.deepEqual(
    done.vars.renditions.map((r) => r.kind),
    ['proxy'],
    "MTS's answer reached the output mapping",
  );
  // The job BMS asked for is MTS's — from HSM's original, its rendition placed and checksummed.
  const jobs = json(await get(`/api/v1/jobs?assetId=${assetId}`, { headers }));
  assert.ok(
    jobs.some(
      (j) =>
        j.state === 'completed' &&
        j.inputFile?.kind === 'original' &&
        j.renditions?.some((r) => r.checksum?.value === done.vars.renditions[0].checksum.value),
    ),
    `no MTS job produced the instance's rendition: ${JSON.stringify(jobs)}`,
  );

  const refused = await run(flow(`smoke refused ${Date.now()}`, 'no-such-preset'));
  assert.equal(refused.state, 'failed', JSON.stringify(refused));
  assert.match(refused.error, /COMMAND_REFUSED: unknown preset\(s\): no-such-preset/);
});

test('smoke: EP-25.2/25.3/25.8 — a ROLE’s task reaches its holder, is claimed and completed, and its workflow moves on', async () => {
  // Read-time resolution on a live cluster (decided 2026-10-16): the smoke user is given the role
  // `viewer` through a group made here; a workflow offers its human step to the role; the user's
  // inbox — Notifications asking IAM over the signed principals route (ADR-0008, iam-read-keys) —
  // lists it, and says it is not partial.
  const token = await seedToken();
  if (!token) return;
  const headers = { authorization: `Bearer ${token}`, 'content-type': 'application/json' };
  const me = json(await get('/api/v1/users/me/effective-permissions', { headers })).subjectId;
  const group = await get('/api/v1/groups', {
    method: 'POST',
    headers,
    body: JSON.stringify({ name: `smoke viewers ${Date.now().toString(36)}`, roleIds: ['viewer'] }),
  });
  assert.equal(group.status, 201, group.text);
  const joined = await get(`/api/v1/groups/${json(group).id}/members`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ userId: me }),
  });
  assert.equal(joined.status, 204, joined.text);

  const created = await get('/api/v1/workflows', {
    method: 'POST',
    headers,
    body: JSON.stringify({
      name: `smoke role task ${Date.now()}`,
      steps: [
        { id: 's_start', kind: 'start' },
        {
          id: 's_review',
          kind: 'human-task',
          config: { taskType: 'review', assignee: { role: 'viewer' } },
        },
        { id: 's_end', kind: 'end' },
      ],
      transitions: [
        { id: 't1', from: 's_start', to: 's_review' },
        { id: 't2', from: 's_review', to: 's_end' },
      ],
    }),
  });
  assert.equal(created.status, 201, created.text);
  const w = json(created);
  const published = await get(`/api/v1/workflows/${w.id}/publish?revision=1`, {
    method: 'POST',
    headers,
  });
  assert.equal(published.status, 200, published.text);
  let started;
  const startBy = Date.now() + 60_000;
  for (;;) {
    started = await get('/api/v1/instances', {
      method: 'POST',
      headers,
      body: JSON.stringify({ workflowId: w.id }),
    });
    if (started.status !== 503 || Date.now() > startBy) break;
    await new Promise((resolve) => setTimeout(resolve, 2000));
  }
  assert.equal(started.status, 201, started.text);
  const instanceId = json(started).id;

  const deadline = Date.now() + 60_000;
  let inbox;
  let task;
  for (;;) {
    const res = await get('/api/v1/inbox', { headers });
    assert.equal(res.status, 200, res.text);
    inbox = json(res);
    task = inbox.tasks.find((t) => t.workflowInstanceId === instanceId);
    if (task) break;
    if (Date.now() > deadline) assert.fail(`the role's task never reached the inbox: ${res.text}`);
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
  assert.equal(inbox.partial, false, 'IAM answered: the roles were resolved');
  assert.deepEqual([task.assignee, task.assigneeKind], ['viewer', 'role']);

  // EP-25.2: claimed by a holder — it becomes theirs by name — then completed, every step audited
  // and readable back as the task's history.
  const claimed = await get(`/api/v1/tasks/${task.id}/claim`, { method: 'POST', headers });
  assert.equal(claimed.status, 200, claimed.text);
  assert.deepEqual([json(claimed).assignee, json(claimed).assigneeKind], [me, 'user']);
  const done = await get(`/api/v1/tasks/${task.id}/complete`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ outcome: 'reviewed' }),
  });
  assert.equal(done.status, 200, done.text);
  assert.deepEqual([json(done).state, json(done).outcome], ['done', 'reviewed']);
  const historyBy = Date.now() + 30_000;
  let actions = [];
  for (;;) {
    const res = await get(`/api/v1/history/task/${task.id}`, { headers });
    assert.equal(res.status, 200, res.text);
    actions = json(res).revisions.map((r) => r.action);
    if (actions.length >= 3 || Date.now() > historyBy) break;
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
  assert.deepEqual(actions, ['task.created', 'task.claimed', 'task.completed']);

  // EP-25.8: completing the task moved its workflow — nobody signalled it.
  const endBy = Date.now() + 60_000;
  for (;;) {
    const res = await get(`/api/v1/instances/${instanceId}`, { headers });
    assert.equal(res.status, 200, res.text);
    if (json(res).state === 'completed') break;
    if (Date.now() > endBy) assert.fail(`the workflow never moved on: ${res.text}`);
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
});

test('smoke: EP-22.6 — a wait-event moves on asset.ready; a review step is resolved by MAM’s verdict, which closes its task', async () => {
  // On a live cluster: a workflow waits for its asset to become ready (a wait-event keyed on the
  // asset), then offers the review to the smoke user. The task names its review point; completing
  // it by hand is refused (the verdict is MAM's, decided 2026-10-16). The asset is approved in MAM
  // AT that point — and the instance completes with the verdict, and the task is closed with it.
  const token = await seedToken();
  if (!token) return;
  const headers = { authorization: `Bearer ${token}`, 'content-type': 'application/json' };
  const poll = async (fn, done, budgetMs, what) => {
    const deadline = Date.now() + budgetMs;
    for (;;) {
      const value = await fn();
      if (done(value)) return value;
      assert.ok(Date.now() < deadline, `${what}: ${JSON.stringify(value)}`);
      await new Promise((resolve) => setTimeout(resolve, 500));
    }
  };
  const me = json(await get('/api/v1/users/me/effective-permissions', { headers })).subjectId;

  // An asset with a rendition, so it can become ready.
  const created = await get('/api/v1/assets', {
    method: 'POST',
    headers,
    body: JSON.stringify({
      title: 'Smoke review',
      mediaType: 'video',
      fileType: 'mp4',
      categoryId: await categoryFor(token),
    }),
  });
  assert.equal(created.status, 201, `asset create failed: ${created.text}`);
  const assetId = json(created).id;
  const enqueued = await get('/api/v1/jobs', {
    method: 'POST',
    headers,
    body: JSON.stringify({ assetId, presetIds: ['proxy'], inputPath: 'samples/smoke.mp4' }),
  });
  assert.equal(enqueued.status, 202, `enqueue failed: ${enqueued.text}`);
  await poll(
    async () =>
      json(
        await get(`/api/v1/assets/${assetId}`, {
          headers: { ...headers, 'cache-control': 'no-cache' },
        }),
      ),
    (a) => a.hasRenditions === true,
    60_000,
    'the asset never got its rendition',
  );

  const point = 'smoke-review';
  const made = await get('/api/v1/workflows', {
    method: 'POST',
    headers,
    body: JSON.stringify({
      name: `smoke review ${Date.now()}`,
      vars: [
        { name: 'assetId', type: 'string' },
        { name: 'verdict', type: 'string' },
      ],
      steps: [
        { id: 's_start', kind: 'start' },
        {
          id: 's_ready',
          kind: 'wait-event',
          config: { event: 'asset.ready', correlate: '= incoming.assetId = vars.assetId' },
        },
        {
          id: 's_review',
          kind: 'human-task',
          config: {
            taskType: 'approve',
            assignee: { userId: me },
            reviewPointId: point,
            output: { 'vars.verdict': '= incoming.outcome' },
          },
        },
        { id: 's_end', kind: 'end' },
      ],
      transitions: [
        { id: 't1', from: 's_start', to: 's_ready' },
        { id: 't2', from: 's_ready', to: 's_review' },
        { id: 't3', from: 's_review', to: 's_end' },
      ],
    }),
  });
  assert.equal(made.status, 201, made.text);
  const w = json(made);
  const published = await get(`/api/v1/workflows/${w.id}/publish?revision=1`, {
    method: 'POST',
    headers,
  });
  assert.equal(published.status, 200, published.text);
  let started;
  const startBy = Date.now() + 60_000;
  for (;;) {
    started = await get('/api/v1/instances', {
      method: 'POST',
      headers,
      body: JSON.stringify({ workflowId: w.id, assetId, vars: { assetId } }),
    });
    if (started.status !== 503 || Date.now() > startBy) break;
    await new Promise((resolve) => setTimeout(resolve, 2000));
  }
  assert.equal(started.status, 201, started.text);
  const instanceId = json(started).id;
  const instance = () => get(`/api/v1/instances/${instanceId}`, { headers }).then((r) => json(r));
  await poll(
    instance,
    (i) => i.currentSteps?.includes('s_ready'),
    60_000,
    'the instance never waited for asset.ready',
  );

  // The asset becomes ready: the wait-event moves on, to the review.
  for (const step of ['process', 'ready']) {
    const res = await get(`/api/v1/assets/${assetId}/${step}`, { method: 'POST', headers });
    assert.equal(res.status, 200, `${step} failed: ${res.text}`);
  }
  const task = await poll(
    async () =>
      json(
        await get('/api/v1/inbox', { headers: { ...headers, 'cache-control': 'no-cache' } }),
      ).tasks.find((t) => t.workflowInstanceId === instanceId),
    (t) => t !== undefined,
    60_000,
    'the review task never reached the inbox',
  );
  assert.deepEqual([task.kind, task.reviewPointId], ['approve', point]);
  const byHand = await get(`/api/v1/tasks/${task.id}/complete`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ outcome: 'approved' }),
  });
  assert.equal(byHand.status, 409, `a review task completed by hand: ${byHand.text}`);

  const approved = await get(`/api/v1/assets/${assetId}/approve`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ expiresAt: '2099-01-01T00:00:00.000Z', reviewPointId: point }),
  });
  assert.equal(approved.status, 200, `approve failed: ${approved.text}`);
  // EP-24.4: the verdict is retained — through the gateway, with the point it was given at.
  const verdicts = json(await get(`/api/v1/assets/${assetId}/verdicts`, { headers }));
  assert.deepEqual(
    verdicts.items.map((v) => [v.verdict, v.reviewPointId, v.expiresAt]),
    [['approved', point, '2099-01-01T00:00:00.000Z']],
    JSON.stringify(verdicts),
  );
  const done = await poll(
    instance,
    (i) => i.state === 'completed' || i.state === 'failed',
    60_000,
    'the verdict never moved the instance',
  );
  assert.equal(done.state, 'completed', JSON.stringify(done));
  assert.equal(done.vars?.verdict, 'approved');
  const closed = await poll(
    async () => json(await get(`/api/v1/tasks/${task.id}`, { headers })),
    (t) => t.state === 'done',
    30_000,
    'the verdict never closed the task',
  );
  assert.deepEqual([closed.outcome, closed.closedBy], ['approved', me]);
});

test('smoke: EP-24.7 — two review points on one asset: the first passes it on, the last approves it', async () => {
  // Decided 2026-11-06: every point's verdict is retained and moves its own step; only the
  // approving point (by default the last) approves the asset. On a live cluster: a ready asset, a
  // workflow reviewing it at two points; the first task says it only passes the asset on, the
  // approval given there with `final: false` leaves it `ready`, and the second task — approving —
  // approves it. Both verdicts are in its history; the instance completes with both outcomes.
  const token = await seedToken();
  if (!token) return;
  const headers = { authorization: `Bearer ${token}`, 'content-type': 'application/json' };
  const poll = async (fn, done, budgetMs, what) => {
    const deadline = Date.now() + budgetMs;
    for (;;) {
      const value = await fn();
      if (done(value)) return value;
      assert.ok(Date.now() < deadline, `${what}: ${JSON.stringify(value)}`);
      await new Promise((resolve) => setTimeout(resolve, 500));
    }
  };
  const me = json(await get('/api/v1/users/me/effective-permissions', { headers })).subjectId;
  const created = await get('/api/v1/assets', {
    method: 'POST',
    headers,
    body: JSON.stringify({
      title: 'Smoke two-point review',
      mediaType: 'video',
      fileType: 'mp4',
      categoryId: await categoryFor(token),
    }),
  });
  assert.equal(created.status, 201, created.text);
  const assetId = json(created).id;
  const enqueued = await get('/api/v1/jobs', {
    method: 'POST',
    headers,
    body: JSON.stringify({ assetId, presetIds: ['proxy'], inputPath: 'samples/smoke.mp4' }),
  });
  assert.equal(enqueued.status, 202, enqueued.text);
  await poll(
    async () =>
      json(
        await get(`/api/v1/assets/${assetId}`, {
          headers: { ...headers, 'cache-control': 'no-cache' },
        }),
      ),
    (a) => a.hasRenditions === true,
    60_000,
    'the asset never got its rendition',
  );
  for (const step of ['process', 'ready']) {
    const res = await get(`/api/v1/assets/${assetId}/${step}`, { method: 'POST', headers });
    assert.equal(res.status, 200, `${step}: ${res.text}`);
  }

  const reviewAt = (point, variable) => ({
    id: `s_${point.replace(/-/g, '_')}`,
    kind: 'human-task',
    config: {
      taskType: 'approve',
      assignee: { userId: me },
      reviewPointId: point,
      output: { [`vars.${variable}`]: '= incoming.outcome' },
    },
  });
  const made = await get('/api/v1/workflows', {
    method: 'POST',
    headers,
    body: JSON.stringify({
      name: `smoke two-point review ${Date.now()}`,
      vars: [
        { name: 'first', type: 'string' },
        { name: 'last', type: 'string' },
      ],
      steps: [
        { id: 's_start', kind: 'start' },
        reviewAt('smoke-edit', 'first'),
        reviewAt('smoke-air', 'last'),
        { id: 's_end', kind: 'end' },
      ],
      transitions: [
        { id: 't1', from: 's_start', to: 's_smoke_edit' },
        { id: 't2', from: 's_smoke_edit', to: 's_smoke_air' },
        { id: 't3', from: 's_smoke_air', to: 's_end' },
      ],
    }),
  });
  assert.equal(made.status, 201, made.text);
  const w = json(made);
  const published = await get(`/api/v1/workflows/${w.id}/publish?revision=1`, {
    method: 'POST',
    headers,
  });
  assert.equal(published.status, 200, published.text);
  let started;
  const startBy = Date.now() + 60_000;
  for (;;) {
    started = await get('/api/v1/instances', {
      method: 'POST',
      headers,
      body: JSON.stringify({ workflowId: w.id, assetId }),
    });
    if (started.status !== 503 || Date.now() > startBy) break;
    await new Promise((resolve) => setTimeout(resolve, 2000));
  }
  assert.equal(started.status, 201, started.text);
  const instanceId = json(started).id;
  const taskAt = (point) =>
    poll(
      async () =>
        json(
          await get('/api/v1/inbox', { headers: { ...headers, 'cache-control': 'no-cache' } }),
        ).tasks.find((t) => t.workflowInstanceId === instanceId && t.reviewPointId === point),
      (t) => t !== undefined,
      60_000,
      `the review task at ${point} never reached the inbox`,
    );

  const first = await taskAt('smoke-edit');
  assert.equal(first.approving, false, 'the first point only passes the asset on');
  const passed = await get(`/api/v1/assets/${assetId}/approve`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ reviewPointId: 'smoke-edit', final: false }),
  });
  assert.equal(passed.status, 200, passed.text);
  assert.equal(json(passed).state, 'ready', 'a pass does not approve the asset');

  const last = await taskAt('smoke-air');
  assert.equal(last.approving, true, 'the last point approves');
  const approved = await get(`/api/v1/assets/${assetId}/approve`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ reviewPointId: 'smoke-air', expiresAt: null }),
  });
  assert.equal(approved.status, 200, approved.text);
  assert.equal(json(approved).state, 'approved');

  const verdicts = json(await get(`/api/v1/assets/${assetId}/verdicts`, { headers }));
  assert.deepEqual(
    verdicts.items.map((v) => [v.verdict, v.reviewPointId, v.final]),
    [
      ['approved', 'smoke-air', undefined],
      ['approved', 'smoke-edit', false],
    ],
    JSON.stringify(verdicts),
  );
  const done = await poll(
    () => get(`/api/v1/instances/${instanceId}`, { headers }).then((r) => json(r)),
    (i) => i.state === 'completed' || i.state === 'failed',
    60_000,
    'the verdicts never moved the instance',
  );
  assert.equal(done.state, 'completed', JSON.stringify(done));
  assert.deepEqual([done.vars?.first, done.vars?.last], ['approved', 'approved']);
  const history = await poll(
    async () => json(await get(`/api/v1/history/asset/${assetId}`, { headers })),
    (h) => h.revisions.some((r) => r.action === 'asset.reviewed'),
    30_000,
    'the pass never reached the audit history',
  );
  assert.ok(history.revisions.some((r) => r.action === 'asset.approved'));
});

test('smoke: EP-22.7 — the canonical preset, end to end: an upload starts it, MTS transcodes, a ready taken from the buffer, the review approved', async () => {
  // Phase 2's spine on a live cluster. The canonical preset is published (scoped by its trigger's
  // filter to one file name); a video is UPLOADED; RIM's ingest.accepted starts the instance as BMS;
  // its command step has MTS make the broadcast rendition from HSM's original; the asset is made
  // ready by hand while that runs — before the workflow waits, so the wait takes it from BMS's
  // buffer; the review is approved in MAM at its point, and the instance ends schedulable.
  const token = await seedToken();
  if (!token) return;
  const headers = { authorization: `Bearer ${token}`, 'content-type': 'application/json' };
  const fresh = { ...headers, 'cache-control': 'no-cache' };
  const poll = async (fn, done, budgetMs, what) => {
    const deadline = Date.now() + budgetMs;
    for (;;) {
      const value = await fn();
      if (done(value)) return value;
      assert.ok(Date.now() < deadline, `${what}: ${JSON.stringify(value)}`);
      await new Promise((resolve) => setTimeout(resolve, 500));
    }
  };
  const filename = `smoke-canonical-${Date.now()}.y4m`;
  const preset = JSON.parse(
    readFileSync(
      new URL(
        '../../docs/architecture/workflows/presets/canonical-ingest-to-air.workflow.json',
        import.meta.url,
      ),
      'utf8',
    ),
  );
  const steps = preset.steps.map((s) =>
    s.kind === 'start'
      ? {
          ...s,
          config: {
            trigger: { ...s.config.trigger, filter: `= incoming.filename = "${filename}"` },
          },
        }
      : s,
  );
  const made = await get('/api/v1/workflows', {
    method: 'POST',
    headers,
    body: JSON.stringify({
      name: `smoke canonical ${Date.now()}`,
      vars: preset.vars,
      steps,
      transitions: preset.transitions,
    }),
  });
  assert.equal(made.status, 201, made.text);
  const w = json(made);
  const published = await get(`/api/v1/workflows/${w.id}/publish?revision=1`, {
    method: 'POST',
    headers,
  });
  assert.equal(published.status, 200, published.text);

  // The upload — a real video, so the broadcast transcode has a picture.
  const clip = y4m(2);
  const upload = json(
    await get('/api/v1/uploads', {
      method: 'POST',
      headers,
      body: JSON.stringify({ filename, sizeBytes: clip.length }),
    }),
  );
  for (let n = 1; n <= upload.partCount; n++) {
    const part = clip.subarray((n - 1) * upload.partSizeBytes, n * upload.partSizeBytes);
    const put = await get(`/api/v1/uploads/${upload.uploadId}/parts/${n}`, {
      method: 'PUT',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/octet-stream' },
      body: part,
    });
    assert.equal(put.status, 204, put.text);
  }
  const completed = await get(`/api/v1/uploads/${upload.uploadId}/complete`, {
    method: 'POST',
    headers,
  });
  assert.equal(completed.status, 202, completed.text);
  const job = await poll(
    async () => json(await get(`/api/v1/ingest/${json(completed).id}`, { headers })),
    (j) => ['registered', 'rejected', 'quarantined'].includes(j.state),
    90_000,
    'the upload was never registered',
  );
  assert.equal(job.state, 'registered', JSON.stringify(job));
  const assetId = job.assetId;

  // ingest.accepted started the preset — as BMS, for this asset.
  const started = await poll(
    async () => json(await get(`/api/v1/instances?workflowId=${w.id}`, { headers })).items,
    (items) => items.length > 0,
    60_000,
    'ingest.accepted never started the preset',
  );
  assert.equal(started.length, 1, 'once per event');
  const [instance] = started;
  assert.deepEqual(
    [instance.startedBy, instance.triggeredBy?.event, instance.assetId],
    ['bms', 'ingest.accepted', assetId],
  );
  const read = () => get(`/api/v1/instances/${instance.id}`, { headers }).then((r) => json(r));

  // An editor makes the asset ready as soon as it can be — once MAM has its first renditions and it
  // is categorised — which is while the broadcast transcode may still be running.
  await poll(
    async () => json(await get(`/api/v1/assets/${assetId}`, { headers: fresh })),
    (a) => a.hasRenditions === true,
    120_000,
    'the asset never got its first renditions',
  );
  const patched = await get(`/api/v1/assets/${assetId}`, {
    method: 'PATCH',
    headers,
    body: JSON.stringify({ categoryId: await categoryFor(token) }),
  });
  assert.equal(patched.status, 200, patched.text);
  for (const step of ['process', 'ready']) {
    const res = await get(`/api/v1/assets/${assetId}/${step}`, { method: 'POST', headers });
    assert.equal(res.status, 200, `${step} failed: ${res.text}`);
  }

  // The broadcast rendition came back to the workflow, and the ready reached its wait.
  const atReview = await poll(
    read,
    (i) => i.currentSteps?.includes('s_review') || i.state === 'failed' || i.state === 'completed',
    180_000,
    'the instance never reached its review',
  );
  assert.deepEqual(atReview.currentSteps, ['s_review'], JSON.stringify(atReview));
  const approved = await get(`/api/v1/assets/${assetId}/approve`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ expiresAt: '2099-01-01T00:00:00.000Z', reviewPointId: 'pre-schedule' }),
  });
  assert.equal(approved.status, 200, `approve failed: ${approved.text}`);
  const ended = await poll(
    read,
    (i) => i.state === 'completed' || i.state === 'failed',
    60_000,
    'the verdict never ended the instance',
  );
  assert.deepEqual(
    [ended.state, ended.endStepId, ended.vars?.verdict],
    ['completed', 's_end_ok', 'approved'],
    JSON.stringify(ended),
  );
  assert.ok(
    ended.vars?.renditions?.some((r) => r.kind === 'broadcast'),
    `no broadcast rendition in the instance's vars: ${JSON.stringify(ended.vars)}`,
  );
  // EP-34.3: one active flow per trigger and scope — this run's goes, so the next run's can publish.
  const off = await get(`/api/v1/workflows/${w.id}/deactivate?revision=2`, {
    method: 'POST',
    headers,
  });
  assert.equal(off.status, 200, off.text);
});

test('smoke: EP-22.9 — a human step out of time takes its error path and its task is cancelled; a run nothing catches is listed failed', async () => {
  const token = await seedToken();
  if (!token) return;
  const headers = { authorization: `Bearer ${token}`, 'content-type': 'application/json' };
  const me = json(await get('/api/v1/users/me/effective-permissions', { headers })).subjectId;
  const poll = async (fn, done, budgetMs, what) => {
    const deadline = Date.now() + budgetMs;
    for (;;) {
      const value = await fn();
      if (done(value)) return value;
      assert.ok(Date.now() < deadline, `${what}: ${JSON.stringify(value)}`);
      await new Promise((resolve) => setTimeout(resolve, 500));
    }
  };
  const run = async (name, steps, transitions, vars) => {
    const made = await get('/api/v1/workflows', {
      method: 'POST',
      headers,
      body: JSON.stringify({ name: `${name} ${Date.now()}`, steps, transitions }),
    });
    assert.equal(made.status, 201, made.text);
    const w = json(made);
    const published = await get(`/api/v1/workflows/${w.id}/publish?revision=1`, {
      method: 'POST',
      headers,
    });
    assert.equal(published.status, 200, published.text);
    let started;
    const startBy = Date.now() + 60_000;
    for (;;) {
      started = await get('/api/v1/instances', {
        method: 'POST',
        headers,
        body: JSON.stringify({ workflowId: w.id, ...(vars ? { vars } : {}) }),
      });
      if (started.status !== 503 || Date.now() > startBy) break;
      await new Promise((resolve) => setTimeout(resolve, 2000));
    }
    assert.equal(started.status, 201, started.text);
    const id = json(started).id;
    return poll(
      () => get(`/api/v1/instances/${id}`, { headers }).then((r) => json(r)),
      (i) => i.state === 'completed' || i.state === 'failed',
      60_000,
      `${name} never ended`,
    );
  };

  // A review offered to the smoke user, with three seconds to be done: nobody does it.
  const late = await run(
    'smoke late review',
    [
      { id: 's_start', kind: 'start' },
      {
        id: 's_review',
        kind: 'human-task',
        timeout: 'PT3S',
        onError: { transitionTo: 's_late' },
        config: { taskType: 'review', assignee: { userId: me } },
      },
      { id: 's_end', kind: 'end' },
      { id: 's_late', kind: 'end', config: { status: 'late' } },
    ],
    [
      { id: 't1', from: 's_start', to: 's_review' },
      { id: 't2', from: 's_review', to: 's_end' },
    ],
  );
  assert.deepEqual([late.state, late.endStepId], ['completed', 's_late'], JSON.stringify(late));
  // The task left the inbox: BMS cancelled it, and an inbox lists open tasks only.
  const task = await poll(
    async () =>
      json(
        await get('/api/v1/inbox', { headers: { ...headers, 'cache-control': 'no-cache' } }),
      ).tasks.find((t) => t.workflowInstanceId === late.id) ?? 'gone',
    (t) => t === 'gone',
    30_000,
    'the timed-out task is still in the inbox',
  );
  assert.equal(task, 'gone');

  // A wait with no error path: the run fails, is alerted, and is in the operator's failed list.
  const failed = await run(
    'smoke lost wait',
    [
      { id: 's_start', kind: 'start' },
      {
        id: 's_ready',
        kind: 'wait-event',
        timeout: 'PT2S',
        config: { event: 'asset.ready', correlate: '= incoming.assetId = vars.assetId' },
      },
      { id: 's_end', kind: 'end' },
    ],
    [
      { id: 't1', from: 's_start', to: 's_ready' },
      { id: 't2', from: 's_ready', to: 's_end' },
    ],
    { assetId: '01H00000000000000000000000' },
  );
  assert.equal(failed.state, 'failed', JSON.stringify(failed));
  const listed = json(await get('/api/v1/instances?state=failed&limit=200', { headers }));
  assert.ok(
    listed.items.some((i) => i.id === failed.id),
    'the failed run is in the operator list',
  );
  // EP-25.5: its alert reaches the holders of ops:read — the smoke user among them — as one
  // notification resolved when the inbox is read.
  const alert = await poll(
    async () =>
      json(
        await get('/api/v1/inbox', { headers: { ...headers, 'cache-control': 'no-cache' } }),
      ).notifications.find((n) => n.type === 'alert' && n.subjectRef?.entityId === failed.id),
    (n) => n !== undefined,
    30_000,
    "the failed run's alert never reached the inbox",
  );
  assert.match(alert.title, /failed/);
});

test('smoke: EP-24.5/22.10 — a lapsed approval is swept to expired, its approver told, and a fresh review opens and re-approves it', async () => {
  // MAM's expiry sweep on a live cluster (review plan WS-D1, every 60 s): an asset approved to
  // expire in a few seconds becomes `expired` on the next tick, with `asset.expired` in its audit
  // history — and Notifications turns that into a re-review notification in the approver's inbox.
  // EP-22.10: the re-review preset (a copy filtered to this asset) starts on `asset.expired`, offers
  // a review at its own point, and the approval there makes the asset usable again.
  const token = await seedToken();
  if (!token) return;
  const headers = { authorization: `Bearer ${token}`, 'content-type': 'application/json' };
  const fresh = { ...headers, 'cache-control': 'no-cache' };
  const poll = async (fn, done, budgetMs, what) => {
    const deadline = Date.now() + budgetMs;
    for (;;) {
      const value = await fn();
      if (done(value)) return value;
      assert.ok(Date.now() < deadline, `${what}: ${JSON.stringify(value)}`);
      await new Promise((resolve) => setTimeout(resolve, 1000));
    }
  };
  const created = await get('/api/v1/assets', {
    method: 'POST',
    headers,
    body: JSON.stringify({
      title: 'Smoke expiry',
      mediaType: 'video',
      fileType: 'mp4',
      categoryId: await categoryFor(token),
    }),
  });
  assert.equal(created.status, 201, created.text);
  const assetId = json(created).id;
  const me = json(await get('/api/v1/users/me/effective-permissions', { headers })).subjectId;
  const preset = JSON.parse(
    readFileSync(
      new URL(
        '../../docs/architecture/workflows/presets/re-review-on-expiry.workflow.json',
        import.meta.url,
      ),
      'utf8',
    ),
  );
  const made = await get('/api/v1/workflows', {
    method: 'POST',
    headers,
    body: JSON.stringify({
      name: `smoke re-review ${Date.now()}`,
      vars: preset.vars,
      // Filtered to this asset, and offered to the smoke user (the preset offers it to `editor`, a
      // role the smoke user does not hold).
      steps: preset.steps.map((st) =>
        st.kind === 'start'
          ? {
              ...st,
              config: {
                trigger: { ...st.config.trigger, filter: `= incoming.assetId = "${assetId}"` },
              },
            }
          : st.kind === 'human-task'
            ? { ...st, config: { ...st.config, assignee: { userId: me } } }
            : st,
      ),
      transitions: preset.transitions,
    }),
  });
  assert.equal(made.status, 201, made.text);
  const reReview = json(made);
  const published = await get(`/api/v1/workflows/${reReview.id}/publish?revision=1`, {
    method: 'POST',
    headers,
  });
  assert.equal(published.status, 200, published.text);
  const enqueued = await get('/api/v1/jobs', {
    method: 'POST',
    headers,
    body: JSON.stringify({ assetId, presetIds: ['proxy'], inputPath: 'samples/smoke.mp4' }),
  });
  assert.equal(enqueued.status, 202, enqueued.text);
  await poll(
    async () => json(await get(`/api/v1/assets/${assetId}`, { headers: fresh })),
    (a) => a.hasRenditions === true,
    60_000,
    'the asset never got its rendition',
  );
  for (const step of ['process', 'ready']) {
    const res = await get(`/api/v1/assets/${assetId}/${step}`, { method: 'POST', headers });
    assert.equal(res.status, 200, `${step} failed: ${res.text}`);
  }
  const expiresAt = new Date(Date.now() + 3_000).toISOString();
  const approved = await get(`/api/v1/assets/${assetId}/approve`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ expiresAt }),
  });
  assert.equal(approved.status, 200, approved.text);
  assert.equal(json(approved).approvedBy, me, 'the approver is on the asset');

  const expired = await poll(
    async () => json(await get(`/api/v1/assets/${assetId}`, { headers: fresh })),
    (a) => a.state === 'expired',
    100_000,
    'the sweep never expired the asset',
  );
  assert.equal(expired.expiresAt, expiresAt);
  const history = await poll(
    async () => json(await get(`/api/v1/history/asset/${assetId}`, { headers })),
    (h) => h.revisions?.some((r) => r.action === 'asset.expired'),
    30_000,
    'the expiry never reached the audit history',
  );
  assert.deepEqual(history.revisions.at(-1).delta.state, { before: 'approved', after: 'expired' });
  const note = await poll(
    async () =>
      json(await get('/api/v1/inbox', { headers: fresh })).notifications.find(
        (n) => n.subjectRef?.entityId === assetId,
      ),
    (n) => n !== undefined,
    30_000,
    'the approver was never told to review it again',
  );
  assert.equal(note.type, 'asset.re-review-due');

  // EP-22.10: the re-review the expiry opened.
  const [instance] = await poll(
    async () => json(await get(`/api/v1/instances?workflowId=${reReview.id}`, { headers })).items,
    (items) => items.length > 0,
    30_000,
    'asset.expired never started the re-review',
  );
  assert.deepEqual([instance.assetId, instance.triggeredBy?.event], [assetId, 'asset.expired']);
  const task = await poll(
    async () =>
      json(await get('/api/v1/inbox', { headers: fresh })).tasks.find(
        (t) => t.workflowInstanceId === instance.id,
      ),
    (t) => t !== undefined,
    30_000,
    'the re-review task never reached the inbox',
  );
  assert.equal(task.reviewPointId, 're-review');
  const again = await get(`/api/v1/assets/${assetId}/approve`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ expiresAt: '2099-01-01T00:00:00.000Z', reviewPointId: 're-review' }),
  });
  assert.equal(again.status, 200, `re-approval failed: ${again.text}`);
  const ended = await poll(
    () => get(`/api/v1/instances/${instance.id}`, { headers }).then((r) => json(r)),
    (i) => i.state === 'completed' || i.state === 'failed',
    30_000,
    'the re-review never ended',
  );
  assert.deepEqual(
    [ended.state, ended.endStepId],
    ['completed', 's_end_yes'],
    JSON.stringify(ended),
  );
  // EP-34.3: one active flow per trigger and scope — this run's goes, so the next run's can publish.
  const off = await get(`/api/v1/workflows/${reReview.id}/deactivate?revision=2`, {
    method: 'POST',
    headers,
  });
  assert.equal(off.status, 200, off.text);
});

test('smoke: EP-25.4 — a message to a group is read by its members through the gateway; a role is not a recipient', async () => {
  // Notifications' messages on a live cluster: the smoke user makes a group, joins it, and messages
  // it; their own read — the group resolved through IAM's signed principals route — lists it once.
  const token = await seedToken();
  if (!token) return;
  const headers = { authorization: `Bearer ${token}`, 'content-type': 'application/json' };
  const me = json(await get('/api/v1/users/me/effective-permissions', { headers })).subjectId;
  const group = await get('/api/v1/groups', {
    method: 'POST',
    headers,
    body: JSON.stringify({ name: `smoke chat ${Date.now().toString(36)}` }),
  });
  assert.equal(group.status, 201, group.text);
  const groupId = json(group).id;
  const joined = await get(`/api/v1/groups/${groupId}/members`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ userId: me }),
  });
  assert.equal(joined.status, 204, joined.text);
  const body = `smoke message ${Date.now()}`;
  const sent = await get('/api/v1/messages', {
    method: 'POST',
    headers,
    body: JSON.stringify({ to: [{ kind: 'group', id: groupId }], body }),
  });
  assert.equal(sent.status, 201, sent.text);
  const message = json(sent);
  assert.deepEqual([message.from, message.to], [me, [{ kind: 'group', id: groupId }]]);
  const page = json(await get('/api/v1/messages?limit=200', { headers }));
  assert.equal(page.partial, false, 'IAM answered: the groups were resolved');
  assert.equal(page.items.filter((m) => m.id === message.id).length, 1);
  const role = await get('/api/v1/messages', {
    method: 'POST',
    headers,
    body: JSON.stringify({ to: [{ kind: 'role', id: 'viewer' }], body }),
  });
  assert.equal(role.status, 422, role.text);
});

test('smoke: EP-25.7 — a message is LIVE to the person it names, and to nobody else (held for security review)', async () => {
  // The personal domain on a live cluster: Notifications commits `inbox.changed` with the message,
  // the relay publishes it on atlas.<ch>.inbox.changed, and the WebSocket service delivers it only
  // to connections authenticated as `recipientUserId` — whatever anyone's grants. Two people of the
  // channel are made here: the recipient, and a bystander subscribed to the WHOLE channel.
  const token = await seedToken();
  if (!token) return;
  const headers = { authorization: `Bearer ${token}`, 'content-type': 'application/json' };
  const claims = JSON.parse(Buffer.from(token.split('.')[1], 'base64url').toString('utf8'));
  const person = async (username) => {
    const password = 'live-inbox-password-not-a-secret';
    const login = () =>
      get('/auth/login', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ username, password }),
      });
    let res = await login();
    if (res.status === 401) {
      const made = await get('/api/v1/users', {
        method: 'POST',
        headers,
        body: JSON.stringify({ username, password, name: username }),
      });
      assert.equal(made.status, 201, made.text);
      // Wide reads in the channel: the bystander could read nearly anything — but not this.
      const grant = await get(`/api/v1/users/${json(made).id}/assignments`, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          rule: {
            id: `live-${username}`,
            description: 'EP-25.7 smoke: a person of the channel',
            permissions: ['asset:read', 'schedule:read', 'logs:read'],
            scope: { channelIds: [claims.channelId] },
          },
        }),
      });
      assert.equal(grant.status, 201, grant.text);
      res = await login();
    }
    assert.equal(res.status, 200, res.text);
    const t = json(res).accessToken;
    return {
      token: t,
      id: JSON.parse(Buffer.from(t.split('.')[1], 'base64url').toString('utf8')).sub,
    };
  };
  const open = async (t, pattern) => {
    const socket = new WebSocket(`${WS_BASE}/ws?token=${encodeURIComponent(t)}`);
    const frames = [];
    socket.addEventListener('message', (e) => frames.push(JSON.parse(String(e.data))));
    await new Promise((resolve, reject) => {
      socket.addEventListener('open', resolve, { once: true });
      socket.addEventListener('error', () => reject(new Error('no socket')), { once: true });
    });
    socket.send(JSON.stringify({ type: 'subscribe', pattern }));
    assert.ok(
      await waitFor(() => frames.some((f) => f.type === 'subscribed' && f.subject === pattern)),
      `subscribe ${pattern}: ${JSON.stringify(frames)}`,
    );
    return { socket, frames };
  };
  const recipient = await person('live-recipient');
  const bystander = await person('live-bystander');
  const ch = claims.channelId;
  const theirs = await open(recipient.token, `atlas.${ch}.inbox.>`);
  const watching = await open(bystander.token, `atlas.${ch}.>`);
  const mine = await open(token, `atlas.${ch}.inbox.>`);
  try {
    const sent = await get('/api/v1/messages', {
      method: 'POST',
      headers,
      body: JSON.stringify({
        to: [{ kind: 'user', id: recipient.id }],
        body: `live ${Date.now()}`,
      }),
    });
    assert.equal(sent.status, 201, sent.text);
    const id = json(sent).id;
    const frameFor = (frames) =>
      frames.find((f) => f.type === 'event' && f.payload?.payload?.id === id);
    assert.ok(
      await waitFor(() => frameFor(theirs.frames), 30_000),
      'the recipient never got it live',
    );
    const frame = frameFor(theirs.frames);
    assert.equal(frame.subject, `atlas.${ch}.inbox.changed`);
    assert.deepEqual(
      [frame.payload.payload.recipientUserId, frame.payload.payload.kind],
      [recipient.id, 'message'],
    );
    assert.ok(!('body' in frame.payload.payload), 'what changed, never its content');
    assert.ok(await waitFor(() => frameFor(mine.frames), 30_000), "the sender's own tabs hear it");
    // Give the bystander every chance to have received it: it was published before both above.
    await new Promise((resolve) => setTimeout(resolve, 1000));
    assert.equal(
      watching.frames.filter((f) => f.type === 'event' && f.subject.split('.')[2] === 'inbox')
        .length,
      0,
      `a bystander subscribed to the whole channel received a personal frame: ${JSON.stringify(watching.frames)}`,
    );
  } finally {
    for (const s of [theirs, watching, mine]) s.socket.close();
  }
});

test('smoke: #833 — an audit record is never sent live, not even to someone who may read everything', async () => {
  // A person of this run's own who may READ everything in the channel, subscribed to all of it. The
  // audit record of a write crosses the same broker as the write's own event: the log has it, the
  // socket gets the event, and never the record.
  const token = await seedToken();
  if (!token) return;
  const headers = { authorization: `Bearer ${token}`, 'content-type': 'application/json' };
  const ch = JSON.parse(Buffer.from(token.split('.')[1], 'base64url').toString('utf8')).channelId;

  const username = `live-reader-${Date.now().toString(36)}`;
  const password = randomUUID();
  const made = await get('/api/v1/users', {
    method: 'POST',
    headers,
    body: JSON.stringify({ username, password, name: username }),
  });
  assert.equal(made.status, 201, made.text);
  const readerId = json(made).id;
  const grant = await get(`/api/v1/users/${readerId}/assignments`, {
    method: 'POST',
    headers,
    body: JSON.stringify({
      rule: {
        id: `smoke-${username}`,
        description: '#833 smoke: reads everything in the channel',
        permissions: ['*:read'],
        scope: { channelIds: [ch] },
      },
    }),
  });
  assert.equal(grant.status, 201, grant.text);
  const login = await get('/auth/login', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ username, password }),
  });
  assert.equal(login.status, 200, login.text);

  const socket = new WebSocket(
    `${WS_BASE}/ws?token=${encodeURIComponent(json(login).accessToken)}`,
  );
  const frames = [];
  socket.addEventListener('message', (e) => frames.push(JSON.parse(String(e.data))));
  try {
    await new Promise((resolve, reject) => {
      socket.addEventListener('open', resolve, { once: true });
      socket.addEventListener('error', () => reject(new Error('no socket')), { once: true });
    });
    const answer = async (pattern) => {
      socket.send(JSON.stringify({ type: 'subscribe', pattern }));
      const found = () => frames.find((f) => f.type !== 'event' && f.subject === pattern);
      await waitFor(() => found() !== undefined);
      return found()?.type;
    };
    assert.equal(await answer(`atlas.${ch}.>`), 'subscribed');
    assert.equal(await answer(`atlas.${ch}.audit.>`), 'error', 'refused when asked for by name');

    const create = async (title) => {
      const res = await get('/api/v1/assets', {
        method: 'POST',
        headers,
        body: JSON.stringify({
          title,
          mediaType: 'video',
          fileType: 'mxf',
          categoryId: await categoryFor(token),
        }),
      });
      assert.equal(res.status, 201, res.text);
      return json(res).id;
    };
    const first = await create('Smoke audited, not live');
    // The control: its audit record did cross the broker, because the log has it.
    const deadline = Date.now() + 20_000;
    let revisions = [];
    while (revisions.length === 0 && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 500));
      const res = await get(`/api/v1/history/asset/${first}`, { headers });
      assert.equal(res.status, 200, res.text);
      revisions = json(res).revisions;
    }
    assert.equal(revisions[0]?.action, 'asset.created', 'the audit record never reached the log');
    // A later write's event, so everything before it has been offered to this socket.
    const second = await create('Smoke audited, not live, again');
    const eventOf = (id) =>
      frames.some((f) => f.type === 'event' && f.payload?.payload?.assetId === id);
    assert.ok(await waitFor(() => eventOf(second), 30_000), 'the later event never arrived');
    assert.ok(eventOf(first), 'the first write’s own event is live');
    assert.deepEqual(
      frames.filter((f) => f.type === 'event' && f.subject.split('.')[2] === 'audit'),
      [],
      'an audit record was sent live',
    );
  } finally {
    socket.close();
    // Accounts are never deleted; this one is switched off.
    await get(`/api/v1/users/${readerId}`, {
      method: 'PATCH',
      headers,
      body: JSON.stringify({ state: 'disabled' }),
    });
  }
});

test('smoke: EP-38.1 — a rundown takes its stories in order; the change is live and in its history', async () => {
  // The Newsroom on the cluster: its schema in Postgres, its route through the gateway, its events
  // over the outbox to a socket, and its audit records in the log under `news:read`.
  const token = await seedToken();
  if (!token) return;
  const headers = { authorization: `Bearer ${token}`, 'content-type': 'application/json' };
  const ch = JSON.parse(Buffer.from(token.split('.')[1], 'base64url').toString('utf8')).channelId;
  const send = (method, path, body) =>
    get(path, { method, headers, ...(body ? { body: JSON.stringify(body) } : {}) });

  const socket = new WebSocket(`${WS_BASE}/ws?token=${encodeURIComponent(token)}`);
  const frames = [];
  socket.addEventListener('message', (e) => frames.push(JSON.parse(String(e.data))));
  try {
    await new Promise((resolve, reject) => {
      socket.addEventListener('open', resolve, { once: true });
      socket.addEventListener('error', () => reject(new Error('no socket')), { once: true });
    });
    for (const noun of ['rundown', 'story']) {
      const pattern = `atlas.${ch}.${noun}.>`;
      socket.send(JSON.stringify({ type: 'subscribe', pattern }));
      assert.ok(
        await waitFor(() => frames.some((f) => f.type === 'subscribed' && f.subject === pattern)),
        `not subscribed to ${pattern}`,
      );
    }

    const day = new Date(Date.now() + 86_400_000).toISOString().slice(0, 10);
    const made = await send('POST', '/api/v1/rundowns', {
      title: 'Smoke at six',
      date: day,
      slotStart: `${day}T18:00:00.000Z`,
      plannedSec: 600,
    });
    assert.equal(made.status, 201, made.text);
    const { id } = json(made);
    const stories = [];
    for (const slug of ['SMOKE-A', 'SMOKE-B']) {
      const res = await send('POST', '/api/v1/stories', {
        slug,
        estDurationSec: 60,
        ...(slug === 'SMOKE-A' ? { rundownId: id } : {}),
      });
      assert.equal(res.status, 201, res.text);
      stories.push(json(res).id);
    }
    // B, which is in no rundown, comes in before A.
    const ordered = await send('PATCH', `/api/v1/rundowns/${id}/order`, {
      version: 2,
      orderedStoryIds: [...stories].reverse(),
    });
    assert.equal(ordered.status, 200, ordered.text);
    const read = json(await send('GET', `/api/v1/rundowns/${id}`));
    assert.deepEqual(
      read.stories.map((s) => s.slug),
      ['SMOKE-B', 'SMOKE-A'],
    );
    assert.deepEqual(read.timing, {
      plannedSec: 600,
      totalSec: 120,
      differenceSec: -480,
      untimedStories: 0,
    });
    const stale = await send('PATCH', `/api/v1/rundowns/${id}`, { version: 1, title: 'x' });
    assert.equal(stale.status, 409, stale.text);

    const live = (match) =>
      frames.some((f) => f.type === 'event' && match(f.payload?.payload ?? {}));
    assert.ok(
      await waitFor(() => live((p) => p.rundownId === id && p.version === 3), 30_000),
      'the new order never reached the socket',
    );
    assert.ok(
      await waitFor(() => live((p) => p.storyId === stories[1] && p.rundownId === id), 30_000),
      'nor did the story that came in',
    );

    const deadline = Date.now() + 20_000;
    let revisions = [];
    while (revisions.length < 3 && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 500));
      const res = await send('GET', `/api/v1/history/rundown/${id}`);
      assert.equal(res.status, 200, res.text);
      revisions = json(res).revisions;
    }
    assert.deepEqual(
      revisions.map((r) => r.action).sort(),
      ['rundown.created', 'rundown.updated', 'rundown.updated'],
      'its history never reached the log',
    );

    for (const story of stories) {
      const { version } = json(await send('GET', `/api/v1/stories/${story}`));
      const gone = await send('DELETE', `/api/v1/stories/${story}?version=${version}`);
      assert.equal(gone.status, 204, gone.text);
    }
    const { version, orderedStoryIds } = json(await send('GET', `/api/v1/rundowns/${id}`));
    assert.deepEqual(orderedStoryIds, [], 'a deleted story leaves its rundown');
    const gone = await send('DELETE', `/api/v1/rundowns/${id}?version=${version}`);
    assert.equal(gone.status, 204, gone.text);
  } finally {
    socket.close();
  }
});

test('smoke: EP-38.2 — a journalist is given a story, writes it, cannot approve it, and is told when it comes back', async () => {
  // Two people and three services: Newsroom asks IAM whether the assignee may write, the starter
  // role says what a journalist may do, and Notifications hears the story's own event.
  const token = await seedToken();
  if (!token) return;
  const as = (bearer) => async (method, path, body) => {
    const res = await get(path, {
      method,
      headers: { authorization: `Bearer ${bearer}`, 'content-type': 'application/json' },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
    return { status: res.status, text: res.text, body: res.text === '' ? undefined : json(res) };
  };
  const desk = as(token);
  const username = `reporter-${Date.now().toString(36)}`;
  const password = randomUUID();
  const person = await desk('POST', '/api/v1/users', { username, password, name: username });
  assert.equal(person.status, 201, person.text);
  const reporterId = person.body.id;
  try {
    const refused = await desk('POST', '/api/v1/stories', {
      slug: 'SMOKE',
      assignee: '01H00000000000000000000000',
    });
    assert.equal(refused.status, 422, 'nobody has that id');
    const grant = await desk('POST', `/api/v1/users/${reporterId}/assignments`, {
      roleId: 'editor',
    });
    assert.equal(grant.status, 201, grant.text);
    const login = await desk('POST', '/auth/login', { username, password });
    assert.equal(login.status, 200, login.text);
    const reporter = as(login.body.accessToken);

    const made = await desk('POST', '/api/v1/stories', { slug: 'SMOKE', assignee: reporterId });
    assert.equal(made.status, 201, made.text);
    const url = `/api/v1/stories/${made.body.id}`;
    const mine = await reporter('GET', '/api/v1/stories?assignee=me');
    assert.deepEqual(
      mine.body.items.map((s) => s.id),
      [made.body.id],
    );

    const told = async (type) => {
      const deadline = Date.now() + 30_000;
      for (;;) {
        const inbox = await reporter('GET', '/api/v1/inbox');
        assert.equal(inbox.status, 200, inbox.text);
        const found = inbox.body.notifications.find(
          (n) => n.type === type && n.subjectRef?.entityId === made.body.id,
        );
        if (found || Date.now() > deadline) return found;
        await new Promise((resolve) => setTimeout(resolve, 500));
      }
    };
    assert.match((await told('story.assigned'))?.title ?? 'never told', /SMOKE/);

    let version = 1;
    const move = async (who, to, reason) => {
      const res = await who('POST', `${url}/status`, { version, to, reason });
      if (res.status === 200) version = res.body.version;
      return res;
    };
    assert.equal((await move(reporter, 'writing')).status, 200);
    assert.equal((await move(reporter, 'review')).status, 200);
    assert.equal((await move(reporter, 'ready')).status, 403, 'who writes does not approve');
    assert.equal((await move(desk, 'writing', 'No second source')).status, 200);
    assert.match((await told('story.returned'))?.title ?? 'never told', /No second source/);
    assert.equal((await move(reporter, 'review')).status, 200);
    const approved = await move(desk, 'ready');
    assert.equal(approved.status, 200, approved.text);
    assert.equal(approved.body.status, 'ready');
    const gone = await desk('DELETE', `${url}?version=${version}`);
    assert.equal(gone.status, 204, gone.text);
  } finally {
    // Accounts are never deleted; this one is switched off.
    await desk('PATCH', `/api/v1/users/${reporterId}`, { state: 'disabled' });
  }
});

test('smoke: EP-38.3 — a script is written by paragraph: a stale save is shown the other text, who is there is live, and an approval closes it', async () => {
  // What only the cluster has: presence over core NATS to a socket, the script's history in the log,
  // and a reading speed written through the gateway that re-times what Newsroom answers.
  const token = await seedToken();
  if (!token) return;
  const headers = { authorization: `Bearer ${token}`, 'content-type': 'application/json' };
  const ch = JSON.parse(Buffer.from(token.split('.')[1], 'base64url').toString('utf8')).channelId;
  const send = async (method, path, body) => {
    const res = await get(path, {
      method,
      headers,
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
    return { status: res.status, text: res.text, body: res.text === '' ? undefined : json(res) };
  };
  const socket = new WebSocket(`${WS_BASE}/ws?token=${encodeURIComponent(token)}`);
  const frames = [];
  socket.addEventListener('message', (e) => frames.push(JSON.parse(String(e.data))));
  const speed = '/api/v1/settings/newsroom/readingSpeed';
  let speedSet;
  try {
    await new Promise((resolve, reject) => {
      socket.addEventListener('open', resolve, { once: true });
      socket.addEventListener('error', () => reject(new Error('no socket')), { once: true });
    });
    for (const pattern of [`atlas.${ch}.story.>`, `live.${ch}.story.presence`]) {
      socket.send(JSON.stringify({ type: 'subscribe', pattern }));
      assert.ok(
        await waitFor(() => frames.some((f) => f.type === 'subscribed' && f.subject === pattern)),
        `not subscribed to ${pattern}`,
      );
    }
    const live = (match) =>
      waitFor(
        () => frames.some((f) => f.type === 'event' && match(f.payload?.payload ?? {})),
        30_000,
      );

    const made = await send('POST', '/api/v1/stories', { slug: 'SMOKE-SCRIPT' });
    assert.equal(made.status, 201, made.text);
    const storyId = made.body.id;
    const script = `/api/v1/scripts/${storyId}`;
    const text = Array.from({ length: 60 }, () => 'word').join(' ');
    const added = await send('POST', `${script}/paragraphs`, { kind: 'read', text });
    assert.equal(added.status, 201, added.text);
    const paragraph = `${script}/paragraphs/${added.body.id}`;
    assert.ok(
      await live((p) => p.storyId === storyId && p.paragraphIds?.includes(added.body.id)),
      'the paragraph was never announced',
    );

    const sessionId = randomUUID();
    const here = { sessionId, paragraphId: added.body.id };
    const present = await send('POST', `${script}/presence`, here);
    assert.equal(present.status, 200, present.text);
    assert.ok(
      await live((p) => p.storyId === storyId && p.present?.[0]?.sessionId === sessionId),
      'who is there was never announced',
    );

    const before = (await send('GET', '/api/v1/settings/newsroom')).body.settings.find(
      (s) => s.key === 'readingSpeed',
    );
    const at = before.levels.channel?.version;
    speedSet = await send('PUT', at ? `${speed}?version=${at}` : speed, {
      level: 'channel',
      value: 120,
    });
    assert.equal(speedSet.status, 200, speedSet.text);
    assert.equal((await send('GET', script)).body.durationSec, 30);
    assert.equal((await send('GET', `/api/v1/stories/${storyId}`)).body.durationSec, 30);

    const saved = await send('PATCH', paragraph, { version: 1, text: 'The first of two.' });
    assert.equal(saved.status, 200, saved.text);
    const late = await send('PATCH', paragraph, { version: 1, text: 'The second of two.' });
    assert.equal(late.status, 409, late.text);
    assert.equal(late.body.details.current.text, 'The first of two.');

    const status = (to, version, more) =>
      send('POST', `/api/v1/stories/${storyId}/status`, { to, version, ...more });
    assert.equal((await status('writing', 1)).status, 200);
    assert.equal((await status('review', 2)).status, 200);
    assert.equal((await status('ready', 3, { scriptVersion: 1 })).status, 409, 'not what was read');
    const ready = await status('ready', 3, { scriptVersion: 2 });
    assert.equal(ready.status, 200, ready.text);
    const closed = await send('PATCH', paragraph, { version: 2, text: 'Too late.' });
    assert.equal(closed.status, 409, closed.text);

    const deadline = Date.now() + 20_000;
    let revisions = [];
    while (revisions.length < 2 && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 500));
      const res = await send('GET', `/api/v1/history/script/${storyId}`);
      assert.equal(res.status, 200, res.text);
      revisions = res.body.revisions;
    }
    assert.deepEqual(revisions.map((r) => r.action).sort(), ['script.created', 'script.updated']);
    const gone = await send('DELETE', `/api/v1/stories/${storyId}?version=4`);
    assert.equal(gone.status, 204, gone.text);
    assert.equal((await send('GET', script)).status, 404, 'the script went with its story');
  } finally {
    socket.close();
    const version = speedSet?.body?.levels?.channel?.version;
    if (version) await send('DELETE', `${speed}?level=channel&version=${version}`);
  }
});

test('smoke: EP-38.4 — a clip that is not approved is named in its story, until MAM approves it', async () => {
  // MAM's outbox to Newsroom's own record, over the broker: nobody asks MAM when a story is read.
  const token = await seedToken();
  if (!token) return;
  const headers = { authorization: `Bearer ${token}`, 'content-type': 'application/json' };
  const send = async (method, path, body) => {
    const res = await get(path, {
      method,
      headers,
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
    return { status: res.status, text: res.text, body: res.text === '' ? undefined : json(res) };
  };
  const asset = await send('POST', '/api/v1/assets', {
    title: 'Smoke clip',
    mediaType: 'video',
    fileType: 'mp4',
    durationSec: 20,
    categoryId: await categoryFor(token),
  });
  assert.equal(asset.status, 201, asset.text);
  const assetId = asset.body.id;
  const story = await send('POST', '/api/v1/stories', { slug: 'SMOKE-CLIP' });
  assert.equal(story.status, 201, story.text);
  const script = `/api/v1/scripts/${story.body.id}`;
  const clip = await send('POST', `${script}/paragraphs`, {
    kind: 'clip',
    mediaRef: { assetId, inSec: 0, outSec: 25 },
  });
  assert.equal(clip.status, 201, clip.text);
  const issues = async () => (await send('GET', `/api/v1/stories/${story.body.id}`)).body.issues;
  assert.deepEqual(await issues(), [{ paragraphId: clip.body.id, kind: 'not-approved', assetId }]);

  const rendered = await send('POST', '/api/v1/jobs', {
    assetId,
    presetIds: ['proxy'],
    inputPath: 'samples/smoke.mp4',
  });
  assert.equal(rendered.status, 202, rendered.text);
  const until = async (check, what) => {
    const deadline = Date.now() + 60_000;
    for (;;) {
      const value = await check();
      if (value) return value;
      assert.ok(Date.now() < deadline, what);
      await new Promise((resolve) => setTimeout(resolve, 500));
    }
  };
  await until(async () => {
    const res = await get(`/api/v1/assets/${assetId}`, {
      headers: { ...headers, 'cache-control': 'no-cache' },
    });
    return json(res).hasRenditions === true;
  }, 'the asset never got its rendition');
  for (const step of ['process', 'ready', 'approve']) {
    const res = await send('POST', `/api/v1/assets/${assetId}/${step}`);
    assert.equal(res.status, 200, `${step} failed: ${res.text}`);
  }
  const late = await until(async () => {
    const found = await issues();
    return found?.[0]?.kind === 'too-long' && found;
  }, 'the approval never reached Newsroom');
  assert.equal(typeof late[0].durationSec, 'number', 'the clip runs past its media');
  const cut = await send('PATCH', `${script}/paragraphs/${clip.body.id}`, {
    version: 1,
    mediaRef: { assetId, inSec: 0, outSec: 0.5 },
  });
  assert.equal(cut.status, 200, cut.text);
  assert.equal(await issues(), undefined, 'and now it can air');
  const gone = await send('DELETE', `/api/v1/stories/${story.body.id}?version=1`);
  assert.equal(gone.status, 204, gone.text);
});

test('smoke: EP-38.6 — a bulletin handed over is one live item with its clip inside; taken out of the schedule, it is a draft again', async () => {
  // Newsroom to Scheduling and back over the broker, twice: the hand-off and its answer, then a
  // change made in the schedule by hand.
  const token = await seedToken();
  if (!token) return;
  const headers = { authorization: `Bearer ${token}`, 'content-type': 'application/json' };
  const send = async (method, path, body) => {
    const res = await get(path, {
      method,
      headers,
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
    return { status: res.status, text: res.text, body: res.text === '' ? undefined : json(res) };
  };
  const { day, created } = await scheduleOnFreeDay(headers, { timezone: 'UTC' }, 1200, 365);
  assert.equal(created.status, 201, created.text);
  const schedule = `/api/v1/schedules/${json(created).id}`;
  // The clip that EP-38.4's test had approved, which Newsroom has heard of.
  const found = await send('GET', '/api/v1/assets?state=approved&order=desc&limit=200');
  const assetId = found.body.items.find((a) => a.title === 'Smoke clip')?.id;
  assert.ok(assetId, 'there is no approved clip');

  const made = await send('POST', '/api/v1/rundowns', {
    title: 'Smoke bulletin',
    date: day,
    slotStart: `${day}T18:00:00.000Z`,
    plannedSec: 600,
  });
  assert.equal(made.status, 201, made.text);
  const rundownId = made.body.id;
  const rundown = `/api/v1/rundowns/${rundownId}`;
  const story = await send('POST', '/api/v1/stories', { slug: 'SMOKE-AIR', rundownId });
  assert.equal(story.status, 201, story.text);
  const clip = await send('POST', `/api/v1/scripts/${story.body.id}/paragraphs`, {
    kind: 'clip',
    mediaRef: { assetId, inSec: 0, outSec: 0.4 },
  });
  assert.equal(clip.status, 201, clip.text);
  const early = await send('POST', `${rundown}/handoff`, { version: 2 });
  assert.equal(early.status, 409, early.text);
  assert.deepEqual(
    early.body.details.problems.map((p) => p.kind),
    ['not-ready'],
  );
  for (const [version, to] of [
    [1, 'writing'],
    [2, 'review'],
    [3, 'ready'],
  ]) {
    const moved = await send('POST', `/api/v1/stories/${story.body.id}/status`, {
      version,
      to,
      ...(to === 'ready' ? { scriptVersion: 1 } : {}),
    });
    assert.equal(moved.status, 200, moved.text);
  }

  // `since`: an answer to this hand-off, and not the one that was there before it.
  const became = async (state, since = 0) => {
    const deadline = Date.now() + 30_000;
    for (;;) {
      const { body } = await send('GET', rundown);
      if (body.handoff?.state === state && body.handoff.rundownVersion >= since) return body;
      assert.ok(Date.now() < deadline, `never ${state}: ${JSON.stringify(body.handoff)}`);
      await new Promise((resolve) => setTimeout(resolve, 500));
    }
  };
  for (const time of ['first', 'second']) {
    const { version } = (await send('GET', rundown)).body;
    const handed = await send('POST', `${rundown}/handoff`, { version });
    assert.equal(handed.status, 202, handed.text);
    const placed = await became('placed', version + 1);
    assert.equal(placed.state, 'ready');
    assert.equal(placed.handoff.changed, false);
    assert.equal(placed.handoff.placed.start, `${day}T18:00:00.000Z`);
    const reel = (await send('GET', `${schedule}/items`)).body;
    assert.deepEqual(
      reel.map((i) => [i.itemType, i.id === rundownId, i.parentItemId === rundownId, i.mediaId]),
      [
        ['live', true, false, undefined],
        ['media', false, true, assetId],
      ],
      `handed over the ${time} time`,
    );
  }

  const out = await send('DELETE', `${schedule}/items/${rundownId}`);
  assert.equal(out.status, 204, out.text);
  const draft = await became('removed');
  assert.equal(draft.state, 'draft');
  const gone = await send('DELETE', `${rundown}?version=${draft.version}`);
  assert.equal(gone.status, 204, gone.text);
  const last = await send('DELETE', `/api/v1/stories/${story.body.id}?version=5`);
  assert.equal(last.status, 204, last.text);
});

test('smoke: EP-38.7 — a rundown made from a template has its slot, its length and its stories', async () => {
  const token = await seedToken();
  if (!token) return;
  const headers = { authorization: `Bearer ${token}`, 'content-type': 'application/json' };
  const send = async (method, path, body) => {
    const res = await get(path, {
      method,
      headers,
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
    return { status: res.status, text: res.text, body: res.text === '' ? undefined : json(res) };
  };
  const template = await send('POST', '/api/v1/rundown-templates', {
    name: `Smoke ${randomUUID()}`,
    slotTime: '18:00',
    timezone: 'Europe/London',
    plannedSec: 900,
    stories: [{ slug: 'SMOKE-HEADLINES', estDurationSec: 45 }, { slug: 'SMOKE-WEATHER' }],
  });
  assert.equal(template.status, 201, template.text);
  const listed = await send('GET', '/api/v1/rundown-templates');
  assert.ok(listed.body.some((t) => t.id === template.body.id));
  const made = await send('POST', '/api/v1/rundowns', {
    templateId: template.body.id,
    date: '2028-07-14',
  });
  assert.equal(made.status, 201, made.text);
  const rundown = `/api/v1/rundowns/${made.body.id}`;
  const { title, slotStart, plannedSec, stories } = (await send('GET', rundown)).body;
  assert.deepEqual(
    [title, slotStart, plannedSec, stories.map((s) => s.slug)],
    [template.body.name, '2028-07-14T17:00:00.000Z', 900, ['SMOKE-HEADLINES', 'SMOKE-WEATHER']],
  );
  const gone = [`${rundown}?version=1`, ...stories.map((s) => `/api/v1/stories/${s.id}?version=2`)];
  for (const path of [...gone, `/api/v1/rundown-templates/${template.body.id}?version=1`]) {
    const res = await send('DELETE', path);
    assert.equal(res.status, 204, `${path}: ${res.text}`);
  }
});

test('smoke: EP-25.5 — an approval tells the asset’s creator, titled as the channel’s registry says', async () => {
  // The pipeline on a live cluster: the channel's `asset.approved` type is given a title (a CAS on
  // the version read), the smoke user creates and approves an asset, and their inbox — the
  // recipient re-checked against their own policy — holds the notification with that title.
  const token = await seedToken();
  if (!token) return;
  const headers = { authorization: `Bearer ${token}`, 'content-type': 'application/json' };
  const fresh = { ...headers, 'cache-control': 'no-cache' };
  const poll = async (fn, done, budgetMs, what) => {
    const deadline = Date.now() + budgetMs;
    for (;;) {
      const value = await fn();
      if (done(value)) return value;
      assert.ok(Date.now() < deadline, `${what}: ${JSON.stringify(value)}`);
      await new Promise((resolve) => setTimeout(resolve, 500));
    }
  };
  const types = json(await get('/api/v1/notification-types', { headers })).items;
  const approvedType = types.find((t) => t.key === 'asset.approved');
  assert.ok(approvedType, `no asset.approved type: ${JSON.stringify(types)}`);
  const title = `Smoke approved ${Date.now()} by {{approver}}`;
  const put = await get(
    `/api/v1/notification-types/asset.approved?version=${approvedType.version}`,
    {
      method: 'PUT',
      headers,
      body: JSON.stringify({ enabled: true, title: { en: title } }),
    },
  );
  assert.equal(put.status, 200, put.text);
  assert.equal(json(put).origin, 'channel');

  const created = await get('/api/v1/assets', {
    method: 'POST',
    headers,
    body: JSON.stringify({
      title: 'Smoke notified',
      mediaType: 'video',
      fileType: 'mp4',
      categoryId: await categoryFor(token),
    }),
  });
  assert.equal(created.status, 201, created.text);
  const assetId = json(created).id;
  const enqueued = await get('/api/v1/jobs', {
    method: 'POST',
    headers,
    body: JSON.stringify({ assetId, presetIds: ['proxy'], inputPath: 'samples/smoke.mp4' }),
  });
  assert.equal(enqueued.status, 202, enqueued.text);
  await poll(
    async () => json(await get(`/api/v1/assets/${assetId}`, { headers: fresh })),
    (a) => a.hasRenditions === true,
    60_000,
    'the asset never got its rendition',
  );
  for (const step of ['process', 'ready', 'approve']) {
    const res = await get(`/api/v1/assets/${assetId}/${step}`, { method: 'POST', headers });
    assert.equal(res.status, 200, `${step} failed: ${res.text}`);
  }
  const me = json(await get('/api/v1/users/me/effective-permissions', { headers })).subjectId;
  const note = await poll(
    async () =>
      json(await get('/api/v1/inbox', { headers: fresh })).notifications.find(
        (n) => n.type === 'asset.approved' && n.subjectRef?.entityId === assetId,
      ),
    (n) => n !== undefined,
    30_000,
    'the creator was never told',
  );
  assert.equal(note.title, title.replace('{{approver}}', me));
  const marked = await get(`/api/v1/notifications/${note.id}`, {
    method: 'PATCH',
    headers,
    body: JSON.stringify({ read: true }),
  });
  assert.equal(marked.status, 204, marked.text);
});

test('smoke: EP-25.6 — preferences through the gateway: a mandatory type stays on, an optional one is turned off and back', async () => {
  const token = await seedToken();
  if (!token) return;
  const headers = { authorization: `Bearer ${token}`, 'content-type': 'application/json' };
  const read = async () => json(await get('/api/v1/preferences', { headers }));
  const first = await read();
  assert.ok(first.items.some((i) => i.key === 'asset.re-review-due' && i.mandatory && i.on));
  const refused = await get(`/api/v1/preferences?version=${first.version}`, {
    method: 'PUT',
    headers,
    body: JSON.stringify({ types: { 'asset.re-review-due': false } }),
  });
  assert.equal(refused.status, 422, refused.text);
  const off = await get(`/api/v1/preferences?version=${first.version}`, {
    method: 'PUT',
    headers,
    body: JSON.stringify({ types: { 'message.mention': false } }),
  });
  assert.equal(off.status, 200, off.text);
  const saved = json(off);
  assert.deepEqual(
    saved.items.find((i) => i.key === 'message.mention'),
    { key: 'message.mention', on: false, defaultOn: true, mandatory: false, chosen: true },
  );
  const back = await get(`/api/v1/preferences?version=${saved.version}`, {
    method: 'PUT',
    headers,
    body: JSON.stringify({ types: {} }),
  });
  assert.equal(back.status, 200, back.text);
  assert.equal(json(back).items.find((i) => i.key === 'message.mention').on, true);
});

test('smoke: EP-23.1 — the designer’s palette through the gateway: every kind, self-contained, from the image’s own files', async () => {
  // The palette reads docs/architecture/workflows from BMS's image: this is what proves the image
  // carries it.
  const token = await seedToken();
  if (!token) return;
  const headers = { authorization: `Bearer ${token}` };
  const res = await get('/api/v1/workflows/palette', { headers });
  assert.equal(res.status, 200, res.text);
  const entries = json(res);
  assert.equal(entries.length, 9);
  assert.ok(!res.text.includes('$ref'), 'every config schema self-contained');
  assert.ok(
    entries
      .find((e) => e.kind === 'command')
      .choices.commands.some((c) => c.event === 'transcode.job.create'),
  );
});

test('smoke: EP-22.11 — the catalog: an active workflow is in it, deactivation waits for its instances', async () => {
  // A workflow's lifecycle on a live cluster (decided 2026-10-13): a first publish makes it active
  // and puts it in the catalog every client loads; deactivating it is refused while an instance is
  // still waiting, and allowed — taking it out of the catalog — once that instance has ended.
  const token = await seedToken();
  if (!token) return;
  const headers = { authorization: `Bearer ${token}`, 'content-type': 'application/json' };
  const created = await get('/api/v1/workflows', {
    method: 'POST',
    headers,
    body: JSON.stringify({
      name: `smoke lifecycle ${Date.now()}`,
      steps: [
        { id: 's_start', kind: 'start' },
        {
          id: 's_wait',
          kind: 'wait-event',
          config: { event: 'asset.approved', correlate: '= incoming.assetId = vars.assetId' },
        },
        { id: 's_end', kind: 'end' },
      ],
      transitions: [
        { id: 't1', from: 's_start', to: 's_wait' },
        { id: 't2', from: 's_wait', to: 's_end' },
      ],
    }),
  });
  assert.equal(created.status, 201, created.text);
  const w = json(created);
  assert.equal(w.state, 'draft');
  const published = await get(`/api/v1/workflows/${w.id}/publish?revision=1`, {
    method: 'POST',
    headers,
  });
  assert.equal(json(published).state, 'active', published.text);

  const catalog = await get('/api/v1/workflows/catalog', { headers });
  assert.equal(catalog.status, 200, catalog.text);
  assert.ok(
    json(catalog).items.some((i) => i.id === w.id),
    'an active workflow is in the catalog',
  );
  const etag = catalog.headers.get('etag');
  const unchanged = await get('/api/v1/workflows/catalog', {
    headers: { ...headers, 'if-none-match': etag },
  });
  assert.equal(unchanged.status, 304, 'the ETag comes back through the gateway');

  let started;
  const startBy = Date.now() + 60_000;
  for (;;) {
    started = await get('/api/v1/instances', {
      method: 'POST',
      headers,
      body: JSON.stringify({ workflowId: w.id }),
    });
    if (started.status !== 503 || Date.now() > startBy) break;
    await new Promise((resolve) => setTimeout(resolve, 2000));
  }
  assert.equal(started.status, 201, started.text);
  const { id } = json(started);
  const refused = await get(`/api/v1/workflows/${w.id}/deactivate?revision=2`, {
    method: 'POST',
    headers,
  });
  assert.equal(refused.status, 409, refused.text);
  assert.equal(json(refused).details.running, 1);

  const deadline = Date.now() + 60_000;
  for (;;) {
    const inst = json(await get(`/api/v1/instances/${id}`, { headers }));
    if (inst.currentSteps?.includes('s_wait')) break;
    if (Date.now() > deadline) assert.fail('the instance never reached its wait');
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
  await get(`/api/v1/instances/${id}/signal`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ stepId: 's_wait' }),
  });
  for (;;) {
    const inst = json(await get(`/api/v1/instances/${id}`, { headers }));
    if (inst.state === 'completed') break;
    if (Date.now() > deadline) assert.fail('the instance never ended');
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
  const off = await get(`/api/v1/workflows/${w.id}/deactivate?revision=2`, {
    method: 'POST',
    headers,
  });
  assert.equal(off.status, 200, off.text);
  assert.equal(json(off).state, 'inactive');
  const after = await get('/api/v1/workflows/catalog', { headers });
  assert.ok(
    !json(after).items.some((i) => i.id === w.id),
    'an inactive workflow leaves the catalog',
  );
});

test('smoke: EP-23.8 — a workflow exported as BPMN through the gateway imports back as a new draft; a foreign construct is named', async () => {
  // BMS's BPMN converter (EP-23.2) on a live cluster: the image carries bpmn-moddle and the atlas:
  // descriptor from docs/, and the gateway relays the XML both ways untouched.
  const token = await seedToken();
  if (!token) return;
  const auth = { authorization: `Bearer ${token}` };
  const preset = JSON.parse(
    readFileSync(
      new URL(
        '../../docs/architecture/workflows/presets/canonical-ingest-to-air.workflow.json',
        import.meta.url,
      ),
      'utf8',
    ),
  );
  // Never published — and its trigger would never fire if it were.
  const input = {
    name: `smoke bpmn ${Date.now()}`,
    vars: preset.vars,
    steps: preset.steps.map((s) =>
      s.kind === 'start'
        ? { ...s, config: { trigger: { ...s.config.trigger, filter: '= false' } } }
        : s,
    ),
    transitions: preset.transitions,
  };
  const created = await get('/api/v1/workflows', {
    method: 'POST',
    headers: { ...auth, 'content-type': 'application/json' },
    body: JSON.stringify(input),
  });
  assert.equal(created.status, 201, created.text);
  const w = json(created);

  const exported = await get(`/api/v1/workflows/${w.id}/export`, { headers: auth });
  assert.equal(exported.status, 200, exported.text);
  assert.match(exported.headers.get('content-type') ?? '', /^application\/xml/);
  assert.equal(
    (exported.text.match(/<bpmndi:BPMNShape /g) ?? []).length,
    input.steps.length,
    'a DI shape per step',
  );

  const imported = await get('/api/v1/workflows/import', {
    method: 'POST',
    headers: { ...auth, 'content-type': 'application/xml' },
    body: exported.text,
  });
  assert.equal(imported.status, 201, imported.text);
  const copy = json(imported);
  assert.notEqual(copy.id, w.id);
  assert.equal(copy.name, input.name);
  const layout = (steps) => steps.map((s) => `${s.id}@${s.position.x},${s.position.y}`).sort();
  assert.deepEqual(
    layout(copy.draft.steps),
    layout(input.steps),
    'the graph and its layout came back',
  );

  const refused = await get('/api/v1/workflows/import', {
    method: 'POST',
    headers: { ...auth, 'content-type': 'application/xml' },
    body: '<?xml version="1.0"?><bpmn:definitions xmlns:bpmn="http://www.omg.org/spec/BPMN/20100524/MODEL" id="d" targetNamespace="x"><bpmn:process id="p"><bpmn:inclusiveGateway id="ig"/></bpmn:process></bpmn:definitions>',
  });
  assert.equal(refused.status, 422, refused.text);
  const problem = json(refused);
  assert.equal(problem.details.code, 'UNSUPPORTED_BPMN');
  assert.deepEqual(
    problem.details.unsupported.map((u) => u.elementType),
    ['bpmn:InclusiveGateway'],
  );
});

test('smoke: EP-31 — a range copied onto another day: one audited write over the target version', async () => {
  // §3.7 on a live cluster: two days, a reel on the first, its first hour copied onto the second at
  // 20:00 by overwrite — the items re-timed with new ids, the target one version on, a stale
  // target version refused, and the copy in the target's audit history saying where it came from.
  const token = await seedToken();
  if (!token) return;
  const headers = { authorization: `Bearer ${token}`, 'content-type': 'application/json' };
  const made = async () => {
    const { day, created } = await scheduleOnFreeDay(headers, { timezone: 'UTC' }, 800, 365);
    assert.equal(created.status, 201, `create failed: ${created.text}`);
    return { day, schedule: json(created) };
  };
  const source = await made();
  const target = await made();
  const t0 = Date.parse(`${source.day}T06:00:00.000Z`);
  const at = (min) => new Date(t0 + min * 60_000).toISOString();
  const saved = await get(`/api/v1/schedules/${source.schedule.id}/items`, {
    method: 'PUT',
    headers,
    body: JSON.stringify([
      { seq: 0, start: at(0), durationSec: 1800, itemType: 'title', fixed: true },
      {
        seq: 1,
        start: at(30),
        durationSec: 1800,
        itemType: 'media',
        mediaId: '01H00000000000000000000000',
      },
      {
        seq: 2,
        start: at(60),
        durationSec: 1800,
        itemType: 'filler',
        mediaId: '01H00000000000000000000000',
      },
    ]),
  });
  assert.equal(saved.status, 200, `reel save failed: ${saved.text}`);

  const body = {
    from: at(0),
    to: at(60),
    targetScheduleId: target.schedule.id,
    targetVersion: target.schedule.version,
    at: `${target.day}T20:00:00.000Z`,
    mode: 'overwrite',
  };
  const copied = await get(`/api/v1/schedules/${source.schedule.id}/copy`, {
    method: 'POST',
    headers,
    body: JSON.stringify(body),
  });
  assert.equal(copied.status, 200, `copy failed: ${copied.text}`);
  const out = json(copied);
  assert.deepEqual([out.copied, out.removed, out.schedule.version], [2, 0, 2]);
  assert.deepEqual(
    out.items.map((i) => [i.seq, i.start, i.fixed]),
    [
      [0, `${target.day}T20:00:00.000Z`, true],
      [1, `${target.day}T20:30:00.000Z`, false],
    ],
  );

  const stale = await get(`/api/v1/schedules/${source.schedule.id}/copy`, {
    method: 'POST',
    headers,
    body: JSON.stringify(body),
  });
  assert.equal(stale.status, 409, `a stale target version must be refused: ${stale.text}`);

  const deadline = Date.now() + 20_000;
  let revisions = [];
  for (;;) {
    const res = await get(`/api/v1/history/schedule/${target.schedule.id}`, { headers });
    revisions = json(res).revisions ?? [];
    if (revisions.some((r) => r.action === 'schedule.copied') || Date.now() > deadline) break;
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
  const copy = revisions.find((r) => r.action === 'schedule.copied');
  assert.ok(copy, `the sink never saw the copy: ${JSON.stringify(revisions.map((r) => r.action))}`);
  assert.equal(copy.delta.copiedFrom.after.scheduleId, source.schedule.id);
});

test('smoke: EP-31 — validation reads MAM’s approvals off the bus, asks HSM what is online, and a clean reel is validated', async () => {
  // The whole of it on a live cluster: an asset made approvable the only way there is (a real
  // transcode gives it renditions), approved in MAM, the approval crossing the broker into
  // Scheduling's own record — and a reel validated against it, judged at air time, through the
  // gateway. A media id MAM never approved is named; so is a rendition HSM does not hold (asked
  // over the signed read route, hsm-read-keys); a clean reel moves the schedule to `validated`,
  // audited like any write.
  const token = await seedToken();
  if (!token) return;
  const headers = { authorization: `Bearer ${token}`, 'content-type': 'application/json' };
  const poll = async (fn, done, budgetMs, what) => {
    const deadline = Date.now() + budgetMs;
    for (;;) {
      const value = await fn();
      if (done(value)) return value;
      assert.ok(Date.now() < deadline, `${what}: ${JSON.stringify(value)}`);
      await new Promise((resolve) => setTimeout(resolve, 500));
    }
  };

  const created = await get('/api/v1/assets', {
    method: 'POST',
    headers,
    body: JSON.stringify({
      title: 'Smoke approval',
      mediaType: 'video',
      fileType: 'mp4',
      categoryId: await categoryFor(token),
    }),
  });
  assert.equal(created.status, 201, `asset create failed: ${created.text}`);
  const assetId = json(created).id;
  const enqueued = await get('/api/v1/jobs', {
    method: 'POST',
    headers,
    body: JSON.stringify({ assetId, presetIds: ['proxy'], inputPath: 'samples/smoke.mp4' }),
  });
  assert.equal(enqueued.status, 202, `enqueue failed: ${enqueued.text}`);
  await poll(
    async () =>
      json(
        await get(`/api/v1/assets/${assetId}`, {
          headers: { ...headers, 'cache-control': 'no-cache' },
        }),
      ),
    (a) => a.hasRenditions === true,
    60_000,
    'the asset never got its rendition',
  );
  for (const step of ['process', 'ready']) {
    const res = await get(`/api/v1/assets/${assetId}/${step}`, { method: 'POST', headers });
    assert.equal(res.status, 200, `${step} failed: ${res.text}`);
  }
  const approved = await get(`/api/v1/assets/${assetId}/approve`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ expiresAt: '2099-01-01T00:00:00.000Z' }),
  });
  assert.equal(approved.status, 200, `approve failed: ${approved.text}`);

  // A day of its own, a reel of the approved asset and one MAM has never heard of.
  const { day, created: made } = await scheduleOnFreeDay(headers, { timezone: 'UTC' }, 400, 365);
  assert.equal(made.status, 201, `schedule create failed: ${made.text}`);
  const schedule = json(made);
  const t0 = Date.parse(`${day}T06:00:00.000Z`);
  const at = (min) => new Date(t0 + min * 60_000).toISOString();
  const stranger = '01H00000000000000000000000';
  const reel = (items) =>
    get(`/api/v1/schedules/${schedule.id}/items`, {
      method: 'PUT',
      headers,
      body: JSON.stringify(items),
    });
  // The asset airs its proxy — the one rendition this test made, which MTS pushed to HSM.
  const ours = { seq: 0, start: at(0), durationSec: 1800, itemType: 'media', mediaId: assetId };
  const saved = await reel([
    { ...ours, renditionKind: 'proxy' },
    { seq: 1, start: at(30), durationSec: 600, itemType: 'media', mediaId: stranger },
  ]);
  assert.equal(saved.status, 200, `reel save failed: ${saved.text}`);
  const validate = async () => {
    const res = await get(`/api/v1/schedules/${schedule.id}/validate`, { method: 'POST', headers });
    assert.equal(res.status, 200, `validate failed: ${res.text}`);
    return json(res);
  };

  // The approval reaches Scheduling over the broker: until it does, both items are unapproved.
  const report = await poll(
    validate,
    (r) => r.issues.filter((i) => i.kind === 'approval').length === 1,
    30_000,
    'the approval never reached scheduling',
  );
  assert.equal(report.valid, false);
  assert.equal(report.state, 'draft');
  assert.deepEqual(report.unchecked, [], 'HSM was asked');
  const approval = report.issues.find((i) => i.kind === 'approval');
  assert.match(approval.message, new RegExp(`media ${stranger} has no approval from MAM yet`));
  // The stranger has no file at all; ours is in HSM, online.
  assert.deepEqual(
    report.issues.filter((i) => i.kind === 'availability').map((i) => i.itemId),
    [report.issues.find((i) => i.kind === 'approval').itemId],
  );

  // Ours alone, airing the broadcast rendition (the default) it was never given: not available.
  assert.equal((await reel([ours])).status, 200);
  const noBroadcast = await validate();
  assert.deepEqual(
    noBroadcast.issues.map((i) => [i.kind, i.severity]),
    [['availability', 'critical']],
  );
  assert.match(noBroadcast.issues[0].message, /broadcast rendition of \S+ is not in storage/);

  // Its proxy, tightly: clean — and the schedule is validated, audited as such.
  assert.equal((await reel([{ ...ours, renditionKind: 'proxy' }])).status, 200);
  const clean = await validate();
  assert.deepEqual([clean.valid, clean.state, clean.issues], [true, 'validated', []]);
  const history = await poll(
    async () => json(await get(`/api/v1/history/schedule/${schedule.id}`, { headers })),
    (h) => h.revisions.some((r) => r.action === 'schedule.validated'),
    20_000,
    'the sink never saw the validation',
  );
  const last = history.revisions.at(-1);
  assert.equal(last.action, 'schedule.validated');
  assert.deepEqual(last.delta.state, { before: 'draft', after: 'validated' });

  // Rights (EP-31): license the asset for only the first ten minutes of its half hour. The same
  // reel is now outside its rights — critical, and the validated schedule is a draft again.
  const licensed = await get('/api/v1/rights-windows', {
    method: 'POST',
    headers,
    body: JSON.stringify({ assetId, validFrom: at(0), validTo: at(10), territory: 'GB' }),
  });
  assert.equal(licensed.status, 201, `rights window failed: ${licensed.text}`);
  const window = json(licensed);
  try {
    const unlicensed = await validate();
    assert.deepEqual([unlicensed.valid, unlicensed.state], [false, 'draft']);
    assert.deepEqual(unlicensed.unchecked, []);
    assert.deepEqual(
      unlicensed.issues.map((i) => [i.kind, i.severity]),
      [['rights', 'critical']],
    );
  } finally {
    const removed = await get(`/api/v1/rights-windows/${window.id}?version=${window.version}`, {
      method: 'DELETE',
      headers,
    });
    assert.equal(removed.status, 204, `rights window delete failed: ${removed.text}`);
  }
});

test('smoke: EP-14 — HSM holds the renditions: placed signed, located through the gateway, and read back as an input', async () => {
  // ADR-0009 on a live cluster. MTS transcodes the sample clip and PUSHES each rendition to HSM,
  // signed over its checksum; HSM writes it to the online target, records it in the ledger and
  // announces file.placed. Through the gateway the asset's location lists the files with MTS's
  // checksums — HSM's own, of the bytes it wrote. Then a second job takes its INPUT from HSM (the
  // proxy), fetched to MTS's scratch: the read path, end to end.
  const token = await seedToken();
  if (!token) return;
  const headers = { authorization: `Bearer ${token}`, 'content-type': 'application/json' };
  const poll = async (fn, done, budgetMs, what) => {
    const deadline = Date.now() + budgetMs;
    for (;;) {
      const value = await fn();
      if (done(value)) return value;
      assert.ok(Date.now() < deadline, `${what}: ${JSON.stringify(value)}`);
      await new Promise((resolve) => setTimeout(resolve, 500));
    }
  };
  const created = await get('/api/v1/assets', {
    method: 'POST',
    headers,
    body: JSON.stringify({ title: 'Smoke HSM', mediaType: 'video', fileType: 'mp4' }),
  });
  assert.equal(created.status, 201, created.text);
  const assetId = json(created).id;
  const runJob = async (body) => {
    const res = await get('/api/v1/jobs', { method: 'POST', headers, body: JSON.stringify(body) });
    assert.equal(res.status, 202, `enqueue failed: ${res.text}`);
    return poll(
      async () => json(await get(`/api/v1/jobs/${json(res).id}`, { headers })),
      (job) => ['completed', 'dead-letter'].includes(job.state),
      90_000,
      'the job did not finish',
    );
  };

  const first = await runJob({ assetId, presetIds: ['proxy'], inputPath: 'samples/smoke.mp4' });
  assert.equal(first.state, 'completed', JSON.stringify(first));
  const [proxy] = first.renditions;
  assert.ok(
    proxy.path.startsWith(`${json(created).channelId}/${assetId}/proxy/`),
    `HSM's key, not MTS's work area: ${proxy.path}`,
  );

  const location = json(await get(`/api/v1/assets/${assetId}/location`, { headers }));
  assert.equal(location.length, 1, JSON.stringify(location));
  assert.deepEqual(
    [
      location[0].kind,
      location[0].storage.tier,
      location[0].storage.status,
      location[0].checksum.value,
    ],
    ['proxy', 'online', 'available', proxy.checksum.value],
    'the ledger holds the bytes MTS hashed',
  );
  assert.equal(location[0].storage.path, proxy.path);

  // The input from HSM: a thumbnail made FROM the proxy HSM holds.
  const second = await runJob({ assetId, presetIds: ['thumbnail'], inputFile: { kind: 'proxy' } });
  assert.equal(second.state, 'completed', JSON.stringify(second));
  const kinds = json(await get(`/api/v1/assets/${assetId}/location`, { headers })).map(
    (f) => f.kind,
  );
  assert.deepEqual(kinds.sort(), ['proxy', 'thumbnail']);

  // MAM's mirror took HSM's word (file.placed): the same path and checksum.
  const files = await poll(
    async () => json(await get(`/api/v1/assets/${assetId}/files`, { headers })),
    (list) => list.some((f) => f.kind === 'proxy' && f.storage.path === proxy.path),
    30_000,
    "MAM's mirror never took HSM's placement",
  );
  assert.equal(files.find((f) => f.kind === 'proxy').checksum.value, proxy.checksum.value);
});

test('smoke: EP-15.5 — an accepted upload becomes an asset: its original in HSM, the asset in MAM, its first rendition from MTS', async () => {
  // The whole ingest fan-out on a live cluster. A WAV is uploaded and accepted; RIM places it in
  // HSM as the asset's ORIGINAL (signed over the checksum it computed on receipt), marks the job
  // registered and announces ingest.accepted — the asset id is the job id. MAM creates the asset
  // from that; MTS queues its first rendition (audio-proxy, it is audio) from HSM's original.
  const token = await seedToken();
  if (!token) return;
  const headers = { authorization: `Bearer ${token}`, 'content-type': 'application/json' };
  const poll = async (fn, done, budgetMs, what) => {
    const deadline = Date.now() + budgetMs;
    for (;;) {
      const value = await fn();
      if (done(value)) return value;
      assert.ok(Date.now() < deadline, `${what}: ${JSON.stringify(value)}`);
      await new Promise((resolve) => setTimeout(resolve, 500));
    }
  };
  const wav = silentWav(2);
  const upload = json(
    await get('/api/v1/uploads', {
      method: 'POST',
      headers,
      body: JSON.stringify({ filename: 'Smoke Ingest.wav', sizeBytes: wav.length }),
    }),
  );
  const put = await get(`/api/v1/uploads/${upload.uploadId}/parts/1`, {
    method: 'PUT',
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/octet-stream' },
    body: wav,
  });
  assert.equal(put.status, 204, put.text);
  const completed = await get(`/api/v1/uploads/${upload.uploadId}/complete`, {
    method: 'POST',
    headers,
  });
  assert.equal(completed.status, 202, completed.text);
  const jobId = json(completed).id;

  const job = await poll(
    async () => json(await get(`/api/v1/ingest/${jobId}`, { headers })),
    (j) => j.state === 'registered' || j.state === 'rejected' || j.state === 'quarantined',
    60_000,
    'the job was never registered',
  );
  assert.equal(job.state, 'registered', JSON.stringify(job));
  assert.equal(job.assetId, jobId, 'the asset id is the job id');

  const asset = await poll(
    async () =>
      get(`/api/v1/assets/${job.assetId}`, {
        headers: { ...headers, 'cache-control': 'no-cache' },
      }),
    (res) => res.status === 200,
    30_000,
    'MAM never created the asset',
  );
  assert.deepEqual(
    [json(asset).title, json(asset).mediaType, json(asset).fileType, json(asset).state],
    ['Smoke Ingest', 'audio', 'wav', 'created'],
  );
  // EP-27.5: none of it is a person's — the name is the file's, the kind the probe's.
  assert.deepEqual(
    [json(asset).provenance?.title?.source, json(asset).provenance?.title?.by],
    ['technical', 'rim'],
    JSON.stringify(json(asset).provenance),
  );

  const location = json(await get(`/api/v1/assets/${job.assetId}/location`, { headers }));
  const original = location.find((f) => f.kind === 'original');
  assert.ok(original, `no original in HSM: ${JSON.stringify(location)}`);
  assert.equal(original.checksum.value, job.checksum, 'HSM holds the bytes RIM received');
  assert.equal(original.provenance?.producedBy, 'ingest');

  // MTS's first rendition, from HSM's original.
  const jobs = await poll(
    async () => json(await get(`/api/v1/jobs?assetId=${job.assetId}`, { headers })),
    (list) => list.some((j) => j.state === 'completed' || j.state === 'dead-letter'),
    90_000,
    'MTS never finished the first rendition',
  );
  const first = jobs.find((j) => j.state === 'completed');
  assert.ok(first, `the first rendition failed: ${JSON.stringify(jobs)}`);
  assert.deepEqual([first.presetIds, first.inputFile?.kind], [['audio-proxy'], 'original']);
  const kinds = json(await get(`/api/v1/assets/${job.assetId}/location`, { headers })).map(
    (f) => f.kind,
  );
  assert.deepEqual(kinds.sort(), ['original', 'proxy']);
});

test('smoke: EP-26.3/26.6/26.7 + ADR-0012 — an edit is listed, its proxy read through a signed URL, rendered by FFmpeg into the source’s next version; a render MTS refuses fails its project', async () => {
  // The render path on a live cluster (media-editor.md §5.1). A real video is uploaded and
  // becomes an asset with its original in HSM. An edit project cuts two spans of that original;
  // the render — asked to be the source's next version — is MTS cutting them out of HSM's copy with
  // FFmpeg and placing the result as a NEW asset's original. MAM makes that asset, linked into the
  // source's version chain, and MTS then gives it its own first renditions. A second render with a
  // profile that makes a still is refused by MTS and fails its project with the reason.
  const token = await seedToken();
  if (!token) return;
  const headers = { authorization: `Bearer ${token}`, 'content-type': 'application/json' };
  const fresh = { ...headers, 'cache-control': 'no-cache' };
  const poll = async (fn, done, budgetMs, what) => {
    const deadline = Date.now() + budgetMs;
    for (;;) {
      const value = await fn();
      if (done(value)) return value;
      assert.ok(Date.now() < deadline, `${what}: ${JSON.stringify(value)?.slice(0, 600)}`);
      await new Promise((resolve) => setTimeout(resolve, 500));
    }
  };

  // The source: 3 s of real video, ingested.
  const file = y4m(3);
  const upload = json(
    await get('/api/v1/uploads', {
      method: 'POST',
      headers,
      body: JSON.stringify({ filename: 'Smoke Edit Source.y4m', sizeBytes: file.length }),
    }),
  );
  const put = await get(`/api/v1/uploads/${upload.uploadId}/parts/1`, {
    method: 'PUT',
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/octet-stream' },
    body: file,
  });
  assert.equal(put.status, 204, put.text);
  const ingest = json(
    await get(`/api/v1/uploads/${upload.uploadId}/complete`, { method: 'POST', headers }),
  );
  const job = await poll(
    async () => json(await get(`/api/v1/ingest/${ingest.id}`, { headers })),
    (j) => ['registered', 'rejected', 'quarantined'].includes(j.state),
    60_000,
    'the source was never registered',
  );
  assert.equal(job.state, 'registered', JSON.stringify(job));
  const sourceId = job.assetId;
  await poll(
    async () => get(`/api/v1/assets/${sourceId}/files`, { headers: fresh }),
    (res) => res.status === 200 && json(res).some((f) => f.kind === 'original'),
    60_000,
    'MAM never recorded the source’s original',
  );

  // The edit: two spans of the original, rendered as the source's next version.
  const created = await get(`/api/v1/assets/${sourceId}/edit-projects`, {
    method: 'POST',
    headers,
  });
  assert.equal(created.status, 201, created.text);
  const project = json(created);
  // EP-26.3: the asset's projects are listed, so the editor reopens this one rather than starting
  // another.
  const listed = json(await get(`/api/v1/assets/${sourceId}/edit-projects`, { headers: fresh }));
  assert.deepEqual(
    listed.items.map((p) => p.id),
    [project.id],
  );
  const saved = await get(`/api/v1/edit-projects/${project.id}?version=${project.version}`, {
    method: 'PATCH',
    headers,
    body: JSON.stringify({
      timeline: {
        // EP-26.5: a filter on the first clip and a 0.2 s dissolve into the second — rendered by MTS's
        // xfade graph, so the edit is 0.8 + 0.4 − 0.2 = 1.0 s long.
        clips: [
          { renditionRef: 'original', inSec: 0.4, outSec: 1.2, filters: ['grayscale'] },
          {
            renditionRef: 'original',
            inSec: 2,
            outSec: 2.4,
            transitionIn: 'dissolve',
            transitionSec: 0.2,
          },
        ],
      },
      outputProfile: 'proxy',
    }),
  });
  assert.equal(saved.status, 200, saved.text);
  const rendering = await get(`/api/v1/edit-projects/${project.id}/render`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ targetAssetId: sourceId }),
  });
  assert.equal(rendering.status, 202, rendering.text);
  const outputAssetId = json(rendering).outputAssetId;
  assert.ok(outputAssetId, 'the asset the render becomes is named at once');

  const done = await poll(
    async () => json(await get(`/api/v1/edit-projects/${project.id}`, { headers: fresh })),
    (p) => p.state === 'rendered' || p.state === 'failed',
    120_000,
    'the render never finished',
  );
  assert.equal(done.state, 'rendered', JSON.stringify(done));
  assert.equal(done.versionRefused, undefined, JSON.stringify(done));

  const made = json(await get(`/api/v1/assets/${outputAssetId}`, { headers: fresh }));
  assert.deepEqual(
    [made.replacesId, made.mediaType, made.fileType, made.state],
    [sourceId, 'video', 'mp4', 'created'],
    JSON.stringify(made),
  );
  assert.ok(Math.abs(made.durationSec - 1.0) < 0.1, `the edit's length: ${made.durationSec}`);
  const chain = json(await get(`/api/v1/assets/${outputAssetId}/versions`, { headers: fresh }));
  assert.deepEqual(
    chain.items.map((a) => a.id),
    [sourceId, outputAssetId],
  );
  const location = json(await get(`/api/v1/assets/${outputAssetId}/location`, { headers }));
  const original = location.find((f) => f.kind === 'original');
  assert.ok(original, `no original in HSM: ${JSON.stringify(location)}`);
  assert.equal(original.provenance?.producedBy, 'editor');
  // …and its own first renditions, from that original.
  await poll(
    async () =>
      json(await get(`/api/v1/assets/${outputAssetId}/location`, { headers })).map((f) => f.kind),
    (kinds) => kinds.includes('proxy') && kinds.includes('thumbnail'),
    90_000,
    'the rendered asset never got its proxy and thumbnail',
  );

  // EP-26.3: every video's first renditions include the editing proxy — the source's too.
  await poll(
    async () =>
      json(await get(`/api/v1/assets/${sourceId}/location`, { headers })).map((f) =>
        f.variant ? `${f.kind}/${f.variant}` : f.kind,
      ),
    (kinds) => kinds.includes('proxy/edit'),
    90_000,
    'the source never got its editing proxy',
  );

  // ADR-0012 (EP-26.4's media path): MAM signs a URL to the editing proxy; the browser reads it
  // through the gateway with NO bearer — a range as a seek asks, the whole file as HSM holds it — and
  // a URL altered in any granted field is refused.
  const signed = await poll(
    async () => get(`/api/v1/assets/${sourceId}/files/proxy/url?variant=edit`, { headers: fresh }),
    (res) => res.status === 200,
    30_000,
    'MAM never signed a URL to the editing proxy (its file row not mirrored yet?)',
  );
  const { url: mediaUrl, expiresAt } = json(signed);
  assert.match(mediaUrl, new RegExp(`^/media/v1/${sourceId}/proxy\\?`));
  assert.ok(Date.parse(expiresAt) > Date.now(), expiresAt);
  const media = (path, init = {}) =>
    fetch(new URL(path, BASE), { ...init, signal: AbortSignal.timeout(TIMEOUT) });

  const seek = await media(mediaUrl, { headers: { range: 'bytes=0-99' } });
  assert.equal(seek.status, 206);
  assert.equal(seek.headers.get('content-type'), 'video/mp4');
  assert.equal(seek.headers.get('accept-ranges'), 'bytes');
  assert.match(seek.headers.get('content-range') ?? '', /^bytes 0-99\/\d+$/);
  assert.equal(seek.headers.get('x-content-type-options'), 'nosniff');
  assert.equal((await seek.arrayBuffer()).byteLength, 100);

  const whole = await media(mediaUrl);
  assert.equal(whole.status, 200);
  const bytes = Buffer.from(await whole.arrayBuffer());
  const editProxy = json(await get(`/api/v1/assets/${sourceId}/location`, { headers })).find(
    (f) => f.kind === 'proxy' && f.variant === 'edit',
  );
  assert.equal(
    createHash('sha256').update(bytes).digest('hex'),
    editProxy.checksum.value,
    'the bytes HSM holds, through the gateway, untouched',
  );
  // EP-26.4: the player's frame grid — MTS measured the editing proxy's rate, MAM mirrored it.
  const mirrored = json(await get(`/api/v1/assets/${sourceId}/files`, { headers: fresh })).find(
    (f) => f.kind === 'proxy' && f.variant === 'edit',
  );
  assert.ok(
    typeof mirrored?.frameRate === 'number' && mirrored.frameRate > 0,
    `the editing proxy names its frame rate: ${JSON.stringify(mirrored)}`,
  );
  const tampered = await media(mediaUrl.replace(`/${sourceId}/`, `/${outputAssetId}/`));
  assert.equal(tampered.status, 403, 'another asset under the same signature');
  assert.equal((await media(mediaUrl.split('&sig=')[0])).status, 403, 'unsigned');

  // A profile that makes a still: MTS refuses the command, and the project fails with why.
  const again = json(await get(`/api/v1/edit-projects/${project.id}`, { headers: fresh }));
  const stillSave = await get(`/api/v1/edit-projects/${project.id}?version=${again.version}`, {
    method: 'PATCH',
    headers,
    body: JSON.stringify({ timeline: again.timeline, outputProfile: 'thumbnail' }),
  });
  assert.equal(stillSave.status, 200, stillSave.text);
  const refused = await get(`/api/v1/edit-projects/${project.id}/render`, {
    method: 'POST',
    headers,
    body: JSON.stringify({}),
  });
  assert.equal(refused.status, 202, refused.text);
  const failed = await poll(
    async () => json(await get(`/api/v1/edit-projects/${project.id}`, { headers: fresh })),
    (p) => p.state !== 'rendering',
    60_000,
    'the refused render never failed its project',
  );
  assert.equal(failed.state, 'failed', JSON.stringify(failed));
  assert.equal(failed.failure?.code, 'COMMAND_REFUSED', JSON.stringify(failed));
  assert.match(failed.failure.message, /thumbnail/);
});

test('smoke: EP-16 — a real transcode: enqueued through the gateway, run by FFmpeg, announced, and mirrored into the asset’s files by MAM', async () => {
  // The path the FileRef mirror (EP-17.8) had never run on in a deployment, because nothing
  // produced `transcode.completed`: an asset in MAM, a job in MTS over its sample clip (the dev
  // overlay renders one into MTS's work area, since until HSM nothing can hand MTS an input), the
  // worker leasing it and running the real FFmpeg in the real image, the event crossing the
  // broker, and MAM's consumer turning it into file rows with the checksums MTS computed.
  const token = await seedToken();
  if (!token) return;
  const headers = { authorization: `Bearer ${token}`, 'content-type': 'application/json' };

  const created = await get('/api/v1/assets', {
    method: 'POST',
    headers,
    body: JSON.stringify({ title: 'Smoke transcode', mediaType: 'video', fileType: 'mp4' }),
  });
  assert.equal(created.status, 201, `asset create failed: ${created.text}`);
  const assetId = json(created).id;

  // Refused before anything is written: a path outside the work root, and one that is not there.
  const outside = await get('/api/v1/jobs', {
    method: 'POST',
    headers,
    body: JSON.stringify({ assetId, presetIds: ['proxy'], inputPath: '../../etc/passwd' }),
  });
  assert.equal(outside.status, 422, `expected the work-root refusal: ${outside.text}`);
  const missing = await get('/api/v1/jobs', {
    method: 'POST',
    headers,
    body: JSON.stringify({ assetId, presetIds: ['proxy'], inputPath: 'samples/not-there.mp4' }),
  });
  assert.equal(missing.status, 422, `expected the missing-input refusal: ${missing.text}`);

  const enqueued = await get('/api/v1/jobs', {
    method: 'POST',
    headers,
    body: JSON.stringify({
      assetId,
      // The broadcast rendition too (EP-16.3): an MPEG-2 4:2:2 MXF at 50 Mb/s, the real one.
      presetIds: ['proxy', 'thumbnail', 'broadcast'],
      inputPath: 'samples/smoke.mp4',
    }),
  });
  assert.equal(enqueued.status, 202, `enqueue failed: ${enqueued.text}`);
  const jobId = json(enqueued).id;

  // The worker polls its table once a second; a 3-second 320×240 clip encodes in well under that
  // on any runner. The budget is for a slow node, not a slow encoder.
  const deadline = Date.now() + 60_000;
  let job;
  for (;;) {
    const res = await get(`/api/v1/jobs/${jobId}`, { headers });
    assert.equal(res.status, 200, `job read failed: ${res.text}`);
    job = json(res);
    if (['completed', 'dead-letter'].includes(job.state) || Date.now() > deadline) break;
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
  assert.equal(job.state, 'completed', `the job did not complete: ${JSON.stringify(job)}`);
  assert.deepEqual(
    job.renditions.map((r) => r.kind),
    ['proxy', 'thumbnail', 'broadcast'],
  );
  for (const r of job.renditions) {
    assert.equal(r.checksum.algorithm, 'sha256');
    assert.match(r.checksum.value, /^[0-9a-f]{64}$/);
    assert.ok(r.sizeBytes > 0, `${r.kind} is not empty`);
  }

  // MAM's side of it, over the broker: the renditions are the asset's files now, with the SAME
  // checksums — the mirror copies what the producer computed rather than inventing its own.
  const mirrorDeadline = Date.now() + 30_000;
  let files = [];
  for (;;) {
    const res = await get(`/api/v1/assets/${assetId}/files`, { headers });
    assert.equal(res.status, 200, `files read failed: ${res.text}`);
    files = json(res);
    if (files.length >= 3 || Date.now() > mirrorDeadline) break;
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
  const byKind = Object.fromEntries(files.map((f) => [f.kind, f]));
  for (const r of job.renditions) {
    assert.ok(byKind[r.kind], `MAM has no ${r.kind} file for the asset: ${JSON.stringify(files)}`);
    assert.equal(
      byKind[r.kind].checksum.value,
      r.checksum.value,
      `${r.kind} checksum carried over`,
    );
  }

  // And the asset knows it has renditions — the mirror's bump, from transcode.completed. Polled:
  // since EP-14 the file rows ALSO arrive by HSM's file.placed, a separate consumer, so the rows
  // above can be there before transcode.completed has been applied (#375's first smoke run).
  const renditionsDeadline = Date.now() + 30_000;
  let hasRenditions = false;
  let mirrored;
  for (;;) {
    const asset = await get(`/api/v1/assets/${assetId}`, {
      headers: { ...headers, 'cache-control': 'no-cache' },
    });
    mirrored = json(asset);
    hasRenditions = mirrored.hasRenditions === true;
    if (hasRenditions || Date.now() > renditionsDeadline) break;
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
  assert.equal(hasRenditions, true, 'the asset never learned it has renditions');
  // EP-27.5: the asset was created with no duration, so the one FFmpeg measured fills it, in the
  // same write — stamped as MTS's measurement, not a person's.
  assert.ok(mirrored.durationSec > 0, `no measured duration: ${JSON.stringify(mirrored)}`);
  assert.deepEqual(
    [mirrored.provenance?.durationSec?.source, mirrored.provenance?.durationSec?.by],
    ['technical', 'mts'],
  );
  assert.equal(mirrored.provenance?.title?.source, 'user', 'the title is the person’s');
});

test('smoke: EP-16.4 — transcode progress arrives live on a real socket, from live.<channel>, kept by nothing', async () => {
  // Progress is its own kind of message (messaging §1.1): core NATS under `live.`, which no stream
  // captures and the audit sink never sees. This holds a socket open, subscribes to the channel's
  // progress, runs a real transcode, and waits for a frame naming the job — MTS → core NATS → the
  // WebSocket bridge's `live.>` subscription → the same tenant and permission gates as an event →
  // this socket. Nothing else can prove the four hops together.
  const token = await seedToken();
  if (!token) return;
  const headers = { authorization: `Bearer ${token}`, 'content-type': 'application/json' };
  const claims = JSON.parse(Buffer.from(token.split('.')[1], 'base64url').toString('utf8'));

  const socket = new WebSocket(`${WS_BASE}/ws?token=${encodeURIComponent(token)}`);
  const frames = [];
  socket.addEventListener('message', (event) => frames.push(JSON.parse(String(event.data))));
  try {
    await new Promise((resolve, reject) => {
      socket.addEventListener('open', resolve, { once: true });
      socket.addEventListener('error', () => reject(new Error(`no socket at ${WS_BASE}/ws`)), {
        once: true,
      });
      setTimeout(() => reject(new Error('socket did not open')), TIMEOUT).unref?.();
    });
    const pattern = `live.${claims.channelId}.transcode.progress`;
    socket.send(JSON.stringify({ type: 'subscribe', pattern }));
    assert.ok(
      await waitFor(() => frames.some((f) => f.type === 'subscribed' && f.subject === pattern)),
      `the live subscription was not confirmed: ${JSON.stringify(frames)}`,
    );

    const created = await get('/api/v1/assets', {
      method: 'POST',
      headers,
      body: JSON.stringify({ title: 'Smoke progress', mediaType: 'video', fileType: 'mp4' }),
    });
    assert.equal(created.status, 201, `asset create failed: ${created.text}`);
    const assetId = json(created).id;
    // The broadcast rendition: the heaviest preset, so FFmpeg reports at least one block.
    const enqueued = await get('/api/v1/jobs', {
      method: 'POST',
      headers,
      body: JSON.stringify({ assetId, presetIds: ['broadcast'], inputPath: 'samples/smoke.mp4' }),
    });
    assert.equal(enqueued.status, 202, `enqueue failed: ${enqueued.text}`);
    const jobId = json(enqueued).id;

    const heard = await waitFor(
      () =>
        frames.some(
          (f) =>
            f.type === 'event' &&
            f.subject === pattern &&
            f.payload?.type === 'transcode.progress' &&
            f.payload?.payload?.jobId === jobId,
        ),
      60_000,
    );
    assert.ok(heard, `no progress frame for job ${jobId}: ${JSON.stringify(frames.slice(-5))}`);
    const progress = frames.find((f) => f.payload?.payload?.jobId === jobId).payload.payload;
    assert.equal(progress.assetId, assetId);
    assert.ok(progress.percent >= 0 && progress.percent <= 100);
  } finally {
    socket.close();
  }
});

test('smoke: EP-16.6 — a channel profile is a preset id: written, run on the real FFmpeg (GPU fallback), then retired', async () => {
  // The registry on a real cluster: a channel administrator writes a STRUCTURED profile (no raw
  // arguments exist to write), a job names it, the worker compiles and runs it, and — asked for
  // NVENC on a node with no GPU — the rendition says the CPU made it. Then it is disabled, the
  // registry's only way to retire an entry. A stable id, so repeated runs replace rather than pile up.
  const token = await seedToken();
  if (!token) return;
  const headers = { authorization: `Bearer ${token}`, 'content-type': 'application/json' };
  const profile = {
    id: 'smoke-proxy',
    name: 'Smoke proxy',
    kind: 'proxy',
    container: 'mp4',
    video: { codec: 'h264', width: 640, height: 360, quality: 28, gpu: 'nvenc' },
    audio: { codec: 'aac', bitrateKbps: 96 },
    enabled: true,
  };

  // Create, or — on a cluster that has run this before — re-enable by replacing at the current version.
  let res = await get('/api/v1/profiles', {
    method: 'POST',
    headers,
    body: JSON.stringify(profile),
  });
  if (res.status === 409) {
    const current = json(await get('/api/v1/profiles/smoke-proxy', { headers }));
    res = await get('/api/v1/profiles/smoke-proxy', {
      method: 'PUT',
      headers,
      body: JSON.stringify({ ...profile, version: current.version }),
    });
  }
  assert.ok([200, 201].includes(res.status), `profile write failed: ${res.status} ${res.text}`);

  // What the grammar refuses never reaches FFmpeg: mp4 does not carry mpeg2.
  const bad = await get('/api/v1/profiles', {
    method: 'POST',
    headers,
    body: JSON.stringify({
      ...profile,
      id: 'smoke-bad',
      video: { ...profile.video, codec: 'mpeg2', gpu: 'none' },
    }),
  });
  assert.equal(bad.status, 422, `expected the grammar's refusal: ${bad.text}`);
  // A platform-wide profile needs an UNSCOPED config:admin; the seed account's is channel-scoped.
  const platform = await get('/api/v1/profiles', {
    method: 'POST',
    headers,
    body: JSON.stringify({ ...profile, id: 'smoke-platform', channelId: null }),
  });
  assert.equal(platform.status, 403, `expected the scope refusal: ${platform.text}`);

  const created = await get('/api/v1/assets', {
    method: 'POST',
    headers,
    body: JSON.stringify({ title: 'Smoke profile', mediaType: 'video', fileType: 'mp4' }),
  });
  const assetId = json(created).id;
  const enqueued = await get('/api/v1/jobs', {
    method: 'POST',
    headers,
    body: JSON.stringify({ assetId, presetIds: ['smoke-proxy'], inputPath: 'samples/smoke.mp4' }),
  });
  assert.equal(enqueued.status, 202, `enqueue failed: ${enqueued.text}`);
  const jobId = json(enqueued).id;

  const deadline = Date.now() + 60_000;
  let job;
  for (;;) {
    job = json(await get(`/api/v1/jobs/${jobId}`, { headers }));
    if (['completed', 'dead-letter'].includes(job.state) || Date.now() > deadline) break;
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
  assert.equal(
    job.state,
    'completed',
    `the profile's job did not complete: ${JSON.stringify(job)}`,
  );
  const rendition = job.renditions[0];
  assert.equal(rendition.presetId, 'smoke-proxy');
  assert.equal(rendition.kind, 'proxy');
  // The kind cluster has no GPU: the one-frame test said so, and the CPU encoded it.
  assert.equal(rendition.encoder, 'libx264');
  assert.equal(rendition.fallback, true);

  // Retired, never deleted: disabled, a custom id with nothing beneath it is unknown to a new job.
  const current = json(await get('/api/v1/profiles/smoke-proxy', { headers }));
  const disabled = await get('/api/v1/profiles/smoke-proxy', {
    method: 'PUT',
    headers,
    body: JSON.stringify({ ...profile, enabled: false, version: current.version }),
  });
  assert.equal(disabled.status, 200, `disable failed: ${disabled.text}`);
  const refused = await get('/api/v1/jobs', {
    method: 'POST',
    headers,
    body: JSON.stringify({ assetId, presetIds: ['smoke-proxy'], inputPath: 'samples/smoke.mp4' }),
  });
  assert.equal(refused.status, 422, `a disabled profile should be unknown: ${refused.text}`);
});

test('smoke: #260 — the category tree through the gateway: keys build paths, a move is audited, the browse filter follows it', async () => {
  const token = await seedToken();
  if (!token) return;
  const headers = { authorization: `Bearer ${token}`, 'content-type': 'application/json' };
  const run = `t${Date.now().toString(36)}`;
  const post = (path, body) => get(path, { method: 'POST', headers, body: JSON.stringify(body) });

  const root = await post('/api/v1/categories', {
    key: run,
    labels: { en: 'Smoke tree' },
    mediaAddable: false,
  });
  assert.equal(root.status, 201, root.text);
  const parent = json(root);
  assert.equal(parent.path, `/${run}/`);
  const child = json(
    await post('/api/v1/categories', {
      parentId: parent.id,
      key: 'clips',
      labels: { en: 'Clips' },
    }),
  );
  assert.equal(child.path, `/${run}/clips/`);
  const other = json(
    await post('/api/v1/categories', { key: `${run}-b`, labels: { en: 'Elsewhere' } }),
  );

  // A non-addable category and an unknown one are refused for an asset; the child takes it.
  const asset = (categoryId) =>
    post('/api/v1/assets', {
      title: 'In a category',
      mediaType: 'video',
      fileType: 'mxf',
      categoryId,
    });
  assert.equal((await asset(parent.id)).status, 422);
  assert.equal((await asset('01H00000000000000000000000')).status, 422);
  const filed = json(await asset(child.id));

  // A rename is compare-and-set on the version; a stale one is a 409.
  const renamed = await get(`/api/v1/categories/${child.id}?version=1`, {
    method: 'PATCH',
    headers,
    body: JSON.stringify({ labels: { en: 'Clips (renamed)' } }),
  });
  assert.equal(renamed.status, 200, renamed.text);
  const stale = await get(`/api/v1/categories/${child.id}?version=1`, {
    method: 'PATCH',
    headers,
    body: JSON.stringify({ sortOrder: 3 }),
  });
  assert.equal(stale.status, 409);

  // The browse filter: the parent's subtree holds the asset; after moving the child away, the
  // other category's does.
  const browse = async (id) =>
    json(await get(`/api/v1/assets?categoryId=${id}&subtree=true`, { headers })).items.map(
      (a) => a.id,
    );
  assert.deepEqual(await browse(parent.id), [filed.id]);
  const moved = await post(`/api/v1/categories/${child.id}/move`, {
    parentId: other.id,
    version: json(renamed).version,
  });
  assert.equal(moved.status, 200, moved.text);
  assert.equal(json(moved).path, `/${run}-b/clips/`);
  assert.deepEqual(await browse(parent.id), []);
  assert.deepEqual(await browse(other.id), [filed.id]);

  // The category's own history, read under taxonomy:read through the audit log.
  const deadline = Date.now() + 20_000;
  let revisions = [];
  for (;;) {
    const res = await get(`/api/v1/history/category/${child.id}`, { headers });
    assert.equal(res.status, 200, res.text);
    revisions = json(res).revisions;
    if (revisions.length >= 3 || Date.now() > deadline) break;
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
  assert.deepEqual(
    revisions.map((r) => r.action),
    ['category.created', 'category.updated', 'category.moved'],
  );
  assert.deepEqual(revisions[2].delta.path, {
    before: `/${run}/clips/`,
    after: `/${run}-b/clips/`,
  });
});

test('smoke: EP-28.2/28.3 — vocabularies and inheritance through the gateway: terms are named by id, an asset reads its chain’s values live, overrides and resets them', async () => {
  const token = await seedToken();
  if (!token) return;
  const headers = { authorization: `Bearer ${token}`, 'content-type': 'application/json' };
  const run = `i${Date.now().toString(36)}`;
  const send = (method, path, body) =>
    get(path, { method, headers, ...(body ? { body: JSON.stringify(body) } : {}) });

  // EP-28.3: the media-default fields hold TERM ids. Keys carry the run: a key is unique per
  // vocabulary and channel, and this cluster may have seen earlier runs.
  const term = async (vocabulary, key) => {
    const res = await send('POST', `/api/v1/vocabularies/${vocabulary}`, {
      key: `${run}-${key}`,
      labels: { en: key },
    });
    assert.equal(res.status, 201, res.text);
    return json(res);
  };
  const drama = await term('genre', 'drama');
  const period = await term('genre', 'period-drama');
  const comedy = await term('genre', 'comedy');
  const commissioned = await term('supply-type', 'commissioned');
  const live = json(await send('GET', '/api/v1/vocabularies/genre'));
  assert.ok(live.some((t) => t.id === drama.id));
  // Free text is refused: a term id is the only thing the field holds.
  const freeText = await send('POST', '/api/v1/assets', {
    title: 'Free text',
    mediaType: 'video',
    fileType: 'mxf',
    genre: 'drama',
  });
  assert.equal(freeText.status, 422, freeText.text);

  // A department setting a genre and a review policy; a season below it adding a supply type.
  const made = await send('POST', '/api/v1/categories', {
    key: run,
    labels: { en: 'Smoke drama' },
    mediaAddable: false,
    defaults: { genre: drama.id },
    reviewNeeded: true,
  });
  assert.equal(made.status, 201, made.text);
  const dept = json(made);
  const season = json(
    await send('POST', '/api/v1/categories', {
      parentId: dept.id,
      key: 'season-1',
      labels: { en: 'Season 1' },
      defaults: { supplyType: commissioned.id },
    }),
  );
  const created = await send('POST', '/api/v1/assets', {
    title: 'Inherits',
    mediaType: 'video',
    fileType: 'mxf',
    categoryId: season.id,
  });
  assert.equal(created.status, 201, created.text);
  const asset = json(created);
  const inherited = async () => json(await send('GET', `/api/v1/assets/${asset.id}/inherited`));

  let got = await inherited();
  assert.deepEqual(got.defaults.genre, {
    value: drama.id,
    from: { categoryId: dept.id, path: `/${run}/` },
  });
  assert.equal(got.defaults.supplyType.value, commissioned.id);
  assert.equal(got.policies.reviewNeeded.value, true);
  const seasonInherits = json(await send('GET', `/api/v1/categories/${season.id}/inherited`));
  assert.equal(seasonInherits.defaults.genre.from.path, `/${run}/`);

  // Live: the department's edit is the asset's value at once, the asset untouched.
  const edited = await send('PATCH', `/api/v1/categories/${dept.id}?version=${dept.version}`, {
    defaults: { genre: period.id },
  });
  assert.equal(edited.status, 200, edited.text);
  got = await inherited();
  assert.equal(got.defaults.genre.value, period.id);

  // The asset's own value overrides; `inherit` hands it back to the category.
  const own = json(await send('PATCH', `/api/v1/assets/${asset.id}`, { genre: comedy.id }));
  assert.equal(own.genre, comedy.id);
  assert.equal((await inherited()).defaults.genre, undefined);
  const reset = json(await send('PATCH', `/api/v1/assets/${asset.id}`, { inherit: ['genre'] }));
  assert.equal(reset.genre, undefined);
  assert.equal((await inherited()).defaults.genre.value, period.id);

  // EP-28.4: list defaults — a subject list and tags on the department reach the untagged asset;
  // the asset's own list, even empty, replaces the category's whole.
  const war = await term('subject', 'war');
  const lists = await send('PATCH', `/api/v1/categories/${dept.id}?version=${dept.version + 1}`, {
    defaults: { subjectIds: [war.id], tags: ['Archive'] },
  });
  assert.equal(lists.status, 200, lists.text);
  got = await inherited();
  assert.deepEqual(
    [got.defaults.subjectIds.value, got.defaults.tags.value],
    [[war.id], ['Archive']],
  );
  const none = json(await send('PATCH', `/api/v1/assets/${asset.id}`, { subjectIds: [] }));
  assert.deepEqual(none.subjectIds, []);
  assert.equal((await inherited()).defaults.subjectIds, undefined, 'an empty own list replaces');

  // EP-28.6: faceted search over the PROJECTED effective values. The department's genre reaches
  // the asset's facets through MAM's own consumer of taxonomy.updated — so poll for it.
  const facetDeadline = Date.now() + 20_000;
  let found = [];
  for (;;) {
    const res = await send('POST', '/api/v1/search', {
      facets: { genre: [period.id], category: [dept.id] },
    });
    assert.equal(res.status, 200, res.text);
    found = json(res).items.map((a) => a.id);
    if (found.includes(asset.id) || Date.now() > facetDeadline) break;
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
  assert.ok(found.includes(asset.id), 'found by the genre its category gives it');
  // EP-28.5: cast inherits PER ROLE — the department's producer reaches the asset, whose own
  // director replaces only the director.
  const role = async (key, roleClass) => {
    const res = await send('POST', '/api/v1/vocabularies/cast-role', {
      key: `${run}-${key}`,
      labels: { en: key },
      roleClass,
    });
    assert.equal(res.status, 201, res.text);
    return json(res);
  };
  const producer = await role('producer', 'crew');
  const director = await role('director', 'crew');
  const person = async (name) => {
    const res = await send('POST', '/api/v1/people', { name });
    assert.equal(res.status, 201, res.text);
    return json(res);
  };
  const [prod, dir] = [await person(`Prod ${run}`), await person(`Dir ${run}`)];
  const cast = await send('PATCH', `/api/v1/categories/${dept.id}?version=${dept.version + 2}`, {
    defaults: { cast: [{ personId: prod.id, roleId: producer.id }] },
  });
  assert.equal(cast.status, 200, cast.text);
  const ownCast = await send('PATCH', `/api/v1/assets/${asset.id}`, {
    cast: [{ personId: dir.id, roleId: director.id }],
  });
  assert.equal(ownCast.status, 200, ownCast.text);
  assert.deepEqual(
    (await inherited()).defaults.cast.map((e) => [e.personId, e.roleId, e.from.path]),
    [[prod.id, producer.id, `/${run}/`]],
  );
  const noClass = await send('POST', '/api/v1/vocabularies/cast-role', {
    key: `${run}-guest`,
    labels: { en: 'guest' },
  });
  assert.equal(noClass.status, 422, 'a cast role must say on-screen or crew');

  // A merge (EP-28.3): one audited write; a write naming the merged term is told the survivor.
  const merged = await send('POST', `/api/v1/vocabularies/genre/${comedy.id}/merge`, {
    into: drama.id,
    version: comedy.version,
  });
  assert.equal(merged.status, 200, merged.text);
  assert.equal(json(merged).replacedById, drama.id);
  const stale = await send('PATCH', `/api/v1/assets/${asset.id}`, { genre: comedy.id });
  assert.equal(stale.status, 422, stale.text);
  assert.match(json(stale).message ?? json(stale).detail, new RegExp(drama.id));
  const deadline = Date.now() + 20_000;
  let revisions = [];
  for (;;) {
    revisions =
      json(await send('GET', `/api/v1/history/vocabulary-term/${comedy.id}`)).revisions ?? [];
    if (revisions.some((r) => r.action === 'vocabulary-term.merged') || Date.now() > deadline)
      break;
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
  assert.deepEqual(
    revisions.map((r) => r.action),
    ['vocabulary-term.created', 'vocabulary-term.merged'],
    'the term’s history, read under taxonomy:read',
  );
});

test('smoke: field schemas are written under metadata:admin — the taxonomy keeper’s grant is not enough (decided 2026-11-06)', async () => {
  // HELD for the user's review with its PR (authorization input). The dev account holds
  // metadata:admin; a person of the same channel holding only taxonomy:admin is refused.
  const token = await seedToken();
  if (!token) return;
  const headers = { authorization: `Bearer ${token}`, 'content-type': 'application/json' };
  const claims = JSON.parse(Buffer.from(token.split('.')[1], 'base64url').toString('utf8'));
  const id = `smoke-${Date.now().toString(36)}`;
  const body = {
    id,
    mediaType: 'audio',
    fields: [{ name: 'smokeNote', label: 'Smoke note', type: 'string' }],
  };
  const written = await get('/api/v1/field-schemas', {
    method: 'PUT',
    headers,
    body: JSON.stringify(body),
  });
  assert.equal(written.status, 200, written.text);

  const username = 'schema-keeper';
  const password = 'schema-keeper-password-not-a-secret';
  const login = () =>
    get('/auth/login', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ username, password }),
    });
  let res = await login();
  if (res.status === 401) {
    const made = await get('/api/v1/users', {
      method: 'POST',
      headers,
      body: JSON.stringify({ username, password, name: 'Taxonomy keeper' }),
    });
    assert.equal(made.status, 201, made.text);
    const grant = await get(`/api/v1/users/${json(made).id}/assignments`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        rule: {
          id: 'schema-keeper',
          description: 'smoke: the category tree, not the field schemas',
          permissions: ['asset:read', 'taxonomy:read', 'taxonomy:admin'],
          scope: { channelIds: [claims.channelId] },
        },
      }),
    });
    assert.equal(grant.status, 201, grant.text);
    res = await login();
  }
  assert.equal(res.status, 200, res.text);
  const keeper = {
    authorization: `Bearer ${json(res).accessToken}`,
    'content-type': 'application/json',
  };
  const refused = await get('/api/v1/field-schemas', {
    method: 'PUT',
    headers: keeper,
    body: JSON.stringify({ ...body, id: `${id}-k` }),
  });
  assert.equal(refused.status, 403, refused.text);
  assert.match(refused.text, /metadata:admin/);
});

test('smoke: the state-counts aggregate answers, and is not read as an asset id', async () => {
  // Two things no unit test covers. The gateway routes `/api/v1/assets` by PREFIX, so this reaches
  // MAM only if that still holds for a deeper path; and `/assets/counts` must resolve to the static
  // route rather than being captured by `/assets/:id`, which is a property of Fastify's router and
  // therefore exactly the kind of thing that changes underneath you.
  const token = await seedToken();
  if (!token) {
    console.log('    (no seed account in this environment — skipping the counts path)');
    return;
  }

  const res = await get('/api/v1/assets/counts', {
    headers: { authorization: `Bearer ${token}` },
  });
  assert.equal(res.status, 200, `counts failed: ${res.text}`);

  const body = json(res);
  assert.ok(body.counts, 'the response must carry a counts object');
  // A 404 problem document would also be JSON, so assert the SHAPE rather than the status alone:
  // being answered by `/assets/:id` with "asset not found" is the failure this guards.
  for (const [state, n] of Object.entries(body.counts)) {
    assert.equal(typeof n, 'number', `count for "${state}" must be a number, got ${typeof n}`);
    assert.ok(Number.isInteger(n) && n >= 0, `count for "${state}" must be a non-negative integer`);
  }
});

test('smoke: EP-33.2 — a setting through the gateway: set for the channel, read back with its origin, audited, announced on the bus, reset', async () => {
  // MAM's first Tier-3 setting, `review.rejectedRetention` (FR-APP-8), over the whole spine: the
  // gateway's `/settings/mam` prefix, MAM's descriptor-validated write, the settings row with its
  // `audit.recorded` and `config.changed` in one transaction, the relay, the audit sink, and the
  // aggregated reference snapshot. Reset in `finally` so a run leaves the channel as it found it:
  // unset keeps rejected media, and the next run must not inherit a retention from this one.
  const token = await seedToken();
  if (!token) return;
  const headers = { authorization: `Bearer ${token}`, 'content-type': 'application/json' };
  const KEY = 'review.rejectedRetention';
  const read = async () => {
    const res = await get('/api/v1/settings/mam', { headers });
    assert.equal(res.status, 200, `settings read failed: ${res.text}`);
    const one = json(res).settings.find((s) => s.key === KEY);
    assert.ok(one, `${KEY} in MAM's settings`);
    return one;
  };

  const before = await read();
  assert.equal(before.descriptor.type, 'duration');
  assert.ok(
    before.writable.includes('channel'),
    `the smoke user administers ch12: ${JSON.stringify(before.writable)}`,
  );
  assert.equal(
    before.writable.includes('deployment'),
    false,
    'a channel grant does not reach the platform',
  );

  // A previous run may have left a row at this level (set or reset): name its version.
  const prior = before.levels.channel;
  const value = prior?.set && prior.value === 'P30D' ? 'P31D' : 'P30D';
  const versioned = (v) => (v === undefined ? '' : `?version=${v}`);
  let current = prior?.version;
  try {
    const put = await get(`/api/v1/settings/mam/${KEY}${versioned(current)}`, {
      method: 'PUT',
      headers,
      body: JSON.stringify({ level: 'channel', value }),
    });
    assert.equal(put.status, 200, `write failed: ${put.text}`);
    const written = json(put);
    current = written.levels.channel.version;
    assert.equal(written.resolved.value, value);
    assert.equal(written.resolved.origin, 'channel');
    assert.equal(current, (prior?.version ?? 0) + 1);
    const correlationId = put.headers.get('x-correlation-id');
    assert.ok(correlationId);

    // The same version again is stale; the platform's level is not the channel admin's; a value
    // the descriptor refuses is a 422 by key. None of them writes.
    const stale = await get(`/api/v1/settings/mam/${KEY}${versioned(prior?.version)}`, {
      method: 'PUT',
      headers,
      body: JSON.stringify({ level: 'channel', value: 'P1D' }),
    });
    assert.equal(stale.status, 409, stale.text);
    const platform = await get(`/api/v1/settings/mam/${KEY}`, {
      method: 'PUT',
      headers,
      body: JSON.stringify({ level: 'deployment', value: 'P1D' }),
    });
    assert.equal(platform.status, 403, platform.text);
    const invalid = await get(`/api/v1/settings/mam/${KEY}?version=${current}`, {
      method: 'PUT',
      headers,
      body: JSON.stringify({ level: 'channel', value: 'a month' }),
    });
    assert.equal(invalid.status, 422, invalid.text);

    // Its history, under the setting's own identity — the channel's level, not the platform's.
    const entityId = encodeURIComponent(`mam.${KEY}@channel:ch12`);
    // The record crosses the broker to logging's sink, so the history catches up — poll it.
    let history;
    let revision;
    for (const deadline = Date.now() + 20_000; ;) {
      history = json(await get(`/api/v1/history/setting/${entityId}`, { headers }));
      revision = history.revisions.find((r) => r.revision === current);
      if (revision || Date.now() > deadline) break;
      await new Promise((resolve) => setTimeout(resolve, 500));
    }
    assert.ok(revision, `revision ${current} in the history: ${JSON.stringify(history)}`);
    assert.equal(revision.action, 'setting.set');
    assert.equal(revision.delta.value.after, value);

    // Both envelopes the write committed, relayed and in the log under its correlation id.
    const deadline = Date.now() + 20_000;
    let types = [];
    for (;;) {
      const res = await get(`/api/v1/logs?correlationId=${encodeURIComponent(correlationId)}`, {
        headers: { authorization: `Bearer ${token}` },
      });
      if (res.status !== 503) assert.equal(res.status, 200, `browse failed: ${res.text}`);
      types =
        res.status === 200
          ? json(res)
              .items.map((e) => e.type)
              .sort()
          : [];
      if (types.length >= 2 || Date.now() > deadline) break;
      await new Promise((resolve) => setTimeout(resolve, 500));
    }
    assert.deepEqual(types, ['audit.recorded', 'config.changed']);

    // And the reference snapshot carries the resolved value (configuration §5 step 1).
    const snapshot = json(await get('/api/v1/reference', { headers }));
    assert.equal(snapshot.services.mam.settings[`mam.${KEY}`], value);
  } finally {
    if (current !== undefined) {
      const reset = await get(`/api/v1/settings/mam/${KEY}?level=channel&version=${current}`, {
        method: 'DELETE',
        headers,
      });
      assert.equal(reset.status, 200, `reset failed: ${reset.text}`);
      const after = json(reset);
      assert.notEqual(after.resolved.origin, 'channel', 'reset to inherited');
      assert.equal(after.levels.channel?.set ?? false, false);
    }
  }
});

test('smoke: EP-30.5 — a channel brand through the gateway to IAM: open to read, contrast-checked, audited, reset', async () => {
  // IAM serves the `studio` settings area (decided 2026-12-05): the gateway's `/settings/studio`
  // prefix to IAM, the settings table IAM was given, a channel accent written by the smoke user's
  // config:admin, an illegible one refused by its contrast, the audit record through IAM's relay
  // to logging's sink — reset in `finally`, so a run leaves Studio's own palette.
  const token = await seedToken();
  if (!token) return;
  const headers = { authorization: `Bearer ${token}`, 'content-type': 'application/json' };
  const KEY = 'brand.accentLight';
  const read = async () => {
    const res = await get('/api/v1/settings/studio', { headers });
    assert.equal(res.status, 200, `studio settings read failed: ${res.text}`);
    const one = json(res).settings.find((s) => s.key === KEY);
    assert.ok(one, `${KEY} in Studio's settings`);
    return one;
  };
  const before = await read();
  assert.ok(before.writable.includes('channel'), JSON.stringify(before.writable));
  const prior = before.levels.channel;
  const value = prior?.set && prior.value === '#7a1fa2' ? '#6a1b9a' : '#7a1fa2';
  const versioned = (v) => (v === undefined ? '' : `?version=${v}`);
  let current = prior?.version;
  try {
    const put = await get(`/api/v1/settings/studio/${KEY}${versioned(current)}`, {
      method: 'PUT',
      headers,
      body: JSON.stringify({ level: 'channel', value }),
    });
    assert.equal(put.status, 200, `write failed: ${put.text}`);
    current = json(put).levels.channel.version;
    assert.equal(json(put).resolved.value, value);

    // Yellow on white is illegible: refused by its contrast, with the reason by key.
    const illegible = await get(`/api/v1/settings/studio/${KEY}?version=${current}`, {
      method: 'PUT',
      headers,
      body: JSON.stringify({ level: 'channel', value: '#ffd400' }),
    });
    assert.equal(illegible.status, 422, illegible.text);
    assert.match(json(illegible).details.problems[0].message, /contrast/);

    const entityId = encodeURIComponent(`studio.${KEY}@channel:ch12`);
    let revision;
    for (const deadline = Date.now() + 20_000; ;) {
      const history = json(await get(`/api/v1/history/setting/${entityId}`, { headers }));
      revision = history.revisions.find((r) => r.revision === current);
      if (revision || Date.now() > deadline) break;
      await new Promise((resolve) => setTimeout(resolve, 500));
    }
    assert.ok(revision, `revision ${current} of the brand in the history`);
    assert.equal(revision.delta.value.after, value);
  } finally {
    if (current !== undefined) {
      const reset = await get(`/api/v1/settings/studio/${KEY}?level=channel&version=${current}`, {
        method: 'DELETE',
        headers,
      });
      assert.equal(reset.status, 200, `reset failed: ${reset.text}`);
      assert.notEqual(json(reset).resolved.origin, 'channel', "back to Studio's own");
    }
  }
});

test("smoke: EP-30.6 — a person's theme through the gateway: their own, no grant, reset", async () => {
  // `theme.mode` at the `user` level of IAM's `studio` area: written by the person for themselves,
  // resolved from `user`, and reset in `finally` so a run leaves the smoke user on the default.
  const token = await seedToken();
  if (!token) return;
  const headers = { authorization: `Bearer ${token}`, 'content-type': 'application/json' };
  const KEY = 'theme.mode';
  const res = await get('/api/v1/settings/studio', { headers });
  assert.equal(res.status, 200, res.text);
  const before = json(res).settings.find((s) => s.key === KEY);
  assert.ok(before?.writable.includes('user'), JSON.stringify(before?.writable));
  const prior = before.levels.user;
  const value = prior?.set && prior.value === 'high-contrast' ? 'dark' : 'high-contrast';
  let current = prior?.version;
  try {
    const put = await get(`/api/v1/settings/studio/${KEY}${current ? `?version=${current}` : ''}`, {
      method: 'PUT',
      headers,
      body: JSON.stringify({ level: 'user', value }),
    });
    assert.equal(put.status, 200, put.text);
    current = json(put).levels.user.version;
    assert.equal(json(put).resolved.value, value);
    assert.equal(json(put).resolved.origin, 'user');
    const unknown = await get(`/api/v1/settings/studio/${KEY}?version=${current}`, {
      method: 'PUT',
      headers,
      body: JSON.stringify({ level: 'user', value: 'sepia' }),
    });
    assert.equal(unknown.status, 422, unknown.text);
  } finally {
    if (current !== undefined) {
      const reset = await get(`/api/v1/settings/studio/${KEY}?level=user&version=${current}`, {
        method: 'DELETE',
        headers,
      });
      assert.equal(reset.status, 200, reset.text);
      assert.notEqual(json(reset).resolved.origin, 'user');
    }
  }
});

test("smoke: EP-30.7 — the person's workspace through the gateway to IAM: saved, read back, compare-and-set", async () => {
  // `/users/me/workspace` on the cluster: the smoke user's own, in the channel of the token. The
  // account is the one people sign in to Studio with, so the run puts back what it found.
  const token = await seedToken();
  if (!token) return;
  const headers = { authorization: `Bearer ${token}`, 'content-type': 'application/json' };
  const url = '/api/v1/users/me/workspace';
  const read = await get(url, { headers });
  assert.equal(read.status, 200, read.text);
  const prior = json(read);
  const empty = {
    v: 1,
    editors: { groups: [], activeGroupId: null },
    sideBar: { panelId: null, width: 240 },
  };
  const ours = { ...empty, sideBar: { panelId: 'media', width: 333 } };
  let version = prior.version;
  try {
    const put = await get(`${url}?version=${version}`, {
      method: 'PUT',
      headers,
      body: JSON.stringify({ layout: ours }),
    });
    assert.equal(put.status, 200, put.text);
    version = json(put).version;
    assert.equal(version, prior.version + 1);
    assert.deepEqual(json(await get(url, { headers })).layout, ours, 'read back as written');

    const stale = await get(`${url}?version=${prior.version}`, {
      method: 'PUT',
      headers,
      body: JSON.stringify({ layout: empty }),
    });
    assert.equal(stale.status, 409, stale.text);
    assert.equal(json(stale).details.version, version, 'the 409 names the current version');
  } finally {
    const back = await get(`${url}?version=${version}`, {
      method: 'PUT',
      headers,
      body: JSON.stringify({ layout: prior.layout ?? empty }),
    });
    assert.equal(back.status, 200, `restore failed: ${back.text}`);
  }
});

test('smoke: EP-33.4 — the media-type registry through the gateway: built-ins, a channel entry, an asset of it, the snapshot', async () => {
  // configuration-and-reference-data.md §12 on the cluster: the gateway's `/registries/media-type`
  // prefix to MAM, a channel entry of one handler, an asset written with it (and refused with a
  // key no entry has), the entry in the aggregated reference snapshot — then DISABLED, so a run
  // leaves pickers as it found them (entries are never deleted; the key is this run's own).
  const token = await seedToken();
  if (!token) return;
  const headers = { authorization: `Bearer ${token}`, 'content-type': 'application/json' };
  const registry = await get('/api/v1/registries/media-type', { headers });
  assert.equal(registry.status, 200, registry.text);
  const builtIns = json(registry)
    .entries.filter((e) => e.builtIn)
    .map((e) => e.key);
  assert.deepEqual(builtIns.sort(), ['audio', 'document', 'image', 'live-event', 'other', 'video']);

  const key = `smoke-${Date.now().toString(36)}`;
  const made = await get('/api/v1/registries/media-type', {
    method: 'POST',
    headers,
    body: JSON.stringify({ key, kind: 'video', labels: { en: 'Smoke promo' } }),
  });
  assert.equal(made.status, 201, made.text);
  try {
    const asset = await get('/api/v1/assets', {
      method: 'POST',
      headers,
      body: JSON.stringify({ title: 'smoke media type', mediaType: key, fileType: 'mxf' }),
    });
    assert.equal(asset.status, 201, asset.text);
    const refused = await get('/api/v1/assets', {
      method: 'POST',
      headers,
      body: JSON.stringify({ title: 'smoke', mediaType: 'no-such-type', fileType: 'mxf' }),
    });
    assert.equal(refused.status, 422, refused.text);
    assert.match(json(refused).message, /is not a media type of this channel/);

    const snapshot = json(await get('/api/v1/reference', { headers }));
    const offered = snapshot.services.mam.registries['media-type'].map((e) => e.key);
    assert.ok(offered.includes(key), `the snapshot offers ${key}: ${offered.join(', ')}`);
  } finally {
    const off = await get(`/api/v1/registries/media-type/${key}`, {
      method: 'PUT',
      headers,
      body: JSON.stringify({
        labels: { en: 'Smoke promo' },
        enabled: false,
        sortOrder: 100,
        version: 1,
      }),
    });
    assert.equal(off.status, 200, `registry cleanup failed: ${off.text}`);
  }
});

test('smoke: EP-31.10 — an export profile is checked against HSM’s allow-list, over the signed read', async () => {
  // The allow-list is HSM's deployment setting `export.destinations`: the dev account's
  // config:admin is CHANNEL-scoped, so it reads HSM's settings but cannot add a destination. A
  // profile naming a destination that is not on the list is then a 422 — which needs Scheduling to
  // have ASKED HSM over the signed read-only route; HSM unreachable, or a key it refuses, is a 503.
  const token = await seedToken();
  if (!token) return;
  const headers = { authorization: `Bearer ${token}`, 'content-type': 'application/json' };

  const settings = await get('/api/v1/settings/hsm', { headers });
  assert.equal(settings.status, 200, settings.text);
  assert.deepEqual(
    json(settings).settings.map((v) => v.key),
    [
      'export.concurrency',
      'export.destinations',
      'restore.concurrency',
      'sweep.cron',
      'sweep.everyDays',
      'sweep.throughputMBps',
    ],
  );
  const added = await get('/api/v1/settings/hsm/export.destinations', {
    method: 'PUT',
    headers,
    body: JSON.stringify({ level: 'deployment', value: 'smoke /storage/export/smoke ch12' }),
  });
  assert.equal(added.status, 403, `a channel's admin must not add a destination: ${added.text}`);

  const listed = await get('/api/v1/export-profiles', { headers });
  assert.equal(listed.status, 200, listed.text);
  assert.ok(Array.isArray(json(listed)), listed.text);

  const refused = await get('/api/v1/export-profiles', {
    method: 'POST',
    headers,
    body: JSON.stringify({
      name: `smoke ${Date.now()}`,
      format: 'mcrlist',
      destination: 'smoke-not-allowed',
      pathRewrite: { playoutRoot: '\\\\PLAYOUT01\\media', pathStyle: 'windows' },
    }),
  });
  assert.equal(refused.status, 422, `HSM must have been asked (503 if not): ${refused.text}`);
  assert.match(json(refused).message, /not an export destination for this channel/);

  // EP-31.7: what the channel's playout is, from Scheduling through the gateway.
  const playout = await get('/api/v1/settings/scheduling', { headers });
  assert.equal(playout.status, 200, playout.text);
  assert.deepEqual(
    json(playout).settings.map((v) => v.key),
    ['playout.audioOutputs', 'playout.tvFormat'],
  );
});

test('smoke: EP-34.4 — a workflow is duplicated through the gateway as a new draft naming its source', async () => {
  const token = await seedToken();
  if (!token) return;
  const headers = { authorization: `Bearer ${token}`, 'content-type': 'application/json' };
  const draft = {
    name: `smoke duplicate ${Date.now()}`,
    steps: [{ id: 's_start', kind: 'start', name: 'Start', position: { x: 0, y: 0 }, config: {} }],
    transitions: [],
  };
  const created = await get('/api/v1/workflows', {
    method: 'POST',
    headers,
    body: JSON.stringify(draft),
  });
  assert.equal(created.status, 201, created.text);
  const source = json(created);

  const copied = await get(`/api/v1/workflows/${source.id}/duplicate`, {
    method: 'POST',
    headers,
    body: JSON.stringify({}),
  });
  assert.equal(copied.status, 201, copied.text);
  const copy = json(copied);
  assert.notEqual(copy.id, source.id);
  assert.equal(copy.name, `${draft.name} (copy)`);
  assert.equal(copy.state, 'draft');
  assert.deepEqual(
    copy.draft.steps.map((s) => s.id),
    ['s_start'],
  );

  // The audit names where it came from.
  let revisions = [];
  const deadline = Date.now() + 20_000;
  while (Date.now() < deadline) {
    const res = await get(`/api/v1/history/workflow/${copy.id}`, { headers });
    if (res.status === 200 && json(res).revisions.length > 0) {
      revisions = json(res).revisions;
      break;
    }
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
  assert.equal(revisions[0]?.action, 'workflow.created', JSON.stringify(revisions));
  assert.deepEqual(revisions[0]?.delta?.duplicatedFrom?.after, {
    workflowId: source.id,
    version: 1,
  });
});

test('smoke: EP-34.2 — an upload naming a category is checked with MAM first, and its asset is filed there', async () => {
  // RIM asks MAM over the signed read (mam-read-keys) before any bytes: a category of the channel
  // the dev account may file in is a yes; a made-up one is MAM's 422, relayed. The asset MAM then
  // creates from ingest.accepted is in the category the upload named.
  const token = await seedToken();
  if (!token) return;
  const headers = { authorization: `Bearer ${token}`, 'content-type': 'application/json' };
  const categoryId = await categoryFor(token);

  const refused = await get('/api/v1/uploads', {
    method: 'POST',
    headers,
    body: JSON.stringify({ filename: 'x.wav', sizeBytes: 10, categoryId: 'no-such-category' }),
  });
  assert.equal(refused.status, 422, `MAM must have been asked (503 if not): ${refused.text}`);

  const wav = silentWav(1);
  const started = await get('/api/v1/uploads', {
    method: 'POST',
    headers,
    body: JSON.stringify({ filename: 'Smoke Category.wav', sizeBytes: wav.length, categoryId }),
  });
  assert.equal(started.status, 201, started.text);
  const upload = json(started);
  assert.equal(upload.categoryId, categoryId);
  const put = await get(`/api/v1/uploads/${upload.uploadId}/parts/1`, {
    method: 'PUT',
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/octet-stream' },
    body: wav,
  });
  assert.equal(put.status, 204, put.text);
  const completed = await get(`/api/v1/uploads/${upload.uploadId}/complete`, {
    method: 'POST',
    headers,
  });
  assert.equal(completed.status, 202, completed.text);

  const deadline = Date.now() + 60_000;
  let asset;
  for (;;) {
    const job = json(await get(`/api/v1/ingest/${json(completed).id}`, { headers }));
    assert.ok(!['rejected', 'quarantined'].includes(job.state), JSON.stringify(job));
    if (job.state === 'registered') {
      const res = await get(`/api/v1/assets/${job.assetId}`, { headers });
      if (res.status === 200) {
        asset = json(res);
        break;
      }
    }
    assert.ok(Date.now() < deadline, `never became an asset: ${JSON.stringify(job)}`);
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
  assert.equal(asset.categoryId, categoryId, JSON.stringify(asset));
});

test('smoke: EP-34.5 — an asset’s workflow runs, through the gateway', async () => {
  // The suite's earlier workflow tests run instances about uploaded assets; any one of them is an
  // asset whose position can be read. Its runs, and only its runs, come back by its id.
  const token = await seedToken();
  if (!token) return;
  const headers = { authorization: `Bearer ${token}` };
  const bad = await get('/api/v1/instances?assetId=not-a-ulid', { headers });
  assert.equal(bad.status, 422, bad.text);

  const recent = json(await get('/api/v1/instances?limit=50', { headers }));
  const withAsset = recent.items.find((i) => i.assetId);
  if (!withAsset) return; // a cluster with no asset-bound run yet has nothing to read
  const res = await get(`/api/v1/instances?assetId=${withAsset.assetId}`, { headers });
  assert.equal(res.status, 200, res.text);
  const runs = json(res).items;
  assert.ok(
    runs.some((r) => r.id === withAsset.id),
    `the run is listed by its asset: ${JSON.stringify(runs.map((r) => r.id))}`,
  );
  assert.ok(
    runs.every((r) => r.assetId === withAsset.assetId),
    'only that asset’s runs',
  );
  assert.ok(Array.isArray(withAsset.currentSteps), 'its position is on the run');
});

test('smoke: EP-34.6 — an escalation that fires notifies the assignee; the task is overdue in the inbox', async () => {
  // A human step for the smoke user, due and escalating in seconds, on the cluster's Temporal: BMS
  // announces the escalation, Notifications notifies (no `to`: the assignee), and the inbox flags
  // the task overdue and lists it under ?overdue=true. The step is signalled so the run ends.
  const token = await seedToken();
  if (!token) return;
  const headers = { authorization: `Bearer ${token}`, 'content-type': 'application/json' };
  const me = json(await get('/api/v1/users/me/effective-permissions', { headers })).subjectId;
  const created = await get('/api/v1/workflows', {
    method: 'POST',
    headers,
    body: JSON.stringify({
      name: `smoke escalation ${Date.now()}`,
      steps: [
        { id: 's_start', kind: 'start' },
        {
          id: 's_review',
          kind: 'human-task',
          config: {
            taskType: 'review',
            assignee: { userId: me },
            dueIn: 'PT1S',
            escalation: { after: 'PT2S', action: 'notify' },
          },
        },
        { id: 's_end', kind: 'end' },
      ],
      transitions: [
        { id: 't1', from: 's_start', to: 's_review' },
        { id: 't2', from: 's_review', to: 's_end' },
      ],
    }),
  });
  assert.equal(created.status, 201, created.text);
  const w = json(created);
  const published = await get(`/api/v1/workflows/${w.id}/publish?revision=1`, {
    method: 'POST',
    headers,
  });
  assert.equal(published.status, 200, published.text);
  let started;
  const startBy = Date.now() + 60_000;
  for (;;) {
    started = await get('/api/v1/instances', {
      method: 'POST',
      headers,
      body: JSON.stringify({ workflowId: w.id }),
    });
    if (started.status !== 503 || Date.now() > startBy) break;
    await new Promise((resolve) => setTimeout(resolve, 2000));
  }
  assert.equal(started.status, 201, started.text);
  const instanceId = json(started).id;

  const deadline = Date.now() + 60_000;
  let task;
  let escalated;
  for (;;) {
    const inbox = json(
      await get('/api/v1/inbox', { headers: { ...headers, 'cache-control': 'no-cache' } }),
    );
    task = inbox.tasks.find((t) => t.workflowInstanceId === instanceId);
    escalated =
      task &&
      inbox.notifications.find(
        (n) => n.type === 'task.escalated' && n.subjectRef?.entityId === task.id,
      );
    if (escalated && task.overdue) break;
    if (Date.now() > deadline) {
      assert.fail(`never escalated: ${JSON.stringify({ task, escalated })}`);
    }
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
  const overdue = json(await get('/api/v1/inbox?overdue=true', { headers })).tasks;
  assert.ok(
    overdue.some((t) => t.id === task.id),
    'listed under ?overdue=true',
  );
  assert.ok(
    overdue.every((t) => t.overdue === true),
    'and only overdue tasks',
  );

  const signalled = await get(`/api/v1/instances/${instanceId}/signal`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ stepId: 's_review', payload: { outcome: 'done' } }),
  });
  assert.equal(signalled.status, 202, signalled.text);
});

test('smoke: EP-34.3 — an upload filed in a category starts the flow scoped to it; a same-scope twin is refused', async () => {
  // A fresh category, a flow scoped to it (start → end, on ingest.accepted), and an upload that
  // names the category: BMS selects the scoped flow — more specific than any channel-wide one on
  // the cluster — and starts it for the asset. A second active flow for the same scope is a 409.
  const token = await seedToken();
  if (!token) return;
  const headers = { authorization: `Bearer ${token}`, 'content-type': 'application/json' };
  const key = `smoke-scope-${Date.now()}`;
  const made = await get('/api/v1/categories', {
    method: 'POST',
    headers,
    body: JSON.stringify({ key, labels: { en: 'Smoke scope' } }),
  });
  assert.equal(made.status, 201, made.text);
  const categoryId = json(made).id;
  const definition = (name) => ({
    name,
    scope: { categoryId },
    steps: [
      { id: 's_start', kind: 'start', config: { trigger: { event: 'ingest.accepted' } } },
      { id: 's_end', kind: 'end' },
    ],
    transitions: [{ id: 't1', from: 's_start', to: 's_end' }],
  });
  const publish = async (name) => {
    const created = json(
      await get('/api/v1/workflows', {
        method: 'POST',
        headers,
        body: JSON.stringify(definition(name)),
      }),
    );
    return {
      id: created.id,
      res: await get(`/api/v1/workflows/${created.id}/publish?revision=1`, {
        method: 'POST',
        headers,
      }),
    };
  };
  const scoped = await publish(`smoke scoped ${key}`);
  assert.equal(scoped.res.status, 200, scoped.res.text);
  const twin = await publish(`smoke twin ${key}`);
  assert.equal(twin.res.status, 409, twin.res.text);

  const wav = silentWav(1);
  const upload = json(
    await get('/api/v1/uploads', {
      method: 'POST',
      headers,
      body: JSON.stringify({ filename: `${key}.wav`, sizeBytes: wav.length, categoryId }),
    }),
  );
  const put = await get(`/api/v1/uploads/${upload.uploadId}/parts/1`, {
    method: 'PUT',
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/octet-stream' },
    body: wav,
  });
  assert.equal(put.status, 204, put.text);
  const completed = await get(`/api/v1/uploads/${upload.uploadId}/complete`, {
    method: 'POST',
    headers,
  });
  assert.equal(completed.status, 202, completed.text);

  const deadline = Date.now() + 60_000;
  let runs = [];
  for (;;) {
    runs = json(await get(`/api/v1/instances?workflowId=${scoped.id}`, { headers })).items;
    if (runs.length > 0) break;
    assert.ok(Date.now() < deadline, 'the scoped flow never started');
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
  const job = json(await get(`/api/v1/ingest/${json(completed).id}`, { headers }));
  assert.equal(runs[0].assetId, job.assetId, 'started for the uploaded asset');
});

test('smoke: EP-37.5/37.7 — a partner pulls an outbound feed with its key through the gateway, and the pull is a receipt', async () => {
  // The whole partner path on the cluster: the gateway's public /pub/ route forwarding the bearer
  // as the feed key, Integration opening the feed by its hash, and the receipt written to Postgres
  // before the answer — read back under feed:admin. A refused key is no receipt.
  const token = await seedToken();
  if (!token) return;
  const headers = { authorization: `Bearer ${token}`, 'content-type': 'application/json' };
  // Slugs are unique across the deployment and fixed, and a local cluster outlives a run.
  const slug = `smoke-epg-${Date.now().toString(36)}`;
  const created = await get('/api/v1/feeds/out', {
    method: 'POST',
    headers,
    body: JSON.stringify({ name: 'smoke EPG', slug, kind: 'epg-xmltv', enabled: true }),
  });
  assert.equal(created.status, 201, created.text);
  const feed = json(created);
  const issued = await get(`/api/v1/feeds/out/${feed.id}/keys`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ label: 'smoke partner' }),
  });
  assert.equal(issued.status, 201, issued.text);
  const { key, secret } = json(issued);

  const pulled = await get(`/pub/${slug}`, { headers: { authorization: `Bearer ${secret}` } });
  assert.equal(pulled.status, 200, pulled.text);
  assert.match(pulled.headers.get('content-type') ?? '', /xml/);
  assert.match(pulled.text, /<tv[\s>]/);

  const refused = await get(`/pub/${slug}`, { headers: { authorization: `Bearer ${secret}x` } });
  assert.equal(refused.status, 401, refused.text);

  const listed = await get(`/api/v1/feeds/out/${feed.id}/deliveries`, { headers });
  assert.equal(listed.status, 200, listed.text);
  const receipts = json(listed).items;
  assert.equal(receipts.length, 1, 'the pull the key opened, and not the refused one');
  assert.equal(receipts[0].kind, 'pull');
  assert.equal(receipts[0].keyId, key.id);
  assert.equal(receipts[0].status, 200);
  assert.equal(receipts[0].bytes, Buffer.byteLength(pulled.text, 'utf8'));

  // Left inert: the key revoked and the feed disabled (a feed is never deleted).
  const revoked = await get(`/api/v1/feeds/out/${feed.id}/keys/${key.id}/revoke`, {
    method: 'POST',
    headers: { authorization: headers.authorization },
  });
  assert.equal(revoked.status, 200, revoked.text);
  const disabled = await get(`/api/v1/feeds/out/${feed.id}`, {
    method: 'PUT',
    headers,
    body: JSON.stringify({
      name: 'smoke EPG',
      slug,
      kind: 'epg-xmltv',
      enabled: false,
      version: 1,
    }),
  });
  assert.equal(disabled.status, 200, disabled.text);
});

test('smoke: ADR-0013 — a service principal trades its client secret for a token and reads MAM under ITS OWN grant', async () => {
  // The whole path on the cluster: IAM's principal, secret and /auth/token through the gateway;
  // the gateway verifying a kind:service token; MAM resolving THAT principal's policy from IAM and
  // enforcing its predicate asset by asset. The principal holds asset:read on approved assets only,
  // so the draft the dev account makes here is invisible to it and visible to the dev account.
  const token = await seedToken();
  if (!token) return;
  const headers = { authorization: `Bearer ${token}`, 'content-type': 'application/json' };
  const channelId = JSON.parse(Buffer.from(token.split('.')[1], 'base64url').toString()).channelId;
  const username = `svc-smoke-${Date.now().toString(36)}`;

  const created = await get('/api/v1/users', {
    method: 'POST',
    headers,
    body: JSON.stringify({ username, kind: 'service' }),
  });
  assert.equal(created.status, 201, created.text);
  const principal = json(created);
  assert.equal(principal.kind, 'service');
  const grant = await get(`/api/v1/users/${principal.id}/assignments`, {
    method: 'POST',
    headers,
    body: JSON.stringify({
      rule: {
        id: 'smoke-approved-reads',
        permissions: ['asset:read'],
        scope: { channelIds: [channelId], states: ['approved'] },
      },
    }),
  });
  assert.equal(grant.status, 201, grant.text);
  const issued = await get(`/api/v1/users/${principal.id}/client-secrets`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ label: 'smoke' }),
  });
  assert.equal(issued.status, 201, issued.text);
  const { clientSecret } = json(issued);

  const refused = await get('/auth/token', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      clientId: principal.id,
      clientSecret: `asc_${'A'.repeat(43)}`,
      channelId,
    }),
  });
  assert.equal(refused.status, 401, refused.text);
  const minted = await get('/auth/token', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ clientId: principal.id, clientSecret, channelId }),
  });
  assert.equal(minted.status, 200, minted.text);
  const service = { authorization: `Bearer ${json(minted).accessToken}` };

  const draft = await get('/api/v1/assets', {
    method: 'POST',
    headers,
    body: JSON.stringify({
      title: `ADR-0013 smoke ${username}`,
      mediaType: 'video',
      fileType: 'mxf',
    }),
  });
  assert.equal(draft.status, 201, draft.text);
  const { id } = json(draft);

  const mine = await get(`/api/v1/assets/${id}`, { headers });
  assert.equal(mine.status, 200, 'the dev account reads its draft');
  const theirs = await get(`/api/v1/assets/${id}`, { headers: service });
  assert.ok(
    theirs.status === 403 || theirs.status === 404,
    `the principal may read approved assets only, got ${theirs.status}: ${theirs.text}`,
  );
  const listed = await get('/api/v1/assets?limit=200&order=desc', { headers: service });
  assert.equal(listed.status, 200, listed.text);
  assert.ok(!listed.text.includes(id), 'nor is the draft in its list');

  // Left inert: the principal disabled (an account is never deleted).
  const disabled = await get(`/api/v1/users/${principal.id}`, {
    method: 'PATCH',
    headers,
    body: JSON.stringify({ state: 'disabled' }),
  });
  assert.equal(disabled.status, 200, disabled.text);
});

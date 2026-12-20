// EP-37.5 part 2 + ADR-0013 — a custom asset feed, end to end on a cluster:
//
//   npm run k8s:up && npm run acceptance && npm run custom-feed
//
// Integration reads a category's APPROVED assets from MAM when a partner pulls, as its own service
// principal. Nothing else proves the whole path: a principal made in IAM, its secret put into the
// Secret Integration mounts, Integration asking IAM for a token through the gateway, MAM answering
// under THAT principal's grant, and the partner's pull through the gateway's public /pub route.
//
// It needs an approved asset: the MVP acceptance journey leaves one (in its category), so this runs
// after it. And it needs kubectl on the cluster it points at — it writes the
// `integration-client-secret` Secret and restarts Integration, as a site's operator does
// (deployment-guide §9, step 6). Plain .mjs, no @atlas/* imports — the smoke suite's rules.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';

const BASE = process.env.ATLAS_BASE_URL ?? 'http://localhost:30080';
const NAMESPACE = process.env.ATLAS_NAMESPACE ?? 'atlas';

async function call(path, init = {}) {
  const response = await fetch(new URL(path, BASE), {
    ...init,
    signal: AbortSignal.timeout(15_000),
  });
  const text = await response.text();
  let body;
  try {
    body = text === '' ? undefined : JSON.parse(text);
  } catch {
    body = undefined;
  }
  return { status: response.status, headers: response.headers, text, body };
}

const kubectl = (...args) =>
  execFileSync('kubectl', ['-n', NAMESPACE, ...args], { encoding: 'utf8', stdio: 'pipe' });

test('a custom asset feed publishes an approved asset, read from MAM as svc-integration', async () => {
  const login = await call('/auth/login', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      username: process.env.ATLAS_SMOKE_USER ?? 'dev',
      password: process.env.ATLAS_SMOKE_PASSWORD ?? 'dev-password',
    }),
  });
  assert.equal(login.status, 200, login.text);
  const token = login.body.accessToken;
  const channelId = JSON.parse(Buffer.from(token.split('.')[1], 'base64url').toString()).channelId;
  const headers = { authorization: `Bearer ${token}`, 'content-type': 'application/json' };

  // The approved asset the acceptance journey left, and the category it is filed in.
  const approved = await call('/api/v1/assets?state=approved&order=desc&limit=50', { headers });
  assert.equal(approved.status, 200, approved.text);
  const asset = approved.body.items.find((a) => a.categoryId);
  assert.ok(asset, 'an approved asset in a category: run `npm run acceptance` first');

  // 1. The principal, its grant (approved assets in this channel only) and a secret.
  const run = Date.now().toString(36);
  const created = await call('/api/v1/users', {
    method: 'POST',
    headers,
    body: JSON.stringify({ username: `svc-integration-${run}`, kind: 'service' }),
  });
  assert.equal(created.status, 201, created.text);
  const principal = created.body;
  const grant = await call(`/api/v1/users/${principal.id}/assignments`, {
    method: 'POST',
    headers,
    body: JSON.stringify({
      rule: {
        id: 'custom-feeds',
        permissions: ['asset:read'],
        scope: { channelIds: [channelId], states: ['approved'] },
      },
    }),
  });
  assert.equal(grant.status, 201, grant.text);
  const issued = await call(`/api/v1/users/${principal.id}/client-secrets`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ label: 'custom-feed e2e' }),
  });
  assert.equal(issued.status, 201, issued.text);

  // 2. The Secret Integration mounts, then a restart so it reads it — what an operator does.
  const manifest = kubectl(
    'create',
    'secret',
    'generic',
    'integration-client-secret',
    `--from-literal=clientId=${principal.id}`,
    `--from-literal=clientSecret=${issued.body.clientSecret}`,
    '--dry-run=client',
    '-o',
    'yaml',
  );
  execFileSync('kubectl', ['-n', NAMESPACE, 'apply', '-f', '-'], {
    input: manifest,
    stdio: 'pipe',
  });
  kubectl('rollout', 'restart', 'deployment/integration');
  kubectl('rollout', 'status', 'deployment/integration', '--timeout=180s');
  // Ready is not yet reachable: kube-proxy and the gateway's pool move to the new pods a moment
  // later, and until then a request may land on a pod that is going away (a 502 from the gateway).
  // Wait for Integration to answer through the gateway before asking anything of it.
  const deadline = Date.now() + 90_000;
  for (;;) {
    const probe = await call('/api/v1/feeds/out', { headers });
    if (probe.status === 200) break;
    if (Date.now() > deadline)
      assert.fail(`integration did not answer after its restart: ${probe.status} ${probe.text}`);
    await new Promise((r) => setTimeout(r, 2_000));
  }

  // 3. A custom feed of that category, a key, and a partner's pull through the gateway.
  const slug = `e2e-custom-${run}`;
  const definition = {
    name: 'e2e custom',
    slug,
    kind: 'custom',
    enabled: true,
    custom: {
      source: { type: 'assets', categoryId: asset.categoryId },
      format: 'json',
      fields: [
        { from: 'id', as: 'ref' },
        { from: 'title', as: 'headline' },
      ],
    },
  };
  const feed = await call('/api/v1/feeds/out', {
    method: 'POST',
    headers,
    body: JSON.stringify(definition),
  });
  assert.equal(feed.status, 201, feed.text);
  const key = await call(`/api/v1/feeds/out/${feed.body.id}/keys`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ label: 'e2e partner' }),
  });
  assert.equal(key.status, 201, key.text);

  // Both replicas restarted; a pull may still reach one that has not yet read the new Secret's
  // values for a moment. A few tries absorb that; the answer that counts is the one that came back.
  let pulled;
  for (let attempt = 0; attempt < 10; attempt++) {
    pulled = await call(`/pub/${slug}`, {
      headers: { authorization: `Bearer ${key.body.secret}` },
    });
    if (pulled.status === 200) break;
    await new Promise((r) => setTimeout(r, 2_000));
  }
  assert.equal(pulled.status, 200, pulled.text);
  assert.equal(pulled.body.feed, slug);
  const item = pulled.body.items.find((i) => i.ref === asset.id);
  assert.ok(item, `the approved asset ${asset.id} is published`);
  assert.equal(item.headline, asset.title);
  assert.deepEqual(Object.keys(item).sort(), ['headline', 'ref'], 'only the picked fields');

  const receipts = await call(`/api/v1/feeds/out/${feed.body.id}/deliveries`, { headers });
  assert.equal(receipts.status, 200, receipts.text);
  assert.equal(receipts.body.items[0]?.status, 200);

  // Left inert: the feed disabled. The principal stays, configured, for the next run's restart.
  const disabled = await call(`/api/v1/feeds/out/${feed.body.id}`, {
    method: 'PUT',
    headers,
    body: JSON.stringify({ ...definition, enabled: false, version: feed.body.version }),
  });
  assert.equal(disabled.status, 200, disabled.text);
});

// EP-34.2 — ingest carries a category (decided 2026-12-06). Naming one — an upload's start, a watch
// folder or a recorder saved — asks MAM first, before anything is written; MAM's no is relayed as
// it said it, MAM away is a 503, never a yes. The category then rides the job into
// `ingest.accepted`, which MAM files the asset by and BMS selects the flow by.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Envelope, EventPayloads } from '@atlas/contracts';
import { SqliteOutboxStore } from '@atlas/data';
import { memoryFileStore } from '@atlas/hsm-client';
import { InMemoryBroker, OutboxRelay } from '@atlas/messaging';
import { compile } from '@atlas/policy';
import { verifyInternal } from '@atlas/service-kit';
import {
  fakeCategoryCheck,
  fakeProbe,
  fsStaging,
  mamCategoryCheck,
  RimService,
  sqliteRimStore,
  type CategoryCheck,
} from '../src/index.ts';

const CH = 'ch12';
const PART = 1024;

async function harness(categories?: CategoryCheck) {
  const dir = await mkdtemp(join(tmpdir(), 'rim-category-'));
  const store = sqliteRimStore();
  const service = new RimService({
    store,
    staging: fsStaging(dir),
    probe: fakeProbe(),
    partSizeBytes: PART,
    files: memoryFileStore(),
    defer: () => undefined,
    ...(categories ? { categories } : {}),
  });
  const caller = (userId = 'editor') => ({
    userId,
    channelId: CH,
    policy: compile({
      subjectId: userId,
      permVersion: 1,
      rules: [{ id: 'r', permissions: ['ingest:read', 'ingest:write', 'ingest:admin'] }],
    }),
  });
  const broker = new InMemoryBroker();
  const relay = new OutboxRelay(new SqliteOutboxStore(store.db), broker);
  const accepted = async () => {
    await relay.drain();
    return broker.published
      .map((m) => m.body as Envelope)
      .filter((e) => e.type === 'ingest.accepted')
      .map((e) => e.payload as unknown as EventPayloads['ingest.accepted']);
  };
  return {
    store,
    service,
    caller,
    accepted,
    close: () => rm(dir, { recursive: true, force: true }),
  };
}

test('an upload naming a category is checked with MAM first; the category rides the job into ingest.accepted', async () => {
  const mam = fakeCategoryCheck({ 'cat-news|editor': 'yes', 'cat-news|desk': 'forbidden' });
  const h = await harness(mam);
  try {
    const bytes = randomBytes(1000);
    const upload = await h.service.start(h.caller(), {
      filename: 'bulletin.mov',
      sizeBytes: bytes.length,
      categoryId: 'cat-news',
    });
    assert.equal(upload.categoryId, 'cat-news');
    assert.deepEqual(mam.asked, [[CH, 'cat-news', 'editor']]);

    // MAM's no, as MAM said it — and nothing written.
    await assert.rejects(
      h.service.start(h.caller('desk'), {
        filename: 'b.mov',
        sizeBytes: 10,
        categoryId: 'cat-news',
      }),
      (err: unknown) => (err as { status?: number }).status === 403,
    );
    await assert.rejects(
      h.service.start(h.caller(), { filename: 'b.mov', sizeBytes: 10, categoryId: 'nope' }),
      (err: unknown) => (err as { status?: number }).status === 422,
    );

    await h.service.putPart(h.caller(), upload.uploadId, 1, bytes);
    const job = await h.service.complete(h.caller(), upload.uploadId);
    assert.equal(job.categoryId, 'cat-news');
    await h.service.validate(job.id);
    assert.equal((await h.service.register(job.id))?.state, 'registered');
    const [event] = await h.accepted();
    assert.equal(event?.categoryId, 'cat-news');
    assert.equal(event?.createdBy, 'editor');
  } finally {
    await h.close();
  }
});

test('no category named, nothing asked; one named with MAM not configured is a 503, never a yes', async () => {
  const mam = fakeCategoryCheck();
  const plain = await harness(mam);
  const unconfigured = await harness();
  try {
    const upload = await plain.service.start(plain.caller(), { filename: 'a.mov', sizeBytes: 10 });
    assert.equal(upload.categoryId, undefined);
    assert.deepEqual(mam.asked, []);
    await assert.rejects(
      unconfigured.service.start(unconfigured.caller(), {
        filename: 'a.mov',
        sizeBytes: 10,
        categoryId: 'cat-news',
      }),
      (err: unknown) => (err as { status?: number }).status === 503,
    );
  } finally {
    await plain.close();
    await unconfigured.close();
  }
});

test('a recorder naming a category is checked when saved; refused, nothing is saved', async () => {
  const mam = fakeCategoryCheck({ 'cat-air|editor': 'yes' });
  const h = await harness(mam);
  try {
    const input = {
      name: 'air',
      input: { url: 'udp://239.1.1.1:5000' },
      timezone: 'UTC',
      windows: [{ days: ['mon' as const], from: '13:00', to: '15:00' }],
    };
    const recorder = await h.service.createRecorder(h.caller(), {
      ...input,
      categoryId: 'cat-air',
    });
    assert.equal(recorder.categoryId, 'cat-air');
    await assert.rejects(
      h.service.createRecorder(h.caller(), { ...input, name: 'b', categoryId: 'cat-other' }),
      (err: unknown) => (err as { status?: number }).status === 422,
    );
    assert.equal((await h.store.recorders(CH)).length, 1, 'the refused one was not saved');
    // Replacing re-asks — as the person saving it now.
    await assert.rejects(
      h.service.replaceRecorder(h.caller('desk'), recorder.id, {
        ...input,
        categoryId: 'cat-air',
      }),
      (err: unknown) => (err as { status?: number }).status === 422,
    );
  } finally {
    await h.close();
  }
});

test('the MAM client: signed with the read key; 204 yes, 403 and 422 relayed, anything else a 503', async () => {
  const key = 'm'.repeat(40);
  let status = 204;
  const seen: Array<{ signature: string | null; body: string }> = [];
  const check = mamCategoryCheck({
    origin: 'http://mam:3000',
    key,
    fetchImpl: async (_url, init) => {
      seen.push({
        signature: new Headers(init?.headers).get('x-atlas-internal'),
        body: String(init?.body),
      });
      return status === 204
        ? new Response(null, { status })
        : new Response(JSON.stringify({ message: `said ${status}` }), { status });
    },
  });
  await check.check(CH, 'cat-news', 'editor');
  const verdict = verifyInternal(
    [key],
    { method: 'POST', path: '/internal/v1/ingest-category', body: seen[0]!.body },
    seen[0]!.signature ?? undefined,
  );
  assert.equal(verdict.ok, true);
  assert.deepEqual(JSON.parse(seen[0]!.body), {
    channelId: CH,
    categoryId: 'cat-news',
    userId: 'editor',
  });
  for (const [answer, expected] of [
    [403, 403],
    [422, 422],
    [500, 503],
    [401, 503],
  ] as const) {
    status = answer;
    await assert.rejects(check.check(CH, 'cat-news', 'editor'), (err: unknown) => {
      assert.equal((err as { status?: number }).status, expected);
      return true;
    });
  }
  const away = mamCategoryCheck({
    origin: 'http://mam:3000',
    key,
    fetchImpl: () => Promise.reject(new Error('ECONNREFUSED')),
  });
  await assert.rejects(away.check(CH, 'c', 'u'), (err: unknown) => {
    assert.equal((err as { status?: number }).status, 503);
    return true;
  });
});

// EP-34.2 — ingest carries a category (decided 2026-12-06). RIM asks MAM before any bytes whether a
// person may file what they ingest in a category — the same question `POST /assets` asks (#260) —
// over a signed READ-key route; MAM files the asset there when `ingest.accepted` names it, and a
// category retired in between leaves the asset uncategorized rather than lost.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildEnvelope } from '@atlas/contracts';
import type { Message } from '@atlas/messaging';
import { compile, type EffectivePolicy } from '@atlas/policy';
import { signInternal } from '@atlas/service-kit';
import { buildMamApp, MamService, sqliteAssetStore, type Caller } from '../src/index.ts';

const CH = 'ch12';
const READ_KEY = 'm'.repeat(40);

const policyOf = (userId: string, categoryPaths?: string[]): EffectivePolicy =>
  compile({
    subjectId: userId,
    permVersion: 1,
    rules: [
      {
        id: 'r',
        permissions: ['asset:read', 'asset:write', 'taxonomy:read', 'taxonomy:admin'],
        scope: { channelIds: [CH], ...(categoryPaths ? { categoryPaths } : {}) },
      },
    ],
  });

async function harness() {
  const store = sqliteAssetStore();
  const service = new MamService({ store });
  const dropped: Array<{ reason: string; categoryId: string }> = [];
  const droppingService = new MamService({
    store,
    onIngestCategoryDropped: (reason, ctx) => dropped.push({ reason, categoryId: ctx.categoryId }),
  });
  const admin: Caller = { userId: 'admin', channelId: CH, policy: policyOf('admin') };
  const news = await service.createCategory(admin, {
    key: 'news',
    labels: { en: 'News' },
    kind: 'department',
  });
  const sport = await service.createCategory(admin, {
    key: 'sport',
    labels: { en: 'Sport' },
    kind: 'department',
  });
  const policies: Record<string, EffectivePolicy> = {
    editor: policyOf('editor'),
    sportsDesk: policyOf('sportsDesk', ['/sport/']),
  };
  const refusals: string[] = [];
  const app = await buildMamApp({
    service,
    policyFor: (userId) => policies[userId],
    readKeys: [READ_KEY],
    onInternalRefused: (reason) => refusals.push(reason),
  });
  const ask = (body: Record<string, unknown>, key: string | null = READ_KEY) => {
    const raw = JSON.stringify(body);
    return app.inject({
      method: 'POST',
      url: '/internal/v1/ingest-category',
      headers: {
        'content-type': 'application/json',
        ...(key
          ? {
              'x-atlas-internal': signInternal(key, {
                method: 'POST',
                path: '/internal/v1/ingest-category',
                body: raw,
              }),
            }
          : {}),
      },
      payload: raw,
    });
  };
  return { store, service, droppingService, dropped, admin, news, sport, app, ask, refusals };
}

test('the check: a live category of the channel, and asset:write on its path from the person’s own policy', async () => {
  const h = await harness();
  try {
    const q = (userId: string, categoryId: string, channelId = CH) =>
      h.ask({ channelId, categoryId, userId });
    assert.equal((await q('editor', h.news.id)).statusCode, 204);
    assert.equal((await q('sportsDesk', h.sport.id)).statusCode, 204);
    // A desk scoped to /sport/ may not file news.
    const refused = await q('sportsDesk', h.news.id);
    assert.equal(refused.statusCode, 403, refused.body);
    // Nobody: no policy, no.
    assert.equal((await q('stranger', h.news.id)).statusCode, 403);
    // Not a category of this channel — another channel's reads the same as none.
    assert.equal((await q('editor', 'no-such-category')).statusCode, 422);
    assert.equal((await q('editor', h.news.id, 'ch99')).statusCode, 422);
  } finally {
    await h.app.close();
  }
});

test('the route is signed with a READ key: unsigned or a stranger’s key is 401; the body is checked', async () => {
  const h = await harness();
  try {
    const body = { channelId: CH, categoryId: h.news.id, userId: 'editor' };
    assert.equal((await h.ask(body, null)).statusCode, 401);
    assert.equal((await h.ask(body, 'x'.repeat(40))).statusCode, 401);
    assert.equal(h.refusals.length, 2);
    assert.equal((await h.ask({ ...body, extra: 1 })).statusCode, 422);
    assert.equal((await h.ask({ channelId: CH, userId: 'editor' })).statusCode, 422);
  } finally {
    await h.app.close();
  }
});

test('ingest.accepted with a category files the asset there; a category gone since is dropped, not fatal', async () => {
  const h = await harness();
  try {
    const accepted = (assetId: string, categoryId: string): Message => {
      const envelope = buildEnvelope({
        type: 'ingest.accepted',
        channelId: CH,
        payload: {
          assetId,
          ingestJobId: assetId,
          checksum: { algorithm: 'sha256', value: 'abc' },
          filename: 'Bulletin.mxf',
          title: 'Bulletin',
          mediaType: 'video',
          fileType: 'mxf',
          createdBy: 'editor',
          categoryId,
        },
        actor: { kind: 'service', id: 'rim' },
      });
      return { id: envelope.messageId, subject: `atlas.${CH}.ingest.accepted`, body: envelope };
    };
    const filed = '01K00000000000000000ASSETA';
    assert.equal(await h.service.createFromIngest(accepted(filed, h.news.id)), 'applied');
    assert.equal((await h.store.get(filed))?.categoryId, h.news.id);

    const orphan = '01K00000000000000000ASSETB';
    assert.equal(
      await h.droppingService.createFromIngest(accepted(orphan, 'gone-category')),
      'applied',
    );
    const asset = await h.store.get(orphan);
    assert.equal(asset?.categoryId, undefined, 'created uncategorized, not lost');
    assert.equal(h.dropped[0]?.categoryId, 'gone-category');
  } finally {
    await h.app.close();
  }
});

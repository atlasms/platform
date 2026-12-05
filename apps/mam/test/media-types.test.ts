// EP-33.4 — the media-type registry (configuration-and-reference-data.md §12): built-ins in every
// channel without a seed, a channel's overrides and its own entries, compare-and-set, audited and
// announced with the snapshot's new version; an asset — a person's or a feed's — must name an
// ENABLED entry, ingest never asked; behaviour follows the entry's handler.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildEnvelope, ulid, type Envelope, type EventPayloads } from '@atlas/contracts';
import { SqliteOutboxStore } from '@atlas/data';
import { compile, type Rule } from '@atlas/policy';
import {
  buildMamApp,
  effectiveMediaTypes,
  handlerOf,
  MamService,
  mediaTypeProblem,
  sqliteAssetStore,
  type Caller,
  type MediaTypeEntry,
} from '../src/index.ts';

const CH = 'ch12';
const ADMIN = '01JDQX00000000000000000AD1';

function harness() {
  const store = sqliteAssetStore();
  const service = new MamService({ store });
  const outbox = new SqliteOutboxStore(store.db);
  const as = (permissions: string[], channelId = CH): Caller => ({
    userId: ADMIN,
    channelId,
    policy: compile({
      subjectId: ADMIN,
      permVersion: 1,
      rules: [{ id: 'r', permissions, scope: { channelIds: [channelId] } }] as Rule[],
    }),
  });
  const admin = as(['config:admin', 'asset:read', 'asset:write', 'taxonomy:read']);
  const reader = as(['config:read']);
  const editor = as(['asset:read', 'asset:write', 'taxonomy:read']);
  const sent = async (type: string) =>
    (await outbox.listUnsent(1000))
      .map((r) => r.message.body as Envelope)
      .filter((e) => e.type === type);
  return { store, service, admin, reader, editor, as, sent };
}

const ASSET = { title: 'A', fileType: 'mxf' };

test('every handler is a built-in entry of every channel, at version 0 — read under config:read', async () => {
  const h = harness();
  const registry = await h.service.mediaTypeRegistry(h.reader);
  assert.equal(registry.registry, 'media-type');
  assert.deepEqual(registry.kinds, ['video', 'audio', 'image', 'document', 'live-event', 'other']);
  assert.deepEqual(
    registry.entries.map((e) => [e.key, e.kind, e.builtIn, e.version, e.enabled]),
    [
      ['video', 'video', true, 0, true],
      ['audio', 'audio', true, 0, true],
      ['image', 'image', true, 0, true],
      ['document', 'document', true, 0, true],
      ['live-event', 'live-event', true, 0, true],
      ['other', 'other', true, 0, true],
    ],
  );
  assert.equal(registry.entries[0]?.labels['fa'], 'ویدیو');
  await assert.rejects(h.service.mediaTypeRegistry(h.editor), { status: 403 });
});

test('a channel adds its own entry — audited and announced with the snapshot’s NEW version', async () => {
  const h = harness();
  const before = (await h.service.referenceSnapshot(h.admin)).configVersion;
  const promo = await h.service.createMediaType(h.admin, {
    key: 'promo',
    kind: 'video',
    labels: { en: 'Promo', fa: 'پیش‌پرده' },
    icon: '★',
    sortOrder: 15,
  });
  assert.deepEqual(
    [promo.key, promo.kind, promo.builtIn, promo.version, promo.enabled],
    ['promo', 'video', false, 1, true],
  );

  const [audit] = await h.sent('audit.recorded');
  const auditPayload = audit?.payload as unknown as EventPayloads['audit.recorded'];
  assert.equal(auditPayload.entityType, 'media-type');
  assert.equal(auditPayload.entityId, 'promo');
  assert.equal(auditPayload.action, 'media-type.created');

  const [changed] = await h.sent('config.changed');
  const changedPayload = changed?.payload as unknown as EventPayloads['config.changed'];
  assert.deepEqual(changedPayload, {
    area: 'mam.registry.media-type',
    tier: 'registry',
    keys: ['promo'],
    scopeLevel: 'channel',
    scopeId: CH,
    configVersion: before + 1,
  });
  const snapshot = await h.service.referenceSnapshot(h.admin);
  assert.equal(snapshot.configVersion, before + 1, 'the event names the version a reader gets');
  assert.deepEqual(
    snapshot.registries['media-type']?.map((e) => e.key),
    ['video', 'promo', 'audio', 'image', 'document', 'live-event', 'other'],
  );

  // A built-in's key, the channel's own again, a bad body, and a caller without config:admin.
  await assert.rejects(
    h.service.createMediaType(h.admin, { key: 'video', kind: 'video', labels: { en: 'V' } }),
    { status: 409 },
  );
  await assert.rejects(
    h.service.createMediaType(h.admin, { key: 'promo', kind: 'audio', labels: { en: 'P' } }),
    { status: 409 },
  );
  await assert.rejects(
    h.service.createMediaType(h.admin, { key: 'Bad Key', kind: 'film', labels: {} }),
    (e: Error & { status?: number }) =>
      e.status === 422 &&
      /key:/.test(e.message) &&
      /kind:/.test(e.message) &&
      /labels:/.test(e.message),
  );
  await assert.rejects(
    h.service.createMediaType(h.reader, { key: 'x', kind: 'video', labels: { en: 'X' } }),
    { status: 403 },
  );
  // Another channel does not see it.
  const other = h.as(['config:read'], 'ch99');
  assert.equal(
    (await h.service.mediaTypeRegistry(other)).entries.some((e) => e.key === 'promo'),
    false,
  );
});

test('a built-in is overridden over version 0; then compare-and-set; never its key or kind', async () => {
  const h = harness();
  const off = await h.service.replaceMediaType(h.admin, 'live-event', {
    labels: { en: 'Live' },
    enabled: false,
    sortOrder: 99,
    version: 0,
  });
  assert.deepEqual(
    [off.builtIn, off.version, off.enabled, off.kind],
    [true, 1, false, 'live-event'],
  );
  await assert.rejects(
    h.service.replaceMediaType(h.admin, 'live-event', {
      labels: { en: 'Live' },
      enabled: true,
      sortOrder: 99,
      version: 0,
    }),
    { status: 409 },
    'version 0 is stale once it is overridden',
  );
  await assert.rejects(
    h.service.replaceMediaType(h.admin, 'live-event', {
      labels: { en: 'Live' },
      kind: 'video',
      enabled: true,
      sortOrder: 99,
      version: 1,
    }),
    (e: Error & { status?: number }) => e.status === 422 && /kind: never changes/.test(e.message),
  );
  await assert.rejects(
    h.service.replaceMediaType(h.admin, 'nope', {
      labels: { en: 'X' },
      enabled: true,
      sortOrder: 1,
      version: 0,
    }),
    { status: 404 },
  );
  const [audit] = await h.sent('audit.recorded');
  const delta = (audit?.payload as unknown as EventPayloads['audit.recorded']).delta;
  assert.deepEqual(
    delta?.['enabled'],
    { before: true, after: false },
    'the delta is from the built-in',
  );
  // Disabled: out of the snapshot a picker reads, still in the admin registry.
  const snapshot = await h.service.referenceSnapshot(h.admin);
  assert.equal(
    snapshot.registries['media-type']?.some((e) => e.key === 'live-event'),
    false,
  );
  assert.equal(
    (await h.service.mediaTypeRegistry(h.admin)).entries.some((e) => e.key === 'live-event'),
    true,
  );
});

test('an asset names an ENABLED entry of its channel — a person’s create and a feed’s alike', async () => {
  const h = harness();
  await h.service.createMediaType(h.admin, { key: 'promo', kind: 'video', labels: { en: 'P' } });
  await h.service.replaceMediaType(h.admin, 'other', {
    labels: { en: 'Other' },
    enabled: false,
    sortOrder: 90,
    version: 0,
  });
  assert.equal(
    (await h.service.create(h.editor, { ...ASSET, mediaType: 'promo' })).mediaType,
    'promo',
  );
  await assert.rejects(h.service.create(h.editor, { ...ASSET, mediaType: 'film' }), (e: Error) =>
    /mediaType: "film" is not a media type of this channel — one of video, audio/.test(e.message),
  );
  await assert.rejects(h.service.create(h.editor, { ...ASSET, mediaType: 'other' }), (e: Error) =>
    /mediaType: "other" is disabled/.test(e.message),
  );

  const env = buildEnvelope({
    type: 'feed.item.received',
    channelId: CH,
    payload: {
      feedId: ulid(),
      itemId: 'k',
      targetType: 'asset',
      mappedAssetId: ulid(),
      fields: { title: 'T', mediaType: 'film', fileType: 'xml' },
      receivedAt: '2026-12-05T10:00:00.000Z',
    },
  });
  const outcome = await h.service.createFromFeed({
    id: env.messageId,
    subject: `atlas.${CH}.feed.item.received`,
    body: env,
  });
  assert.equal(outcome, 'rejected');
  const [rejected] = await h.sent('feed.item.rejected');
  assert.match(
    (rejected?.payload as unknown as EventPayloads['feed.item.rejected']).problems.join(' '),
    /mediaType: "film" is not a media type/,
  );
});

test('behaviour follows the handler: a key resolves to its entry’s, an old key to itself', () => {
  const entries: MediaTypeEntry[] = effectiveMediaTypes([
    {
      channelId: CH,
      key: 'promo',
      kind: 'video',
      labels: { en: 'P' },
      enabled: false,
      sortOrder: 1,
      version: 1,
      createdBy: 'u',
      createdAt: '',
      updatedBy: 'u',
      updatedAt: '',
    },
  ]);
  assert.equal(handlerOf(entries, 'promo'), 'video', 'disabled still behaves as its handler');
  assert.equal(handlerOf(entries, 'audio'), 'audio');
  assert.equal(handlerOf(entries, 'photo'), 'image', 'the editor’s old name');
  assert.equal(handlerOf(entries, 'clip'), undefined);
  assert.match(mediaTypeProblem(entries, 'promo')!, /disabled/);
  assert.equal(mediaTypeProblem(entries, 'video'), undefined);
});

test('over HTTP: GET, POST 201, PUT over the version, and the 4xx a client sees', async () => {
  const h = harness();
  const app = await buildMamApp({ service: h.service, policyFor: () => h.admin.policy });
  const headers = { 'x-atlas-user': ADMIN, 'x-atlas-channel': CH };
  try {
    const got = await app.inject({ headers, method: 'GET', url: '/api/v1/registries/media-type' });
    assert.equal(got.statusCode, 200, got.body);
    assert.equal(got.json().entries.length, 6);
    const made = await app.inject({
      headers,
      method: 'POST',
      url: '/api/v1/registries/media-type',
      payload: { key: 'news-clip', kind: 'video', labels: { en: 'News clip' } },
    });
    assert.equal(made.statusCode, 201, made.body);
    const put = await app.inject({
      headers,
      method: 'PUT',
      url: '/api/v1/registries/media-type/news-clip',
      payload: { labels: { en: 'Clip' }, enabled: true, sortOrder: 5, version: 1 },
    });
    assert.equal(put.statusCode, 200, put.body);
    assert.equal(put.json().version, 2);
    const stale = await app.inject({
      headers,
      method: 'PUT',
      url: '/api/v1/registries/media-type/news-clip',
      payload: { labels: { en: 'Clip' }, enabled: true, sortOrder: 5, version: 1 },
    });
    assert.equal(stale.statusCode, 409);
    const bad = await app.inject({
      headers,
      method: 'POST',
      url: '/api/v1/registries/media-type',
      payload: { key: 'x', kind: 'video', labels: { en: 'X' }, colour: 'red' },
    });
    assert.equal(bad.statusCode, 422);
    assert.match(bad.json().message, /colour: is not a field of a media type/);
  } finally {
    await app.close();
  }
});

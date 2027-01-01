// EP-32.5 (integration-feeds.md §13.4): an inbound feed's item becomes an asset in MAM — under the
// id Integration minted, through the checks a person's create meets, lookups resolved in the
// channel's vocabularies — or a feed.item.rejected, acknowledged, with nothing created.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildEnvelope, ulid, type Envelope, type EventPayloads } from '@atlas/contracts';
import { SqliteOutboxStore } from '@atlas/data';
import { compile, type Rule } from '@atlas/policy';
import {
  MamService,
  sortItemFields,
  sqliteAssetStore,
  termForLabel,
  type Caller,
} from '../src/index.ts';

const CH = 'ch12';
const ADMIN: Rule[] = [
  {
    id: 'all',
    permissions: ['taxonomy:read', 'taxonomy:admin', 'metadata:admin', 'asset:read', 'asset:write'],
    scope: { channelIds: [CH] },
  },
];

function harness() {
  const store = sqliteAssetStore();
  const service = new MamService({ store });
  const outbox = new SqliteOutboxStore(store.db);
  const caller: Caller = {
    userId: 'u1',
    channelId: CH,
    policy: compile({ subjectId: 'u1', permVersion: 1, rules: ADMIN }),
  };
  const item = (
    fields: Record<string, unknown>,
    over: Partial<EventPayloads['feed.item.received']> = {},
    channelId = CH,
  ) => {
    const env = buildEnvelope({
      type: 'feed.item.received',
      channelId,
      payload: {
        feedId: ulid(),
        runId: ulid(),
        itemId: 'guid-1',
        targetType: 'asset',
        mappedAssetId: ulid(),
        fields,
        receivedAt: '2026-12-04T10:00:00.000Z',
        ...over,
      },
    });
    return { id: env.messageId, subject: `atlas.${channelId}.feed.item.received`, body: env };
  };
  const sent = async (type: string) =>
    (await outbox.listUnsent(1000))
      .map((r) => r.message.body as Envelope)
      .filter((e) => e.type === type);
  return { store, service, caller, item, sent };
}

const BASE = { title: 'Storm reaches the coast', mediaType: 'document', fileType: 'json' };

test('an item becomes an asset under the minted id — lookups resolved, tags and extended in one write', async () => {
  const h = harness();
  const drama = await h.service.createTerm(h.caller, 'genre', {
    key: 'drama',
    labels: { en: 'Drama', fa: 'درام' },
    external: { epg: 'DRM' },
  });
  const politics = await h.service.createTerm(h.caller, 'subject', {
    key: 'politics',
    labels: { en: 'Politics' },
  });
  await h.service.putSchema(h.caller, {
    id: 'docs',
    channelId: CH,
    mediaType: 'document',
    fields: [{ name: 'byline', label: 'Byline', type: 'string' }],
  });

  const msg = h.item({
    ...BASE,
    description: 'Winds of 120 km/h',
    textLanguage: 'en',
    episodeNo: 7,
    genre: { lookup: 'genre', label: ' drm ' }, // an external code, case and space ignored
    subjectIds: [{ lookup: 'subject', label: 'politics' }],
    tags: ['weather', 'coast'],
    'extended.byline': 'Desk A',
  });
  const assetId = (msg.body.payload as { mappedAssetId: string }).mappedAssetId;
  assert.equal(await h.service.createFromFeed(msg), 'applied');

  const asset = await h.service.get(h.caller, assetId);
  assert.equal(asset.title, BASE.title);
  assert.equal(asset.textLanguage, 'en');
  assert.equal(asset.genre, drama.id);
  assert.deepEqual(asset.subjectIds, [politics.id]);
  assert.equal(asset.createdBy, 'integration');
  assert.equal(asset.provenance?.['title']?.source, 'technical');
  assert.equal(asset.provenance?.['title']?.by, 'integration');
  assert.deepEqual(
    (await h.service.tags(h.caller, assetId)).map((t) => t.label),
    ['coast', 'weather'],
  );
  assert.deepEqual((await h.service.extended(h.caller, assetId)).values, { byline: 'Desk A' });

  const [created] = await h.sent('asset.created');
  assert.equal(created?.actor?.kind, 'service');
  assert.equal(created?.causationId, msg.id, 'it names the message it answers');
  assert.equal(
    (await h.sent('taxonomy.updated')).filter(
      (e) => (e.payload as { kind?: string }).kind === 'tag',
    ).length,
    2,
    'two new tags',
  );

  // The same message again, and the same asset id again: duplicates, nothing new.
  assert.equal(await h.service.createFromFeed(msg), 'duplicate');
  assert.equal(
    await h.service.createFromFeed(h.item(BASE, { mappedAssetId: assetId })),
    'duplicate',
  );
  assert.equal((await h.sent('asset.created')).length, 1);
});

test('an item that fails a check is rejected — acknowledged, every problem named, nothing created', async () => {
  const h = harness();
  await h.service.createTerm(h.caller, 'genre', { key: 'drama', labels: { en: 'Drama' } });
  const msg = h.item({
    title: '  ',
    mediaType: 'document',
    fileType: 'json',
    genre: { lookup: 'genre', label: 'Comedy' },
    categoryId: ulid(),
    'extended.nope': 'x',
    stray: 'y',
  });
  const assetId = (msg.body.payload as { mappedAssetId: string }).mappedAssetId;
  assert.equal(await h.service.createFromFeed(msg), 'rejected');
  await assert.rejects(
    h.service.get(h.caller, assetId),
    (e: Error & { status?: number }) => e.status === 404,
  );

  const [rejected] = await h.sent('feed.item.rejected');
  const payload = rejected?.payload as unknown as EventPayloads['feed.item.rejected'];
  assert.equal(payload.itemId, 'guid-1');
  assert.equal(payload.mappedAssetId, assetId);
  assert.deepEqual(payload.problems, [
    'stray: is not a field an asset is created with',
    'genre: "Comedy" names no live term in the genre vocabulary',
    'title: is required to create an asset',
    `categoryId: categoryId ${(msg.body.payload as unknown as { fields: { categoryId: string } }).fields.categoryId} names no category of this channel`,
  ]);
  // Acknowledged: a redelivery is a duplicate, not a second rejection.
  assert.equal(await h.service.createFromFeed(msg), 'duplicate');
  assert.equal((await h.sent('feed.item.rejected')).length, 1);
});

test('the extended fields are checked against the schema the asset would have', async () => {
  const h = harness();
  const msg = h.item({ ...BASE, 'extended.unknown': 'x' });
  assert.equal(await h.service.createFromFeed(msg), 'rejected');
  const [rejected] = await h.sent('feed.item.rejected');
  assert.match(
    (rejected?.payload as unknown as EventPayloads['feed.item.rejected']).problems.join(' '),
    /extended\.unknown/,
  );
});

test('another channel’s asset under that id is thrown, never overwritten; a non-asset target is not MAM’s', async () => {
  const h = harness();
  const other = await h.service.create(
    {
      ...h.caller,
      channelId: 'ch99',
      policy: compile({
        subjectId: 'r',
        permVersion: 1,
        rules: [
          { id: 'x', permissions: ['asset:write', 'asset:read'], scope: { channelIds: ['ch99'] } },
        ],
      }),
    },
    BASE,
  );
  await assert.rejects(
    h.service.createFromFeed(h.item(BASE, { mappedAssetId: other.id })),
    /exists in another channel/,
  );
  assert.equal(await h.service.createFromFeed(h.item(BASE, { targetType: 'wire' })), 'skipped');
});

test('labels: a key, any language, an external code — merged terms followed, deprecated ones not offered, ambiguity refused', () => {
  const t = (id: string, key: string, over: Record<string, unknown> = {}) =>
    ({
      id,
      vocabulary: 'genre',
      channelId: CH,
      key,
      labels: { en: key.toUpperCase() },
      sortOrder: 0,
      version: 1,
      createdBy: 'u',
      createdAt: '',
      updatedAt: '',
      ...over,
    }) as Parameters<typeof termForLabel>[0][number];
  const terms = [
    t('1', 'drama', { labels: { en: 'Drama', fa: 'درام' }, external: { epg: 'DRM' } }),
    t('2', 'old-drama', { labels: { en: 'TV Drama' }, replacedById: '1' }),
    t('3', 'retired', { deprecatedAt: '2026-01-01T00:00:00Z' }),
    t('4', 'news', { labels: { en: 'Bulletin' } }),
    t('5', 'bulletin'),
  ];
  const id = (label: string) => {
    const found = termForLabel(terms, label);
    return 'term' in found ? found.term.id : found.problem;
  };
  assert.equal(id('drama'), '1');
  assert.equal(id('درام'), '1');
  assert.equal(id(' drm '), '1');
  assert.equal(id('TV drama'), '1', 'a merged term is followed to its survivor');
  assert.match(id('retired'), /names no live term/);
  assert.match(id('bulletin'), /names 2 terms \(news, bulletin\)/);
  assert.match(id(''), /empty label/);
});

test('fields are sorted by kind; a value of the wrong kind is a problem, not a coercion', () => {
  const sorted = sortItemFields({
    ...BASE,
    episodeNo: 2.5,
    durationSec: '90',
    tags: 'a,b',
    genre: 7,
    subjectIds: ['01JABCDEFGHJKMNPQRSTVWXYZ0', { lookup: 'subject', label: 'x' }],
    'extended.a': 1,
  });
  assert.deepEqual(sorted.problems, [
    'episodeNo: must be a whole number',
    'durationSec: must be a number',
    'tags: must be a list',
    'genre: must be a term id or a label to look up',
  ]);
  assert.deepEqual(sorted.core['subjectIds'], ['01JABCDEFGHJKMNPQRSTVWXYZ0']);
  assert.deepEqual(sorted.lookups, [
    { field: 'subjectIds', vocabulary: 'subject', label: 'x', list: true },
  ]);
  assert.deepEqual(sorted.extended, { a: 1 });
});

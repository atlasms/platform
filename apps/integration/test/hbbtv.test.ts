// The HbbTV launcher feed (EP-37.11; integration-feeds.md §13.14): a channel's now/next from the one
// EPG builder, and the red-button apps configured on the feed — a category-targeted app only while a
// programme in its subtree airs. And the registry field that configures them.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  parseOutboundFeedInput,
  toHbbtvLauncher,
  type EpgCategory,
  type EpgProgramme,
} from '../src/index.ts';

const categories: EpgCategory[] = [
  { channelId: 'ch12', categoryId: 'sport', path: '/sport/', epg: {} },
  { channelId: 'ch12', categoryId: 'football', path: '/sport/football/', epg: {} },
  { channelId: 'ch12', categoryId: 'drama', path: '/drama/', epg: {} },
];

const prog = (itemId: string, start: string, end: string, over: Partial<EpgProgramme> = {}) => ({
  channelId: 'ch12',
  itemId,
  start,
  end,
  title: itemId,
  ...over,
});

const programmes: EpgProgramme[] = [
  prog('match', '2026-12-10T18:00:00Z', '2026-12-10T20:00:00Z', {
    categoryId: 'football',
    live: true,
    subTitle: 'Derby',
  }),
  prog('film', '2026-12-10T20:00:00Z', '2026-12-10T22:00:00Z', { categoryId: 'drama' }),
];

const apps = [
  { name: 'Guide', url: 'https://apps.example/guide' },
  { name: 'Live stats', url: 'https://apps.example/stats', categoryId: 'sport' },
  { name: 'Cast', url: 'https://apps.example/cast', categoryId: 'drama' },
  { name: 'Ghost', url: 'https://apps.example/ghost', categoryId: 'not-held' },
];

test('now and next, and the apps for what is on air — a category app only within its subtree', () => {
  const doc = toHbbtvLauncher({
    channelId: 'ch12',
    at: new Date('2026-12-10T19:00:00Z'),
    programmes,
    apps,
    categories,
  });
  assert.deepEqual(doc, {
    channel: 'ch12',
    generatedAt: '2026-12-10T19:00:00.000Z',
    now: {
      title: 'match',
      subTitle: 'Derby',
      start: '2026-12-10T18:00:00Z',
      end: '2026-12-10T20:00:00Z',
      live: true,
    },
    next: { title: 'film', start: '2026-12-10T20:00:00Z', end: '2026-12-10T22:00:00Z' },
    apps: [
      { name: 'Guide', url: 'https://apps.example/guide' },
      { name: 'Live stats', url: 'https://apps.example/stats' },
    ],
  });
});

test('between programmes: nothing on now, only the untargeted apps; after the last, no next', () => {
  const gap = toHbbtvLauncher({
    channelId: 'ch12',
    at: new Date('2026-12-10T17:00:00Z'),
    programmes,
    apps,
    categories,
  });
  assert.equal(gap.now, null);
  assert.equal(gap.next?.title, 'match');
  assert.deepEqual(
    gap.apps.map((a) => a.name),
    ['Guide'],
  );
  const late = toHbbtvLauncher({
    channelId: 'ch12',
    at: new Date('2026-12-10T21:00:00Z'),
    programmes,
    apps,
    categories,
  });
  assert.deepEqual([late.now?.title, late.next], ['film', null]);
  assert.deepEqual(
    late.apps.map((a) => a.name),
    ['Guide', 'Cast'],
  );
});

test('the registry: only an hbbtv-launcher feed has apps; each https, named, by path', () => {
  const base = { name: 'Launcher', slug: 'launcher', enabled: true };
  assert.deepEqual(
    parseOutboundFeedInput({
      ...base,
      kind: 'hbbtv-launcher',
      launcher: {
        apps: [{ name: ' Guide ', url: 'https://apps.example/guide', categoryId: 'sport' }],
      },
    }).launcher,
    { apps: [{ name: 'Guide', url: 'https://apps.example/guide', categoryId: 'sport' }] },
  );
  assert.throws(
    () => parseOutboundFeedInput({ ...base, kind: 'epg-xmltv', launcher: { apps: [] } }),
    /launcher: only an hbbtv-launcher feed has one/,
  );
  assert.throws(
    () =>
      parseOutboundFeedInput({
        ...base,
        kind: 'hbbtv-launcher',
        launcher: {
          apps: [
            { name: '', url: 'http://apps.example/x' },
            { name: 'B', url: 'https://user:pw@apps.example/' },
            { name: 'C', url: 'https://apps.example/', extra: 1 },
          ],
        },
      }),
    (err: Error & { details?: { problems: string[] } }) => {
      assert.deepEqual(err.details?.problems, [
        'launcher.apps[0].name: must be 1–120 characters',
        'launcher.apps[0].url: must be https',
        'launcher.apps[1].url: must not carry credentials — a secret does not belong in a definition every reader sees',
        'launcher.apps[2].extra: is not a field of a launcher app',
      ]);
      return true;
    },
  );
});

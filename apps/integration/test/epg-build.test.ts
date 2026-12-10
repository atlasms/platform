// The EPG builder and XMLTV (EP-37.8 part 2; integration-feeds.md §13.10) — pure.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  buildEpg,
  toXmltv,
  xmltvTime,
  xmlText,
  type EpgCategory,
  type EpgSchedule,
} from '../src/index.ts';

const category = (
  categoryId: string,
  path: string,
  epg: EpgCategory['epg'],
  label?: string,
  channelId = 'ch12',
): EpgCategory => ({
  channelId,
  categoryId,
  path,
  version: 1,
  epg,
  ...(label !== undefined ? { label } : {}),
});

const schedule = (
  programmes: EpgSchedule['programmes'],
  channelId = 'ch12',
  broadcastDate = '2026-12-08',
): EpgSchedule => ({
  scheduleId: `s-${broadcastDate}-${channelId}`,
  channelId,
  broadcastDate,
  timezone: 'Asia/Tehran',
  version: 1,
  programmes,
});

const tree = [
  category('drama', '/drama/', { showInEpg: true }, 'Drama'),
  category(
    'series',
    '/drama/series/',
    { epgTitle: 'The Series', epgDescription: 'Three generations.' },
    'Series',
  ),
  category('s2', '/drama/series/s2/', {}, 'Season 2'),
  category('filler', '/drama/filler/', { showInEpg: false }, 'Filler'),
  category('docs', '/docs/', {}, 'Documentaries'),
];

test('the title is the programme’s, the media title its sub-title; description and episode come along', () => {
  const [p] = buildEpg(
    [
      schedule([
        {
          itemId: 'i1',
          start: '2026-12-08T18:00:00.000Z',
          end: '2026-12-08T18:45:00.000Z',
          categoryId: 's2',
          mediaTitle: 'The Return',
          episode: 4,
        },
      ]),
    ],
    tree,
  );
  assert.deepEqual(p, {
    channelId: 'ch12',
    itemId: 'i1',
    start: '2026-12-08T18:00:00.000Z',
    end: '2026-12-08T18:45:00.000Z',
    title: 'The Series',
    subTitle: 'The Return',
    description: 'Three generations.',
    episode: 4,
    categoryId: 's2',
  });
});

test('without an epgTitle the category’s label titles it; without a category, the media title', () => {
  const programmes = buildEpg(
    [
      schedule([
        {
          itemId: 'a',
          start: '2026-12-08T10:00:00Z',
          end: '2026-12-08T11:00:00Z',
          categoryId: 'docs',
          mediaTitle: 'Deserts',
        },
        {
          itemId: 'b',
          start: '2026-12-08T11:00:00Z',
          end: '2026-12-08T12:00:00Z',
          mediaTitle: 'News at noon',
        },
        {
          itemId: 'c',
          start: '2026-12-08T12:00:00Z',
          end: '2026-12-08T13:00:00Z',
          live: true,
          categoryId: 'docs',
        },
      ]),
    ],
    tree,
  );
  assert.deepEqual(
    programmes.map((p) => [p.itemId, p.title, p.subTitle, p.live]),
    [
      ['a', 'Documentaries', 'Deserts', undefined],
      ['b', 'News at noon', undefined, undefined],
      ['c', 'Documentaries', undefined, true],
    ],
  );
});

test('a category chain that hides, and an airing with no title anywhere, are left out', () => {
  const programmes = buildEpg(
    [
      schedule([
        {
          itemId: 'hidden',
          start: '2026-12-08T10:00:00Z',
          end: '2026-12-08T10:05:00Z',
          categoryId: 'filler',
          mediaTitle: 'Ident',
        },
        { itemId: 'untitled', start: '2026-12-08T10:05:00Z', end: '2026-12-08T10:10:00Z' },
        {
          itemId: 'shown',
          start: '2026-12-08T10:10:00Z',
          end: '2026-12-08T11:00:00Z',
          mediaTitle: 'Film',
        },
      ]),
    ],
    tree,
  );
  assert.deepEqual(
    programmes.map((p) => p.itemId),
    ['shown'],
  );
});

test('across days and schedules, by start; another channel’s categories never title an airing', () => {
  const rival = [category('docs', '/docs/', { epgTitle: 'NOT OURS' }, 'Rival', 'ch99')];
  const programmes = buildEpg(
    [
      schedule(
        [
          {
            itemId: 'late',
            start: '2026-12-09T09:00:00Z',
            end: '2026-12-09T10:00:00Z',
            mediaTitle: 'B',
          },
        ],
        'ch12',
        '2026-12-09',
      ),
      schedule([
        {
          itemId: 'early',
          start: '2026-12-08T09:00:00Z',
          end: '2026-12-08T10:00:00Z',
          categoryId: 'docs',
          mediaTitle: 'A',
        },
      ]),
    ],
    [...rival, ...tree],
  );
  assert.deepEqual(
    programmes.map((p) => [p.itemId, p.title]),
    [
      ['early', 'Documentaries'],
      ['late', 'B'],
    ],
  );
});

test('XMLTV: channels, then programmes; UTC times; text escaped; an episode both ways', () => {
  const xml = toXmltv(
    [{ id: 'ch12', displayName: 'Channel 12 & Co' }],
    [
      {
        channelId: 'ch12',
        itemId: 'i1',
        start: '2026-12-08T18:00:00+03:30',
        end: '2026-12-08T18:45:00+03:30',
        title: 'Tom & Jerry <Classic>',
        subTitle: '"Quotes" & \'apostrophes\'',
        description: 'A line\u0001with a control character',
        episode: 4,
      },
    ],
  );
  assert.equal(
    xml,
    [
      '<?xml version="1.0" encoding="UTF-8"?>',
      '<!DOCTYPE tv SYSTEM "xmltv.dtd">',
      '<tv generator-info-name="Atlas">',
      '  <channel id="ch12"><display-name>Channel 12 &amp; Co</display-name></channel>',
      '  <programme start="20261208143000 +0000" stop="20261208151500 +0000" channel="ch12">',
      '    <title>Tom &amp; Jerry &lt;Classic&gt;</title>',
      '    <sub-title>&quot;Quotes&quot; &amp; &apos;apostrophes&apos;</sub-title>',
      '    <desc>A linewith a control character</desc>',
      '    <episode-num system="xmltv_ns">.3.</episode-num>',
      '    <episode-num system="onscreen">E4</episode-num>',
      '  </programme>',
      '</tv>',
      '',
    ].join('\n'),
  );
});

test('XMLTV helpers: episode 0 has no xmltv_ns; times and text at their edges', () => {
  const xml = toXmltv(
    [],
    [
      {
        channelId: 'c',
        itemId: 'x',
        start: '2026-01-01T00:00:00Z',
        end: '2026-01-01T00:30:00Z',
        title: 'Pilot',
        episode: 0,
      },
    ],
  );
  assert.ok(!xml.includes('xmltv_ns'));
  assert.ok(xml.includes('<episode-num system="onscreen">E0</episode-num>'));
  assert.equal(xmltvTime('2026-12-31T23:59:59.999Z'), '20261231235959 +0000');
  assert.equal(xmlText('فارسی — 😀'), 'فارسی — 😀', 'non-ASCII and astral characters pass through');
});

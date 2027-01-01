// The mapping table (EP-32.3; integration-feeds.md §6.2): the restricted path grammar, the closed
// set of transforms, what is refused on save, what is an ITEM's problem — over a real-shaped RSS
// document and a JSON API response.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  parseDate,
  parseDocument,
  parseMapping,
  parseXml,
  runMapping,
  type FeedMapping,
} from '../src/index.ts';
import { parseJsonPath, parseXmlItemsPath, parseXmlSourcePath, selectJson } from '../src/paths.ts';

const RSS = `<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0" xmlns:media="http://search.yahoo.com/mrss/" xmlns:dc="http://purl.org/dc/elements/1.1/">
  <channel>
    <title>Wire</title>
    <item>
      <title>  Storm reaches the coast  </title>
      <description><![CDATA[<p>Winds of <b>120 km/h</b></p>]]></description>
      <pubDate>Thu, 03 Dec 2026 09:30:00 +0100</pubDate>
      <category>weather</category>
      <category>coast</category>
      <dc:creator>Desk A</dc:creator>
      <media:content url="https://cdn.example/storm.mp4" duration="93"/>
      <guid isPermaLink="false">wire-1</guid>
    </item>
    <item>
      <title>Second</title>
      <pubDate>not a date</pubDate>
      <media:content url="https://cdn.example/2.mp4" duration="ninety"/>
    </item>
    <item><description>no title here</description></item>
  </channel>
</rss>`;

const map = (raw: unknown, format: 'json' | 'xml'): FeedMapping => {
  const problems: string[] = [];
  const mapping = parseMapping(raw, format, problems);
  assert.deepEqual(problems, []);
  return mapping!;
};

const problemsOf = (raw: unknown, format: 'json' | 'xml' = 'json'): string[] => {
  const problems: string[] = [];
  parseMapping(raw, format, problems);
  return problems;
};

test('RSS: items by an absolute path, sources relative, prefixes and attributes as written', () => {
  const mapping = map(
    {
      items: '/rss/channel/item',
      key: 'guid',
      fields: [
        { source: 'title', target: 'title', transform: { kind: 'trim' } },
        // Constants: no source, a default — every item of this feed is a video.
        { target: 'mediaType', transform: { kind: 'default', value: 'video' } },
        { target: 'fileType', transform: { kind: 'default', value: 'mp4' } },
        { source: 'description', target: 'description' },
        { source: 'pubDate', target: 'expiresAt', transform: { kind: 'date', format: 'rfc-2822' } },
        { source: 'category', target: 'tags' },
        { source: 'dc:creator', target: 'extended.creator' },
        { source: 'media:content/@url', target: 'extended.mediaUrl' },
        { source: 'media:content/@duration', target: 'durationSec', transform: { kind: 'number' } },
      ],
    },
    'xml',
  );
  const run = runMapping(parseDocument(RSS, 'xml'), 'xml', mapping);
  assert.equal(run.itemCount, 3);

  const [first, second, third] = run.items;
  assert.deepEqual(first, {
    index: 0,
    key: 'wire-1',
    fields: {
      title: 'Storm reaches the coast',
      mediaType: 'video',
      fileType: 'mp4',
      description: '<p>Winds of <b>120 km/h</b></p>',
      expiresAt: '2026-12-03T08:30:00.000Z',
      tags: ['weather', 'coast'],
      'extended.creator': 'Desk A',
      'extended.mediaUrl': 'https://cdn.example/storm.mp4',
      durationSec: 93,
    },
    problems: [],
  });
  // The second item's data is wrong in two places: each is ITS problem, named by target.
  assert.deepEqual(second?.problems, [
    'expiresAt: "not a date" does not match the date format rfc-2822',
    'durationSec: "ninety" is not a number',
    'key: nothing was found for this item',
  ]);
  assert.equal(second?.fields['title'], 'Second');
  assert.equal(second?.key, undefined);
  assert.deepEqual(third?.problems, [
    'title: nothing was found for this item',
    'key: nothing was found for this item',
  ]);
});

test('JSON: steps, the array at the end yields its elements, own keys only', () => {
  const doc = {
    data: {
      results: [
        {
          headline: 'A',
          'dc:creator': 'B',
          tags: ['x', 'y', 'x'],
          links: [{ href: 'https://a.example/1' }, { href: 'https://a.example/2' }],
          episode: '7',
          aired: '2026-12-01 20:15:00',
          lang: 'fa-ir',
          genre: 'Drama',
          subjects: 'Politics; Economy ;;',
        },
      ],
    },
  };
  const mapping = map(
    {
      items: '$.data.results[*]',
      fields: [
        { source: '$.headline', target: 'title' },
        {
          source: "$['dc:creator']",
          target: 'extended.byline',
          transform: { kind: 'case', to: 'upper' },
        },
        { source: '$.tags', target: 'tags' },
        { source: '$.links[1].href', target: 'extended.link' },
        {
          source: '$.links[*].href',
          target: 'extended.links',
          transform: { kind: 'join', separator: ' | ' },
        },
        { source: '$.episode', target: 'episodeNo', transform: { kind: 'number' } },
        {
          source: '$.aired',
          target: 'productionDate',
          transform: { kind: 'date', format: 'yyyy-MM-dd HH:mm:ss', zone: '+03:30' },
        },
        { source: '$.lang', target: 'textLanguage' },
        { source: '$.genre', target: 'genre', transform: { kind: 'lookup' } },
        {
          source: '$.subjects',
          target: 'subjectIds',
          transform: { kind: 'split', separator: ';' },
        },
        {
          source: '$.missing',
          target: 'mediaType',
          transform: { kind: 'default', value: 'video' },
        },
        { target: 'fileType', transform: { kind: 'default', value: 'json' } },
        { source: '$.constructor', target: 'extended.proto' },
      ],
    },
    'json',
  );
  const [item] = runMapping(doc, 'json', mapping).items;
  assert.deepEqual(item?.problems, []);
  assert.deepEqual(item?.fields, {
    title: 'A',
    'extended.byline': 'B',
    tags: ['x', 'y'],
    'extended.link': 'https://a.example/2',
    'extended.links': 'https://a.example/1 | https://a.example/2',
    episodeNo: 7,
    // 20:15 at +03:30 is 16:45 UTC — the same day.
    productionDate: '2026-12-01',
    textLanguage: 'fa-IR',
    genre: { lookup: 'genre', label: 'Drama' },
    subjectIds: ['Politics', 'Economy'],
    mediaType: 'video',
    fileType: 'json',
    // `$.constructor` reaches nothing: keys are own properties only.
  });
  // No key path: the item is identified by its mapped fields.
  assert.match(item?.key ?? '', /^sha256:[0-9a-f]{64}$/);
  const again = runMapping(doc, 'json', mapping).items[0];
  assert.equal(again?.key, item?.key, 'the same fields, the same identity');
});

test('a single field never takes two values silently, and an object is not a value', () => {
  const mapping = map(
    {
      items: '$[*]',
      fields: [
        { target: 'mediaType', transform: { kind: 'default', value: 'document' } },
        { target: 'fileType', transform: { kind: 'default', value: 'json' } },
        { source: '$.names[*]', target: 'title' },
        { source: '$.meta', target: 'description' },
        { source: '$.n', target: 'episodeNo' },
      ],
    },
    'json',
  );
  const [item] = runMapping([{ names: ['a', 'b'], meta: { x: 1 }, n: '3' }], 'json', mapping).items;
  assert.deepEqual(item?.problems, [
    'title: 2 values for a single field — join them, or map a list target',
    'description: the path reaches an object, not a value — select a field inside it',
    'episodeNo: "3" is not a number — use the number transform',
  ]);
});

test('on save: every problem that needs no item — paths, targets, transforms, title, repeats', () => {
  assert.deepEqual(
    problemsOf({
      items: 'items',
      fields: [
        { source: '$.a', target: 'nonsense' },
        { source: '$.b..c', target: 'description' },
        { source: '$.c', target: 'description', transform: { kind: 'number' } },
        { source: '$.d', target: 'tags', transform: { kind: 'eval', code: '1' } },
        { source: '$.e', target: 'episodeNo', transform: { kind: 'default', value: 'seven' } },
        { source: '$.f', target: 'expiresAt', transform: { kind: 'date' } },
        { source: '$.g', target: 'genre', transform: { kind: 'lookup', vocabulary: 'x' } },
        { source: '$.h', target: 'extended.bad key' },
      ],
      extra: 1,
    }),
    [
      'mapping.extra: is not a field of a mapping',
      'mapping.items: must start with $',
      'mapping.fields[0].target: "nonsense" is not a target — title, description, mediaType, fileType, categoryId, episodeNo, allowedBroadcastCount, durationSec, productionDate, textLanguage, expiresAt, genre, supplyType, productionGroup, structureId, subjectIds, classificationIds, tags, or extended.<key>',
      'mapping.fields[1].source: has no name after the "." at 3',
      'mapping.fields[2].target: description is already mapped by fields[1]',
      'mapping.fields[2].transform: number does not suit description (string)',
      'mapping.fields[3].transform.kind: must be one of trim, case, number, date, split, join, default, lookup, html',
      'mapping.fields[4].transform.value: episodeNo takes a number',
      'mapping.fields[5].transform.format: is required — a date is parsed with a STATED format',
      'mapping.fields[6].transform.vocabulary: is not a parameter of lookup',
      'mapping.fields[7].target: "extended.bad key" is not a target — title, description, mediaType, fileType, categoryId, episodeNo, allowedBroadcastCount, durationSec, productionDate, textLanguage, expiresAt, genre, supplyType, productionGroup, structureId, subjectIds, classificationIds, tags, or extended.<key>',
      'mapping.fields: must map title, mediaType, fileType — MAM creates no asset without them (a default transform will do)',
    ],
  );
  // A row without a source is a constant — with a default, and only with one.
  assert.deepEqual(
    problemsOf({
      items: '$',
      fields: [
        { source: '$.t', target: 'title' },
        { target: 'mediaType', transform: { kind: 'default', value: 'document' } },
        { target: 'fileType' },
      ],
    }),
    ['mapping.fields[2].source: is required, a path — or omit it with a default, for a constant'],
  );
  assert.deepEqual(
    problemsOf({ items: '$', key: '$..id', fields: [{ source: '$.t', target: 'title' }] }).slice(
      0,
      1,
    ),
    ['mapping.key: has no name after the "." at 1'],
  );
  assert.deepEqual(problemsOf({ items: '$', fields: [] }), [
    'mapping.fields: is required — at least one row',
  ]);
});

test('the path grammar: what parses, and what is refused by name', () => {
  assert.deepEqual(parseJsonPath("$.a['b c'][3][*]"), [
    { kind: 'key', name: 'a' },
    { kind: 'key', name: 'b c' },
    { kind: 'index', index: 3 },
    { kind: 'all' },
  ]);
  for (const bad of ['$.a[?(@.x>1)]', '$..a', '$.a[-1]', 'a.b', '$.a()', "$['a'+'b']"]) {
    assert.equal(typeof parseJsonPath(bad), 'string', `${bad} must not parse`);
  }
  assert.deepEqual(parseXmlItemsPath('/rss/channel/item'), {
    elements: ['rss', 'channel', 'item'],
  });
  assert.match(String(parseXmlItemsPath('rss/item')), /absolute/);
  assert.match(String(parseXmlItemsPath('/rss/@v')), /not an attribute/);
  assert.deepEqual(parseXmlSourcePath('a:b/@c'), { elements: ['a:b'], attribute: 'c' });
  assert.deepEqual(parseXmlSourcePath('.'), { elements: [] });
  for (const bad of ['//title', '/title', 'a/@b/c', 'a[1]', 'text()', 'a//b']) {
    assert.equal(typeof parseXmlSourcePath(bad), 'string', `${bad} must not parse`);
  }
  // An object's values under [*]; nothing reached is no value, not an error.
  assert.deepEqual(selectJson({ a: { x: 1, y: 2 } }, parseJsonPath('$.a[*]') as never), [1, 2]);
  assert.deepEqual(selectJson({ a: 1 }, parseJsonPath('$.b.c') as never), []);
});

test('dates are read with the STATED format only — no guessing, no rollover', () => {
  assert.equal(
    parseDate('2026-12-03T10:00:00+01:00', 'iso-8601', 'Z'),
    Date.parse('2026-12-03T09:00:00Z'),
  );
  assert.equal(parseDate('2026-12-03', 'iso-8601', 'Z'), Date.parse('2026-12-03T00:00:00Z'));
  assert.equal(
    parseDate('2026-12-03T10:00:00', 'iso-8601', 'Z'),
    undefined,
    'an ISO time needs its offset',
  );
  assert.equal(
    parseDate('Thu, 3 Dec 2026 09:30 GMT', 'rfc-2822', 'Z'),
    Date.parse('2026-12-03T09:30:00Z'),
  );
  assert.equal(parseDate('1764754200', 'unix-seconds', 'Z'), 1764754200_000);
  assert.equal(parseDate('03/12/2026', 'dd/MM/yyyy', '-05:00'), Date.parse('2026-12-03T05:00:00Z'));
  assert.equal(parseDate('2026-02-30', 'yyyy-MM-dd', 'Z'), undefined, 'February has no 30th');
  assert.equal(parseDate('2026-12-03 24:00:00', 'yyyy-MM-dd HH:mm:ss', 'Z'), undefined);
  assert.equal(parseDate('12/03/2026', 'yyyy-MM-dd', 'Z'), undefined);
  assert.deepEqual(
    problemsOf({
      items: '$',
      fields: [
        { source: '$.t', target: 'title' },
        { target: 'mediaType', transform: { kind: 'default', value: 'document' } },
        { target: 'fileType', transform: { kind: 'default', value: 'json' } },
        { source: '$.d', target: 'productionDate', transform: { kind: 'date', format: 'MM/dd' } },
        {
          source: '$.e',
          target: 'expiresAt',
          transform: { kind: 'date', format: 'yyyyMMdd', zone: 'CET' },
        },
      ],
    }),
    [
      'mapping.fields[3].transform.format: must be one of iso-8601, rfc-2822, unix-seconds, unix-millis, or a pattern with yyyy, MM and dd (and HH, mm, ss)',
      'mapping.fields[4].transform.zone: must be Z or ±HH:MM',
    ],
  );
});

test('XML is parsed strictly: an entity declaration is refused, an undefined entity and a broken document too', () => {
  const bomb = `<?xml version="1.0"?><!DOCTYPE lolz [<!ENTITY lol "lol"><!ENTITY lol2 "&lol;&lol;">]><r>&lol2;</r>`;
  assert.throws(() => parseXml(bomb), /declares entities/);
  const xxe = `<?xml version="1.0"?><!DOCTYPE r [<!ENTITY x SYSTEM "file:///etc/passwd">]><r>&x;</r>`;
  assert.throws(() => parseXml(xxe), /declares entities/);
  assert.throws(() => parseXml('<r>&nope;</r>'), /not well-formed/);
  assert.throws(() => parseXml('<r><a></r>'), /not well-formed/);
  assert.throws(() => parseDocument('{"a":', 'json'), /not JSON/);
  // The predefined entities and character references are text, as they should be.
  const root = parseXml('<r a="x &amp; y"><t>a &lt; b &#233;</t></r>');
  assert.equal(root.attributes['a'], 'x & y');
  const [child] = root.children as { name: string; attributes: object; children: string[] }[];
  assert.equal(child?.name, 't');
  assert.deepEqual({ ...child?.attributes }, {});
  assert.deepEqual(child?.children, ['a < b é']);
});

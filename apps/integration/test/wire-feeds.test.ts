// Feeds whose items become wires (EP-38.5; integration-feeds.md §13.20): the wire's targets, HTML to
// text, and each ready-made mapping over a document shaped as its standard shapes them.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  FEED_TEMPLATES,
  parseDocument,
  parseInboundFeedInput,
  parseMapping,
  parsePreviewRequest,
  runMapping,
  textOfHtml,
  type FeedFormat,
  type MappedItem,
  type MappingRow,
} from '../src/index.ts';

// --- HTML to text ------------------------------------------------------------------------------------

test('HTML becomes its words, a blank line between blocks', () => {
  const cases: [string, string][] = [
    ['<p>One &amp; <b>two</b>.</p>\n  <p>Three</p>', 'One & two.\n\nThree'],
    ['plain,  as it\n is', 'plain, as it is'],
    [
      '<h2>Head</h2><p>a<br>b</p><ul><li>x</li><li>y</li></ul>after',
      'Head\n\na\nb\n\nx\ny\n\nafter',
    ],
    ['<p>a</p><script>alert(1)</script><style>p{}</style><!-- c --><p>b', 'a\n\nb'],
    ['<table><tr><td>1</td><td>2</td></tr></table>', '1 2'],
    ['&lt;b&gt; stays text', '<b> stays text'],
    ['', ''],
  ];
  for (const [html, text] of cases) assert.equal(textOfHtml(html), text, html);
  const deep = `${'<div>'.repeat(400)}x${'</div>'.repeat(400)}`;
  assert.equal(textOfHtml(deep), 'x');
});

// --- the targets ---------------------------------------------------------------------------------------

const problemsOf = (fields: MappingRow[], type?: 'asset' | 'wire'): string[] => {
  const problems: string[] = [];
  parseMapping({ items: '$', fields }, 'json', problems, type);
  return problems;
};
const HEADLINE: MappingRow = { source: '$.h', target: 'headline' };

test('a wire has its own targets, and needs a headline', () => {
  assert.deepEqual(problemsOf([HEADLINE], 'wire'), []);
  assert.deepEqual(problemsOf([{ source: '$.b', target: 'body' }], 'wire'), [
    'mapping.fields: must map headline — Newsroom keeps no wire item without it (a default transform will do)',
  ]);
  for (const target of ['title', 'extended.desk']) {
    const [problem, ...rest] = problemsOf([HEADLINE, { source: '$.x', target }], 'wire');
    assert.match(
      problem ?? '',
      new RegExp(`"${target}" is not a target — headline, body, .*language$`),
    );
    assert.deepEqual(rest, []);
  }
  assert.match(problemsOf([HEADLINE]).join(), /"headline" is not a target.*extended\.<key>/);
  const html = (target: string): MappingRow => ({
    source: '$.x',
    target,
    transform: { kind: 'html' },
  });
  assert.deepEqual(problemsOf([HEADLINE, html('body')], 'wire'), []);
  assert.match(
    problemsOf([HEADLINE, html('urgency')], 'wire').join(),
    /html does not suit urgency/,
  );
});

const one = (item: unknown, rows: MappingRow[]): MappedItem =>
  runMapping(item, 'json', { items: '$', fields: [HEADLINE, ...rows] }, { targetType: 'wire' })
    .items[0]!;
const row = (target: string): MappingRow => ({ source: '$.x', target });

test('what a wire cannot hold is the item’s problem', () => {
  const problem = (x: unknown, target: string) => one({ h: 'H', x }, [row(target)]).problems;
  assert.deepEqual(problem(0, 'urgency'), ['urgency: 0 is not from 1 to 9']);
  assert.deepEqual(problem(10, 'urgency'), ['urgency: 10 is not from 1 to 9']);
  assert.deepEqual([problem(1, 'urgency'), problem(9, 'urgency')], [[], []]);
  assert.match(problem('English', 'language').join(), /"English" is not a language tag/);
  assert.match(problem('en_GB', 'language').join(), /is not a language tag/);
  assert.equal(one({ h: 'H', x: 'PT-br' }, [row('language')]).fields['language'], 'pt-BR');
  assert.deepEqual(problem('x'.repeat(100_001), 'body'), [
    'body: is longer than 100000 characters',
  ]);
  assert.deepEqual(problem('x'.repeat(100_000), 'body'), []);
  assert.deepEqual(one({ x: 1 }, []).problems, ['headline: nothing was found for this item']);
});

test('characters no text holds are taken out, in a value and in a key', () => {
  const mapping = { items: '$', key: '$.id', fields: [HEADLINE] };
  const doc = JSON.parse(
    '{"h":"\\u0001BC-\\u0000Port\\tx \\ud83d \\ud83d\\ude00","id":"a\\u0000b"}',
  ) as unknown;
  const [item] = runMapping(doc, 'json', mapping, { targetType: 'wire' }).items;
  assert.deepEqual(
    [item?.fields['headline'], item?.key, item?.problems],
    ['BC-Port\tx  😀', 'ab', []],
  );
});

// --- the feed and the preview --------------------------------------------------------------------------

const FEED = {
  name: 'Agency',
  format: 'json',
  source: { url: 'https://wires.example/latest.json' },
  enabled: false,
};

test('a feed says what its items become, and its mapping is read as that', () => {
  const mapping = { items: '$', fields: [HEADLINE] };
  assert.equal(parseInboundFeedInput({ ...FEED, targetType: 'wire', mapping }).targetType, 'wire');
  assert.ok(!('targetType' in parseInboundFeedInput(FEED)), 'what was not said is not made up');
  assert.throws(() => parseInboundFeedInput({ ...FEED, mapping }), /"headline" is not a target/);
  assert.throws(
    () => parseInboundFeedInput({ ...FEED, targetType: 'rundown' }),
    /targetType: must be one of asset, wire/,
  );
  const preview = { format: 'json', mapping, sample: '{}' };
  assert.equal(parsePreviewRequest({ ...preview, targetType: 'wire' }).targetType, 'wire');
  assert.throws(() => parsePreviewRequest(preview), /"headline" is not a target/);
});

// --- the ready-made mappings --------------------------------------------------------------------------

const NINJS_1 = {
  uri: 'urn:agency:1',
  type: 'text',
  versioncreated: '2027-01-02T09:30:00+01:00',
  embargoed: '2027-01-02T12:00:00Z',
  language: 'en-GB',
  urgency: 3,
  headline: 'Port strike enters second week',
  body_html: '<p>Workers at the port voted.</p><p>Talks resume on Monday.</p>',
};
const NINJS_2 = {
  ...NINJS_1,
  headlines: [
    { role: 'main', value: NINJS_1.headline },
    { role: 'short', value: 'Port strike' },
  ],
  bodies: [{ role: 'main', contenttype: 'text/html', value: NINJS_1.body_html }],
};
const NINJS_3 = {
  uri: NINJS_1.uri,
  versionCreated: NINJS_1.versioncreated,
  embargoedUntil: NINJS_1.embargoed,
  language: 'en-GB',
  urgency: 3,
  headlines: NINJS_2.headlines,
  bodies: [{ role: 'main', contentType: 'text/html', value: NINJS_1.body_html }],
};
const g2 = (content: string, embargoed = '<embargoed>2027-01-02T12:00:00Z</embargoed>') =>
  `<?xml version="1.0" encoding="UTF-8"?>
<newsMessage xmlns="http://iptc.org/std/nar/2006-10-01/">
  <header><sent>2027-01-02T09:31:00Z</sent></header>
  <itemSet>
    <newsItem guid="urn:agency:1" version="2" standard="NewsML-G2" standardversion="2.36">
      <itemMeta>
        <itemClass qcode="ninat:text"/>
        <versionCreated>2027-01-02T09:30:00+01:00</versionCreated>
        ${embargoed}
      </itemMeta>
      <contentMeta>
        <urgency>3</urgency>
        <language tag="en-GB"/>
        <headline>
          Port strike enters second week
        </headline>
      </contentMeta>
      <contentSet><inlineXML>${content}</inlineXML></contentSet>
    </newsItem>
  </itemSet>
</newsMessage>`;
const PARAGRAPHS = '<p>Workers at the port voted.</p>\n<p>Talks resume on Monday.</p>';
const XHTML = `<html xmlns="http://www.w3.org/1999/xhtml"><head><title>t</title></head><body>${PARAGRAPHS}</body></html>`;
const NITF = `<nitf xmlns="http://iptc.org/std/NITF/2006-10-18/"><body><body.head/><body.content>${PARAGRAPHS}</body.content></body></nitf>`;

const SAMPLES: Readonly<Record<string, string>> = {
  'ninjs-1': JSON.stringify(NINJS_1),
  'ninjs-2': JSON.stringify(NINJS_2),
  'ninjs-3': JSON.stringify(NINJS_3),
  'newsml-g2': g2(XHTML),
  'newsml-g2-nitf': g2(NITF),
};

const mapped = (id: string, sample: string) => {
  const template = FEED_TEMPLATES.find((t) => t.id === id)!;
  const { format, mapping, targetType } = template;
  return runMapping(parseDocument(sample, format as FeedFormat), format, mapping, { targetType });
};

test('every ready-made mapping is one a feed may be saved with, and reads its own format', () => {
  assert.deepEqual(FEED_TEMPLATES.map((t) => t.id).sort(), Object.keys(SAMPLES).sort());
  for (const { id, format, mapping, targetType } of FEED_TEMPLATES) {
    const feed = { ...FEED, format, mapping, targetType };
    assert.deepEqual(parseInboundFeedInput(feed).mapping, mapping, id);
    const { items } = mapped(id, SAMPLES[id]!);
    assert.equal(items.length, 1, id);
    const { fields, problems } = items[0]!;
    assert.deepEqual(problems, [], id);
    assert.deepEqual(
      fields,
      {
        itemId: 'urn:agency:1',
        headline: 'Port strike enters second week',
        body: 'Workers at the port voted.\n\nTalks resume on Monday.',
        publishedAt: '2027-01-02T08:30:00.000Z',
        embargoUntil: '2027-01-02T12:00:00.000Z',
        urgency: 3,
        language: 'en-GB',
      },
      id,
    );
  }
});

test('ninjs: a list of items is as many, and a corrected item is another', () => {
  const corrected = { ...NINJS_1, headline: 'Port strike ends' };
  const { items } = mapped('ninjs-1', JSON.stringify([NINJS_1, corrected, NINJS_1]));
  const [first, second, third] = items.map((i) => i.key);
  assert.equal(items.length, 3);
  assert.notEqual(first, second, 'with the agency’s id as the key the correction would be lost');
  assert.equal(first, third);
});

test('an embargo that says nothing is a problem, not an item without one', () => {
  const [item] = mapped('newsml-g2', g2(XHTML, '<embargoed/>')).items;
  assert.match(item?.problems.join() ?? '', /^embargoUntil: .*iso-8601/);
  const [free] = mapped('newsml-g2', g2(XHTML, '')).items;
  assert.deepEqual([free?.problems, free?.fields['embargoUntil']], [[], undefined]);
});

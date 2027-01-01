// Ready-made mappings (EP-38.5; integration-feeds.md §6.2): the news formats agencies send, mapped to
// a wire. A starting point: an administrator takes one into a feed, looks at the preview of what
// their agency really sends, and changes what differs. Nothing ties a feed to the one it began as.
//
// None has a `key`. An agency corrects an item under the id it already had, and with the id as the key
// the correction would be a duplicate and dropped. Without one an edited item is a new item (§13.4),
// and `itemId` is what tells Newsroom that the two are versions of one.

import type { FeedFormat } from './feed.ts';
import type { FeedMapping, MappingRow, TargetType } from './mapping.ts';

export interface FeedTemplate {
  id: string;
  name: string;
  format: FeedFormat;
  targetType: TargetType;
  mapping: FeedMapping;
}

const trimmed = (source: string, target: string): MappingRow => ({
  source,
  target,
  transform: { kind: 'trim' },
});
const instant = (source: string, target: string): MappingRow => ({
  source,
  target,
  transform: { kind: 'date', format: 'iso-8601' },
});
const html = (source: string, target: string): MappingRow => ({
  source,
  target,
  transform: { kind: 'html' },
});

/**
 * ninjs says what one item is and not how several are sent together. `$` is the document itself, or
 * each of its items when it is a list; an agency's own envelope is a longer path (`$.items[*]`).
 */
const ninjs = (version: number, over: Record<'headline' | 'body' | 'at' | 'embargo', string>) =>
  ({
    id: `ninjs-${version}`,
    name: `IPTC ninjs ${version}.x`,
    format: 'json',
    targetType: 'wire',
    mapping: {
      items: '$',
      fields: [
        trimmed('$.uri', 'itemId'),
        html(over.headline, 'headline'),
        html(over.body, 'body'),
        instant(over.at, 'publishedAt'),
        instant(over.embargo, 'embargoUntil'),
        { source: '$.urgency', target: 'urgency' },
        trimmed('$.language', 'language'),
      ],
    },
  }) satisfies FeedTemplate;

/** The two differ in where the words are: XHTML, or NITF. */
const newsmlG2 = (id: string, name: string, paragraphs: string) =>
  ({
    id,
    name,
    format: 'xml',
    targetType: 'wire',
    mapping: {
      items: '/newsMessage/itemSet/newsItem',
      fields: [
        trimmed('@guid', 'itemId'),
        trimmed('contentMeta/headline', 'headline'),
        { source: paragraphs, target: 'body', transform: { kind: 'join', separator: '\n\n' } },
        instant('itemMeta/versionCreated', 'publishedAt'),
        instant('itemMeta/embargoed', 'embargoUntil'),
        { source: 'contentMeta/urgency', target: 'urgency', transform: { kind: 'number' } },
        trimmed('contentMeta/language/@tag', 'language'),
      ],
    },
  }) satisfies FeedTemplate;

export const FEED_TEMPLATES: readonly FeedTemplate[] = [
  // 1.x leaves the word after `body_` to whoever sends it; `html` is what most say.
  ninjs(1, {
    headline: '$.headline',
    body: '$.body_html',
    at: '$.versioncreated',
    embargo: '$.embargoed',
  }),
  ninjs(2, {
    headline: '$.headlines[0].value',
    body: '$.bodies[0].value',
    at: '$.versioncreated',
    embargo: '$.embargoed',
  }),
  // 3.x is 2.x in camelCase, except the embargo, which has another name altogether.
  ninjs(3, {
    headline: '$.headlines[0].value',
    body: '$.bodies[0].value',
    at: '$.versionCreated',
    embargo: '$.embargoedUntil',
  }),
  newsmlG2('newsml-g2', 'IPTC NewsML-G2 (XHTML)', 'contentSet/inlineXML/html/body/p'),
  newsmlG2(
    'newsml-g2-nitf',
    'IPTC NewsML-G2 (NITF)',
    'contentSet/inlineXML/nitf/body/body.content/p',
  ),
];

// A wire item: what an agency sent, as it came (newsroom.md §3, §6.3). Nobody edits one. A story is
// made from it, and that is edited.

import type { EventPayloads } from '@atlas/contracts';
import { ValidationError } from '@atlas/service-kit';
import { bodyOf, id, instant, integer, prose, required, text } from './fields.ts';
import { MAX_PARAGRAPH_TEXT, MAX_PARAGRAPHS, MAX_SCRIPT_TEXT } from './script.ts';

export interface WireItem {
  id: string;
  channelId: string;
  /** The inbound feed it came by, and what that was called then. */
  source: string;
  sourceName?: string;
  /** The agency's own id. Items of one feed with the same are versions of one. */
  itemId?: string;
  receivedAt: string;
  publishedAt?: string;
  headline: string;
  /** Plain text; a blank line parts paragraphs. */
  body?: string;
  language?: string;
  /** IPTC's scale: 1 is the most urgent. */
  urgency?: number;
  embargoUntil?: string;
  usedInStoryId?: string;
  version: number;
}

/** `newerId`: the latest version of it, when this is not it. Worked out when read, never kept. */
export type WireView = WireItem & { newerId?: string };

/**
 * When it is from. What the agency says, unless that is still to come: a clock that is ahead would
 * hold its items at the top of the list.
 */
export const sortedAt = (w: WireItem): string =>
  w.publishedAt !== undefined && w.publishedAt < w.receivedAt ? w.publishedAt : w.receivedAt;

/** Lines without the space around them, and no more than one blank line together. */
const tidy = (value: string): string =>
  value
    .split('\n')
    .map((line) => line.replace(/[\t ]+/g, ' ').trim())
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();

/** The item as announced under `wireId`, or everything that is wrong with it. */
export function wireFrom(
  channelId: string,
  wireId: string,
  item: EventPayloads['feed.item.received'],
): { wire: WireItem } | { problems: string[] } {
  const problems: string[] = [];
  const read = <T>(reader: () => T): T | undefined => {
    try {
      return reader();
    } catch (err) {
      if (!(err instanceof ValidationError)) throw err;
      problems.push(err.message);
      return undefined;
    }
  };
  const names = 'headline body itemId publishedAt embargoUntil urgency language'.split(' ');
  const f = read(() => bodyOf(item.fields ?? {}, names, 'fields')) ?? {};
  const headline = read(() => required(text(f['headline'], 'headline', 1000), 'headline'));
  const fields = {
    sourceName: item.feedName,
    itemId: read(() => text(f['itemId'], 'itemId', 512)),
    publishedAt: read(() => instant(f['publishedAt'], 'publishedAt')),
    body: tidy(read(() => prose(f['body'], 'body', MAX_SCRIPT_TEXT)) ?? '') || undefined,
    language: read(() => text(f['language'], 'language', 35)),
    urgency: read(() => integer(f['urgency'], 'urgency', { min: 1, max: 9 })),
    embargoUntil: read(() => instant(f['embargoUntil'], 'embargoUntil')),
  };
  if (headline === undefined || problems.length > 0) return { problems };
  const said = Object.entries(fields).filter(([, v]) => v !== undefined);
  return {
    wire: {
      id: wireId,
      channelId,
      source: item.feedId,
      receivedAt: new Date(item.receivedAt).toISOString(),
      headline: tidy(headline).replaceAll('\n', ' '),
      ...(Object.fromEntries(said) as Partial<WireItem>),
      version: 1,
    },
  };
}

/** A text within `max` characters: cut between two words when it is longer. */
export const shortened = (value: string, max: number): string =>
  value.length <= max
    ? value
    : `${value.slice(0, max - 1).replace(/\s+\S*$|\p{Surrogate}$/u, '')}…`;

/** Of a script's paragraphs, kept back for what a long one is cut into. */
const SPARE = (2 * MAX_SCRIPT_TEXT) / MAX_PARAGRAPH_TEXT;

/**
 * What a script made from this text begins with: a paragraph for each of its own. An item always fits
 * in a script, whatever it is like: one with too many has several in each, and one that is too long is
 * cut.
 */
export function paragraphsIn(body: string): string[] {
  const parts = body.split('\n\n');
  const together = Math.ceil(parts.length / (MAX_PARAGRAPHS - SPARE));
  const paragraphs: string[] = [];
  for (let i = 0; i < parts.length; i += together) {
    paragraphs.push(parts.slice(i, i + together).join('\n\n'));
  }
  // Half the bound: these are counted in characters, and one may be two of what the bound counts.
  const cut = new RegExp(`[^]{1,${MAX_PARAGRAPH_TEXT / 2}}`, 'gu');
  return paragraphs.flatMap((p) => (p.length <= MAX_PARAGRAPH_TEXT ? [p] : (p.match(cut) ?? [])));
}

export interface Promotion {
  slug?: string;
  rundownId?: string;
}

export function parsePromoteWire(value: unknown): Promotion {
  const b = bodyOf(value ?? {}, ['slug', 'rundownId']);
  const slug = text(b['slug'], 'slug', 120);
  const rundownId = id(b['rundownId'], 'rundownId');
  return {
    ...(slug !== undefined ? { slug } : {}),
    ...(rundownId !== undefined ? { rundownId } : {}),
  };
}

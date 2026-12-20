// The web publish connector (EP-37.10 part 3; integration-feeds.md §13.19): a category's web
// profile, resolved from what Integration holds, turns an approval, an airing's scheduled start or an
// operator's request into a PUBLICATION — one asset on one site, for one airing or none — which a
// worker sends as a signed JSON POST and later withdraws, when its window or keep-duration ends.

import type { Programme, WebFields } from './epg.ts';

export const PUBLICATION_SOURCES = ['approval', 'broadcast', 'manual'] as const;
export type PublicationSource = (typeof PUBLICATION_SOURCES)[number];
export const PUBLICATION_STATES = [
  'queued',
  'published',
  'withdrawn',
  'failed',
  'skipped',
] as const;
export type PublicationState = (typeof PUBLICATION_STATES)[number];

/** One asset on one site (for one airing, when the airing triggered it). */
export interface WebPublication {
  id: string;
  channelId: string;
  /** The site's key, as the category's `webTarget` named it. */
  targetKey: string;
  assetId: string;
  /** The airing that triggered it (on-broadcast), with its web overrides. */
  airing?: {
    scheduleId: string;
    itemId: string;
    start: string;
    end: string;
    webTitle?: string;
    webSummary?: string;
    webDescription?: string;
  };
  source: PublicationSource;
  state: PublicationState;
  /** When it is due: a queued one to publish, a published one to withdraw. Absent: nothing due. */
  dueAt?: string;
  /** An operator asked for a withdrawal before its time. */
  withdrawRequested?: boolean;
  publishedAt?: string;
  withdrawnAt?: string;
  attempt: number;
  leaseUntil?: string;
  lastError?: string;
  createdAt: string;
  /** +1 per write: compare-and-set, and how a replica claims it. */
  revision: number;
}

/** The unique slot a publication fills: one per site, asset and airing (`''` for none). */
export const itemKeyOf = (p: Pick<WebPublication, 'airing'>): string => p.airing?.itemId ?? '';

/** What the site receives (§13.19): metadata only — no file URL is minted. */
export interface WebRecord {
  action: 'publish';
  publication: string;
  site: string;
  asset: { id: string; durationSec?: number; episode?: number };
  title: string;
  summary?: string;
  description?: string;
  webCategory?: string;
  featured: boolean;
  window: { start?: string; end?: string };
  airing?: { scheduleId: string; itemId: string; start: string; end: string };
  publishedAt: string;
}

/**
 * The web record. Precedence (decided 2026-12-20): the airing's override, then the category's
 * profile, then the asset's own title and description. An on-approval or manual publication has no
 * airing, so it starts at the profile.
 */
export function webRecord(
  publication: WebPublication,
  profile: WebFields,
  asset: Record<string, unknown>,
  at: string,
): WebRecord {
  const str = (v: unknown) => (typeof v === 'string' && v !== '' ? v : undefined);
  const num = (v: unknown) => (typeof v === 'number' ? v : undefined);
  const a = publication.airing;
  const title = a?.webTitle ?? profile.webTitle ?? str(asset['title']) ?? publication.assetId;
  const summary = a?.webSummary ?? profile.webSummary;
  const description = a?.webDescription ?? profile.webDescription ?? str(asset['description']);
  const durationSec = num(asset['durationSec']);
  const episode = num(asset['episodeNo']);
  return {
    action: 'publish',
    publication: publication.id,
    site: publication.targetKey,
    asset: {
      id: publication.assetId,
      ...(durationSec !== undefined ? { durationSec } : {}),
      ...(episode !== undefined ? { episode } : {}),
    },
    title,
    ...(summary !== undefined ? { summary } : {}),
    ...(description !== undefined ? { description } : {}),
    ...(profile.webCategory !== undefined ? { webCategory: profile.webCategory } : {}),
    featured: profile.featured ?? false,
    window: {
      ...(profile.publishStart !== undefined ? { start: profile.publishStart } : {}),
      ...(profile.publishEnd !== undefined ? { end: profile.publishEnd } : {}),
    },
    ...(a !== undefined
      ? { airing: { scheduleId: a.scheduleId, itemId: a.itemId, start: a.start, end: a.end } }
      : {}),
    publishedAt: at,
  };
}

/** The airing part of a publication, from a held programme and its schedule. */
export function airingOf(scheduleId: string, p: Programme): NonNullable<WebPublication['airing']> {
  return {
    scheduleId,
    itemId: p.itemId,
    start: p.start,
    end: p.end,
    ...(p.webTitle !== undefined ? { webTitle: p.webTitle } : {}),
    ...(p.webSummary !== undefined ? { webSummary: p.webSummary } : {}),
    ...(p.webDescription !== undefined ? { webDescription: p.webDescription } : {}),
  };
}

/**
 * When a published record comes down: the window's end, or publishedAt + webKeepDuration, whichever
 * is first. Absent: it stays until withdrawn by hand.
 */
export function withdrawAtOf(
  profile: WebFields,
  publishedAt: Date,
  addDuration: (at: Date, duration: string) => Date,
): string | undefined {
  const ends: number[] = [];
  if (profile.publishEnd !== undefined) ends.push(Date.parse(profile.publishEnd));
  if (profile.webKeepDuration !== undefined) {
    ends.push(addDuration(publishedAt, profile.webKeepDuration).getTime());
  }
  return ends.length === 0 ? undefined : new Date(Math.min(...ends)).toISOString();
}

/** Why a profile publishes nothing for this trigger, or undefined when it does. */
export function notPublishing(profile: WebFields, trigger: PublicationSource): string | undefined {
  if (profile.webTarget === undefined) return 'the category names no web target';
  if (trigger === 'manual') return undefined;
  if (profile.webState !== 'published') return 'the category does not publish to the web';
  const wanted = trigger === 'approval' ? 'on-approval' : 'on-broadcast';
  if (profile.sendTrigger !== wanted) return `the category sends ${profile.sendTrigger ?? 'never'}`;
  return undefined;
}

/** `*` is the channel token: what the connector acts on (§13.19). */
export const WEB_PATTERNS = ['atlas.*.asset.approved', 'atlas.*.schedule.sent-to-air'] as const;

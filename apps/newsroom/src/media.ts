// What MAM has said of each asset, as far as a clip needs it (newsroom.md §3): Newsroom's own record,
// kept from MAM's events, so that a script says what cannot air with MAM away.
//
// Each fact carries when MAM stated it, and one older than the fact held is ignored: they arrive on
// different events, and a redelivered approval must not undo a newer expiry. There is no title here. Who
// may read an asset's title is MAM's to say, by its category, and this service does not ask that.

import type { Envelope, EventPayloads } from '@atlas/contracts';
import type { Paragraph } from './script.ts';

/** `unknown`: MAM has said something of it, and no verdict yet. */
export type Verdict = 'approved' | 'rejected' | 'expired' | 'deleted' | 'unknown';

interface Facts {
  verdict: Verdict;
  /** When the approval lapses; absent when it does not. */
  expiresAt?: string;
  durationSec?: number;
}

export interface MediaState extends Facts {
  assetId: string;
  channelId: string;
  asOf: Partial<Record<keyof Facts, string>>;
}

/** Every other `asset.*` says nothing that matters here. */
export const MEDIA_EVENTS: readonly string[] = [
  'asset.created',
  'asset.updated',
  'asset.approved',
  'asset.rejected',
  'asset.expired',
  'asset.deleted',
];

/** What one event states; `null` states that there is none. */
type Stated = { verdict?: Verdict; expiresAt?: string | null; durationSec?: number | null };

function statedBy({ type, payload }: Envelope<object>): Stated {
  switch (type) {
    case 'asset.created': {
      const { durationSec } = (payload as EventPayloads['asset.created']).core;
      return durationSec === undefined ? {} : { durationSec };
    }
    case 'asset.updated': {
      const { expiresAt, durationSec } = payload as EventPayloads['asset.updated'];
      return {
        ...(expiresAt !== undefined ? { expiresAt } : {}),
        ...(durationSec !== undefined ? { durationSec } : {}),
      };
    }
    case 'asset.approved':
      // No expiry on an approval is a permanent one.
      return {
        verdict: 'approved',
        expiresAt: (payload as EventPayloads['asset.approved']).expiresAt ?? null,
      };
    case 'asset.rejected':
      return { verdict: 'rejected' };
    case 'asset.expired':
      return { verdict: 'expired' };
    case 'asset.deleted':
      return { verdict: 'deleted' };
    default:
      return {};
  }
}

/** The record after one event, or `undefined` when it says nothing newer than what is held. */
export function afterEvent(
  current: MediaState | undefined,
  envelope: Envelope<object>,
): MediaState | undefined {
  const at = envelope.occurredAt;
  const before: MediaState = current ?? {
    assetId: (envelope.payload as { assetId: string }).assetId,
    channelId: envelope.channelId,
    verdict: 'unknown',
    asOf: {},
  };
  const news = Object.entries(statedBy(envelope)).filter(([fact]) => {
    const asOf = before.asOf[fact as keyof Facts];
    // Of two stated at one moment the later delivery stands: the stream keeps MAM's order.
    return asOf === undefined || Date.parse(at) >= Date.parse(asOf);
  });
  if (news.length === 0) return undefined;
  const after = {
    ...before,
    ...Object.fromEntries(news),
    asOf: { ...before.asOf, ...Object.fromEntries(news.map(([fact]) => [fact, at])) },
  };
  return Object.fromEntries(
    Object.entries(after).filter(([, v]) => v !== null),
  ) as unknown as MediaState;
}

export type ClipIssueKind =
  'no-media' | 'not-approved' | 'rejected' | 'expired' | 'expires' | 'deleted' | 'too-long';

/** Why a clip cannot air. */
export interface ClipIssue {
  paragraphId: string;
  kind: ClipIssueKind;
  assetId?: string;
  /** With `expired` and `expires`: when the approval lapses. */
  expiresAt?: string;
  /** With `too-long`: how long the media is. */
  durationSec?: number;
}

/** An out point read off a proxy is a frame or two past what the original measures. */
const SLACK_SEC = 0.5;

/** What is wrong with one clip, if anything; `until` is when it has to be approved still. */
export function issueOf(
  clip: Paragraph,
  media: MediaState | undefined,
  { now, until }: { now: Date; until: Date },
): ClipIssue | undefined {
  const about = { paragraphId: clip.id };
  if (clip.mediaRef === undefined) return { ...about, kind: 'no-media' };
  const { assetId, outSec } = clip.mediaRef;
  const issue = (kind: ClipIssueKind, more: Partial<ClipIssue> = {}): ClipIssue => ({
    ...about,
    kind,
    assetId,
    ...more,
  });
  // An asset of another channel is not this one's to air: the same as one nobody has heard of.
  if (media === undefined || media.channelId !== clip.channelId || media.verdict === 'unknown') {
    return issue('not-approved');
  }
  const { verdict, expiresAt, durationSec } = media;
  if (verdict === 'rejected' || verdict === 'deleted') return issue(verdict);
  const lapses = expiresAt === undefined ? Infinity : Date.parse(expiresAt);
  const when = expiresAt === undefined ? {} : { expiresAt };
  // MAM says so when it notices; the time it gave is passed either way.
  if (verdict === 'expired' || lapses <= now.getTime()) return issue('expired', when);
  if (lapses < until.getTime()) return issue('expires', when);
  if (durationSec !== undefined && outSec > durationSec + SLACK_SEC) {
    return issue('too-long', { durationSec });
  }
  return undefined;
}

// The air gate (EP-24.8 = EP-31.5; scheduling.md §13d, decided with the product owner 2026-12-10)
// ◆ CORRECTNESS-CRITICAL — two reviewers and pairing; not AI-fast-tracked (DoD §7).
//
// "Only approved, unexpired media reach air." Validation (validation.ts) ADVISES; this REFUSES. It
// is the one function every export must pass before a byte is serialized or a file is sent (the
// send-to-air path, EP-31.6/31.7, calls it first and stops on `allowed: false`), and it is
// FAIL-CLOSED where validation is informative:
//
// - EVERY item that carries media is judged — top-level and inside a live item's sub-schedule
//   alike: a clip in a live show airs as surely as a programme does;
// - media Scheduling has heard NOTHING of is unapproved ("unknown"), never assumed fine;
// - the approval must hold until the item FINISHES airing — judged at air time, not now, the way
//   validation judges it — so an approval that lapses mid-item blocks the item;
// - an expiry that cannot be read as a time blocks too: a guard that cannot judge refuses;
// - superseded media (`asset.replaced`) is judged on its own approval, as ever: decided with the
//   product owner, nothing re-points an item but an operator;
// - the gate answers for the WHOLE reel: one blocked item blocks the export, and every blocked
//   item is named, so the operator fixes them in one pass.
//
// What it trusts: the approvals Scheduling HOLDS, kept from MAM's lifecycle events (approvals.ts) —
// the same data validation reads. A verdict MAM made seconds ago may not have arrived; the export
// path re-runs the gate immediately before it serializes, which narrows that window to the broker's
// lag, and never widens it. That residual window is a point for the paired review.

import type { MediaApproval } from './approvals.ts';
import type { ScheduleItem } from './schedule.ts';

export type AirBlockReason = 'not-approved' | 'expires-before-end' | 'expiry-unreadable';

export interface AirBlock {
  itemId: string;
  mediaId: string;
  reason: AirBlockReason;
  /** The approval state Scheduling holds for the media — `unknown` when it holds none. */
  state: MediaApproval['state'];
  expiresAt?: string;
  /** When the item starts and ends airing. */
  start: string;
  end: string;
}

export interface AirGateResult {
  allowed: boolean;
  /** Every item that may not air, in reel order — empty when `allowed`. */
  blocked: AirBlock[];
}

export function airGate(
  items: readonly ScheduleItem[],
  approvals: ReadonlyMap<string, MediaApproval>,
): AirGateResult {
  const blocked: AirBlock[] = [];
  const ordered = [...items].sort((a, b) =>
    a.start < b.start ? -1 : a.start > b.start ? 1 : a.seq - b.seq,
  );
  for (const item of ordered) {
    if (item.mediaId === undefined) continue; // a live item, a title, a break: no media to judge
    const approval = approvals.get(item.mediaId);
    const state = approval?.state ?? 'unknown';
    const base = {
      itemId: item.id,
      mediaId: item.mediaId,
      state,
      start: item.start,
      end: item.end,
    };
    if (state !== 'approved') {
      blocked.push({ ...base, reason: 'not-approved' });
      continue;
    }
    const expiresAt = approval?.expiresAt;
    if (expiresAt === undefined) continue; // a permanent approval
    const lapses = Date.parse(expiresAt);
    const ends = Date.parse(item.end);
    if (Number.isNaN(lapses) || Number.isNaN(ends)) {
      blocked.push({ ...base, expiresAt, reason: 'expiry-unreadable' });
    } else if (lapses < ends) {
      blocked.push({ ...base, expiresAt, reason: 'expires-before-end' });
    }
  }
  return { allowed: blocked.length === 0, blocked };
}

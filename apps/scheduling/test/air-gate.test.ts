// The air gate (EP-24.8 = EP-31.5) ◆ — pure, every edge. It REFUSES where validation advises, so
// each case below is a way media could reach air that must not, or one that must not be blocked.

import test from 'node:test';
import assert from 'node:assert/strict';
import { ulid } from '@atlas/contracts';
import { airGate, endOf, type MediaApproval, type ScheduleItem } from '../src/index.ts';

const T0 = Date.parse('2026-09-12T06:00:00.000Z');
const at = (min: number): string => new Date(T0 + min * 60_000).toISOString();
const SID = ulid();

function item(
  seq: number,
  startMin: number,
  durationMin: number,
  extra: Partial<ScheduleItem> = {},
): ScheduleItem {
  const start = at(startMin);
  return {
    id: ulid(),
    scheduleId: SID,
    seq,
    start,
    durationSec: durationMin * 60,
    end: endOf(start, durationMin * 60),
    fixed: false,
    itemType: 'media',
    mediaId: ulid(),
    description: '',
    repeat: false,
    featured: false,
    ...extra,
  };
}

const approval = (
  assetId: string,
  state: MediaApproval['state'],
  expiresAt?: string,
): [string, MediaApproval] => [
  assetId,
  { assetId, channelId: 'ch12', state, ...(expiresAt !== undefined ? { expiresAt } : {}) },
];

test('approved media with no expiry, or one past the item’s end, airs; media-less items are not judged', () => {
  const permanent = item(0, 0, 30);
  const lasting = item(1, 30, 30);
  const live = item(2, 60, 30, { itemType: 'live' });
  delete (live as Partial<ScheduleItem>).mediaId;
  const brk = item(3, 90, 2, { itemType: 'break' });
  delete (brk as Partial<ScheduleItem>).mediaId;
  const approvals = new Map([
    approval(permanent.mediaId!, 'approved'),
    // Expires exactly as the item ends: it holds for the whole airing.
    approval(lasting.mediaId!, 'approved', lasting.end),
  ]);
  assert.deepEqual(airGate([permanent, lasting, live, brk], approvals), {
    allowed: true,
    blocked: [],
  });
});

test('every state but approved blocks — and media Scheduling never heard of is unapproved, not fine', () => {
  const items = (['rejected', 'expired', 'deleted', 'unknown'] as const).map((_, i) =>
    item(i, i * 30, 30),
  );
  const approvals = new Map([
    approval(items[0]!.mediaId!, 'rejected'),
    approval(items[1]!.mediaId!, 'expired'),
    approval(items[2]!.mediaId!, 'deleted'),
    // items[3]: nothing held at all
  ]);
  const result = airGate(items, approvals);
  assert.equal(result.allowed, false);
  assert.deepEqual(
    result.blocked.map((b) => [b.itemId, b.reason, b.state]),
    [
      [items[0]!.id, 'not-approved', 'rejected'],
      [items[1]!.id, 'not-approved', 'expired'],
      [items[2]!.id, 'not-approved', 'deleted'],
      [items[3]!.id, 'not-approved', 'unknown'],
    ],
  );
});

test('an approval that lapses before the item FINISHES blocks it — judged at air time, not now', () => {
  const midway = item(0, 0, 60);
  const before = item(1, 60, 30);
  const approvals = new Map([
    approval(midway.mediaId!, 'approved', at(30)), // lapses half-way through
    approval(before.mediaId!, 'approved', at(10)), // lapsed before it starts
  ]);
  const { allowed, blocked } = airGate([midway, before], approvals);
  assert.equal(allowed, false);
  assert.deepEqual(
    blocked.map((b) => [b.itemId, b.reason, b.expiresAt]),
    [
      [midway.id, 'expires-before-end', at(30)],
      [before.id, 'expires-before-end', at(10)],
    ],
  );
});

test('an expiry the gate cannot read as a time refuses — a guard that cannot judge does not pass', () => {
  const odd = item(0, 0, 30);
  const result = airGate([odd], new Map([approval(odd.mediaId!, 'approved', 'next tuesday')]));
  assert.deepEqual(
    result.blocked.map((b) => b.reason),
    ['expiry-unreadable'],
  );
});

test('media INSIDE a live item’s sub-schedule is judged like any other: a clip in a live show airs', () => {
  const show = item(0, 0, 60, { itemType: 'live' });
  delete (show as Partial<ScheduleItem>).mediaId;
  const clip = item(0, 10, 5, { parentItemId: show.id });
  const result = airGate([show, clip], new Map([approval(clip.mediaId!, 'rejected')]));
  assert.deepEqual(
    result.blocked.map((b) => b.itemId),
    [clip.id],
  );
});

test('superseded media is judged on its own approval — the gate re-points nothing', () => {
  const old = item(0, 0, 30);
  const [id, a] = approval(old.mediaId!, 'approved');
  const result = airGate([old], new Map([[id, { ...a, replacedById: ulid() }]]));
  assert.equal(result.allowed, true);
});

test('one blocked item blocks the reel; every blocked item is named, in air order', () => {
  const late = item(5, 120, 30);
  const early = item(1, 0, 30);
  const fine = item(3, 60, 30);
  const approvals = new Map([approval(fine.mediaId!, 'approved')]);
  const result = airGate([late, fine, early], approvals);
  assert.equal(result.allowed, false);
  assert.deepEqual(
    result.blocked.map((b) => [b.itemId, b.start, b.end]),
    [
      [early.id, early.start, early.end],
      [late.id, late.start, late.end],
    ],
  );
});

test('an empty reel has nothing to refuse', () => {
  assert.deepEqual(airGate([], new Map()), { allowed: true, blocked: [] });
});

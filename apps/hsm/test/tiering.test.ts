// Tier policies (EP-36.3): the decision as a table, and what a policy may say. What the planner does
// with it, on both stores, is the conformance suite's (store-conformance.ts).

import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  nearAirHours,
  parseTierPolicyInput,
  tierDecision,
  type FileEntry,
  type TierPolicy,
  type TierRules,
  type UseFacts,
} from '../src/index.ts';

const NOW = new Date('2026-06-30T12:00:00.000Z');
const daysFromNow = (days: number): string =>
  new Date(NOW.getTime() + days * 86_400_000).toISOString();

const file = (
  over: Partial<FileEntry['storage']> & { kind?: FileEntry['kind'] } = {},
): FileEntry => {
  const { kind = 'original', ...storage } = over;
  return {
    id: 'f1',
    channelId: 'ch12',
    assetId: 'a1',
    kind,
    storage: {
      targetId: 't1',
      path: 'p',
      tier: 'online',
      status: 'available',
      since: daysFromNow(-100),
      ...storage,
    },
    checksum: { algorithm: 'sha256', value: 'x' },
    sizeBytes: 1,
    version: 1,
    createdAt: daysFromNow(-400),
    updatedAt: daysFromNow(-100),
  };
};
const policy = (rules: TierRules, over: Partial<TierPolicy> = {}): TierPolicy => ({
  id: 'p1',
  channelId: 'ch12',
  name: 'p',
  toTier: 'near-line',
  kinds: ['original', 'broadcast'],
  rules,
  aheadHours: 48,
  minDays: 7,
  enabled: true,
  version: 1,
  createdBy: 'u',
  createdAt: daysFromNow(-1),
  updatedAt: daysFromNow(-1),
  ...over,
});
/** Airings an hour long, starting so many days from now (negative: past). */
const use = (
  starts: number[],
  retention: Omit<NonNullable<UseFacts['retention']>, 'assetId'> = {},
) =>
  ({
    airings: starts.map((d) => ({
      assetId: 'a1',
      start: daysFromNow(d),
      end: new Date(Date.parse(daysFromNow(d)) + 3_600_000).toISOString(),
    })),
    retention: { assetId: 'a1', ...retention },
  }) satisfies UseFacts;

const goes = (f: FileEntry, p: TierPolicy | TierPolicy[], u: UseFacts): string | undefined =>
  tierDecision(f, Array.isArray(p) ? p : [p], u, NOW)?.toTier;

test('unusedDays counts from the later of its arrival and its last airing', () => {
  const p = policy({ unusedDays: 90 });
  assert.equal(goes(file(), p, use([])), 'near-line');
  assert.equal(goes(file({ since: daysFromNow(-89) }), p, use([])), undefined);
  assert.equal(goes(file(), p, use([-91])), 'near-line');
  assert.equal(goes(file(), p, use([-89])), undefined, 'aired since');
  assert.equal(goes(file(), p, use([-200, -30])), undefined, 'the last airing counts');
});

test('keepDurationOver: after the last airing, with none ahead; without a keepDuration it stays online', () => {
  const p = policy({ keepDurationOver: true });
  const kept = { keepDuration: 'P30D' };
  assert.equal(goes(file(), p, use([-31], kept)), 'near-line');
  assert.equal(goes(file(), p, use([-29], kept)), undefined);
  assert.equal(goes(file(), p, use([], kept)), undefined, 'never aired: not post-use');
  assert.equal(goes(file(), p, use([-31, 60], kept)), undefined, 'it is scheduled again');
  assert.equal(goes(file(), p, use([-300])), undefined, 'null keepDuration keeps it online');
  assert.equal(goes(file(), p, { airings: use([-300]).airings }), undefined, 'nothing known');
});

test('usedUp: every airing its rights allow is done; a keepDuration still has to pass', () => {
  const p = policy({ usedUp: true });
  assert.equal(goes(file(), p, use([-9, -8, -7], { allowedBroadcastCount: 3 })), 'near-line');
  assert.equal(goes(file(), p, use([-9, -8], { allowedBroadcastCount: 3 })), undefined);
  assert.equal(
    goes(file(), p, use([-9, -8, 20], { allowedBroadcastCount: 2 })),
    undefined,
    'scheduled past its rights is still scheduled',
  );
  assert.equal(goes(file(), p, use([-9, -8])), undefined, 'no limit, never used up');
  const both = { allowedBroadcastCount: 1, keepDuration: 'P30D' };
  assert.equal(goes(file(), p, use([-29], both)), undefined);
  assert.equal(goes(file(), p, use([-31], both)), 'near-line');
});

test('what stays whatever the rules say: airing soon, on air, just arrived, not available, other kinds', () => {
  const p = policy({ unusedDays: 1 });
  assert.equal(goes(file(), p, use([-50])), 'near-line');
  assert.equal(goes(file(), p, use([-50, 1.9])), undefined, 'airs within 48 hours');
  assert.equal(goes(file(), p, use([-50, 2.1])), 'near-line', 'and beyond them it may go');
  assert.equal(goes(file(), p, use([-50, -0.01])), undefined, 'on air now');
  assert.equal(goes(file({ since: daysFromNow(-6) }), p, use([])), undefined, 'minDays');
  assert.equal(goes(file({ status: 'restoring' }), p, use([])), undefined);
  assert.equal(goes(file({ status: 'quarantined' }), p, use([])), undefined);
  assert.equal(goes(file({ kind: 'proxy' }), p, use([])), undefined);
  assert.equal(goes(file(), policy({ unusedDays: 1 }, { enabled: false }), use([])), undefined);
  assert.equal(goes(file(), policy({ unusedDays: 1 }, { channelId: 'ch99' }), use([])), undefined);
});

test('near air is one number per channel: the largest an enabled policy asks for, else two days', () => {
  const long = policy({ unusedDays: 1 }, { id: 'p2', aheadHours: 96 });
  const short = policy({ unusedDays: 1 }, { aheadHours: 24 });
  assert.equal(nearAirHours([], 'ch12'), 48);
  assert.equal(nearAirHours([short, long], 'ch12'), 96);
  assert.equal(nearAirHours([short, { ...long, enabled: false }], 'ch12'), 24);
  assert.equal(nearAirHours([long], 'ch99'), 48, 'another channel’s policy');
  // Airing in three days: the short policy alone would send it down, and the long one bring it back.
  assert.equal(tierDecision(file(), [short], use([3]), NOW)?.toTier, 'near-line');
  assert.equal(tierDecision(file(), [short, long], use([3]), NOW), undefined);
});

test('only ever down, and to the deepest tier a policy names', () => {
  const near = policy({ unusedDays: 30 });
  const off = policy({ unusedDays: 90 }, { id: 'p2', toTier: 'offline' });
  assert.equal(goes(file(), [near, off], use([])), 'offline');
  assert.equal(goes(file(), [off, near], use([])), 'offline', 'whatever their order');
  assert.equal(goes(file({ since: daysFromNow(-40) }), [near, off], use([])), 'near-line');
  assert.equal(goes(file({ tier: 'near-line' }), near, use([])), undefined, 'there already');
  assert.equal(goes(file({ tier: 'near-line' }), off, use([])), 'offline');
  assert.equal(goes(file({ tier: 'offline' }), [near, off], use([])), undefined);
  assert.match(
    tierDecision(file(), [off], use([]), NOW)!.reason,
    /not used for 90 days, since 2026/,
  );
});

test('a policy: at least one rule, defaults filled, every mistake named at once', () => {
  assert.deepEqual(
    parseTierPolicyInput({ name: ' archive ', toTier: 'offline', rules: { unusedDays: 365 } }),
    {
      name: 'archive',
      toTier: 'offline',
      kinds: ['original', 'broadcast'],
      rules: { unusedDays: 365 },
      aheadHours: 48,
      minDays: 7,
      enabled: true,
    },
  );
  const bad = (over: object, message: RegExp) =>
    assert.throws(
      () =>
        parseTierPolicyInput({ name: 'x', toTier: 'offline', rules: { usedUp: true }, ...over }),
      message,
    );
  bad({ toTier: 'online' }, /toTier must be near-line or offline/);
  bad({ rules: {} }, /at least one rule/);
  bad({ rules: { usedUp: false } }, /at least one rule/);
  bad({ rules: { unusedDays: 0 } }, /at least 1/);
  bad({ rules: { age: 5 } }, /rules\.age is not a rule/);
  bad({ kinds: ['master'] }, /kinds must be/);
  bad({ aheadHours: -1 }, /aheadHours/);
  bad({ delete: true }, /delete is not a tier policy field/);
  bad({ name: '', minDays: 1.5 }, /name is required.*minDays/);
});

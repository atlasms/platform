// Tier policies (EP-36.3; FR-HSM-6, hsm.md §13d): which files go down a tier, and why.
//
// The decision is one pure function of a file, its channel's policies and what is known of the
// asset's use, asked twice of every move: when it is planned, and again before its bytes leave,
// because a schedule can change in between. HSM keeps the facts itself (`usage-consumer.ts`), from
// what MAM and Scheduling announce.
//
// USE is placement in a schedule (data-model §3.8): an item whose end has passed is an airing, and
// every item counts. There is no as-run log to ask instead.

import { addDuration } from '@atlas/reference';
import { ValidationError } from '@atlas/service-kit';
import { FILE_KINDS, TIERS, type FileEntry, type FileKind, type Tier } from './file.ts';

export interface TierRules {
  /** Days since it was placed or last aired, whichever is later. */
  unusedDays?: number;
  /** The category's keepDuration has passed since the last airing, and none is scheduled. */
  keepDurationOver?: boolean;
  /** The airings the asset's rights allow are done, and none is scheduled. */
  usedUp?: boolean;
}

export interface TierPolicy {
  id: string;
  channelId: string;
  name: string;
  toTier: Exclude<Tier, 'online'>;
  kinds: FileKind[];
  rules: TierRules;
  /**
   * How near to air media must be online, in hours. The channel's largest counts, for every policy
   * and for the restore ahead of air (`nearAirHours`).
   */
  aheadHours: number;
  /** A file stays at least this long where it arrived: one just restored is not sent back. */
  minDays: number;
  enabled: boolean;
  version: number;
  createdBy: string;
  createdAt: string;
  updatedAt: string;
}

export type TierPolicyInput = Pick<
  TierPolicy,
  'name' | 'toTier' | 'kinds' | 'rules' | 'aheadHours' | 'minDays' | 'enabled'
>;

/** One item of a schedule that airs a media. */
export interface Airing {
  assetId: string;
  start: string;
  end: string;
  /** The rendition the item names; absent: the broadcast one. */
  rendition?: string;
}

/** What MAM said of an asset that bears on how long it stays online. */
export interface Retention {
  assetId: string;
  /** ISO 8601; absent: online indefinitely. */
  keepDuration?: string;
  allowedBroadcastCount?: number;
}

export interface UseFacts {
  airings: readonly Airing[];
  retention?: Retention;
}

export interface TierDecision {
  policy: TierPolicy;
  toTier: Tier;
  reason: string;
}

const HOUR = 3_600_000;
const DAY = 24 * HOUR;

/** 0 online, 1 near-line, 2 offline: down is a higher number. */
export const depthOf = (tier: Tier): number => TIERS.indexOf(tier);

/** Near air for a channel whose policies say nothing of it: two days. */
export const DEFAULT_AHEAD_HOURS = 48;

/**
 * How many hours before its airing a channel's media must be online: the largest any enabled policy
 * asks for. One number for both directions, so no policy sends down what the restore ahead of air
 * (EP-36.4) would bring straight back.
 */
export function nearAirHours(policies: readonly TierPolicy[], channelId: string): number {
  const asked = policies.filter((p) => p.enabled && p.channelId === channelId);
  return asked.length > 0 ? Math.max(...asked.map((p) => p.aheadHours)) : DEFAULT_AHEAD_HOURS;
}

/**
 * Where a file should go down to now, by the deepest policy that applies; `undefined`: it stays.
 * Only an `available` file, only downward, and never one that airs soon.
 */
export function tierDecision(
  file: FileEntry,
  policies: readonly TierPolicy[],
  use: UseFacts,
  now: Date,
): TierDecision | undefined {
  if (file.storage.status !== 'available' || file.deletedAt !== undefined) return undefined;
  const at = now.getTime();
  const ended = use.airings.filter((a) => Date.parse(a.end) <= at);
  const ahead = use.airings.filter((a) => Date.parse(a.end) > at);
  const nextStart = Math.min(...ahead.map((a) => Date.parse(a.start)));
  const lastEnd = ended.length > 0 ? Math.max(...ended.map((a) => Date.parse(a.end))) : undefined;
  const arrived = Date.parse(file.storage.since ?? file.createdAt);
  if (nextStart <= at + nearAirHours(policies, file.channelId) * HOUR) return undefined;

  let best: TierDecision | undefined;
  for (const policy of policies) {
    if (!policy.enabled || policy.channelId !== file.channelId) continue;
    if (!policy.kinds.includes(file.kind)) continue;
    if (depthOf(policy.toTier) <= depthOf(best?.toTier ?? file.storage.tier)) continue;
    if (at - arrived < policy.minDays * DAY) continue;

    const reason = ruleMet(policy.rules, {
      now,
      arrived,
      lastEnd,
      aired: ended.length,
      scheduled: ahead.length > 0,
      ...(use.retention !== undefined ? { retention: use.retention } : {}),
    });
    if (reason !== undefined) best = { policy, toTier: policy.toTier, reason };
  }
  return best;
}

function ruleMet(
  rules: TierRules,
  use: {
    now: Date;
    arrived: number;
    lastEnd: number | undefined;
    aired: number;
    scheduled: boolean;
    retention?: Retention;
  },
): string | undefined {
  const { now, lastEnd } = use;
  const { keepDuration, allowedBroadcastCount: allowed } = use.retention ?? {};
  // Kept until: the category's keepDuration after the last airing. Without one, no such moment.
  const keptOver =
    keepDuration !== undefined &&
    lastEnd !== undefined &&
    addDuration(new Date(lastEnd), keepDuration).getTime() <= now.getTime();
  if (rules.keepDurationOver && !use.scheduled && keptOver) {
    return `kept ${keepDuration} after its last airing on ${iso(lastEnd!)}`;
  }
  if (
    rules.usedUp &&
    !use.scheduled &&
    allowed !== undefined &&
    lastEnd !== undefined &&
    use.aired >= allowed &&
    // "Usable for 3 airings, kept online 30 days after the last, then near-lined" (data-model §2.5).
    (keepDuration === undefined || keptOver)
  ) {
    return `aired ${use.aired} of the ${allowed} times its rights allow, last on ${iso(lastEnd)}`;
  }
  if (rules.unusedDays !== undefined) {
    const since = Math.max(use.arrived, lastEnd ?? 0);
    if (now.getTime() - since >= rules.unusedDays * DAY) {
      return `not used for ${rules.unusedDays} days, since ${iso(since)}`;
    }
  }
  return undefined;
}

const iso = (ms: number): string => new Date(ms).toISOString();

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

/** The wire body to an input, with every reason at once, as a storage target is parsed. */
export function parseTierPolicyInput(body: unknown): TierPolicyInput {
  if (!isRecord(body)) throw new ValidationError('body must be an object');
  const errors: string[] = [];
  const { name, toTier, kinds, rules, aheadHours, minDays, enabled, ...rest } = body;
  for (const k of Object.keys(rest)) errors.push(`${k} is not a tier policy field`);
  const trimmed = typeof name === 'string' ? name.trim() : '';
  if (trimmed === '' || trimmed.length > 100) {
    errors.push('name is required, at most 100 characters');
  }
  if (toTier !== 'near-line' && toTier !== 'offline') {
    errors.push('toTier must be near-line or offline');
  }
  const chosen = kinds ?? ['original', 'broadcast'];
  if (
    !Array.isArray(chosen) ||
    chosen.length === 0 ||
    !chosen.every((k) => (FILE_KINDS as readonly unknown[]).includes(k))
  ) {
    errors.push(`kinds must be a non-empty list of ${FILE_KINDS.join(', ')}`);
  }
  const whole = (value: unknown, field: string, fallback: number, max: number): number => {
    if (value === undefined) return fallback;
    if (typeof value === 'number' && Number.isInteger(value) && value >= 0 && value <= max) {
      return value;
    }
    errors.push(`${field} must be a whole number from 0 to ${max}`);
    return fallback;
  };
  const input = {
    aheadHours: whole(aheadHours, 'aheadHours', DEFAULT_AHEAD_HOURS, 8760),
    minDays: whole(minDays, 'minDays', 7, 3650),
  };
  const parsed: TierRules = {};
  if (!isRecord(rules)) errors.push('rules must be an object');
  else {
    const { unusedDays, keepDurationOver, usedUp, ...others } = rules;
    for (const k of Object.keys(others)) errors.push(`rules.${k} is not a rule`);
    if (unusedDays !== undefined) {
      const days = whole(unusedDays, 'rules.unusedDays', 0, 36_500);
      if (unusedDays === 0) errors.push('rules.unusedDays must be at least 1');
      else parsed.unusedDays = days;
    }
    for (const [key, value] of Object.entries({ keepDurationOver, usedUp })) {
      if (value !== undefined && typeof value !== 'boolean') {
        errors.push(`rules.${key} must be a boolean`);
      } else if (value) parsed[key as 'keepDurationOver' | 'usedUp'] = true;
    }
    if (errors.length === 0 && Object.keys(parsed).length === 0) {
      errors.push('rules must have at least one rule: unusedDays, keepDurationOver or usedUp');
    }
  }
  if (enabled !== undefined && typeof enabled !== 'boolean') {
    errors.push('enabled must be a boolean');
  }
  if (errors.length > 0) throw new ValidationError(errors.join('; '));
  return {
    name: trimmed,
    toTier: toTier as TierPolicy['toTier'],
    kinds: [...new Set(chosen as FileKind[])],
    rules: parsed,
    ...input,
    enabled: (enabled as boolean | undefined) ?? true,
  };
}

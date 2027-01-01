// Live per-field inheritance (EP-28.2; data-model.md §2.2, FR-TAX-7/9, FR-APP-7) — pure.
//
// Two cascades: a category inherits from its ancestors, and media inherits from its category.
// For each inheritable field, the NEAREST level that sets a value wins — the asset itself, then its
// category, then that category's parent, up to the root — like CSS. Nothing is copied down: the
// value is resolved when it is read, so editing a category's value is at once the value of every
// descendant and every asset below it that has not set its own.
//
// Two kinds of field:
//   - MEDIA DEFAULTS — `structureId`, `genre`, `supplyType`, `productionGroup`, `productionDate`,
//     `textLanguage`: fields of the asset that a category supplies when the asset sets none. The
//     asset's own value is the override; "reset to inherited" removes it.
//   - POLICIES — `reviewNeeded`, `keepDuration`, `defaultExpiry`: set on categories only, resolved
//     the same way, and applied to the media below (an asset does not carry them). `defaultExpiry`
//     is the exception that proves §2.2's rule: it is SNAPSHOTTED into the asset's `expiresAt` at
//     approval, never live, so a later category edit cannot re-expire media already approved.
//
// The asset's list fields (subjects, classifications, tags, cast) are EP-28.4/28.5.

import type { Asset } from './asset.ts';
import type { Category } from './category.ts';
import { inheritedCast, type CastEntry, type InheritedCastEntry } from './person.ts';

export const MEDIA_DEFAULT_FIELDS = [
  'structureId',
  'genre',
  'supplyType',
  'productionGroup',
  'productionDate',
  'textLanguage',
] as const;
export type MediaDefaultField = (typeof MEDIA_DEFAULT_FIELDS)[number];

/**
 * The LIST defaults (EP-28.4): term-id lists an asset carries itself, and the tags a category
 * gives the media that have none. Decided with the product owner: an asset's own list REPLACES the
 * category's — whole, never merged — so an asset with `subjectIds: []` has said "none", and one
 * with no `subjectIds` at all inherits.
 */
export const LIST_DEFAULT_FIELDS = ['subjectIds', 'classificationIds'] as const;
export type ListDefaultField = (typeof LIST_DEFAULT_FIELDS)[number];
/** What an asset's `inherit` may name. */
export const ASSET_INHERITABLE: readonly string[] = [
  ...MEDIA_DEFAULT_FIELDS,
  ...LIST_DEFAULT_FIELDS,
  'cast',
];

export type MediaDefaults = Partial<Record<MediaDefaultField, string>> &
  Partial<Record<ListDefaultField, string[]>> & {
    /**
     * Tag LABELS a category gives media with no tags of their own. An asset's tags are its own
     * resource (`PUT /assets/{id}/tags`), so "none of its own" is "no tags": a tagged asset
     * replaces the category's, an untagged one shows them as inherited.
     */
    tags?: string[];
    /** Cast & crew defaults (EP-28.5) — inherited PER ROLE, not as a list. */
    cast?: CastEntry[];
  };

/** Most items a list default may hold — the asset's own tag cap (tag.ts). */
export const MAX_LIST_ITEMS = 50;

export const POLICY_FIELDS = [
  'reviewNeeded',
  'keepDuration',
  'defaultExpiry',
  // EP-37.2 (FR-INT-6; data-model §2.3): what an EPG says of a category's airings — a programme or
  // season sets them, the nodes below inherit, an asset or a schedule item refines per airing.
  'showInEpg',
  'epgTitle',
  'epgDescription',
  // EP-37.3 (FR-INT-7; data-model §2.4): the web publishing profile — how media here publish to a
  // site through the web connector (EP-37.10). Inherited like the rest; media take it from the chain.
  'webState',
  'sendTrigger',
  'webKeepDuration',
  'publishStart',
  'publishEnd',
  'webCategory',
  // EP-37.10: the site (Integration's web-target registry, by key) media here publish to.
  'webTarget',
  'webTitle',
  'webSummary',
  'webDescription',
  'featured',
] as const;
export type PolicyField = (typeof POLICY_FIELDS)[number];
export interface CategoryPolicies {
  /** Media here needs manual approval (EP-28.7 makes it take effect). */
  reviewNeeded?: boolean;
  /** ISO-8601 duration: how long media stays ONLINE after use (§2.5; HSM, EP-36). */
  keepDuration?: string;
  /** An instant, or an ISO-8601 duration from approval: the usable-until set at approval. */
  defaultExpiry?: string;
  /** EP-37.2: whether airings of media here appear in the EPG at all. */
  showInEpg?: boolean;
  /** EP-37.2: the EPG's title for airings here (a programme's name, not a file's title). */
  epgTitle?: string;
  /** EP-37.2: the EPG's description for airings here. */
  epgDescription?: string;
  /** EP-37.3: the web state media here take by default. */
  webState?: WebState;
  /** EP-37.3: when media here are sent to the site — on approval, on broadcast, or by hand. */
  sendTrigger?: SendTrigger;
  /** EP-37.3: ISO-8601 duration — how long media stay published on the site once sent. */
  webKeepDuration?: string;
  /** EP-37.3: the publish window — an instant with a zone; nothing is sent before it. */
  publishStart?: string;
  /** EP-37.3: the publish window's end — media are withdrawn from the site at it. */
  publishEnd?: string;
  /** EP-37.3: the site's own category for media here (the site's key, not ours). */
  webCategory?: string;
  /** EP-37.10: the key of the site in Integration's web-target registry media here publish to. */
  webTarget?: string;
  /** EP-37.3: web-facing metadata — defaults the asset's own title and description stand behind. */
  webTitle?: string;
  webSummary?: string;
  webDescription?: string;
  /** EP-37.3: the site features media here. */
  featured?: boolean;
}

/** A site's key in Integration's web-target registry (EP-37.10) — the same shape as a feed's slug. */
export const WEB_TARGET_KEY = /^[a-z0-9][a-z0-9-]{1,62}[a-z0-9]$/;

export const WEB_STATES = ['published', 'unpublished'] as const;
export type WebState = (typeof WEB_STATES)[number];
export const SEND_TRIGGERS = ['on-approval', 'on-broadcast', 'manual'] as const;
export type SendTrigger = (typeof SEND_TRIGGERS)[number];

/** Text policies and their longest value — each trimmed, never empty. */
const TEXT_POLICIES = [
  ['epgTitle', 200],
  ['epgDescription', 2000],
  ['webCategory', 200],
  ['webTitle', 200],
  ['webSummary', 500],
  ['webDescription', 5000],
] as const;

/** The policy values `input` gives, text trimmed — what a create or an update writes. */
export function policiesOf(input: Partial<CategoryPolicies>): CategoryPolicies {
  const out: Record<string, unknown> = {};
  for (const field of POLICY_FIELDS) {
    const v = input[field];
    if (v !== undefined) out[field] = typeof v === 'string' ? v.trim() : v;
  }
  return out as CategoryPolicies;
}

/** Where an inherited value comes from. */
export interface Origin {
  categoryId: string;
  path: string;
}

export interface InheritedValue<T> {
  value: T;
  from: Origin;
}

/** The inherited values of one node or asset: only the fields it does not set itself. */
export interface Inheritance {
  defaults: Partial<Record<MediaDefaultField, InheritedValue<string>>> &
    Partial<Record<ListDefaultField | 'tags', InheritedValue<string[]>>> & {
      /** Per role: the entries of every role the reader does not name, each with its origin. */
      cast?: InheritedCastEntry[];
    };
  policies: { [F in PolicyField]?: InheritedValue<NonNullable<CategoryPolicies[F]>> };
}

/** The node's ancestors and the node, root first — from the channel's tree. */
export function chainOf(tree: readonly Category[], node: Category): Category[] {
  return tree
    .filter((c) => c.channelId === node.channelId && node.path.startsWith(c.path))
    .sort((a, b) => a.depth - b.depth);
}

/** The nearest value in `chain` (root first) for one field, and where it came from. */
function nearest<T>(
  chain: readonly Category[],
  read: (c: Category) => T | undefined,
): InheritedValue<T> | undefined {
  for (let i = chain.length - 1; i >= 0; i--) {
    const c = chain[i]!;
    const value = read(c);
    if (value !== undefined) return { value, from: { categoryId: c.id, path: c.path } };
  }
  return undefined;
}

/**
 * What a CATEGORY inherits: each field it does not set, from its nearest ancestor that does.
 * `chain` is the node's chain (root first, the node last).
 */
export function inheritedByCategory(chain: readonly Category[]): Inheritance {
  const node = chain[chain.length - 1];
  const ancestors = chain.slice(0, -1);
  const out: Inheritance = { defaults: {}, policies: {} };
  if (!node) return out;
  for (const field of MEDIA_DEFAULT_FIELDS) {
    if (node.defaults?.[field] !== undefined) continue;
    const hit = nearest(ancestors, (c) => c.defaults?.[field]);
    if (hit) out.defaults[field] = hit;
  }
  for (const field of [...LIST_DEFAULT_FIELDS, 'tags'] as const) {
    if (node.defaults?.[field] !== undefined) continue;
    const hit = nearest(ancestors, (c) => c.defaults?.[field]);
    if (hit) out.defaults[field] = hit;
  }
  const cast = inheritedCast(ancestors, new Set((node.defaults?.cast ?? []).map((e) => e.roleId)));
  if (cast.length > 0) out.defaults.cast = cast;
  resolvePolicies(out, ancestors, (field) => node[field] !== undefined);
  return out;
}

/**
 * What an ASSET inherits from its category's chain (root first, its category last): each media
 * default it does not set, and every policy (an asset sets none).
 */
export function inheritedByAsset(
  asset: Asset,
  chain: readonly Category[],
  /** Whether the asset has tags of its own — its tags live beside it, not on the record. */
  hasOwnTags = false,
): Inheritance {
  const out: Inheritance = { defaults: {}, policies: {} };
  for (const field of MEDIA_DEFAULT_FIELDS) {
    if (asset[field] !== undefined) continue;
    const hit = nearest(chain, (c) => c.defaults?.[field]);
    if (hit) out.defaults[field] = hit;
  }
  for (const field of LIST_DEFAULT_FIELDS) {
    if (asset[field] !== undefined) continue;
    const hit = nearest(chain, (c) => c.defaults?.[field]);
    if (hit) out.defaults[field] = hit;
  }
  if (!hasOwnTags) {
    const hit = nearest(chain, (c) => c.defaults?.tags);
    if (hit) out.defaults.tags = hit;
  }
  const cast = inheritedCast(chain, new Set((asset.cast ?? []).map((e) => e.roleId)));
  if (cast.length > 0) out.defaults.cast = cast;
  resolvePolicies(out, chain, () => false);
  return out;
}

function resolvePolicies(
  out: Inheritance,
  chain: readonly Category[],
  setLocally: (field: PolicyField) => boolean,
): void {
  const policies = out.policies as Record<string, unknown>;
  for (const field of POLICY_FIELDS) {
    if (setLocally(field)) continue;
    const hit = nearest(chain, (c) => c[field]);
    if (hit) policies[field] = hit;
  }
}

/** The asset with its inherited media defaults filled in — what a gate or a reader judges. */
export function effectiveAsset(asset: Asset, inheritance: Inheritance): Asset {
  const filled: Record<string, unknown> = {};
  for (const [field, hit] of Object.entries(inheritance.defaults)) {
    // Tags are not a field of the record, and cast merges per role below; the rest fill in.
    if (field !== 'tags' && field !== 'cast' && hit !== undefined && 'value' in hit) {
      filled[field] = hit.value;
    }
  }
  if (inheritance.defaults.cast) {
    filled['cast'] = [
      ...(asset.cast ?? []),
      ...inheritance.defaults.cast.map(({ personId, roleId }) => ({ personId, roleId })),
    ];
  }
  return { ...stripUndefined(asset), ...filled } as Asset;
}

function stripUndefined<T extends object>(o: T): T {
  return Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined)) as T;
}

// --- ISO-8601 durations and the default expiry ----------------------------------------------------

const DURATION =
  /^P(?:(\d+)Y)?(?:(\d+)M)?(?:(\d+)W)?(?:(\d+)D)?(?:T(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?)?$/;

export interface Duration {
  years: number;
  months: number;
  weeks: number;
  days: number;
  hours: number;
  minutes: number;
  seconds: number;
}

/** `P1Y2M3DT4H` → its parts; `undefined` for anything else (`P`, `PT`, fractions, negatives). */
export function parseDuration(text: string): Duration | undefined {
  const m = DURATION.exec(text);
  if (!m || text === 'P' || text.endsWith('T')) return undefined;
  const [years, months, weeks, days, hours, minutes, seconds] = m
    .slice(1)
    .map((v) => (v === undefined ? 0 : Number(v)));
  return {
    years: years!,
    months: months!,
    weeks: weeks!,
    days: days!,
    hours: hours!,
    minutes: minutes!,
    seconds: seconds!,
  };
}

/**
 * `instant` plus `d`, on the CALENDAR for years and months (1 Jan + P1M is 1 Feb, 31 Jan + P1M is
 * the last day of February — the month is clamped, never overflowed into March) and in exact
 * time for the rest, all in UTC.
 */
export function addDuration(instant: string, d: Duration): string {
  const t = new Date(instant);
  const day = t.getUTCDate();
  t.setUTCDate(1);
  t.setUTCFullYear(t.getUTCFullYear() + d.years);
  t.setUTCMonth(t.getUTCMonth() + d.months);
  const lastOfMonth = new Date(Date.UTC(t.getUTCFullYear(), t.getUTCMonth() + 1, 0)).getUTCDate();
  t.setUTCDate(Math.min(day, lastOfMonth));
  const ms =
    ((d.weeks * 7 + d.days) * 86_400 + d.hours * 3_600 + d.minutes * 60 + d.seconds) * 1_000;
  return new Date(t.getTime() + ms).toISOString();
}

const INSTANT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:\d{2})$/;

/** Whether `text` is a usable `defaultExpiry`: an instant with a zone, or a duration. */
export function isExpirySpec(text: string): boolean {
  return (
    (INSTANT.test(text) && !Number.isNaN(Date.parse(text))) || parseDuration(text) !== undefined
  );
}

/** The `expiresAt` a `defaultExpiry` gives media approved at `approvedAt`. */
export function expiryFrom(spec: string, approvedAt: string): string | undefined {
  const d = parseDuration(spec);
  if (d) return addDuration(approvedAt, d);
  return INSTANT.test(spec) && !Number.isNaN(Date.parse(spec))
    ? new Date(spec).toISOString()
    : undefined;
}

// --- validation of what a write may set ------------------------------------------------------------

const DATE = /^\d{4}-\d{2}-\d{2}$/;

/**
 * Whether `text` is a language tag (BCP 47: `en`, `pt-BR`) — the same rule as a feed's `language`
 * target. The grammar lets a tag begin with 5 to 8 letters and no language has, so what does is a
 * NAME (`English`), which a screen reader would silently ignore. 35 characters is the length RFC
 * 5646 §4.4.1 asks every reader to hold, and the contract's bound.
 */
export function isLanguageTag(text: string): boolean {
  if (text.length > 35 || !/^[a-z]{2,3}(-|$)/i.test(text)) return false;
  try {
    return Intl.getCanonicalLocales(text).length === 1;
  } catch {
    return false;
  }
}

/** Every reason a set of media-default values is refused (an asset's, or a category's defaults). */
export function defaultsProblems(values: Record<string, unknown>, where = ''): string[] {
  const problems: string[] = [];
  for (const field of LIST_DEFAULT_FIELDS) {
    const v = values[field];
    if (v === undefined) continue;
    if (
      !Array.isArray(v) ||
      v.length > MAX_LIST_ITEMS ||
      v.some((id) => typeof id !== 'string' || id === '') ||
      new Set(v).size !== v.length
    ) {
      problems.push(
        `${where}${field} must be a list of distinct term ids, at most ${MAX_LIST_ITEMS}`,
      );
    }
  }
  for (const field of MEDIA_DEFAULT_FIELDS) {
    const v = values[field];
    if (v === undefined) continue;
    if (typeof v !== 'string' || v.trim() === '' || v.length > 128) {
      problems.push(`${where}${field} must be non-empty text of at most 128 characters`);
    } else if (field === 'productionDate' && (!DATE.test(v) || Number.isNaN(Date.parse(v)))) {
      problems.push(`${where}productionDate must be a date, YYYY-MM-DD`);
    } else if (field === 'textLanguage' && !isLanguageTag(v)) {
      problems.push(`${where}textLanguage must be a language tag (BCP 47: en, pt-BR)`);
    }
  }
  return problems;
}

/** Every reason a category's policy values are refused. */
export function policyProblems(values: Record<string, unknown>): string[] {
  const problems: string[] = [];
  if (values['reviewNeeded'] !== undefined && typeof values['reviewNeeded'] !== 'boolean') {
    problems.push('reviewNeeded must be true or false');
  }
  const keep = values['keepDuration'];
  if (keep !== undefined && (typeof keep !== 'string' || parseDuration(keep) === undefined)) {
    problems.push('keepDuration must be an ISO-8601 duration, e.g. P30D');
  }
  const expiry = values['defaultExpiry'];
  if (expiry !== undefined && (typeof expiry !== 'string' || !isExpirySpec(expiry))) {
    problems.push(
      'defaultExpiry must be an instant with a zone, or an ISO-8601 duration from approval (P1Y)',
    );
  }
  for (const field of ['showInEpg', 'featured'] as const) {
    if (values[field] !== undefined && typeof values[field] !== 'boolean') {
      problems.push(`${field} must be true or false`);
    }
  }
  for (const [field, max] of TEXT_POLICIES) {
    const v = values[field];
    if (v !== undefined && (typeof v !== 'string' || v.trim() === '' || v.length > max)) {
      problems.push(`${field} must be 1–${max} characters`);
    }
  }
  for (const [field, allowed] of [
    ['webState', WEB_STATES],
    ['sendTrigger', SEND_TRIGGERS],
  ] as const) {
    const v = values[field];
    if (v !== undefined && !(allowed as readonly unknown[]).includes(v)) {
      problems.push(`${field} must be one of ${allowed.join(', ')}`);
    }
  }
  const target = values['webTarget'];
  if (target !== undefined && (typeof target !== 'string' || !WEB_TARGET_KEY.test(target.trim()))) {
    problems.push(
      'webTarget must be a site key: 3–64 lower-case letters, digits and inner hyphens',
    );
  }
  const webKeep = values['webKeepDuration'];
  if (
    webKeep !== undefined &&
    (typeof webKeep !== 'string' || parseDuration(webKeep) === undefined)
  ) {
    problems.push('webKeepDuration must be an ISO-8601 duration, e.g. P30D');
  }
  for (const field of ['publishStart', 'publishEnd'] as const) {
    const v = values[field];
    if (v !== undefined && (typeof v !== 'string' || !isInstant(v))) {
      problems.push(`${field} must be an instant with a zone`);
    }
  }
  const window = windowProblem(values);
  if (window) problems.push(window);
  return problems;
}

/** An instant with a zone that parses — what a publish window's ends are. */
function isInstant(text: string): boolean {
  return INSTANT.test(text) && !Number.isNaN(Date.parse(text));
}

/**
 * A publish window that closes before it opens — judged on ONE node's own values (a create's input,
 * or an update's result): ends set on different levels are each that level's, and the connector
 * reads the resolved pair (EP-37.10).
 */
export function windowProblem(values: Record<string, unknown>): string | undefined {
  const start = values['publishStart'];
  const end = values['publishEnd'];
  if (typeof start !== 'string' || typeof end !== 'string') return undefined;
  if (!isInstant(start) || !isInstant(end)) return undefined;
  return Date.parse(start) < Date.parse(end) ? undefined : 'publishEnd must be after publishStart';
}

/** Every reason an `inherit` list (the fields to stop setting locally) is refused. */
export function inheritProblems(value: unknown, allowed: readonly string[]): string[] {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.some((f) => typeof f !== 'string' || !allowed.includes(f))) {
    return [`inherit must list fields among ${allowed.join(', ')}`];
  }
  return [];
}

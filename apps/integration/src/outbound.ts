// An outbound feed's definition and its API keys (EP-37.4; integration-feeds.md §13.8).
//
// An outbound feed is what a partner PULLS at `/pub/{slug}` (EP-37.5) and, optionally, what is
// PUSHED to it (EP-37.6). The registry is the inbound one's shape — channel-scoped, compare-and-set,
// audited, disabled rather than deleted, a strict parser — plus two things the inbound side has no
// need of:
//
// - A SLUG, the feed's name in its public URL. `/pub/{slug}` carries no channel, so a slug is unique
//   across the deployment, and it is fixed at creation: partners hold URLs with it.
// - KEYS. A key opens its feed and nothing else (integration-feeds §13.7): IAM service accounts are
//   EP-40's and not built, and a partner never holds a user's token. A key is 256 random bits, shown
//   ONCE when issued and stored only as its SHA-256 — with that much entropy a fast hash is the right
//   one (nothing to brute-force; a slow KDF would only make every pull slower). Rotation is issue a
//   new key, hand it over, revoke the old: a feed holds a few live keys at once so a partner is never
//   cut off between the two. A revoked key is kept, never deleted — the audit and the receipts
//   (EP-37.7) name it.

import { parseCustom, type CustomFeed } from './custom.ts';
import { parsePush } from './push.ts';
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { ValidationError } from '@atlas/service-kit';
import { DESCRIPTION_MAX, NAME_MAX, sourceUrlProblem } from './feed.ts';

/**
 * What a feed serves. `custom` is a shape the administrator defines (EP-37.5); the EPG kinds are
 * built from schedules (EP-37.8, 37.9); `hbbtv-launcher` is the launcher configuration (EP-37.11).
 */
export const OUTBOUND_KINDS = ['custom', 'epg-xmltv', 'epg-tv-anytime', 'hbbtv-launcher'] as const;
export type OutboundKind = (typeof OUTBOUND_KINDS)[number];

export interface OutboundFeedInput {
  name: string;
  description?: string;
  /** The feed's name in `/pub/{slug}` — unique across the deployment, fixed at creation. */
  slug: string;
  kind: OutboundKind;
  enabled: boolean;
  /** EP-37.11: an `hbbtv-launcher` feed's red-button apps (decided 2026-12-10). */
  launcher?: { apps: LauncherApp[] };
  /** EP-37.5 part 2: a `custom` feed's source, format and fields (§13.17) — and only its. */
  custom?: CustomFeed;
  /** EP-37.6: where the document is POSTed when it changes (§13.18). */
  push?: { url: string };
}

/** One red-button app a launcher offers — always, or while its category's programmes air. */
export interface LauncherApp {
  name: string;
  /** https only, no credentials — a definition is read by every `feed:read` holder. */
  url: string;
  /** Offered only while a programme in this category's subtree is on air. */
  categoryId?: string;
}

export const LAUNCHER_APPS_MAX = 20;

export interface OutboundFeed extends OutboundFeedInput {
  id: string;
  channelId: string;
  version: number;
  createdBy: string;
  createdAt: string;
  updatedAt: string;
}

/** 3–64 characters: lower-case letters, digits and inner hyphens. */
export const SLUG = /^[a-z0-9][a-z0-9-]{1,62}[a-z0-9]$/;
export const LABEL_MAX = 120;
/**
 * Live keys a feed may hold at once — enough to rotate (old and new side by side) for a few
 * partners, few enough that a leaked list of prefixes is short. Checked before the write, so two
 * issues racing may each pass it: a soft cap, which is all it needs to be.
 */
export const MAX_LIVE_KEYS = 5;

const INPUT_KEYS = new Set([
  'name',
  'description',
  'slug',
  'kind',
  'enabled',
  'launcher',
  'custom',
  'push',
]);

const isObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

/** A create's body, or a replace's without its `version` — every problem at once, by path. */
export function parseOutboundFeedInput(body: unknown): OutboundFeedInput {
  if (!isObject(body)) throw new ValidationError('the body must be a JSON object');
  const problems: string[] = [];
  for (const key of Object.keys(body)) {
    if (!INPUT_KEYS.has(key)) problems.push(`${key}: is not a field of an outbound feed`);
  }

  const name = typeof body['name'] === 'string' ? body['name'].trim() : undefined;
  if (name === undefined) problems.push('name: is required, a string');
  else if (name.length === 0) problems.push('name: must not be blank');
  else if (name.length > NAME_MAX) problems.push(`name: is longer than ${NAME_MAX} characters`);

  const description = body['description'];
  if (description !== undefined) {
    if (typeof description !== 'string') problems.push('description: must be a string');
    else if (description.length > DESCRIPTION_MAX) {
      problems.push(`description: is longer than ${DESCRIPTION_MAX} characters`);
    }
  }

  const slug = body['slug'];
  if (typeof slug !== 'string' || !SLUG.test(slug)) {
    problems.push(
      'slug: is required — 3 to 64 lower-case letters, digits and inner hyphens (the feed’s name in /pub/{slug})',
    );
  }

  const kind = body['kind'];
  if (!(OUTBOUND_KINDS as readonly unknown[]).includes(kind)) {
    problems.push(`kind: must be one of ${OUTBOUND_KINDS.join(', ')}`);
  }

  if (typeof body['enabled'] !== 'boolean') problems.push('enabled: is required, true or false');

  const launcher =
    body['launcher'] === undefined ? undefined : parseLauncher(body['launcher'], kind, problems);

  let custom: CustomFeed | undefined;
  if (body['custom'] !== undefined) {
    if (kind !== 'custom') problems.push('custom: only a custom feed has one');
    else custom = parseCustom(body['custom'], problems);
  } else if (kind === 'custom') {
    problems.push('custom: is required for a custom feed — { source, format, fields }');
  }

  const push = body['push'] === undefined ? undefined : parsePush(body['push'], kind, problems);

  if (problems.length > 0) throw new ValidationError(problems.join('; '), { problems });
  return {
    name: name!,
    ...(typeof description === 'string' ? { description } : {}),
    slug: slug as string,
    kind: kind as OutboundKind,
    enabled: body['enabled'] as boolean,
    ...(launcher !== undefined ? { launcher } : {}),
    ...(custom !== undefined ? { custom } : {}),
    ...(push !== undefined ? { push } : {}),
  };
}

/** `launcher`: only an hbbtv-launcher feed has one — its apps, each by path. */
function parseLauncher(
  value: unknown,
  kind: unknown,
  problems: string[],
): { apps: LauncherApp[] } | undefined {
  if (kind !== 'hbbtv-launcher') {
    problems.push('launcher: only an hbbtv-launcher feed has one');
    return undefined;
  }
  if (!isObject(value) || !Array.isArray(value['apps'])) {
    problems.push('launcher: must be { apps: [...] }');
    return undefined;
  }
  for (const key of Object.keys(value)) {
    if (key !== 'apps') problems.push(`launcher.${key}: is not a field of a launcher`);
  }
  const raw = value['apps'] as unknown[];
  if (raw.length > LAUNCHER_APPS_MAX) {
    problems.push(`launcher.apps: at most ${LAUNCHER_APPS_MAX}`);
  }
  const apps: LauncherApp[] = [];
  raw.slice(0, LAUNCHER_APPS_MAX).forEach((app, i) => {
    const at = `launcher.apps[${i}]`;
    if (!isObject(app)) {
      problems.push(`${at}: must be an object with a name and a url`);
      return;
    }
    for (const key of Object.keys(app)) {
      if (key !== 'name' && key !== 'url' && key !== 'categoryId') {
        problems.push(`${at}.${key}: is not a field of a launcher app`);
      }
    }
    const appName = typeof app['name'] === 'string' ? app['name'].trim() : '';
    if (appName === '' || appName.length > NAME_MAX) {
      problems.push(`${at}.name: must be 1–${NAME_MAX} characters`);
    }
    const url = typeof app['url'] === 'string' ? app['url'].trim() : '';
    const urlProblem = url === '' ? 'is required' : sourceUrlProblem(url);
    if (urlProblem !== undefined) problems.push(`${at}.url: ${urlProblem}`);
    else if (!url.startsWith('https:')) problems.push(`${at}.url: must be https`);
    const categoryId = app['categoryId'];
    if (categoryId !== undefined && (typeof categoryId !== 'string' || categoryId.trim() === '')) {
      problems.push(`${at}.categoryId: must be a category id`);
    }
    apps.push({
      name: appName,
      url,
      ...(typeof categoryId === 'string' ? { categoryId: categoryId.trim() } : {}),
    });
  });
  return { apps };
}

/** A replace's body: the input plus the `version` it was read at — the compare-and-set. */
export function parseOutboundFeedReplace(body: unknown): OutboundFeedInput & { version: number } {
  if (!isObject(body)) throw new ValidationError('the body must be a JSON object');
  const { version, ...rest } = body;
  if (typeof version !== 'number' || !Number.isInteger(version) || version < 1) {
    throw new ValidationError(
      'version: is required, the version you read (a positive integer) — the compare-and-set',
    );
  }
  return { ...parseOutboundFeedInput(rest), version };
}

// --- keys -----------------------------------------------------------------------------------------

/** A key as stored. `hash` never leaves the service: every answer is a `FeedKeyView`. */
export interface FeedKey {
  id: string;
  feedId: string;
  channelId: string;
  /** The secret's first characters after `afk_` — how a person tells one key from another. */
  prefix: string;
  /** SHA-256 of the whole secret, hex. */
  hash: string;
  /** Whom it was issued to, in the administrator's words. */
  label?: string;
  createdBy: string;
  createdAt: string;
  revokedBy?: string;
  revokedAt?: string;
}

export type FeedKeyView = Omit<FeedKey, 'hash'>;

/** A key just issued: its record, and the secret — answered this once and never again. */
export interface IssuedFeedKey {
  key: FeedKeyView;
  secret: string;
}

export const KEY_PREFIX = 'afk_';
const SHOWN = 8;

/** A new secret: `afk_` and 32 random bytes, base64url — 256 bits. */
export function newSecret(): string {
  return KEY_PREFIX + randomBytes(32).toString('base64url');
}

export const hashSecret = (secret: string): string =>
  createHash('sha256').update(secret, 'utf8').digest('hex');

export const prefixOf = (secret: string): string =>
  secret.slice(KEY_PREFIX.length, KEY_PREFIX.length + SHOWN);

/** Whether `secret` is the key whose hash is `hash` — in constant time over the digests. */
export function secretMatches(secret: string, hash: string): boolean {
  const presented = Buffer.from(hashSecret(secret), 'hex');
  const stored = Buffer.from(hash, 'hex');
  return presented.length === stored.length && timingSafeEqual(presented, stored);
}

export function viewOf(key: FeedKey): FeedKeyView {
  const { hash: _hash, ...view } = key;
  return view;
}

/** `POST /feeds/out/{id}/keys`'s body: an optional label, nothing else. */
export function parseKeyRequest(body: unknown): { label?: string } {
  if (body === undefined) return {};
  if (!isObject(body)) throw new ValidationError('the body must be a JSON object');
  const problems: string[] = [];
  for (const key of Object.keys(body)) {
    if (key !== 'label') problems.push(`${key}: is not a field of a key request`);
  }
  const label = body['label'];
  let trimmed: string | undefined;
  if (label !== undefined) {
    if (typeof label !== 'string' || label.trim() === '' || label.length > LABEL_MAX) {
      problems.push(`label: must be 1–${LABEL_MAX} characters`);
    } else {
      trimmed = label.trim();
    }
  }
  if (problems.length > 0) throw new ValidationError(problems.join('; '), { problems });
  return trimmed !== undefined ? { label: trimmed } : {};
}

// Push delivery (EP-37.6; integration-feeds.md §13.18): an outbound feed's document POSTed to its
// webhook when it CHANGES (decided with the product owner 2026-12-20), HMAC-signed with the feed's
// push secret, retried 1, 2, 4, 8 minutes, then `publish.failed` and no more tries at that document.

import { createHash, createHmac, randomBytes } from 'node:crypto';
import { sourceUrlProblem } from './feed.ts';

/** How often a pushing feed's document is rebuilt and compared. */
export const PUSH_CHECK_MS = 5 * 60_000;
/** Failed attempts at one document before `publish.failed` and no more tries at it. */
export const PUSH_MAX_ATTEMPTS = 5;
/** A claimed push is someone else's to take over after this — a replica died mid-push. */
export const PUSH_LEASE_MS = 2 * 60_000;
export const PUSH_SECRET_PREFIX = 'aps_';
export const PUSH_URL_MAX = 2048;

/** A feed's push state as stored — `secret` never leaves the service. */
export interface PushState {
  feedId: string;
  channelId: string;
  secret?: string;
  /** SHA-256 of the last document delivered (its stable form). */
  lastHash?: string;
  /** The document that failed PUSH_MAX_ATTEMPTS times: not tried again until it changes. */
  failedHash?: string;
  lastPushedAt?: string;
  lastCheckedAt?: string;
  nextCheckAt: string;
  leaseUntil?: string;
  attempt: number;
  forced: boolean;
  lastError?: string;
  /** +1 per write: the compare-and-set token, and the audit revision of a push-now or a secret. */
  revision: number;
}

export interface PushStateView {
  feedId: string;
  url?: string;
  hasSecret: boolean;
  lastPushedAt?: string;
  lastCheckedAt?: string;
  nextCheckAt?: string;
  attempt: number;
  forced?: boolean;
  lastError?: string;
}

export function pushView(
  feedId: string,
  url: string | undefined,
  state?: PushState,
): PushStateView {
  return {
    feedId,
    ...(url !== undefined ? { url } : {}),
    hasSecret: state?.secret !== undefined,
    ...(state?.lastPushedAt !== undefined ? { lastPushedAt: state.lastPushedAt } : {}),
    ...(state?.lastCheckedAt !== undefined ? { lastCheckedAt: state.lastCheckedAt } : {}),
    ...(state !== undefined ? { nextCheckAt: state.nextCheckAt } : {}),
    attempt: state?.attempt ?? 0,
    ...(state?.forced ? { forced: true } : {}),
    ...(state?.lastError !== undefined ? { lastError: state.lastError } : {}),
  };
}

export const newPushSecret = (): string =>
  PUSH_SECRET_PREFIX + randomBytes(32).toString('base64url');

/** `x-atlas-signature`: `t=<unix seconds>,v1=<hex HMAC-SHA256(secret, "<t>.<body>")>`. */
export function signPush(secret: string, body: string, at: Date): string {
  const t = Math.floor(at.getTime() / 1000);
  const v1 = createHmac('sha256', secret).update(`${t}.${body}`, 'utf8').digest('hex');
  return `t=${t},v1=${v1}`;
}

export const documentHash = (stable: string): string =>
  createHash('sha256').update(stable, 'utf8').digest('hex');

/** When the next attempt is due after `attempt` failures: 1, 2, 4, 8 minutes. */
export const retryDelayMs = (attempt: number): number => 60_000 * 2 ** Math.max(0, attempt - 1);

/** The URL a push names in its events and receipts: no query, which often carries a token. */
export function destinationOf(url: string): string {
  try {
    const u = new URL(url);
    return `${u.origin}${u.pathname}`;
  } catch {
    return url.split('?')[0] ?? url;
  }
}

const isObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

/** `push`: `{ url }`, https without credentials, on a kind that may push. */
export function parsePush(
  value: unknown,
  kind: unknown,
  problems: string[],
): { url: string } | undefined {
  if (kind === 'hbbtv-launcher') {
    problems.push('push: a launcher does not push — a launcher app polls it');
    return undefined;
  }
  if (!isObject(value)) {
    problems.push('push: must be { url }');
    return undefined;
  }
  for (const key of Object.keys(value)) {
    if (key !== 'url') problems.push(`push.${key}: is not a field of a push`);
  }
  const url = typeof value['url'] === 'string' ? value['url'].trim() : '';
  if (url === '') {
    problems.push('push.url: is required');
    return undefined;
  }
  if (url.length > PUSH_URL_MAX)
    problems.push(`push.url: is longer than ${PUSH_URL_MAX} characters`);
  const problem = sourceUrlProblem(url);
  if (problem !== undefined) {
    problems.push(`push.url: ${problem}`);
    return undefined;
  }
  if (!url.startsWith('https:')) {
    problems.push('push.url: must be https');
    return undefined;
  }
  return { url };
}

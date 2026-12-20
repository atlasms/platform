// The web connector's sites (EP-37.10 part 2; integration-feeds.md §13.19): a registry per channel,
// `/connectors/web-targets`. A category's web profile names its site by `webTarget` — the site's
// `key`, fixed at creation because categories hold it. Each site has a signing secret, shown once
// and kept, because it signs (§13.18's rules): a site checks every POST it receives with it.

import { ValidationError } from '@atlas/service-kit';
import { sourceUrlProblem } from './feed.ts';
import { SLUG } from './outbound.ts';
import { PUSH_URL_MAX } from './push.ts';

export const WEB_TARGET_NAME_MAX = 120;
export const WEB_SECRET_PREFIX = 'aws_';

export interface WebTargetInput {
  /** What categories name it by (`webTarget`): the feed-slug shape, unique per channel, fixed. */
  key: string;
  name: string;
  /** Where web records are POSTed: https, no credentials. Its host must be on the allowlist. */
  url: string;
  enabled: boolean;
}

/** A site as stored. `secret` never leaves the service: every answer is a `WebTargetView`. */
export interface WebTarget extends WebTargetInput {
  id: string;
  channelId: string;
  secret?: string;
  version: number;
  createdBy: string;
  createdAt: string;
  updatedAt: string;
}

export type WebTargetView = Omit<WebTarget, 'secret'> & { hasSecret: boolean };

export function webTargetView(target: WebTarget): WebTargetView {
  const { secret, ...rest } = target;
  return { ...rest, hasSecret: secret !== undefined };
}

const isObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

const KEYS = new Set(['key', 'name', 'url', 'enabled']);

/** A site as an administrator writes it, strictly: every problem at once, by path. */
export function parseWebTargetInput(body: unknown): WebTargetInput {
  if (!isObject(body)) throw new ValidationError('the body must be a JSON object');
  const problems: string[] = [];
  for (const k of Object.keys(body)) {
    if (!KEYS.has(k)) problems.push(`${k}: is not a field of a web target`);
  }
  const key = body['key'];
  if (typeof key !== 'string' || !SLUG.test(key)) {
    problems.push('key: is required — 3 to 64 lower-case letters, digits and inner hyphens');
  }
  const name = typeof body['name'] === 'string' ? body['name'].trim() : undefined;
  if (name === undefined || name === '' || name.length > WEB_TARGET_NAME_MAX) {
    problems.push(`name: is required, 1–${WEB_TARGET_NAME_MAX} characters`);
  }
  const url = typeof body['url'] === 'string' ? body['url'].trim() : '';
  if (url === '') problems.push('url: is required');
  else if (url.length > PUSH_URL_MAX)
    problems.push(`url: is longer than ${PUSH_URL_MAX} characters`);
  else {
    const problem = sourceUrlProblem(url);
    if (problem !== undefined) problems.push(`url: ${problem}`);
    else if (!url.startsWith('https:')) problems.push('url: must be https');
  }
  if (typeof body['enabled'] !== 'boolean') problems.push('enabled: is required, true or false');
  if (problems.length > 0) throw new ValidationError(problems.join('; '), { problems });
  return { key: key as string, name: name!, url, enabled: body['enabled'] as boolean };
}

/** A replace's body: the input plus the `version` it was read at. */
export function parseWebTargetReplace(body: unknown): WebTargetInput & { version: number } {
  if (!isObject(body)) throw new ValidationError('the body must be a JSON object');
  const { version, ...rest } = body;
  if (typeof version !== 'number' || !Number.isInteger(version) || version < 1) {
    throw new ValidationError('version: is required, the version read', {
      problems: ['version: is required, the version read'],
    });
  }
  return { ...parseWebTargetInput(rest), version };
}

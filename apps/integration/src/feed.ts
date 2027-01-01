// An inbound feed's definition (EP-32.1; integration-feeds.md §13.1) — the record, and the one
// parser every entry point goes through.
//
// The parser is STRICT: a key the contract does not define is a 422, not dropped. The definition
// grows story by story (the mapping table in 32.3, the schedule in 32.4, the target in 32.5), and a
// client written for a later story's fields must fail loudly against a service that cannot honour
// them — silently storing a feed without its mapping would look like success.
//
// The record is built field by field from the parsed input, never spread from the body, so nothing
// a client sends rides into the registry unvalidated.

import { ValidationError } from '@atlas/service-kit';
import { parseMapping, TARGET_TYPES, type FeedMapping, type TargetType } from './mapping.ts';
import { SCHEDULE_MAX_MINUTES, SCHEDULE_MIN_MINUTES } from './run.ts';

export type FeedFormat = 'json' | 'xml';
export const FEED_FORMATS: readonly FeedFormat[] = ['json', 'xml'];

export interface InboundFeedInput {
  name: string;
  description?: string;
  format: FeedFormat;
  source: { url: string };
  /** What each item becomes (EP-38.5). Absent, as in every feed from before there was a choice: an asset. */
  targetType?: TargetType;
  /**
   * Where the items are and what each becomes (EP-32.3). Optional while a feed is being defined;
   * a feed without one cannot run (32.4).
   */
  mapping?: FeedMapping;
  /** Run every so often (EP-32.4); absent, only when someone asks (`POST /feeds/{id}/run`). */
  schedule?: { everyMinutes: number };
  enabled: boolean;
}

export interface InboundFeed extends InboundFeedInput {
  id: string;
  channelId: string;
  version: number;
  createdBy: string;
  createdAt: string;
  updatedAt: string;
}

export const NAME_MAX = 120;
export const DESCRIPTION_MAX = 2000;
export const URL_MAX = 2048;

const INPUT_KEYS = new Set([
  'name',
  'description',
  'format',
  'source',
  'targetType',
  'mapping',
  'schedule',
  'enabled',
]);
const SOURCE_KEYS = new Set(['url']);

const isObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

/**
 * Why a source URL is refused, or `undefined` when it is acceptable. http(s) only, and NO
 * credentials: a definition is read by every `feed:read` holder, so a `user:password@` in it is a
 * secret published to all of them. Its DESTINATION is not judged here — that is the fetcher's
 * egress allowlist (integration-feeds.md §10, EP-32.4).
 */
export function sourceUrlProblem(url: string): string | undefined {
  if (url.length > URL_MAX) return `is longer than ${URL_MAX} characters`;
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return 'is not an absolute URL';
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return `must be http or https, not ${parsed.protocol.replace(/:$/, '')}`;
  }
  if (parsed.username !== '' || parsed.password !== '') {
    return 'must not carry credentials — a secret does not belong in a definition every reader sees';
  }
  if (parsed.hostname === '') return 'has no host';
  return undefined;
}

/**
 * The body of a create, or of a replace without its `version` — every problem at once, by path,
 * so a form can mark each field rather than fix them one round trip at a time.
 */
export function parseInboundFeedInput(body: unknown): InboundFeedInput {
  if (!isObject(body)) throw new ValidationError('the body must be a JSON object');
  const problems: string[] = [];

  for (const key of Object.keys(body)) {
    if (!INPUT_KEYS.has(key)) problems.push(`${key}: is not a field of an inbound feed`);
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

  const format = body['format'];
  if (!FEED_FORMATS.includes(format as FeedFormat)) {
    problems.push(`format: must be one of ${FEED_FORMATS.join(', ')}`);
  }

  const source = body['source'];
  let url: string | undefined;
  if (!isObject(source)) {
    problems.push('source: is required, an object with a url');
  } else {
    for (const key of Object.keys(source)) {
      if (!SOURCE_KEYS.has(key)) problems.push(`source.${key}: is not a field of a feed source`);
    }
    if (typeof source['url'] !== 'string') {
      problems.push('source.url: is required, a string');
    } else {
      url = source['url'].trim();
      const problem = sourceUrlProblem(url);
      if (problem !== undefined) problems.push(`source.url: ${problem}`);
    }
  }

  const targetType = targetTypeIn(body, problems);

  // The mapping's paths are read by the feed's format: without a valid format they cannot be.
  let mapping: FeedMapping | undefined;
  if (body['mapping'] !== undefined) {
    const known = FEED_FORMATS.includes(format as FeedFormat) ? (format as FeedFormat) : undefined;
    if (known) mapping = parseMapping(body['mapping'], known, problems, targetType);
    else problems.push('mapping: is read by the feed’s format — fix format first');
  }

  const schedule = body['schedule'];
  let everyMinutes: number | undefined;
  if (schedule !== undefined) {
    if (!isObject(schedule)) {
      problems.push('schedule: must be an object with everyMinutes');
    } else {
      for (const key of Object.keys(schedule)) {
        if (key !== 'everyMinutes') problems.push(`schedule.${key}: is not a field of a schedule`);
      }
      const every = schedule['everyMinutes'];
      if (
        typeof every !== 'number' ||
        !Number.isInteger(every) ||
        every < SCHEDULE_MIN_MINUTES ||
        every > SCHEDULE_MAX_MINUTES
      ) {
        problems.push(
          `schedule.everyMinutes: must be a whole number of minutes from ${SCHEDULE_MIN_MINUTES} to ${SCHEDULE_MAX_MINUTES}`,
        );
      } else {
        everyMinutes = every;
      }
    }
  }

  if (typeof body['enabled'] !== 'boolean') problems.push('enabled: is required, true or false');

  if (problems.length > 0) {
    throw new ValidationError(problems.join('; '), { problems });
  }
  return {
    name: name!,
    ...(typeof description === 'string' ? { description } : {}),
    format: format as FeedFormat,
    source: { url: url! },
    ...(targetType !== undefined ? { targetType } : {}),
    ...(mapping !== undefined ? { mapping } : {}),
    ...(everyMinutes !== undefined ? { schedule: { everyMinutes } } : {}),
    enabled: body['enabled'] as boolean,
  };
}

function targetTypeIn(body: Record<string, unknown>, problems: string[]): TargetType | undefined {
  const type = body['targetType'] as TargetType | undefined;
  if (type === undefined || TARGET_TYPES.includes(type)) return type;
  problems.push(`targetType: must be one of ${TARGET_TYPES.join(', ')}`);
  return undefined;
}

/** A replace's body: the input plus the `version` it was read at — the compare-and-set. */
export function parseInboundFeedReplace(body: unknown): InboundFeedInput & { version: number } {
  if (!isObject(body)) throw new ValidationError('the body must be a JSON object');
  const { version, ...rest } = body;
  if (typeof version !== 'number' || !Number.isInteger(version) || version < 1) {
    throw new ValidationError(
      'version: is required, the version you read (a positive integer) — the compare-and-set',
    );
  }
  return { ...parseInboundFeedInput(rest), version };
}

/** The preview's sample: pasted by the administrator, never fetched (fetching is 32.4's). */
export const SAMPLE_MAX = 512 * 1024;
/** How many items a preview answers. */
export const PREVIEW_ITEMS = 20;

export interface PreviewRequest {
  format: FeedFormat;
  targetType?: TargetType;
  mapping: FeedMapping;
  sample: string;
}

/** `POST /feeds/in/preview`'s body — every problem at once, by path, as for a feed. */
export function parsePreviewRequest(body: unknown): PreviewRequest {
  if (!isObject(body)) throw new ValidationError('the body must be a JSON object');
  const problems: string[] = [];
  for (const key of Object.keys(body)) {
    if (!['format', 'targetType', 'mapping', 'sample'].includes(key)) {
      problems.push(`${key}: is not a field of a preview`);
    }
  }
  const format = body['format'];
  const known = FEED_FORMATS.includes(format as FeedFormat) ? (format as FeedFormat) : undefined;
  if (!known) problems.push(`format: must be one of ${FEED_FORMATS.join(', ')}`);
  const targetType = targetTypeIn(body, problems);
  const mapping =
    body['mapping'] === undefined
      ? (problems.push('mapping: is required'), undefined)
      : known
        ? parseMapping(body['mapping'], known, problems, targetType)
        : undefined;
  const sample = body['sample'];
  if (typeof sample !== 'string' || sample.trim() === '') {
    problems.push('sample: is required — the document text to run the mapping over');
  } else if (sample.length > SAMPLE_MAX) {
    problems.push(
      `sample: is longer than ${SAMPLE_MAX} characters — paste a few items, not the feed`,
    );
  }
  if (problems.length > 0) throw new ValidationError(problems.join('; '), { problems });
  return {
    format: known!,
    ...(targetType !== undefined ? { targetType } : {}),
    mapping: mapping!,
    sample: sample as string,
  };
}

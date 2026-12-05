// The media-type registry (EP-33.4; configuration-and-reference-data.md §12, decided 2026-12-05).
//
// Tier 1: the HANDLERS are code's — what MAM, RIM, MTS and the media editor branch on — and every
// handler is also a BUILT-IN entry defined here. A channel overrides a built-in's labels, icon,
// enabled and order, and adds entries of its own, each of one handler. An asset's `mediaType` is an
// entry's KEY; how it behaves is its entry's HANDLER. Neither a key nor its handler changes once
// written, and nothing is deleted: a disabled entry is hidden from pickers and refused for a new
// value, while every asset that has it keeps it.

import { ValidationError } from '@atlas/service-kit';

export const MEDIA_TYPE_REGISTRY = 'media-type';

/** Tier 0 — added by release, never by an operator. */
export const MEDIA_HANDLERS = [
  'video',
  'audio',
  'image',
  'document',
  'live-event',
  'other',
] as const;
export type MediaHandler = (typeof MEDIA_HANDLERS)[number];

export const isMediaHandler = (v: unknown): v is MediaHandler =>
  typeof v === 'string' && (MEDIA_HANDLERS as readonly string[]).includes(v);

/** What an entry is, as the registry answers it. */
export interface MediaTypeEntry {
  key: string;
  kind: MediaHandler;
  labels: Record<string, string>;
  icon?: string;
  enabled: boolean;
  sortOrder: number;
  /** Defined in code: a channel overrides it, never adds or removes it. */
  builtIn: boolean;
  /** 0 — a built-in as code defines it, never written in this channel. */
  version: number;
  updatedBy?: string;
  updatedAt?: string;
}

/** A channel's row: an override of a built-in, or an entry of its own. */
export interface MediaTypeRow {
  channelId: string;
  key: string;
  kind: MediaHandler;
  labels: Record<string, string>;
  icon?: string;
  enabled: boolean;
  sortOrder: number;
  version: number;
  createdBy: string;
  createdAt: string;
  updatedBy: string;
  updatedAt: string;
}

interface BuiltIn {
  labels: Record<string, string>;
  icon: string;
  sortOrder: number;
}

/** Every handler is an entry of the same key, in every channel, without a seed. */
export const BUILT_IN_MEDIA_TYPES: Readonly<Record<MediaHandler, BuiltIn>> = {
  video: { labels: { en: 'Video', ar: 'فيديو', fa: 'ویدیو' }, icon: '▶', sortOrder: 10 },
  audio: { labels: { en: 'Audio', ar: 'صوت', fa: 'صدا' }, icon: '♪', sortOrder: 20 },
  image: { labels: { en: 'Image', ar: 'صورة', fa: 'تصویر' }, icon: '▣', sortOrder: 30 },
  document: { labels: { en: 'Document', ar: 'مستند', fa: 'سند' }, icon: '▤', sortOrder: 40 },
  'live-event': {
    labels: { en: 'Live event', ar: 'حدث مباشر', fa: 'رویداد زنده' },
    icon: '◉',
    sortOrder: 50,
  },
  other: { labels: { en: 'Other', ar: 'أخرى', fa: 'دیگر' }, icon: '◇', sortOrder: 90 },
};

/**
 * The channel's registry: every built-in (its override where the channel wrote one) and every entry
 * of the channel's own — by sortOrder, then key.
 */
export function effectiveMediaTypes(rows: readonly MediaTypeRow[]): MediaTypeEntry[] {
  const byKey = new Map(rows.map((r) => [r.key, r]));
  const entries: MediaTypeEntry[] = MEDIA_HANDLERS.map((handler) => {
    const row = byKey.get(handler);
    if (row) return entryOf(row, true);
    const b = BUILT_IN_MEDIA_TYPES[handler];
    return {
      key: handler,
      kind: handler,
      labels: { ...b.labels },
      icon: b.icon,
      enabled: true,
      sortOrder: b.sortOrder,
      builtIn: true,
      version: 0,
    };
  });
  for (const row of rows) {
    if (!isMediaHandler(row.key)) entries.push(entryOf(row, false));
  }
  return entries.sort((a, b) => a.sortOrder - b.sortOrder || (a.key < b.key ? -1 : 1));
}

function entryOf(row: MediaTypeRow, builtIn: boolean): MediaTypeEntry {
  return {
    key: row.key,
    kind: row.kind,
    labels: row.labels,
    ...(row.icon !== undefined ? { icon: row.icon } : {}),
    enabled: row.enabled,
    sortOrder: row.sortOrder,
    builtIn,
    version: row.version,
    updatedBy: row.updatedBy,
    updatedAt: row.updatedAt,
  };
}

/**
 * Why `mediaType` may not be written as a NEW value — not an entry of the channel, or one that is
 * disabled — or `undefined` when it may. Ingest and renders are not asked: they write a handler,
 * and hiding one from pickers must not make an upload vanish (§12).
 */
export function mediaTypeProblem(
  entries: readonly MediaTypeEntry[],
  mediaType: string,
): string | undefined {
  const entry = entries.find((e) => e.key === mediaType);
  if (!entry) {
    return `mediaType: "${mediaType}" is not a media type of this channel — one of ${entries
      .filter((e) => e.enabled)
      .map((e) => e.key)
      .join(', ')}`;
  }
  if (!entry.enabled) return `mediaType: "${mediaType}" is disabled in this channel`;
  return undefined;
}

/**
 * The handler an asset's media type behaves as: its entry's, else — a key no entry has (an asset
 * written before the registry) — the key itself when it names a handler, plus `photo`, the editor's
 * old name for an image.
 */
export function handlerOf(
  entries: readonly MediaTypeEntry[],
  mediaType: string,
): MediaHandler | undefined {
  const entry = entries.find((e) => e.key === mediaType);
  if (entry) return entry.kind;
  if (isMediaHandler(mediaType)) return mediaType;
  return mediaType === 'photo' ? 'image' : undefined;
}

// --- input ----------------------------------------------------------------------------------------

export const MEDIA_TYPE_KEY = /^[a-z0-9][a-z0-9-]*$/;
const KEY_MAX = 64;
const LABEL_MAX = 120;
const ICON_MAX = 8;
const LOCALE = /^[a-z]{2,3}(-[A-Za-z0-9]{2,8})*$/;

export interface MediaTypeInput {
  key: string;
  kind: MediaHandler;
  labels: Record<string, string>;
  icon?: string;
  enabled: boolean;
  sortOrder: number;
}

export interface MediaTypeReplace {
  labels: Record<string, string>;
  icon?: string;
  enabled: boolean;
  sortOrder: number;
  version: number;
}

const isObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

function editable(body: Record<string, unknown>, problems: string[]) {
  const labels = body['labels'];
  const out: Record<string, string> = {};
  if (!isObject(labels) || Object.keys(labels).length === 0) {
    problems.push('labels: are required — at least one locale (en, ar, fa, …) to its text');
  } else {
    for (const [locale, text] of Object.entries(labels)) {
      if (!LOCALE.test(locale)) problems.push(`labels.${locale}: is not a locale tag`);
      else if (typeof text !== 'string' || text.trim() === '') {
        problems.push(`labels.${locale}: must be non-empty text`);
      } else if (text.trim().length > LABEL_MAX) {
        problems.push(`labels.${locale}: is longer than ${LABEL_MAX} characters`);
      } else out[locale] = text.trim();
    }
  }
  const icon = body['icon'];
  if (icon !== undefined && (typeof icon !== 'string' || [...icon].length > ICON_MAX)) {
    problems.push(`icon: must be text of at most ${ICON_MAX} characters`);
  }
  const sortOrder = body['sortOrder'];
  if (sortOrder !== undefined && !Number.isInteger(sortOrder)) {
    problems.push('sortOrder: must be a whole number');
  }
  const enabled = body['enabled'];
  if (enabled !== undefined && typeof enabled !== 'boolean') {
    problems.push('enabled: must be true or false');
  }
  return {
    labels: out,
    ...(typeof icon === 'string' && icon.trim() !== '' ? { icon: icon.trim() } : {}),
  };
}

function refuse(problems: string[]): void {
  if (problems.length > 0) throw new ValidationError(problems.join('; '), { problems });
}

/** A new entry of the channel's own: every problem at once, by field. */
export function parseMediaTypeInput(body: unknown): MediaTypeInput {
  if (!isObject(body)) throw new ValidationError('the body must be a JSON object');
  const problems: string[] = [];
  for (const k of Object.keys(body)) {
    if (!['key', 'kind', 'labels', 'icon', 'enabled', 'sortOrder'].includes(k)) {
      problems.push(`${k}: is not a field of a media type`);
    }
  }
  const key = body['key'];
  if (typeof key !== 'string' || !MEDIA_TYPE_KEY.test(key) || key.length > KEY_MAX) {
    problems.push(
      `key: is required — lower-case letters, digits and dashes, at most ${KEY_MAX}, starting with a letter or digit`,
    );
  }
  const kind = body['kind'];
  if (!isMediaHandler(kind)) problems.push(`kind: must be one of ${MEDIA_HANDLERS.join(', ')}`);
  const shared = editable(body, problems);
  refuse(problems);
  return {
    key: key as string,
    kind: kind as MediaHandler,
    ...shared,
    enabled: (body['enabled'] as boolean | undefined) ?? true,
    sortOrder: (body['sortOrder'] as number | undefined) ?? 100,
  };
}

/** An entry's editable fields, over the version read. Not its key, not its kind. */
export function parseMediaTypeReplace(body: unknown): MediaTypeReplace {
  if (!isObject(body)) throw new ValidationError('the body must be a JSON object');
  const problems: string[] = [];
  for (const k of Object.keys(body)) {
    if (k === 'key' || k === 'kind') {
      problems.push(`${k}: never changes — assets are stored by key and behave by kind`);
    } else if (!['labels', 'icon', 'enabled', 'sortOrder', 'version'].includes(k)) {
      problems.push(`${k}: is not a field of a media type`);
    }
  }
  const shared = editable(body, problems);
  if (typeof body['enabled'] !== 'boolean') problems.push('enabled: is required, true or false');
  if (!Number.isInteger(body['sortOrder'])) problems.push('sortOrder: is required, a whole number');
  const version = body['version'];
  if (!Number.isInteger(version) || (version as number) < 0) {
    problems.push('version: is required — the version read, 0 for a built-in never written here');
  }
  refuse(problems);
  return {
    ...shared,
    enabled: body['enabled'] as boolean,
    sortOrder: body['sortOrder'] as number,
    version: version as number,
  };
}

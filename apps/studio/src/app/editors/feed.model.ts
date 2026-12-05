// The inbound feed form (EP-32.7): an editable draft of an Integration feed, the body it becomes,
// and where Integration's 422 lands on it. Integration decides every rule (integration-feeds.md
// §6.2, §13); this file only shapes what the form holds and says which control a problem is about.

import type {
  FeedMapping,
  InboundFeed,
  InboundFeedInput,
  MappingRow,
  MappingTransform,
} from '../core/generated/integration.types.ts';

export type TransformKind = MappingTransform['kind'];

/** The transforms Integration knows, in the order the form offers them. */
export const TRANSFORM_KINDS: readonly TransformKind[] = [
  'trim',
  'case',
  'number',
  'date',
  'split',
  'join',
  'default',
  'lookup',
];

/**
 * What MAM creates an asset with (integration-feeds.md §6.2) — offered as suggestions; any
 * `extended.<key>` is typed. Integration's list is the authority: a target it does not know is its
 * 422, under the row.
 */
export const KNOWN_TARGETS: readonly string[] = [
  'title',
  'description',
  'mediaType',
  'fileType',
  'categoryId',
  'episodeNo',
  'allowedBroadcastCount',
  'durationSec',
  'productionDate',
  'expiresAt',
  'genre',
  'supplyType',
  'productionGroup',
  'structureId',
  'subjectIds',
  'classificationIds',
  'tags',
];

/** Every mapping maps these (MAM creates no asset without them) — a constant row will do. */
export const REQUIRED_TARGETS: readonly string[] = ['title', 'mediaType', 'fileType'];

/** Targets whose `default` value is a number, not text. */
const NUMERIC_TARGETS = new Set(['episodeNo', 'allowedBroadcastCount', 'durationSec']);

/** The date formats Integration names; anything else is a pattern of yyyy MM dd HH mm ss. */
export const DATE_FORMATS: readonly string[] = [
  'iso-8601',
  'rfc-2822',
  'unix-seconds',
  'unix-millis',
];

/** One transform's controls, flat: only the ones its kind takes are sent. */
export interface TransformDraft {
  /** `''` — no transform. */
  kind: TransformKind | '';
  to: 'upper' | 'lower';
  format: string;
  zone: string;
  separator: string;
  value: string;
}

export interface RowDraft {
  source: string;
  target: string;
  transform: TransformDraft;
}

export interface FeedDraft {
  name: string;
  description: string;
  format: 'json' | 'xml';
  url: string;
  enabled: boolean;
  /** `null` — run only when asked. */
  everyMinutes: number | null;
  items: string;
  key: string;
  rows: RowDraft[];
}

export const emptyTransform = (): TransformDraft => ({
  kind: '',
  to: 'upper',
  format: 'iso-8601',
  zone: '',
  separator: ',',
  value: '',
});

export const emptyRow = (target = ''): RowDraft => ({
  source: '',
  target,
  transform: emptyTransform(),
});

function transformDraftOf(t: MappingTransform | undefined): TransformDraft {
  if (!t) return emptyTransform();
  return {
    kind: t.kind,
    to: t.to ?? 'upper',
    format: t.format ?? 'iso-8601',
    zone: t.zone ?? '',
    separator: t.separator ?? ',',
    value: t.value === undefined ? '' : String(t.value),
  };
}

export function draftOf(feed: InboundFeed): FeedDraft {
  return {
    name: feed.name,
    description: feed.description ?? '',
    format: feed.format,
    url: feed.source.url,
    enabled: feed.enabled,
    everyMinutes: feed.schedule?.everyMinutes ?? null,
    items: feed.mapping?.items ?? '',
    key: feed.mapping?.key ?? '',
    rows: (feed.mapping?.fields ?? []).map((r) => ({
      source: r.source ?? '',
      target: r.target,
      transform: transformDraftOf(r.transform),
    })),
  };
}

/**
 * A NEW feed's mapping starts with the rows every mapping needs, so the first save is not three
 * 422s; the operator fills their sources (or makes them constants).
 */
export const starterRows = (): RowDraft[] => REQUIRED_TARGETS.map((t) => emptyRow(t));

/** The transform as sent: its kind and only the parameters that kind takes. */
export function transformOf(t: TransformDraft, target: string): MappingTransform | undefined {
  switch (t.kind) {
    case '':
      return undefined;
    case 'case':
      return { kind: 'case', to: t.to };
    case 'date':
      return {
        kind: 'date',
        format: t.format.trim(),
        ...(t.zone.trim() !== '' ? { zone: t.zone.trim() } : {}),
      };
    case 'split':
    case 'join':
      return { kind: t.kind, separator: t.separator };
    case 'default': {
      const n = Number(t.value);
      const numeric = NUMERIC_TARGETS.has(target) && t.value.trim() !== '' && Number.isFinite(n);
      return { kind: 'default', value: numeric ? n : t.value };
    }
    default:
      return { kind: t.kind };
  }
}

/** The mapping as sent — none while the form has neither an items path nor a row. */
export function mappingOf(d: FeedDraft): FeedMapping | undefined {
  if (d.items.trim() === '' && d.rows.length === 0) return undefined;
  return {
    items: d.items.trim(),
    ...(d.key.trim() !== '' ? { key: d.key.trim() } : {}),
    fields: d.rows.map((r): MappingRow => {
      const transform = transformOf(r.transform, r.target.trim());
      return {
        // A row with no source and a default is a constant (EP-32.5): the source is left out.
        ...(r.source.trim() !== '' ? { source: r.source.trim() } : {}),
        target: r.target.trim(),
        ...(transform ? { transform } : {}),
      };
    }),
  };
}

/** The body Integration is sent: the whole feed, as the form says it. */
export function inputOf(d: FeedDraft): InboundFeedInput {
  const mapping = mappingOf(d);
  return {
    name: d.name.trim(),
    ...(d.description.trim() !== '' ? { description: d.description.trim() } : {}),
    format: d.format,
    source: { url: d.url.trim() },
    ...(mapping ? { mapping } : {}),
    ...(d.everyMinutes !== null ? { schedule: { everyMinutes: d.everyMinutes } } : {}),
    enabled: d.enabled,
  };
}

/** Integration's 422, placed: by control, by mapping row, or above the form. */
export interface FeedProblems {
  readonly fields: Readonly<Record<string, readonly string[]>>;
  readonly rows: Readonly<Record<number, readonly string[]>>;
  readonly general: readonly string[];
}

export const NO_FEED_PROBLEMS: FeedProblems = { fields: {}, rows: {}, general: [] };

/** The paths the form has one control for. */
const FIELD_PATHS = new Set([
  'name',
  'description',
  'format',
  'source.url',
  'schedule.everyMinutes',
  'enabled',
  'mapping.items',
  'mapping.key',
  'sample',
]);

/**
 * Integration names each problem's path before a colon — `name: is required`,
 * `mapping.fields[2].transform.format: …`. A row's goes under the row; a path the form has a control
 * for, under it; anything else (`mapping.fields: …`, a combination) above the form. The text is
 * Integration's, unchanged.
 */
export function placeFeedProblems(message: string): FeedProblems {
  const fields: Record<string, string[]> = {};
  const rows: Record<number, string[]> = {};
  const general: string[] = [];
  for (const rule of message
    .split('; ')
    .map((r) => r.trim())
    .filter(Boolean)) {
    const path = /^([^\s:]+):\s/.exec(rule)?.[1];
    const row = path !== undefined ? /^mapping\.fields\[(\d+)\]/.exec(path) : null;
    if (row) (rows[Number(row[1])] ??= []).push(rule);
    else if (path !== undefined && FIELD_PATHS.has(path)) (fields[path] ??= []).push(rule);
    else general.push(rule);
  }
  return { fields, rows, general };
}

/** The targets the mapping lacks of the three every mapping needs. */
export const missingTargets = (d: FeedDraft): string[] =>
  REQUIRED_TARGETS.filter((t) => !d.rows.some((r) => r.target.trim() === t));

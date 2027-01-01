// The mapping table (EP-32.3; integration-feeds.md §6.2): where a feed's items are, and for each
// target field the path it is read from and at most one transform from a fixed list.
//
// Two halves, kept apart on purpose:
//   - `mappingProblems` — what can be known WITHOUT an item, checked on save: the paths parse, the
//     targets exist, each transform suits its target, every target once, `title` mapped.
//   - `runMapping` — what depends on the data, per item: a value that is not a number, a date that
//     does not match its stated format, two values for a single field. An item's problems are the
//     item's: the preview shows them, a run (32.4/32.5) logs the item and skips it.
// No expression is ever evaluated: paths select (paths.ts) and transforms are a closed set.

import {
  parseJsonPath,
  parseXmlItemsPath,
  parseXmlSourcePath,
  selectJson,
  selectXml,
  selectXmlItems,
  type JsonStep,
  type XmlPath,
} from './paths.ts';
import { createHash } from 'node:crypto';
import { textOfHtml } from './html.ts';
import { parseXml, type XmlElement } from './xml.ts';
import type { FeedFormat } from './feed.ts';

// --- the shape ---------------------------------------------------------------------------------

export const DATE_FORMATS = ['iso-8601', 'rfc-2822', 'unix-seconds', 'unix-millis'] as const;

export type Transform =
  | { kind: 'trim' }
  | { kind: 'case'; to: 'upper' | 'lower' }
  | { kind: 'number' }
  | { kind: 'date'; format: string; zone?: string }
  | { kind: 'split'; separator: string }
  | { kind: 'join'; separator: string }
  | { kind: 'default'; value: string | number }
  | { kind: 'lookup' }
  | { kind: 'html' };

export type TransformKind = Transform['kind'];
export const TRANSFORM_KINDS: readonly TransformKind[] = [
  'trim',
  'case',
  'number',
  'date',
  'split',
  'join',
  'default',
  'lookup',
  'html',
];

export interface MappingRow {
  /** A path relative to the item. Absent only with a `default`: the row is then a constant. */
  source?: string;
  target: string;
  transform?: Transform;
}

export interface FeedMapping {
  /** Where the items are, from the document root. */
  items: string;
  /**
   * The item's identity in its source (EP-32.5): a path, relative to the item, to the source's own
   * stable id — RSS `guid`, a JSON `id`. Absent, an item is identified by its mapped fields.
   */
  key?: string;
  fields: MappingRow[];
}

export const ROWS_MAX = 64;

// --- the targets ------------------------------------------------------------------------------------
//
// What an item becomes: an asset, with the fields MAM takes when it creates one (CreateAssetInput),
// or a wire item, with those of the Newsroom (EP-38.5).

export type TargetType = 'asset' | 'wire';
export const TARGET_TYPES: readonly TargetType[] = ['asset', 'wire'];

export type TargetKind =
  | 'string'
  | 'integer'
  | 'number'
  | 'date'
  | 'date-time'
  | 'term'
  | 'term-list'
  | 'string-list'
  | 'language'
  | 'extended';

interface Target {
  kind: TargetKind;
  /** The longest a text may be, in characters; the range of a whole number. */
  min?: number;
  max?: number;
  /** A term target's vocabulary — what `lookup` resolves its label in. */
  vocabulary?: string;
}

const ASSET_TARGETS: Readonly<Record<string, Target>> = {
  title: { kind: 'string' },
  description: { kind: 'string' },
  mediaType: { kind: 'string' },
  fileType: { kind: 'string' },
  categoryId: { kind: 'string' },
  episodeNo: { kind: 'integer' },
  allowedBroadcastCount: { kind: 'integer' },
  durationSec: { kind: 'number' },
  productionDate: { kind: 'date' },
  // EP-45.11: the language the title and the description are written in.
  textLanguage: { kind: 'language' },
  expiresAt: { kind: 'date-time' },
  genre: { kind: 'term', vocabulary: 'genre' },
  supplyType: { kind: 'term', vocabulary: 'supply-type' },
  productionGroup: { kind: 'term', vocabulary: 'production-group' },
  structureId: { kind: 'term', vocabulary: 'structure' },
  subjectIds: { kind: 'term-list', vocabulary: 'subject' },
  classificationIds: { kind: 'term-list', vocabulary: 'classification' },
  tags: { kind: 'string-list' },
};

/** The Newsroom's own bounds: what is longer would be refused there, item by item. */
const WIRE_TARGETS: Readonly<Record<string, Target>> = {
  headline: { kind: 'string', max: 1000 },
  body: { kind: 'string', max: 100_000 },
  itemId: { kind: 'string', max: 512 },
  publishedAt: { kind: 'date-time' },
  embargoUntil: { kind: 'date-time' },
  // IPTC's scale: 1 is the most urgent.
  urgency: { kind: 'integer', min: 1, max: 9 },
  language: { kind: 'language' },
};

interface TargetSet {
  targets: Readonly<Record<string, Target>>;
  /** Every mapping maps these. */
  required: readonly string[];
  /** Why it does. */
  because: string;
  /** What else may be mapped, beside `targets`. */
  extended: boolean;
}

export const TARGET_SETS: Readonly<Record<TargetType, TargetSet>> = {
  asset: {
    targets: ASSET_TARGETS,
    required: ['title', 'mediaType', 'fileType'],
    because: 'MAM creates no asset without',
    extended: true,
  },
  wire: {
    targets: WIRE_TARGETS,
    required: ['headline'],
    because: 'Newsroom keeps no wire item without',
    extended: false,
  },
};

const EXTENDED = /^extended\.([A-Za-z][A-Za-z0-9_-]{0,63})$/;

export function targetOf(name: string, type: TargetType = 'asset'): Target | undefined {
  const { targets, extended } = TARGET_SETS[type];
  if (Object.hasOwn(targets, name)) return targets[name];
  return extended && EXTENDED.test(name) ? { kind: 'extended' } : undefined;
}

/** Which target kinds each transform suits (integration-feeds.md §6.2's table). */
const SUITS: Readonly<Record<TransformKind, readonly TargetKind[]>> = {
  trim: ['string', 'string-list', 'language', 'extended'],
  case: ['string', 'string-list', 'extended'],
  number: ['integer', 'number', 'extended'],
  date: ['date', 'date-time', 'extended'],
  split: ['string-list', 'term-list'],
  join: ['string', 'extended'],
  default: [
    'string',
    'integer',
    'number',
    'date',
    'date-time',
    'term',
    'term-list',
    'string-list',
    'language',
    'extended',
  ],
  lookup: ['term', 'term-list'],
  html: ['string', 'extended'],
};

const LIST_KINDS: ReadonlySet<TargetKind> = new Set(['term-list', 'string-list']);

// --- parsing the body ------------------------------------------------------------------------------

const isObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

const ZONE = /^(Z|[+-](?:0\d|1[0-4]):[0-5]\d)$/;
const PATTERN_TOKENS = /yyyy|MM|dd|HH|mm|ss/g;

/** A stated date format: a named one, or a pattern with at least a year, month and day. */
function dateFormatProblem(format: string): string | undefined {
  if ((DATE_FORMATS as readonly string[]).includes(format)) return undefined;
  if (format.length > 64) return 'is longer than 64 characters';
  const tokens: string[] = format.match(PATTERN_TOKENS) ?? [];
  for (const need of ['yyyy', 'MM', 'dd']) {
    if (!tokens.includes(need)) {
      return `must be one of ${DATE_FORMATS.join(', ')}, or a pattern with yyyy, MM and dd (and HH, mm, ss)`;
    }
  }
  if (new Set(tokens).size !== tokens.length) return 'repeats a token';
  const literal = format.replace(PATTERN_TOKENS, '');
  if (/[A-Za-z]/.test(literal)) return `has letters that are not a token: "${literal}"`;
  return undefined;
}

function parseTransform(raw: unknown, at: string, problems: string[]): Transform | undefined {
  if (!isObject(raw)) {
    problems.push(`${at}: must be an object with a kind`);
    return undefined;
  }
  const kind = raw['kind'];
  const allowed: Record<TransformKind, string[]> = {
    trim: [],
    case: ['to'],
    number: [],
    date: ['format', 'zone'],
    split: ['separator'],
    join: ['separator'],
    default: ['value'],
    lookup: [],
    html: [],
  };
  if (!TRANSFORM_KINDS.includes(kind as TransformKind)) {
    problems.push(`${at}.kind: must be one of ${TRANSFORM_KINDS.join(', ')}`);
    return undefined;
  }
  const k = kind as TransformKind;
  for (const key of Object.keys(raw)) {
    if (key !== 'kind' && !allowed[k].includes(key)) {
      problems.push(`${at}.${key}: is not a parameter of ${k}`);
    }
  }
  const separator = (): string | undefined => {
    const s = raw['separator'];
    if (typeof s !== 'string' || s.length === 0 || s.length > 8) {
      problems.push(`${at}.separator: is required, 1 to 8 characters`);
      return undefined;
    }
    return s;
  };
  switch (k) {
    case 'trim':
    case 'number':
    case 'lookup':
    case 'html':
      return { kind: k };
    case 'case': {
      const to = raw['to'];
      if (to !== 'upper' && to !== 'lower') {
        problems.push(`${at}.to: must be upper or lower`);
        return undefined;
      }
      return { kind: 'case', to };
    }
    case 'date': {
      const format = raw['format'];
      if (typeof format !== 'string') {
        problems.push(`${at}.format: is required — a date is parsed with a STATED format`);
        return undefined;
      }
      const problem = dateFormatProblem(format);
      if (problem) problems.push(`${at}.format: ${problem}`);
      const zone = raw['zone'];
      if (zone !== undefined && (typeof zone !== 'string' || !ZONE.test(zone))) {
        problems.push(`${at}.zone: must be Z or ±HH:MM`);
      }
      if (problem || (zone !== undefined && typeof zone !== 'string')) return undefined;
      return { kind: 'date', format, ...(typeof zone === 'string' ? { zone } : {}) };
    }
    case 'split':
    case 'join': {
      const s = separator();
      return s === undefined ? undefined : { kind: k, separator: s };
    }
    case 'default': {
      const value = raw['value'];
      if (typeof value === 'string' ? value.length > 2000 : typeof value !== 'number') {
        problems.push(`${at}.value: is required, a string (up to 2000 characters) or a number`);
        return undefined;
      }
      if (typeof value === 'number' && !Number.isFinite(value)) {
        problems.push(`${at}.value: must be a finite number`);
        return undefined;
      }
      return { kind: 'default', value: value as string | number };
    }
  }
}

/** A compiled row: its parsed source path, ready to run. */
interface CompiledRow extends MappingRow {
  json?: JsonStep[];
  xml?: XmlPath;
  to: Target;
}

interface CompiledMapping {
  format: FeedFormat;
  required: readonly string[];
  keyJson?: JsonStep[];
  keyXml?: XmlPath;
  itemsJson?: JsonStep[];
  itemsXml?: XmlPath;
  rows: CompiledRow[];
}

/**
 * The mapping from a request body, with EVERY problem that can be known without an item, by its
 * path in the body. Returns the mapping only when there are none.
 */
export function parseMapping(
  raw: unknown,
  format: FeedFormat | undefined,
  problems: string[],
  targetType: TargetType = 'asset',
): FeedMapping | undefined {
  const prefix = 'mapping';
  const { targets, required, because, extended } = TARGET_SETS[targetType];
  if (!isObject(raw)) {
    problems.push(`${prefix}: must be an object with items and fields`);
    return undefined;
  }
  const before = problems.length;
  for (const key of Object.keys(raw)) {
    if (key !== 'items' && key !== 'fields' && key !== 'key')
      problems.push(`${prefix}.${key}: is not a field of a mapping`);
  }
  const itemKey = raw['key'];
  if (itemKey !== undefined) {
    if (typeof itemKey !== 'string') {
      problems.push(`${prefix}.key: must be a path to the item's own id`);
    } else if (format !== undefined) {
      const parsed = format === 'json' ? parseJsonPath(itemKey) : parseXmlSourcePath(itemKey);
      if (typeof parsed === 'string') problems.push(`${prefix}.key: ${parsed}`);
    }
  }
  const items = raw['items'];
  if (typeof items !== 'string') {
    problems.push(`${prefix}.items: is required — the path to the items`);
  } else if (format !== undefined) {
    const parsed = format === 'json' ? parseJsonPath(items) : parseXmlItemsPath(items);
    if (typeof parsed === 'string') problems.push(`${prefix}.items: ${parsed}`);
  }

  const fields = raw['fields'];
  const rows: MappingRow[] = [];
  if (!Array.isArray(fields) || fields.length === 0) {
    problems.push(`${prefix}.fields: is required — at least one row`);
  } else if (fields.length > ROWS_MAX) {
    problems.push(`${prefix}.fields: has more than ${ROWS_MAX} rows`);
  } else {
    const seen = new Map<string, number>();
    fields.forEach((row: unknown, i) => {
      const at = `${prefix}.fields[${i}]`;
      if (!isObject(row)) {
        problems.push(`${at}: must be an object with source and target`);
        return;
      }
      for (const key of Object.keys(row)) {
        if (key !== 'source' && key !== 'target' && key !== 'transform') {
          problems.push(`${at}.${key}: is not a field of a mapping row`);
        }
      }
      const source = row['source'];
      const constant =
        source === undefined &&
        isObject(row['transform']) &&
        (row['transform'] as Record<string, unknown>)['kind'] === 'default';
      if (source === undefined && constant) {
        // A constant: every item gets the default's value (mediaType: document for a wire, say).
      } else if (typeof source !== 'string') {
        problems.push(
          `${at}.source: is required, a path — or omit it with a default, for a constant`,
        );
      } else if (format !== undefined) {
        const parsed = format === 'json' ? parseJsonPath(source) : parseXmlSourcePath(source);
        if (typeof parsed === 'string') problems.push(`${at}.source: ${parsed}`);
      }
      const targetName = row['target'];
      const target = typeof targetName === 'string' ? targetOf(targetName, targetType) : undefined;
      if (typeof targetName !== 'string') {
        problems.push(`${at}.target: is required`);
      } else if (!target) {
        problems.push(
          `${at}.target: "${targetName}" is not a target — ${Object.keys(targets).join(', ')}${extended ? ', or extended.<key>' : ''}`,
        );
      } else if (seen.has(targetName)) {
        problems.push(
          `${at}.target: ${targetName} is already mapped by fields[${seen.get(targetName)}]`,
        );
      } else {
        seen.set(targetName, i);
      }
      let transform: Transform | undefined;
      if (row['transform'] !== undefined) {
        transform = parseTransform(row['transform'], `${at}.transform`, problems);
        if (transform && target && !SUITS[transform.kind].includes(target.kind)) {
          problems.push(
            `${at}.transform: ${transform.kind} does not suit ${String(targetName)} (${target.kind})`,
          );
        }
        if (
          transform?.kind === 'default' &&
          target &&
          (target.kind === 'integer' || target.kind === 'number') !==
            (typeof transform.value === 'number')
        ) {
          problems.push(
            `${at}.transform.value: ${String(targetName)} takes a ${target.kind === 'integer' || target.kind === 'number' ? 'number' : 'string'}`,
          );
        }
      }
      if ((typeof source === 'string' || constant) && typeof targetName === 'string') {
        rows.push({
          ...(typeof source === 'string' ? { source } : {}),
          target: targetName,
          ...(transform ? { transform } : {}),
        });
      }
    });
    const missing = required.filter((t) => !seen.has(t));
    if (missing.length > 0) {
      problems.push(
        `${prefix}.fields: must map ${missing.join(', ')} — ${because} ${missing.length > 1 ? 'them' : 'it'} (a default transform will do)`,
      );
    }
  }
  if (format === undefined) problems.push(`${prefix}: needs the feed's format to read its paths`);
  if (problems.length > before || typeof items !== 'string') return undefined;
  return { items, ...(typeof itemKey === 'string' ? { key: itemKey } : {}), fields: rows };
}

function compile(
  mapping: FeedMapping,
  format: FeedFormat,
  targetType: TargetType,
): CompiledMapping {
  const { required } = TARGET_SETS[targetType];
  // Only ever called on a mapping parseMapping accepted, so every path parses.
  const rows = mapping.fields.map((row): CompiledRow => {
    return {
      ...row,
      to: targetOf(row.target, targetType)!,
      ...(row.source === undefined
        ? {}
        : format === 'json'
          ? { json: parseJsonPath(row.source) as JsonStep[] }
          : { xml: parseXmlSourcePath(row.source) as XmlPath }),
    };
  });
  const key = mapping.key;
  return format === 'json'
    ? {
        format,
        required,
        itemsJson: parseJsonPath(mapping.items) as JsonStep[],
        ...(key !== undefined ? { keyJson: parseJsonPath(key) as JsonStep[] } : {}),
        rows,
      }
    : {
        format,
        required,
        itemsXml: parseXmlItemsPath(mapping.items) as XmlPath,
        ...(key !== undefined ? { keyXml: parseXmlSourcePath(key) as XmlPath } : {}),
        rows,
      };
}

// --- running it ------------------------------------------------------------------------------------

/** A value `lookup` will resolve when the item is created through MAM (32.5). */
export interface PendingLookup {
  lookup: string;
  label: string;
}

export type FieldValue = string | number | PendingLookup | (string | PendingLookup)[];

export interface MappedItem {
  /** The item's position in the document, from 0. */
  index: number;
  /**
   * Its identity in the feed (EP-32.5): the source's id read by the mapping's `key`, or
   * `sha256:<hex>` of its mapped fields. Absent only when the key path found no single value.
   */
  key?: string;
  fields: Record<string, FieldValue>;
  /** What is wrong with THIS item, by target — a run skips it, the preview shows it. */
  problems: string[];
}

export interface MappingRun {
  itemCount: number;
  items: MappedItem[];
}

export class DocumentError extends Error {}

/** Parse the document by its format; a document that does not parse is refused whole. */
export function parseDocument(text: string, format: FeedFormat): unknown {
  if (format === 'xml') {
    try {
      return parseXml(text);
    } catch (err) {
      throw new DocumentError((err as Error).message);
    }
  }
  try {
    return JSON.parse(text) as unknown;
  } catch (err) {
    throw new DocumentError(`the document is not JSON: ${(err as Error).message}`);
  }
}

/**
 * Run a mapping over a parsed document: every item's fields and problems, for the first `limit`
 * items (all of them by default). `itemCount` is how many the items path reached.
 */
export function runMapping(
  document: unknown,
  format: FeedFormat,
  mapping: FeedMapping,
  {
    targetType = 'asset',
    limit = Number.POSITIVE_INFINITY,
  }: { targetType?: TargetType; limit?: number } = {},
): MappingRun {
  const compiled = compile(mapping, format, targetType);
  const items: unknown[] =
    format === 'json'
      ? selectJson(document, compiled.itemsJson!)
      : selectXmlItems(document as XmlElement, compiled.itemsXml!);
  const out: MappedItem[] = [];
  for (let index = 0; index < items.length && out.length < limit; index++) {
    out.push(mapItem(items[index], index, compiled));
  }
  return { itemCount: items.length, items: out };
}

function mapItem(item: unknown, index: number, mapping: CompiledMapping): MappedItem {
  const fields: Record<string, FieldValue> = {};
  const problems: string[] = [];
  const select = (json: JsonStep[] | undefined, xml: XmlPath | undefined): unknown[] =>
    mapping.format === 'json'
      ? selectJson(item, json!)
      : item && typeof item === 'object' && 'children' in item
        ? selectXml(item as XmlElement, xml!)
        : [];
  for (const row of mapping.rows) {
    // A constant row reads nothing: its `default` supplies the value.
    const raw = row.source === undefined ? [] : select(row.json, row.xml);
    const outcome = applyRow(raw, row);
    if (outcome === undefined) continue;
    if ('problem' in outcome) problems.push(`${row.target}: ${outcome.problem}`);
    else fields[row.target] = outcome.value;
  }
  for (const target of mapping.required) {
    if (fields[target] === undefined && !problems.some((p) => p.startsWith(`${target}:`))) {
      problems.push(`${target}: nothing was found for this item`);
    }
  }
  let key: string | undefined;
  if (mapping.keyJson !== undefined || mapping.keyXml !== undefined) {
    const found = select(mapping.keyJson, mapping.keyXml).filter(
      (v) => typeof v === 'string' || typeof v === 'number',
    );
    const value = found.length === 1 ? writable(String(found[0])).trim() : '';
    if (value === '' || value.length > KEY_MAX) {
      problems.push(
        found.length > 1
          ? `key: ${found.length} values — an item's id is one value`
          : value.length > KEY_MAX
            ? `key: longer than ${KEY_MAX} characters`
            : 'key: nothing was found for this item',
      );
    } else {
      key = value;
    }
  } else {
    key = `sha256:${createHash('sha256').update(canonical(fields)).digest('hex')}`;
  }
  return { index, ...(key !== undefined ? { key } : {}), fields, problems };
}

/**
 * A text without what no text holds: a control character that is not a tab or a line's end, or half
 * of a character. Old wire formats are full of the first. Postgres keeps neither in a document, and
 * one of them in one item would fail the whole run.
 */
const writable = (text: string): string => text.replace(UNWRITABLE, '');
const UNWRITABLE =
  // eslint-disable-next-line no-control-regex -- taking them out is the point
  /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F]|\p{Surrogate}/gu;

/** What one row made of one item: its value, or why not. `undefined` is "nothing there". */
type Outcome = { value: FieldValue } | { problem: string };

/** One row over one item: the value(s) for its target, nothing, or why not. */
function applyRow(raw: unknown[], row: CompiledRow): Outcome | undefined {
  // Values only: null is "absent"; an object or array that is still structure is not a value.
  let values: unknown[] = [];
  for (const v of raw) {
    if (v === null || v === undefined) continue;
    if (typeof v === 'object') {
      return { problem: 'the path reaches an object, not a value — select a field inside it' };
    }
    values.push(typeof v === 'string' ? writable(v) : v);
  }
  const t = row.transform;
  try {
    if (t) values = transform(values, t, row);
  } catch (err) {
    return { problem: (err as Error).message };
  }
  if (values.length === 0) return undefined;

  if (LIST_KINDS.has(row.to.kind)) {
    const list: (string | PendingLookup)[] = [];
    const keys = new Set<string>();
    for (const v of values) {
      const item = isLookup(v) ? v : typeof v === 'string' ? v : String(v);
      const key = JSON.stringify(item);
      if (!keys.has(key)) list.push(item);
      keys.add(key);
    }
    return { value: list };
  }
  if (values.length > 1) {
    return {
      problem: `${values.length} values for a single field — join them, or map a list target`,
    };
  }
  return scalar(values[0], row);
}

const isLookup = (v: unknown): v is PendingLookup =>
  typeof v === 'object' && v !== null && 'lookup' in v;

function scalar(value: unknown, row: CompiledRow): Outcome {
  const problem = (text: string): Outcome => ({ problem: text });
  if (isLookup(value)) return { value };
  const { kind, min, max } = row.to;
  switch (kind) {
    case 'integer':
      if (typeof value !== 'number') {
        return problem(`"${String(value)}" is not a number — use the number transform`);
      }
      if (!Number.isInteger(value)) return problem(`${value} is not a whole number`);
      if ((min !== undefined && value < min) || (max !== undefined && value > max)) {
        return problem(`${value} is not from ${min} to ${max}`);
      }
      return { value };
    case 'number':
      if (typeof value !== 'number') {
        return problem(`"${String(value)}" is not a number — use the number transform`);
      }
      return { value };
    case 'date': {
      const s = String(value);
      if (!/^\d{4}-\d{2}-\d{2}$/.test(s) || Number.isNaN(Date.parse(`${s}T00:00:00Z`))) {
        return problem(
          `"${s}" is not a date (yyyy-MM-dd) — use the date transform with its format`,
        );
      }
      return { value: s };
    }
    case 'date-time': {
      const s = String(value);
      const ms = /^\d{4}-\d{2}-\d{2}T/.test(s) ? Date.parse(s) : Number.NaN;
      if (Number.isNaN(ms)) {
        return problem(`"${s}" is not a date-time — use the date transform with its format`);
      }
      return { value: new Date(ms).toISOString() };
    }
    case 'language':
      try {
        // A tag may begin with 5 to 8 letters, and no language has: that is a name, `English`.
        if (/^[a-z]{2,3}(-|$)/i.test(String(value))) {
          return { value: Intl.getCanonicalLocales(String(value))[0]! };
        }
      } catch {
        // answered below
      }
      return problem(`"${String(value)}" is not a language tag (BCP 47: en, pt-BR)`);
    default: {
      const s = typeof value === 'string' ? value : String(value);
      if (max !== undefined && s.length > max) return problem(`is longer than ${max} characters`);
      return { value: s };
    }
  }
}

function transform(values: unknown[], t: Transform, row: CompiledRow): unknown[] {
  const strings = (): string[] => values.map((v) => (typeof v === 'string' ? v : String(v)));
  switch (t.kind) {
    case 'trim':
      return strings().map((s) => s.trim());
    case 'case':
      return strings().map((s) => (t.to === 'upper' ? s.toUpperCase() : s.toLowerCase()));
    case 'number':
      return values.map((v) => {
        if (typeof v === 'number') return v;
        const s = String(v).trim();
        const n = /^[+-]?(\d+\.?\d*|\.\d+)([eE][+-]?\d+)?$/.test(s) ? Number(s) : Number.NaN;
        if (!Number.isFinite(n)) throw new Error(`"${s}" is not a number`);
        return n;
      });
    case 'date':
      return values.map((v) => {
        const ms = parseDate(String(v).trim(), t.format, t.zone ?? 'Z');
        if (ms === undefined)
          throw new Error(`"${String(v)}" does not match the date format ${t.format}`);
        const iso = new Date(ms).toISOString();
        return row.to.kind === 'date' ? iso.slice(0, 10) : iso;
      });
    case 'split':
      return strings().flatMap((s) =>
        s
          .split(t.separator)
          .map((part) => part.trim())
          .filter((part) => part !== ''),
      );
    case 'join':
      return values.length === 0 ? [] : [strings().join(t.separator)];
    case 'default':
      return values.length === 0 ? [t.value] : values;
    case 'lookup':
      return strings()
        .map((s) => s.trim())
        .filter((s) => s !== '')
        .map((label): PendingLookup => ({ lookup: row.to.vocabulary!, label }));
    case 'html':
      return strings().map(textOfHtml);
  }
}

/** An item key's longest form — `feed.item.received`'s `itemId` bound. */
export const KEY_MAX = 512;

/** JSON with keys sorted at every level: the same fields always hash the same. */
function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  if (value && typeof value === 'object') {
    const entries = Object.entries(value as Record<string, unknown>).sort(([a], [b]) =>
      a < b ? -1 : a > b ? 1 : 0,
    );
    return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonical(v)}`).join(',')}}`;
  }
  return JSON.stringify(value);
}

// --- dates, with a STATED format ---------------------------------------------------------------

const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];

/** Milliseconds since the epoch, or undefined when `text` does not match `format`. */
export function parseDate(text: string, format: string, zone: string): number | undefined {
  switch (format) {
    case 'iso-8601': {
      // A date, or a date-time WITH its offset: an ISO time with no zone is ambiguous, and the
      // stated zone is for patterns, not for guessing what an ISO producer meant.
      if (/^\d{4}-\d{2}-\d{2}$/.test(text)) return validUtc(text, 'T00:00:00Z');
      if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d{1,9})?)?(Z|[+-]\d{2}:\d{2})$/.test(text)) {
        return undefined;
      }
      const ms = Date.parse(text);
      return Number.isNaN(ms) ? undefined : ms;
    }
    case 'rfc-2822':
      return rfc2822(text);
    case 'unix-seconds':
    case 'unix-millis': {
      if (!/^-?\d{1,16}(\.\d+)?$/.test(text)) return undefined;
      const n = Number(text) * (format === 'unix-seconds' ? 1000 : 1);
      return Number.isFinite(n) && Math.abs(n) <= 8.64e15 ? Math.round(n) : undefined;
    }
    default:
      return pattern(text, format, zone);
  }
}

function validUtc(date: string, time: string): number | undefined {
  const ms = Date.parse(`${date}${time}`);
  // Date.parse rolls 2026-02-30 over to March: refuse what does not read back the same.
  if (Number.isNaN(ms) || new Date(ms).toISOString().slice(0, 10) !== date) return undefined;
  return ms;
}

function offsetMinutes(zone: string): number {
  if (zone === 'Z') return 0;
  const sign = zone.startsWith('-') ? -1 : 1;
  const [h, m] = zone.slice(1).split(':').map(Number);
  return sign * (h! * 60 + m!);
}

/** `Tue, 03 Dec 2026 09:30:00 +0100` (day name optional, seconds optional, GMT/UT/Z or ±HHMM). */
function rfc2822(text: string): number | undefined {
  const m =
    /^(?:[A-Za-z]{3},\s*)?(\d{1,2})\s+([A-Za-z]{3})\s+(\d{4})\s+(\d{2}):(\d{2})(?::(\d{2}))?\s+(GMT|UT|UTC|Z|[+-]\d{4})$/.exec(
      text,
    );
  if (!m) return undefined;
  const month = MONTHS.indexOf(m[2]!.toLowerCase());
  if (month < 0) return undefined;
  const date = `${m[3]}-${String(month + 1).padStart(2, '0')}-${m[1]!.padStart(2, '0')}`;
  const base = validUtc(date, `T${m[4]}:${m[5]}:${m[6] ?? '00'}Z`);
  if (base === undefined) return undefined;
  const z = m[7]!;
  const offset = /^[+-]/.test(z) ? offsetMinutes(`${z.slice(0, 3)}:${z.slice(3)}`) : 0;
  return base - offset * 60_000;
}

function pattern(text: string, format: string, zone: string): number | undefined {
  const order: string[] = [];
  let source = '^';
  let last = 0;
  for (const match of format.matchAll(PATTERN_TOKENS)) {
    source += escape(format.slice(last, match.index));
    source += match[0] === 'yyyy' ? '(\\d{4})' : '(\\d{2})';
    order.push(match[0]);
    last = match.index + match[0].length;
  }
  source += `${escape(format.slice(last))}$`;
  const m = new RegExp(source).exec(text);
  if (!m) return undefined;
  const part = (token: string, fallback: string) => {
    const i = order.indexOf(token);
    return i < 0 ? fallback : m[i + 1]!;
  };
  const date = `${part('yyyy', '')}-${part('MM', '')}-${part('dd', '')}`;
  const [hh, mi, ss] = [part('HH', '00'), part('mm', '00'), part('ss', '00')];
  if (Number(hh) > 23 || Number(mi) > 59 || Number(ss) > 59) return undefined;
  const base = validUtc(date, `T${hh}:${mi}:${ss}Z`);
  return base === undefined ? undefined : base - offsetMinutes(zone) * 60_000;
}

const escape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

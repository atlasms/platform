// What changed between two revisions of an entity (EP-41.2; logging-analytics.md §6.4): the audit
// deltas between them folded into one, field by field, with long text and structure compared line by
// line. Nothing is asked of the service that owns the entity: the deltas are the whole answer.

import type { HistoryEntry } from './store.ts';

export type DiffLine =
  | { op: 'same' | 'add' | 'remove'; text: string }
  /** Unchanged lines left out, and how many. */
  | { op: 'skip'; count: number };

export interface FieldDiff {
  /** A field, or a key of a structured one: `web.title`. */
  field: string;
  change: 'added' | 'removed' | 'changed';
  /** The values, when they are short. */
  before?: unknown;
  after?: unknown;
  /** Instead of the values, when either is a list or text of more than one line. */
  lines?: DiffLine[];
}

type Entry = Pick<HistoryEntry, 'revision' | 'delta'>;

/**
 * The fields that differ between revision `from` and revision `to`. A field changed and changed back
 * is not among them: this compares two states, and the timeline is where the steps are.
 */
export function diffRevisions(entries: readonly Entry[], from: number, to: number): FieldDiff[] {
  const sides = new Map<string, { before?: unknown; after?: unknown }>();
  const between = entries
    .filter((e) => e.revision > from && e.revision <= to)
    .sort((a, b) => a.revision - b.revision);
  for (const { delta } of between) {
    for (const [field, change] of Object.entries(delta)) {
      const known = sides.get(field);
      const first = known ?? change;
      sides.set(field, {
        ...('before' in first ? { before: first.before } : {}),
        ...('after' in change ? { after: change.after } : {}),
      });
    }
  }
  return [...sides]
    .flatMap(([field, side]) => compare(field, side))
    .sort((a, b) => (a.field < b.field ? -1 : 1));
}

/** True when every revision between the two is in the log, so the diff has missed none. */
export function hasEvery(entries: readonly Entry[], from: number, to: number): boolean {
  const between = entries.filter((e) => e.revision > from && e.revision <= to);
  return new Set(between.map((e) => e.revision)).size === to - from;
}

function compare(field: string, side: { before?: unknown; after?: unknown }): FieldDiff[] {
  const { before, after } = side;
  if (before === undefined && after === undefined) return [];
  if (isObject(before) && isObject(after)) {
    // Key by key, all the way down, so one changed key is one row.
    return [...new Set([...Object.keys(before), ...Object.keys(after)])].flatMap((key) =>
      compare(`${field}.${key}`, { before: own(before, key), after: own(after, key) }),
    );
  }
  if (stable(before) === stable(after)) return [];
  const change = before === undefined ? 'added' : after === undefined ? 'removed' : 'changed';
  if (!isLong(before) && !isLong(after)) {
    return [
      {
        field,
        change,
        ...(before !== undefined ? { before } : {}),
        ...(after !== undefined ? { after } : {}),
      },
    ];
  }
  return [{ field, change, lines: hunks(diffLines(linesOf(before), linesOf(after))) }];
}

const isObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);
/** A key of the value's own: `constructor` is one a person may have typed, and one all objects have. */
const own = (o: Record<string, unknown>, key: string): unknown =>
  Object.hasOwn(o, key) ? o[key] : undefined;
const isLong = (v: unknown): boolean =>
  typeof v === 'string' ? /[\r\n]/.test(v) : typeof v === 'object' && v !== null;

/** JSON with its keys in order: a database may hand the same object back in another order. */
function stable(value: unknown, indent?: number): string | undefined {
  return JSON.stringify(
    value,
    (_key, v: unknown) =>
      isObject(v) ? Object.fromEntries(Object.entries(v).sort(([a], [b]) => (a < b ? -1 : 1))) : v,
    indent,
  );
}

function linesOf(value: unknown): string[] {
  if (value === undefined) return [];
  // A line's ending is part of it: text whose endings alone changed did change.
  return (typeof value === 'string' ? value : stable(value, 2)!).split('\n');
}

// --- lines ------------------------------------------------------------------------------------------

type Line = Exclude<DiffLine, { op: 'skip' }>;

/** Beyond this many lines added and removed, the two are not usefully the same text. */
const MAX_EDITS = 1000;

/**
 * The fewest lines removed and added that turn `a` into `b` (Myers, 1986), removals first where the
 * two are equal. Work grows with the difference, not with the text, and it stops at MAX_EDITS: then
 * everything between the common start and end is one removal and one addition — correct, if blunt.
 */
export function diffLines(a: readonly string[], b: readonly string[]): Line[] {
  let start = 0;
  while (start < a.length && start < b.length && a[start] === b[start]) start++;
  let tail = 0;
  while (
    tail < a.length - start &&
    tail < b.length - start &&
    a[a.length - 1 - tail] === b[b.length - 1 - tail]
  ) {
    tail++;
  }
  const line =
    (op: Line['op']) =>
    (text: string): Line => ({ op, text });
  const before = a.slice(start, a.length - tail);
  const after = b.slice(start, b.length - tail);
  return [
    ...a.slice(0, start).map(line('same')),
    ...(shortest(before, after) ?? [...before.map(line('remove')), ...after.map(line('add'))]),
    ...a.slice(a.length - tail).map(line('same')),
  ];
}

function shortest(a: readonly string[], b: readonly string[]): Line[] | undefined {
  const most = Math.min(a.length + b.length, MAX_EDITS);
  // Per diagonal k = x - y, the furthest x reached so far; k runs from -most - 1 to most + 1.
  const zero = most + 1;
  const reach = new Int32Array(2 * zero + 1);
  // What `reach` held before each number of edits: diagonals -d - 1 to d + 1, enough to walk back.
  const trace: Int32Array[] = [];
  const isAdd = (r: Int32Array, mid: number, k: number, d: number): boolean =>
    k === -d || (k !== d && r[mid + k - 1]! < r[mid + k + 1]!);

  for (let d = 0; d <= most; d++) {
    trace.push(reach.slice(zero - d - 1, zero + d + 2));
    for (let k = -d; k <= d; k += 2) {
      let x = isAdd(reach, zero, k, d) ? reach[zero + k + 1]! : reach[zero + k - 1]! + 1;
      while (x < a.length && x - k < b.length && a[x] === b[x - k]) x++;
      reach[zero + k] = x;
      if (x < a.length || x - k < b.length) continue;

      const out: Line[] = [];
      let y = b.length;
      for (let edits = d; edits > 0; edits--) {
        const before = trace[edits]!;
        const mid = edits + 1;
        const from = x - y + (isAdd(before, mid, x - y, edits) ? 1 : -1);
        const fromX = before[mid + from]!;
        const fromY = fromX - from;
        for (; x > fromX && y > fromY; x--, y--) out.push({ op: 'same', text: a[x - 1]! });
        if (x === fromX) out.push({ op: 'add', text: b[--y]! });
        else out.push({ op: 'remove', text: a[--x]! });
      }
      for (; x > 0; x--) out.push({ op: 'same', text: a[x - 1]! });
      return out.reverse();
    }
  }
  return undefined;
}

/** Unchanged lines kept on each side of a change. */
const CONTEXT = 3;

/** The changes with a little around them; a longer unchanged run becomes its count. */
export function hunks(lines: readonly Line[]): DiffLine[] {
  const near = new Array<boolean>(lines.length).fill(false);
  lines.forEach((l, i) => {
    if (l.op === 'same') return;
    for (let j = Math.max(0, i - CONTEXT); j <= Math.min(lines.length - 1, i + CONTEXT); j++) {
      near[j] = true;
    }
  });
  const out: DiffLine[] = [];
  for (let i = 0; i < lines.length;) {
    let end = i;
    while (end < lines.length && !near[end]) end++;
    // One line's place is not worth a "1 line not shown".
    if (end - i > 1) out.push({ op: 'skip', count: end - i });
    else out.push(...lines.slice(i, end));
    if (end < lines.length) out.push(lines[end]!);
    i = end + 1;
  }
  return out;
}

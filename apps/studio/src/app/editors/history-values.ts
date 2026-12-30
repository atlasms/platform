import type { HistoryEntry } from '../core/generated/logging.types.ts';

/** One field's change in a revision, as shown: the values already rendered as text. */
export interface FieldChange {
  field: string;
  before?: string;
  after?: string;
}

/** A delta's fields in name order, each value rendered once — strings bare, the rest as JSON. */
export function changesOf(delta: HistoryEntry['delta']): FieldChange[] {
  return Object.entries(delta ?? {})
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([field, change]) => {
      const c = (change ?? {}) as { before?: unknown; after?: unknown };
      return {
        field,
        ...('before' in c ? { before: shown(c.before) } : {}),
        ...('after' in c ? { after: shown(c.after) } : {}),
      };
    });
}

/** A value as text: a string bare, the rest as JSON. */
export function shown(value: unknown): string {
  if (typeof value === 'string') return value;
  return JSON.stringify(value) ?? '';
}

/** What an entity calls itself, by the last revision that named it: its title, or its name. */
export function nameIn(revisions: readonly HistoryEntry[]): string | undefined {
  for (const r of [...revisions].sort((a, b) => b.revision - a.revision)) {
    for (const field of ['title', 'name']) {
      const after = r.delta?.[field]?.after;
      if (typeof after === 'string' && after !== '') return after;
    }
  }
  return undefined;
}

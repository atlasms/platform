// A feed's item as an asset (EP-32.5; integration-feeds.md §13.4) — the pure half of MAM's consumer
// of `feed.item.received`: sorting the mapped fields into what `POST /assets` takes, the tags and the
// extended document, and resolving a `lookup` label to a term. The service applies the same checks
// a person's create meets (category, terms, the field schema) and commits.

import { resolveTerm, TERM_FIELDS, TERM_LIST_FIELDS, type VocabularyTerm } from './vocabulary.ts';

/** A label Integration could not resolve itself: MAM's vocabularies answer it. */
export interface PendingLookup {
  lookup: string;
  label: string;
}

export const isPendingLookup = (v: unknown): v is PendingLookup =>
  typeof v === 'object' &&
  v !== null &&
  typeof (v as PendingLookup).lookup === 'string' &&
  typeof (v as PendingLookup).label === 'string';

const STRING_FIELDS = [
  'title',
  'description',
  'mediaType',
  'fileType',
  'categoryId',
  'productionDate',
  'textLanguage',
  'expiresAt',
] as const;
const INTEGER_FIELDS = ['episodeNo', 'allowedBroadcastCount'] as const;
const NUMBER_FIELDS = ['durationSec'] as const;

export interface SortedItem {
  /** What `POST /assets` takes — every value checked for its type; lookups still pending. */
  core: Record<string, unknown>;
  /** `[field, vocabulary, label]` for each pending lookup, list entries included. */
  lookups: { field: string; vocabulary: string; label: string; list: boolean }[];
  tags: unknown[];
  extended: Record<string, unknown>;
  problems: string[];
}

/** Sort `feed.item.received`'s fields: a target MAM does not know is a problem, never ignored. */
export function sortItemFields(fields: Readonly<Record<string, unknown>>): SortedItem {
  const out: SortedItem = { core: {}, lookups: [], tags: [], extended: {}, problems: [] };
  for (const [field, value] of Object.entries(fields)) {
    if (field.startsWith('extended.')) {
      out.extended[field.slice('extended.'.length)] = value;
    } else if (field === 'tags') {
      if (Array.isArray(value)) out.tags = value;
      else out.problems.push('tags: must be a list');
    } else if ((STRING_FIELDS as readonly string[]).includes(field)) {
      if (typeof value === 'string') out.core[field] = value;
      else out.problems.push(`${field}: must be text`);
    } else if ((INTEGER_FIELDS as readonly string[]).includes(field)) {
      if (typeof value === 'number' && Number.isInteger(value)) out.core[field] = value;
      else out.problems.push(`${field}: must be a whole number`);
    } else if ((NUMBER_FIELDS as readonly string[]).includes(field)) {
      if (typeof value === 'number' && Number.isFinite(value)) out.core[field] = value;
      else out.problems.push(`${field}: must be a number`);
    } else if (Object.hasOwn(TERM_FIELDS, field)) {
      const vocabulary = TERM_FIELDS[field as keyof typeof TERM_FIELDS];
      if (isPendingLookup(value)) {
        out.lookups.push({ field, vocabulary, label: value.label, list: false });
      } else if (typeof value === 'string') {
        out.core[field] = value;
      } else {
        out.problems.push(`${field}: must be a term id or a label to look up`);
      }
    } else if (Object.hasOwn(TERM_LIST_FIELDS, field)) {
      const vocabulary = TERM_LIST_FIELDS[field as keyof typeof TERM_LIST_FIELDS];
      if (!Array.isArray(value)) {
        out.problems.push(`${field}: must be a list`);
        continue;
      }
      const ids: string[] = [];
      for (const entry of value) {
        if (isPendingLookup(entry)) {
          out.lookups.push({ field, vocabulary, label: entry.label, list: true });
        } else if (typeof entry === 'string') {
          ids.push(entry);
        } else {
          out.problems.push(`${field}: each entry must be a term id or a label to look up`);
        }
      }
      out.core[field] = ids;
    } else {
      out.problems.push(`${field}: is not a field an asset is created with`);
    }
  }
  return out;
}

const fold = (s: string) => s.trim().toLocaleLowerCase();

/**
 * The live term a label names in one vocabulary: its key, a label in any language, or one of its
 * `external` codes — case and surrounding space ignored. A merged term is followed to the term it
 * was merged into; a deprecated one is not offered. No match and two matches are both answered
 * with why, never a guess.
 */
export function termForLabel(
  terms: readonly VocabularyTerm[],
  label: string,
): { term: VocabularyTerm } | { problem: string } {
  const wanted = fold(label);
  if (wanted === '') return { problem: 'an empty label names no term' };
  const byId = new Map(terms.map((t) => [t.id, t]));
  const matches = new Map<string, VocabularyTerm>();
  for (const term of terms) {
    const names = [term.key, ...Object.values(term.labels), ...Object.values(term.external ?? {})];
    if (!names.some((n) => fold(n) === wanted)) continue;
    const survivor = term.replacedById !== undefined ? resolveTerm(term, byId) : term;
    if (survivor.deprecatedAt !== undefined) continue;
    matches.set(survivor.id, survivor);
  }
  if (matches.size === 0) return { problem: `"${label}" names no live term` };
  if (matches.size > 1) {
    return {
      problem: `"${label}" names ${matches.size} terms (${[...matches.values()].map((t) => t.key).join(', ')}) — make it one`,
    };
  }
  return { term: [...matches.values()][0]! };
}

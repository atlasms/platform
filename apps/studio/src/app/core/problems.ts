import type { Rule } from './refusals.model.ts';

/**
 * A service's 422, placed on a form (EP-16.6, EP-15.2).
 *
 * The services here refuse a write with every reason at once, joined by `; `, and a reason about
 * one field starts with that field's name or path (`name is required`, `video.width must be…`,
 * `settleSeconds must be…`). A reason about a COMBINATION (`mp4 carries h264 video`) belongs to
 * no single control and goes above the form. Placement is a convenience; the service is the
 * authority, and the form does not re-check its rules.
 *
 * A reason is placed by the service's own words and shown in the reader's language: `rulesOf`
 * (refusals.ts) gives both.
 */
export interface Problems {
  readonly fields: Readonly<Record<string, readonly string[]>>;
  readonly general: readonly string[];
}

export const NO_PROBLEMS: Problems = { fields: {}, general: [] };

/** Each reason under the field it starts with, when `isField` says it is one. */
export function placeProblems(
  rules: readonly Rule[],
  isField: (path: string) => boolean,
): Problems {
  const fields: Record<string, string[]> = {};
  const general: string[] = [];
  for (const { words, text } of rules) {
    const path = /^([a-zA-Z]+(?:\.[a-zA-Z]+)?)\b/.exec(words)?.[1];
    const place = path !== undefined && isField(path) ? (fields[path] ??= []) : general;
    // Two terms of one list refused for the same thing read alike: once says it.
    if (!place.includes(text)) place.push(text);
  }
  return { fields, general };
}

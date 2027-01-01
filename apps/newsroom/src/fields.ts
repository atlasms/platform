// Reading a request body, field by field: each reader takes the value and its name, and refuses with
// a message that names the field. `undefined` in is `undefined` out; whether a field is required is
// the caller's to say (`required`).

import { isUlid } from '@atlas/contracts';
import { ValidationError } from '@atlas/service-kit';

export type Body = Record<string, unknown>;

/** An object (the body, unless `name` says otherwise) holding only the fields this request takes. */
export function bodyOf(value: unknown, allowed: readonly string[], name = 'body'): Body {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new ValidationError(`${name} must be an object`);
  }
  const unknown = Object.keys(value).filter((k) => !allowed.includes(k));
  // Refused, not ignored: a client that sends `state` believes it changed it.
  if (unknown.length > 0) throw new ValidationError(`unknown field: ${unknown.join(', ')}`);
  return value as Body;
}

export function required<T>(value: T | undefined, name: string): T {
  if (value === undefined) throw new ValidationError(`${name} is required`);
  return value;
}

export function text(value: unknown, name: string, max: number): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'string') throw new ValidationError(`${name} must be text`);
  const trimmed = value.trim();
  if (trimmed === '') throw new ValidationError(`${name} must not be empty`);
  return checked(trimmed, name, max);
}

/**
 * What no text holds: a control character other than a tab or a line's end, or half of a character.
 * Postgres keeps neither in a document, and would answer with a 500.
 */
// eslint-disable-next-line no-control-regex -- refusing them is the point
const UNWRITABLE = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F]|\p{Surrogate}/u;

function checked(value: string, name: string, max: number): string {
  if (value.length > max) throw new ValidationError(`${name} is longer than ${max} characters`);
  if (UNWRITABLE.test(value)) throw new ValidationError(`${name} has a character no text holds`);
  return value;
}

/** Text as it was written: it may be empty, and its spaces and lines are its own. */
export function prose(value: unknown, name: string, max: number): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'string') throw new ValidationError(`${name} must be text`);
  return checked(value.replace(/\r\n?/g, '\n'), name, max);
}

export function integer(
  value: unknown,
  name: string,
  { min, max }: { min: number; max: number },
): number | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'number' || !Number.isInteger(value) || value < min || value > max) {
    throw new ValidationError(`${name} must be a whole number from ${min} to ${max}`);
  }
  return value;
}

export function bool(value: unknown, name: string): boolean | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'boolean') throw new ValidationError(`${name} must be true or false`);
  return value;
}

export function id(value: unknown, name: string): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'string' || !isUlid(value))
    throw new ValidationError(`${name} is not an id`);
  return value;
}

/** An instant, stored as UTC to the millisecond so that text order is time order. */
export function instant(value: unknown, name: string): string | undefined {
  if (value === undefined) return undefined;
  const at =
    typeof value === 'string' && /^\d{4}-\d{2}-\d{2}T/.test(value) ? Date.parse(value) : NaN;
  // An offset or a Z: a local time would be read in whatever zone the server runs in.
  if (Number.isNaN(at) || !/(?:Z|[+-]\d{2}:?\d{2})$/i.test(value as string)) {
    throw new ValidationError(`${name} must be a date and time with its offset`);
  }
  return new Date(at).toISOString();
}

export function day(value: unknown, name: string): string | undefined {
  if (value === undefined) return undefined;
  const ok =
    typeof value === 'string' &&
    /^\d{4}-\d{2}-\d{2}$/.test(value) &&
    // `2027-02-30` parses, as the 2nd of March.
    new Date(`${value}T00:00:00Z`).toISOString().startsWith(value);
  if (!ok) throw new ValidationError(`${name} must be a date, YYYY-MM-DD`);
  return value;
}

/** `null` clears the field; anything else goes to its reader. */
export function clearable<T>(
  value: unknown,
  read: (v: unknown) => T | undefined,
): T | null | undefined {
  return value === null ? null : read(value);
}

/** The version a compare-and-set write was read at. */
export const versionOf = (value: unknown): number =>
  required(
    integer(value, 'version', { min: 1, max: Number.MAX_SAFE_INTEGER }),
    'version (the one you read, for the compare-and-set)',
  );

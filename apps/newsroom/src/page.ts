// A page of a list. The next one starts after the last row, by what the list is sorted by and then
// its id: most lists here are by a time, which an id says nothing about.

import { ValidationError } from '@atlas/service-kit';

export interface Page<T> {
  items: T[];
  nextCursor?: string;
}

/** The last row of the page before. */
export interface After {
  at: string;
  id: string;
}

export const pageSize = (limit: number | undefined): number =>
  Math.min(Math.max(limit ?? 50, 1), 200);

export const cursorOf = ({ at, id }: After): string => `${at}_${id}`;

export function parseCursor(cursor: string): After {
  const [at, id] = cursor.split('_');
  if (at === undefined || id === undefined || Number.isNaN(Date.parse(at))) {
    throw new ValidationError('after is not the nextCursor of a page');
  }
  return { at, id };
}

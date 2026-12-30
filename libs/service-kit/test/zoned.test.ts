// The zone arithmetic RIM's recorder and Logging's reports share. RIM's planner tests pin the DST
// nights end to end (apps/rim/test/recorder.test.ts); these pin the helpers themselves.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { addDays, isTimeZone, localDateOf, localToUtc, offsetAt } from '../src/index.ts';

const at = (iso: string): number => Date.parse(iso);

test('a zone is an IANA name, and nothing else is', () => {
  for (const good of ['UTC', 'Europe/London', 'Asia/Kolkata']) assert.ok(isTimeZone(good), good);
  for (const bad of ['', 'Mars/Olympus', 5, null, undefined]) assert.equal(isTimeZone(bad), false);
});

test('an offset follows the clocks, half hours included', () => {
  assert.equal(offsetAt('Europe/London', at('2026-01-01T00:00:00Z')), 0);
  assert.equal(offsetAt('Europe/London', at('2026-07-01T00:00:00Z')), 3_600_000);
  assert.equal(offsetAt('Asia/Kolkata', at('2026-01-01T00:00:00Z')), 5.5 * 3_600_000);
});

test('a skipped local time is moved past the gap, and a repeated one is the earlier', () => {
  const local = (d: number, m: number, minute: number): string =>
    new Date(localToUtc('Europe/London', { y: 2026, m, d }, minute)).toISOString();
  assert.equal(local(29, 3, 90), '2026-03-29T01:30:00.000Z');
  assert.equal(local(25, 10, 90), '2026-10-25T00:30:00.000Z');
});

test('the local date is the zone’s, and days are added across a year', () => {
  assert.deepEqual(localDateOf('Asia/Tokyo', at('2026-12-31T16:00:00Z')), { y: 2027, m: 1, d: 1 });
  assert.deepEqual(addDays({ y: 2026, m: 12, d: 31 }, 1), { y: 2027, m: 1, d: 1 });
});

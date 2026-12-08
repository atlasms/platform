// EP-39.3 — a recorded file's timecode: the time of day of a frame, in the recorder's zone, at the
// file's frame rate, non-drop-frame at the nominal rate.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { timecodeAt } from '../src/timecode.ts';

test('the time of day in the recorder’s zone, frames at the file’s rate', () => {
  assert.equal(timecodeAt('2026-12-08T12:00:00.000Z', 'UTC', 25), '12:00:00:00');
  assert.equal(timecodeAt('2026-12-08T12:00:00.520Z', 'UTC', 25), '12:00:00:13');
  assert.equal(timecodeAt('2026-12-08T12:00:00.999Z', 'UTC', 25), '12:00:00:24');
  // Tehran is UTC+03:30 (no DST); London in summer is BST.
  assert.equal(timecodeAt('2026-12-08T12:00:00.000Z', 'Asia/Tehran', 25), '15:30:00:00');
  assert.equal(timecodeAt('2026-07-01T23:30:10.000Z', 'Europe/London', 25), '00:30:10:00');
  // 29.97 counts at its nominal 30; 50p up to 49.
  assert.equal(timecodeAt('2026-12-08T12:00:00.990Z', 'UTC', 29.97), '12:00:00:29');
  assert.equal(timecodeAt('2026-12-08T12:00:00.990Z', 'UTC', 50), '12:00:00:49');
});

test('nothing it cannot read is guessed', () => {
  assert.equal(timecodeAt('not a time', 'UTC', 25), undefined);
  assert.equal(timecodeAt('2026-12-08T12:00:00.000Z', 'Mars/Olympus', 25), undefined);
  assert.equal(timecodeAt('2026-12-08T12:00:00.000Z', 'UTC', 0), undefined);
});

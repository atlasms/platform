// FFmpeg's `-progress pipe:1` stream, parsed (#718): on the exact lines FFmpeg prints, so the cases
// that real runs produce only sometimes — a negative first block, a line split across two pipe
// chunks — are tested every time rather than when the timing happens to line up.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { progressReader } from '../src/index.ts';

/** One progress block as FFmpeg 8 prints it (abridged to the keys the reader looks at). */
const block = (outTimeUs: string, speed: string, end = false): string =>
  [
    'frame=12',
    `out_time_us=${outTimeUs}`,
    `out_time_ms=${outTimeUs}`,
    `speed=${speed}`,
    `progress=${end ? 'end' : 'continue'}`,
    '',
  ].join('\n');

function collect(durationSec: number | undefined) {
  const reports: Array<[number, number | undefined]> = [];
  const reader = progressReader(durationSec, (p, s) => reports.push([p, s]));
  return { reader, reports };
}

test('a negative output time — a B-frame encoder starting before zero — is 0%, never below', () => {
  // Seen from x264 (the proxy preset) on FFmpeg 8.1: the first block, before a frame is muxed.
  const { reader, reports } = collect(3);
  reader.push(block('-40000', 'N/A'));
  reader.push(block('1500000', '2.5x'));
  reader.push(block('3000000', '2.4x', true));
  assert.deepEqual(reports, [
    [0, undefined],
    [50, 2.5],
    [100, 2.4],
  ]);
  assert.ok(reports.every(([p]) => p >= 0 && p <= 100));
});

test('a line split across two pipe chunks is read whole', () => {
  const text = block('1000000', '1x') + block('2000000', '1x');
  // Every split point, including mid-key, mid-value and on the newline itself.
  for (let cut = 1; cut < text.length; cut++) {
    const { reader, reports } = collect(4);
    reader.push(text.slice(0, cut));
    reader.push(text.slice(cut));
    assert.deepEqual(
      reports.map(([p]) => p),
      [25, 50],
      `split at ${cut}: ${JSON.stringify(text.slice(cut - 5, cut + 5))}`,
    );
  }
});

test('out_time_ms is microseconds, N/A is skipped, a report carries its own block’s speed, and 100 is the cap', () => {
  const { reader, reports } = collect(2);
  reader.push(block('N/A', 'N/A'));
  assert.deepEqual(reports, [], 'nothing to report before FFmpeg knows a time');
  reader.push(block('1000000', '3.1x'));
  reader.push(block('2100000', '3.0x', true));
  assert.deepEqual(reports, [
    [50, 3.1],
    [100, 3],
  ]);
  assert.equal(reader.outputDurationSec(), 2.1);
});

test('without the input’s duration there is no percentage, but the output’s duration is still read', () => {
  for (const duration of [undefined, 0]) {
    const { reader, reports } = collect(duration);
    reader.push(block('-40000', 'N/A') + block('2500000', '1x', true));
    assert.deepEqual(reports, []);
    assert.equal(reader.outputDurationSec(), 2.5);
  }
});

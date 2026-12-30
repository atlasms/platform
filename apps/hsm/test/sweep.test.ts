// Integrity sweeps (EP-36.5): when one last started, and how fast it may read. What it does with what
// it finds, on both stores, is the conformance suite's (store-conformance.ts).

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { compile } from '@atlas/policy';
import { driverFactory, HsmService, lastFiring, Pace, sqliteHsmStore } from '../src/index.ts';

const NOW = new Date('2026-06-17T10:30:20.000Z'); // a Wednesday
const last = (expression: string, now = NOW): string | undefined =>
  lastFiring(expression, now)?.toISOString();

test('the last firing: this minute, today, yesterday, or as far back as it takes', () => {
  assert.equal(last('* * * * *'), '2026-06-17T10:30:00.000Z');
  assert.equal(last('0 3 * * *'), '2026-06-17T03:00:00.000Z');
  assert.equal(last('0 23 * * *'), '2026-06-16T23:00:00.000Z');
  assert.equal(last('*/20 8-9 * * *'), '2026-06-17T09:40:00.000Z');
  assert.equal(last('5/25 * * * *'), '2026-06-17T10:30:00.000Z');
  assert.equal(last('0 3 1,15 * *'), '2026-06-15T03:00:00.000Z');
  assert.equal(last('0 3 * * 0'), '2026-06-14T03:00:00.000Z');
  assert.equal(last('0 3 * * 7'), last('0 3 * * 0'), 'both are Sunday');
  assert.equal(last('0 0 1 1 *'), '2026-01-01T00:00:00.000Z');
  assert.equal(last('0 0 29 2 *'), '2024-02-29T00:00:00.000Z');
  assert.equal(last('0 0 29 2 *', new Date('2103-01-01T00:00:00Z')), '2096-02-29T00:00:00.000Z');
});

test('both day fields given: either day fires, as cron has it', () => {
  assert.equal(last('0 3 13 * 1'), '2026-06-15T03:00:00.000Z', 'the Monday after the 13th');
  assert.equal(last('0 3 16 * 1'), '2026-06-16T03:00:00.000Z', 'the 16th after the Monday');
  assert.equal(last('0 3 * * 1'), '2026-06-15T03:00:00.000Z');
});

test('what is no schedule is refused, and a day that never comes has no firing', () => {
  for (const bad of [
    '',
    '0 3 * *',
    '0 0 3 * * *',
    '60 3 * * *',
    '0 24 * * *',
    '0 3 0 * *',
    '0 3 * 13 *',
    '0 3 * * 8',
    '0 5-3 * * *',
    '*/0 3 * * *',
    '0 3 * * MON',
    '@daily',
  ]) {
    assert.throws(() => lastFiring(bad, NOW), { name: 'ValidationError' }, bad);
  }
  assert.equal(last('0 3 31 2 *'), undefined);
});

test('the settings: a schedule that means no time is refused at the write; 0 days turns sweeps off', async () => {
  const store = sqliteHsmStore();
  const service = new HsmService({ store, drivers: driverFactory({ credentialsDir: 'none' }) });
  const operator = {
    userId: 'op',
    channelId: 'ch12',
    policy: compile({
      subjectId: 'op',
      permVersion: 1,
      rules: [{ id: 'c', permissions: ['config:admin'] }],
      roles: [],
      groups: [],
    }),
  };
  const set = (key: string, value: string | number) =>
    service.putSetting(operator, key, { level: 'deployment', value }, undefined);
  assert.equal((await service.sweepNext('w1')).outcome, 'idle');
  await assert.rejects(set('sweep.cron', '61 3 * * *'), /"61" is not a minute/);
  await assert.rejects(set('sweep.cron', '0 0 3 * * *'), /five fields/);
  await assert.rejects(set('sweep.cron', '0 3 31 2 *'), /names no day that exists/);
  await set('sweep.cron', '30 1 * * 6');
  await set('sweep.everyDays', 0);
  assert.equal((await service.sweepNext('w1')).outcome, 'off');
  await store.close();
});

test('the pace: a second’s worth at a time, and a stall is not caught up', async () => {
  const pace = new Pace();
  const MB = 1_000_000;
  assert.equal(pace.owed(10 * MB, 10 * MB), 0, 'the first second is free');
  const wait = pace.owed(10 * MB, 10 * MB);
  assert.ok(wait > 900 && wait <= 1000, `then a second for a second's worth: ${wait}`);
  assert.equal(pace.bytes, 20 * MB);

  const stalled = new Pace();
  stalled.owed(MB, MB);
  await new Promise((resolve) => setTimeout(resolve, 1500));
  stalled.owed(MB, MB);
  assert.ok(stalled.owed(MB, MB) > 900, 'half a second idle gives no more than the one second');
});

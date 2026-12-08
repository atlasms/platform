// EP-39.4 (decided 2026-12-08) — Scheduling's live items drive recording: a recorder that follows the
// schedule records each live item's span as one more window, padded and cut like the others; a
// schedule change replans the captures not yet started; a stale or repeated change does nothing.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildEnvelope, subjectFor } from '@atlas/contracts';
import { compile } from '@atlas/policy';
import {
  fakeProbe,
  fsStaging,
  planFiles,
  recorderErrors,
  RimService,
  sqliteRimStore,
} from '../src/index.ts';

const CH = 'ch12';
const NOW = new Date('2026-12-08T10:00:00.000Z');

test('a live span is one more window: padded, cut on the grid, merged with a window it touches', () => {
  const files = planFiles(
    {
      timezone: 'UTC',
      windows: [{ days: ['tue'], from: '19:00', to: '20:00' }],
      fileMinutes: 60,
      padSeconds: 5,
    },
    Date.parse('2026-12-08T00:00:00Z'),
    Date.parse('2026-12-09T00:00:00Z'),
    undefined,
    [[Date.parse('2026-12-08T20:00:00Z'), Date.parse('2026-12-08T21:30:00Z')]],
  );
  // 19:00–20:00 (the window) and 20:00–21:30 (the live item) are one recording, cut hourly.
  assert.deepEqual(
    files.map((f) => [f.fileStart.slice(11, 16), f.fileEnd.slice(11, 16), f.slot]),
    [
      ['19:00', '20:00', 0],
      ['20:00', '21:00', 1],
      ['21:00', '21:30', 0],
    ],
  );
  assert.equal(files[2]!.captureTo, '2026-12-08T21:30:05.000Z', 'padded after the item');
});

test('a recorder that follows the schedule may have no windows of its own; one that does not, must', () => {
  const base = {
    name: 'Live',
    input: { url: 'udp://239.1.1.1:5000' },
    timezone: 'UTC',
    windows: [],
  };
  assert.deepEqual(recorderErrors({ ...base, followsSchedule: true }), []);
  assert.match(recorderErrors(base).join(';'), /1 to 50 recording windows/);
});

async function harness() {
  const dir = await mkdtemp(join(tmpdir(), 'rim-live-'));
  const store = sqliteRimStore();
  const service = new RimService({
    store,
    staging: fsStaging(dir),
    probe: fakeProbe(),
    now: () => NOW,
    defer: () => undefined,
  });
  const admin = {
    userId: 'admin',
    channelId: CH,
    policy: compile({
      subjectId: 'admin',
      permVersion: 1,
      rules: [{ id: 'r', permissions: ['ingest:admin'] }],
    }),
  };
  const scheduleEvent = (
    version: number,
    liveItems: { itemId: string; start: string; end: string }[],
  ) => {
    const e = buildEnvelope({
      type: 'schedule.updated',
      channelId: CH,
      payload: {
        scheduleId: '01K0000000000000000000SCHD',
        state: 'draft',
        itemCount: 3,
        version,
        liveItems,
      },
      actor: { kind: 'service', id: 'scheduling' },
    });
    return { id: e.messageId, subject: subjectFor(CH, 'schedule.updated'), body: e };
  };
  const planned = async (recorderId: string) =>
    (await store.captures(recorderId, '2000-01-01T00:00:00.000Z', 100))
      .filter((c) => c.state === 'planned')
      .map((c) => [c.fileStart.slice(11, 16), c.fileEnd.slice(11, 16)]);
  return {
    store,
    service,
    admin,
    scheduleEvent,
    planned,
    close: () => rm(dir, { recursive: true, force: true }),
  };
}

test('a schedule’s live items are recorded by the recorders that follow it — moved, the files move; stale, nothing', async () => {
  const h = await harness();
  try {
    const follower = await h.service.createRecorder(h.admin, {
      name: 'Live desk',
      input: { url: 'udp://239.1.1.1:5000' },
      timezone: 'UTC',
      windows: [],
      followsSchedule: true,
    });
    const fixed = await h.service.createRecorder(h.admin, {
      name: 'Fixed',
      input: { url: 'udp://239.1.1.2:5000' },
      timezone: 'UTC',
      windows: [{ days: ['tue'], from: '12:00', to: '13:00' }],
    });
    assert.deepEqual(await h.planned(follower.id), [], 'nothing live yet');

    const first = h.scheduleEvent(1, [
      { itemId: 'i1', start: '2026-12-08T18:00:00.000Z', end: '2026-12-08T19:30:00.000Z' },
    ]);
    assert.equal(await h.service.applyScheduleEvent(first), 'applied');
    assert.deepEqual(await h.planned(follower.id), [
      ['18:00', '19:00'],
      ['19:00', '19:30'],
    ]);
    // The recorder that does not follow the schedule records its own window only.
    assert.deepEqual(await h.planned(fixed.id), [['12:00', '13:00']]);

    // Redelivered, or older: nothing changes.
    assert.equal(await h.service.applyScheduleEvent(first), 'stale');

    // Moved: the planned files move with it, before they start.
    const moved = h.scheduleEvent(2, [
      { itemId: 'i1', start: '2026-12-08T20:00:00.000Z', end: '2026-12-08T20:45:00.000Z' },
    ]);
    assert.equal(await h.service.applyScheduleEvent(moved), 'applied');
    assert.deepEqual(await h.planned(follower.id), [['20:00', '20:45']]);

    // Removed: nothing left to record.
    assert.equal(await h.service.applyScheduleEvent(h.scheduleEvent(3, [])), 'applied');
    assert.deepEqual(await h.planned(follower.id), []);
  } finally {
    await h.close();
  }
});

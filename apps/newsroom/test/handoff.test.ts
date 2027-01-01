// A bulletin from the newsroom to the program table and back (newsroom.md §6.1), with the real
// Newsroom and the real Scheduling on one broker. What each does with its half is in its own store
// suite; that the two halves agree is here.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildEnvelope, subjectFor, ulid } from '@atlas/contracts';
import { SqliteOutboxStore } from '@atlas/data';
import { InMemoryBroker, OutboxRelay } from '@atlas/messaging';
import { compile } from '@atlas/policy';
import {
  SchedulingService,
  sqliteScheduleStore,
  startApprovalConsumer,
  startRundownConsumer,
} from '@atlas/scheduling';
import {
  ANSWER_PATTERNS,
  MEDIA_EVENTS_PATTERN,
  NewsroomService,
  SCHEDULES_PATTERN,
  sqliteNewsroomStore,
  startConsumer,
} from '../src/index.ts';

const CH = 'ch12';

test('a bulletin goes to the schedule of its day, is followed there, and goes on air', async () => {
  const permissions = ['news:*', 'schedule:*'];
  const policy = compile({
    subjectId: 'user-1',
    permVersion: 1,
    rules: [{ id: 'r', permissions }],
  });
  const caller = () => ({ userId: 'user-1', channelId: CH, policy, correlationId: ulid() });
  let ahead = 0;
  const now = () => new Date(Date.now() + ahead);
  const [ours, theirs] = [sqliteNewsroomStore(), sqliteScheduleStore()];
  const newsroom = new NewsroomService({ store: ours, policyFor: () => policy, now });
  const scheduling = new SchedulingService({ store: theirs, now });

  const broker = new InMemoryBroker();
  const errors: unknown[] = [];
  const onError = (err: unknown) => void errors.push(err);
  const consume = (pattern: string, handle: Parameters<typeof startConsumer>[0]['handle']) =>
    startConsumer({ broker, pattern, handle, onError });
  for (const pattern of ANSWER_PATTERNS) consume(pattern, (m) => newsroom.handoffs.answered(m));
  consume(SCHEDULES_PATTERN, (m) => newsroom.handoffs.scheduleChanged(m));
  consume(MEDIA_EVENTS_PATTERN, (m) => newsroom.clips.apply(m));
  startApprovalConsumer({ broker, service: scheduling, onError });
  startRundownConsumer({ broker, service: scheduling, onError });
  const relays = [ours, theirs].map((s) => new OutboxRelay(new SqliteOutboxStore(s.db), broker));
  const settle = async () => {
    for (let i = 0; i < 10; i++) {
      let relayed = 0;
      for (const relay of relays) relayed += await relay.drain();
      if (relayed === 0) return;
    }
    assert.fail('it never settled');
  };

  const assetId = ulid();
  const approval = buildEnvelope({
    type: 'asset.approved',
    channelId: CH,
    payload: { assetId, approver: 'user-9' },
    actor: { kind: 'user', id: 'user-9' },
  });
  const subject = subjectFor(CH, 'asset.approved');
  await broker.publish({ id: approval.messageId, subject, body: approval });

  const slotStart = new Date(Date.now() + 3_600_000).toISOString();
  const date = slotStart.slice(0, 10);
  const { id } = await newsroom.createRundown(caller(), {
    title: 'News at six',
    date,
    slotStart,
    plannedSec: 600,
  });
  const story = await newsroom.createStory(caller(), { slug: 'PORT' }, id);
  await newsroom.scripts.add(caller(), story.id, { kind: 'read', text: 'One two three.' });
  const mediaRef = { assetId, inSec: 1, outSec: 5 };
  await newsroom.scripts.add(caller(), story.id, { kind: 'clip', text: '', mediaRef });
  for (const to of ['writing', 'review', 'ready'] as const) {
    const { version } = await newsroom.getStory(caller(), story.id);
    const scriptVersion = (await newsroom.scripts.get(caller(), story.id)).version;
    const approved = to === 'ready' ? { scriptVersion } : {};
    await newsroom.moveStory(caller(), story.id, { version, to, ...approved });
  }
  const handOver = async () => {
    const { version } = await newsroom.getRundown(caller(), id);
    await newsroom.handOffRundown(caller(), id, version);
    await settle();
    const { state, handoff } = await newsroom.getRundown(caller(), id);
    return { state, answer: handoff?.state, reason: handoff?.reason, placed: handoff?.placed };
  };

  assert.deepEqual(await handOver(), {
    state: 'draft',
    answer: 'refused',
    reason: 'no-schedule',
    placed: undefined,
  });
  const day = await scheduling.create(caller(), { broadcastDate: date, timezone: 'UTC' });
  const end = new Date(Date.parse(slotStart) + 600_000).toISOString();
  const placed = { scheduleId: day.id, start: slotStart, end };
  const there = { state: 'ready', answer: 'placed', reason: undefined, placed };
  assert.deepEqual(await handOver(), there);
  assert.deepEqual(await handOver(), there, 'and again');
  const reel = await scheduling.items(caller(), day.id);
  assert.deepEqual(
    reel.map((i) => [i.id === id, i.itemType, i.mediaTitle, i.mediaIn, i.mediaOut]),
    [
      [true, 'live', 'News at six', undefined, undefined],
      [false, 'media', 'PORT', '00:00:01:00', '00:00:05:00'],
    ],
  );
  const report = await scheduling.validate(caller(), day.id);
  assert.deepEqual([report.valid, report.state], [true, 'validated'], JSON.stringify(report));
  await settle();
  assert.equal((await newsroom.getRundown(caller(), id)).handoff?.state, 'placed');

  await scheduling.removeItem(caller(), day.id, id);
  await settle();
  const removed = await newsroom.getRundown(caller(), id);
  assert.deepEqual(
    [removed.state, removed.handoff?.state, removed.handoff?.placed],
    ['draft', 'removed', undefined],
  );
  assert.deepEqual(await handOver(), there, 'handed over again, it is back');

  ahead = 3_600_000 + 1000;
  assert.deepEqual(await newsroom.handoffs.advance(), { onair: 1, done: 0 });
  await settle();
  const onair = await newsroom.getRundown(caller(), id);
  assert.deepEqual([onair.state, onair.stories[0]?.status], ['onair', 'onair']);
  assert.deepEqual(errors, []);
  assert.deepEqual(broker.deadLetters, []);
});

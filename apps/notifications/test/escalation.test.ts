// EP-34.6 (decided 2026-12-06) — a human step's escalation NOTIFIES: its target, else the task's
// assignee; a person directly, a role or a group as one shared notification resolved when an inbox
// is read; a task closed meanwhile tells nobody; one not here yet goes back to the broker. And a
// task past its dueAt is overdue — computed at read, with a filter.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildEnvelope, subjectFor, ulid } from '@atlas/contracts';
import { compile, type Rule } from '@atlas/policy';
import {
  buildNotificationsApp,
  fakePrincipals,
  INTERNAL_HEADERS,
  NotificationPipeline,
  NotificationsService,
  sqliteInboxStore,
} from '../src/index.ts';

const CH = 'ch12';

function event(type: string, payload: Record<string, unknown>) {
  const e = buildEnvelope({ type, channelId: CH, payload, actor: { kind: 'service', id: 'bms' } });
  return { id: e.messageId, subject: subjectFor(CH, type), body: e };
}

async function harness(now = new Date('2026-12-06T12:00:00.000Z')) {
  const store = sqliteInboxStore();
  const principals = fakePrincipals({
    chief: [{ kind: 'role', id: 'chief-editor' }],
    ed: [{ kind: 'role', id: 'editor' }],
  });
  const rules: Record<string, Rule[]> = {
    ana: [{ id: 'r', permissions: ['asset:read'] }],
    chief: [{ id: 'r', permissions: ['asset:read'] }],
    ed: [{ id: 'r', permissions: ['asset:read'] }],
    eve: [],
  };
  const policyFor = (userId: string) =>
    rules[userId]
      ? compile({ subjectId: userId, permVersion: 1, rules: rules[userId], roles: [], groups: [] })
      : undefined;
  const pipeline = new NotificationPipeline({ store, policyFor, principals, now: () => now });
  const service = new NotificationsService({ store, principals, policyFor, now: () => now });
  const app = await buildNotificationsApp({ service, pipeline, policyFor });
  const task = async (over: Record<string, unknown> = {}) => {
    const taskId = ulid();
    await service.consumeTaskCreated(
      event('workflow.task.created', {
        taskId,
        workflowInstanceId: ulid(),
        assignee: 'ana',
        assigneeKind: 'user',
        kind: 'review',
        ...over,
      }),
    );
    return taskId;
  };
  const escalated = (taskId: string, over: Record<string, unknown> = {}) =>
    event('workflow.task.escalated', {
      taskId,
      workflowInstanceId: ulid(),
      stepId: 's_review',
      action: 'notify',
      at: now.toISOString(),
      ...over,
    });
  const inbox = (userId: string, overdue = false) =>
    service.inbox({ userId, channelId: CH }, { overdue });
  return { store, pipeline, service, app, task, escalated, inbox };
}

test('to a named person — once; with none named, to the task’s own assignee', async () => {
  const h = await harness();
  const taskId = await h.task();
  const toChief = h.escalated(taskId, { to: { kind: 'user', id: 'chief' } });
  assert.equal(await h.pipeline.consumeTaskEscalated(toChief), 'applied');
  assert.equal(await h.pipeline.consumeTaskEscalated(toChief), 'duplicate');
  const [n] = (await h.inbox('chief')).notifications;
  assert.equal(n?.type, 'task.escalated');
  assert.deepEqual(n?.subjectRef, { entityType: 'task', entityId: taskId });
  assert.match(n?.title ?? '', /overdue and was escalated/);

  assert.equal(await h.pipeline.consumeTaskEscalated(h.escalated(taskId)), 'applied');
  assert.equal((await h.inbox('ana')).notifications[0]?.type, 'task.escalated');
});

test('to a role: ONE shared notification, read by whoever holds the role — and marked read by them alone', async () => {
  const h = await harness();
  const taskId = await h.task({ assignee: 'editor', assigneeKind: 'role' });
  const msg = h.escalated(taskId, { action: 'reassign', to: { kind: 'role', id: 'chief-editor' } });
  assert.equal(await h.pipeline.consumeTaskEscalated(msg), 'applied');
  const chief = await h.inbox('chief');
  assert.equal(chief.notifications.length, 1);
  assert.equal(chief.unreadCount, 1);
  assert.equal((await h.inbox('ed')).notifications.length, 0, 'not the editors’ role');

  await h.service.markRead({ userId: 'chief', channelId: CH }, chief.notifications[0]!.id, true);
  assert.equal((await h.inbox('chief')).unreadCount, 0);
  // None named on a role's task: the role it is offered to.
  assert.equal(await h.pipeline.consumeTaskEscalated(h.escalated(taskId)), 'applied');
  assert.equal((await h.inbox('ed')).notifications[0]?.type, 'task.escalated');
});

test('a task closed meanwhile tells nobody; one not here yet goes back to the broker', async () => {
  const h = await harness();
  const taskId = await h.task();
  await h.service.consumeTaskResolved(
    event('workflow.task.resolved', {
      taskId,
      workflowInstanceId: ulid(),
      state: 'cancelled',
      reason: 'timeout',
      at: '2026-12-06T12:00:00.000Z',
    }),
  );
  assert.equal(await h.pipeline.consumeTaskEscalated(h.escalated(taskId)), 'skipped');
  assert.equal((await h.inbox('ana')).notifications.length, 0);
  await assert.rejects(h.pipeline.consumeTaskEscalated(h.escalated(ulid())), /not here yet/);
});

test('overdue: past dueAt and open, computed at read; ?overdue=true lists only those', async () => {
  const h = await harness();
  const late = await h.task({ dueAt: '2026-12-06T11:00:00.000Z' });
  const inTime = await h.task({ dueAt: '2026-12-06T13:00:00.000Z' });
  const undated = await h.task();
  const all = (await h.inbox('ana')).tasks;
  assert.deepEqual(Object.fromEntries(all.map((t) => [t.id, t.overdue ?? false])), {
    [late]: true,
    [inTime]: false,
    [undated]: false,
  });
  assert.deepEqual(
    (await h.inbox('ana', true)).tasks.map((t) => t.id),
    [late],
  );
  const get = (q: string) =>
    h.app.inject({
      method: 'GET',
      url: `/api/v1/inbox${q}`,
      headers: { [INTERNAL_HEADERS.user]: 'ana', [INTERNAL_HEADERS.channel]: CH },
    });
  const filtered = await get('?overdue=true');
  assert.equal(filtered.statusCode, 200, filtered.body);
  assert.deepEqual(
    filtered.json<{ tasks: { id: string }[] }>().tasks.map((t) => t.id),
    [late],
  );
  assert.equal((await get('?overdue=maybe')).statusCode, 422);
});

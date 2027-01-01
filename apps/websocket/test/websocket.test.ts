import { test } from 'node:test';
import assert from 'node:assert/strict';
import { InMemoryBroker } from '@atlas/messaging';
import { buildEnvelope, type EventPayloads } from '@atlas/contracts';
import { compile, type EffectivePolicy } from '@atlas/policy';
import {
  ConnectionRegistry,
  mayReceive,
  maySubscribe,
  parseSubject,
  privateSubjectOwner,
  startBridge,
  type Connection,
  type ServerFrame,
} from '../src/index.ts';

const policyFor = (subjectId: string, permissions: string[]): EffectivePolicy =>
  compile({
    subjectId,
    permVersion: 1,
    rules: [{ id: 'r', permissions }],
  });

/** A connection that records what it was sent — no sockets involved. */
function fakeConn(over: Partial<Connection> = {}): Connection & { sent: ServerFrame[] } {
  const sent: ServerFrame[] = [];
  return {
    id: over.id ?? 'c1',
    userId: over.userId ?? 'user-1',
    channelId: over.channelId ?? 'ch12',
    policy: over.policy ?? policyFor(over.userId ?? 'user-1', ['asset:read', 'schedule:read']),
    send: (f) => sent.push(f),
    sent,
  };
}

const events = (c: { sent: ServerFrame[] }) => c.sent.filter((f) => f.type === 'event');

// --- subject parsing -------------------------------------------------------
test('subjects parse into channel + domain, and private streams are recognised', () => {
  assert.deepEqual(parseSubject('atlas.ch12.asset.approved'), {
    channelId: 'ch12',
    domain: 'asset',
    rest: ['approved'],
  });
  assert.equal(parseSubject('nope'), undefined);
  assert.equal(parseSubject('atlas.ch12'), undefined);

  assert.equal(privateSubjectOwner('user.user-7.task.created'), 'user-7');
  assert.equal(privateSubjectOwner('atlas.ch12.asset.approved'), undefined);
});

// --- EP-09.2 eligibility ---------------------------------------------------
test('a domain read grant admits that domain in the connection channel', () => {
  const sub = {
    userId: 'user-1',
    channelId: 'ch12',
    policy: policyFor('user-1', ['asset:read']),
  };
  assert.equal(mayReceive(sub, 'atlas.ch12.asset.approved').allowed, true);
  assert.equal(mayReceive(sub, 'atlas.ch12.schedule.updated').allowed, false);
});

test('SECURITY: tenant isolation beats even a wildcard grant', () => {
  // `*:read` on everything — but the connection authenticated into ch12.
  const sub = { userId: 'user-1', channelId: 'ch12', policy: policyFor('user-1', ['*:read']) };

  assert.equal(mayReceive(sub, 'atlas.ch12.asset.approved').allowed, true);
  const cross = mayReceive(sub, 'atlas.ch99.asset.approved');
  assert.equal(cross.allowed, false, 'a wildcard grant must not cross tenants');
  assert.match(cross.reason ?? '', /another channel/);
});

test('workflow.changed reaches EVERY user of its channel — and only of its channel (EP-22.11)', () => {
  // Decided 2026-10-13: active workflows are visible to everyone in the channel, and every client
  // refreshes its catalog copy on this event. A user with no workflow grant at all gets it…
  const nobody = { userId: 'user-9', channelId: 'ch12', policy: policyFor('user-9', []) };
  assert.equal(mayReceive(nobody, 'atlas.ch12.workflow.changed').allowed, true);
  assert.equal(maySubscribe(nobody, 'atlas.ch12.workflow.changed').allowed, true);
  // …not another channel's, whatever the grants…
  const wide = { userId: 'user-1', channelId: 'ch12', policy: policyFor('user-1', ['*:*']) };
  assert.equal(mayReceive(wide, 'atlas.ch99.workflow.changed').allowed, false);
  assert.equal(maySubscribe(nobody, 'atlas.ch99.workflow.changed').allowed, false);
  // …and no OTHER workflow event, nor the whole domain: those stay under workflow:read.
  assert.equal(mayReceive(nobody, 'atlas.ch12.workflow.completed').allowed, false);
  assert.equal(mayReceive(nobody, 'atlas.ch12.workflow.task.created').allowed, false);
  assert.equal(maySubscribe(nobody, 'atlas.ch12.workflow.>').allowed, false);
});

test('SECURITY: a private stream reaches its owner and nobody else, whatever their grants', () => {
  const owner = { userId: 'user-7', channelId: 'ch12', policy: policyFor('user-7', []) };
  const admin = { userId: 'user-1', channelId: 'ch12', policy: policyFor('user-1', ['*:*']) };

  assert.equal(mayReceive(owner, 'user.user-7.task.created').allowed, true);
  const stolen = mayReceive(admin, 'user.user-7.task.created');
  assert.equal(stolen.allowed, false, 'no permission grants someone else inbox');
  assert.match(stolen.reason ?? '', /another user/);
});

test('an unrecognised subject is refused rather than defaulted open', () => {
  const sub = { userId: 'u', channelId: 'ch12', policy: policyFor('u', ['*:*']) };
  assert.equal(mayReceive(sub, 'garbage').allowed, false);
  assert.equal(mayReceive(sub, 'user.').allowed, false);
});

// --- subscribe / fan-out ---------------------------------------------------
test('subscribing is refused at the door when not permitted', () => {
  const reg = new ConnectionRegistry();
  const c = fakeConn({ policy: policyFor('user-1', ['asset:read']) });
  reg.add(c);

  assert.equal(reg.subscribe('c1', 'atlas.ch12.asset.>').ok, true);
  assert.equal(c.sent.at(-1)?.type, 'subscribed');

  const bad = reg.subscribe('c1', 'atlas.ch12.schedule.>');
  assert.equal(bad.ok, false);
  assert.equal(c.sent.at(-1)?.type, 'error');
  assert.deepEqual(reg.subscriptionsOf('c1'), ['atlas.ch12.asset.>']);
});

test('SECURITY: a wildcard subscription cannot smuggle in another tenant', () => {
  const reg = new ConnectionRegistry();
  const c = fakeConn({ policy: policyFor('user-1', ['*:read']) });
  reg.add(c);

  // The literal prefix is what carries authority; `>` grants nothing by itself.
  assert.equal(reg.subscribe('c1', 'atlas.ch99.>').ok, false);
  assert.equal(reg.subscribe('c1', 'atlas.ch12.>').ok, true);

  reg.publish('atlas.ch99.asset.approved', { id: 'a' });
  assert.equal(events(c).length, 0, 'cross-tenant message must not be delivered');

  reg.publish('atlas.ch12.asset.approved', { id: 'b' });
  assert.equal(events(c).length, 1);
});

test('fan-out reaches only subscribed, eligible connections', () => {
  const reg = new ConnectionRegistry();
  const a = fakeConn({ id: 'a', userId: 'u-a' });
  const b = fakeConn({ id: 'b', userId: 'u-b' });
  const other = fakeConn({ id: 'x', userId: 'u-x', channelId: 'ch99' });
  for (const c of [a, b, other]) reg.add(c);

  reg.subscribe('a', 'atlas.ch12.asset.>');
  // b is connected but never subscribed.
  reg.subscribe('x', 'atlas.ch99.asset.>');

  const delivered = reg.publish('atlas.ch12.asset.approved', { id: '1' });
  assert.equal(delivered, 1);
  assert.equal(events(a).length, 1);
  assert.equal(events(b).length, 0);
  assert.equal(events(other).length, 0, 'other tenant must not receive');
});

test('SECURITY: eligibility is re-checked per message, not trusted from subscribe time', () => {
  const reg = new ConnectionRegistry();
  const c = fakeConn({ policy: policyFor('user-1', ['asset:read']) });
  reg.add(c);
  reg.subscribe('c1', 'atlas.ch12.asset.>');

  // Revoke directly on the live connection — simulating a grant lost between subscribe and
  // publish. The subscribe-time check is an early refusal, never the boundary.
  c.policy = policyFor('user-1', []);

  assert.equal(reg.publish('atlas.ch12.asset.approved', {}), 0);
  assert.equal(events(c).length, 0);
});

test('private streams fan out to the owner only', () => {
  const reg = new ConnectionRegistry();
  const owner = fakeConn({ id: 'o', userId: 'user-7' });
  const nosy = fakeConn({ id: 'n', userId: 'user-1', policy: policyFor('user-1', ['*:*']) });
  reg.add(owner);
  reg.add(nosy);

  assert.equal(reg.subscribe('o', 'user.user-7.>').ok, true);
  assert.equal(reg.subscribe('n', 'user.user-7.>').ok, false, 'cannot subscribe to another inbox');

  reg.publish('user.user-7.task.created', { taskId: 't1' });
  assert.equal(events(owner).length, 1);
  assert.equal(events(nosy).length, 0);
});

// --- EP-09.2 revocation ----------------------------------------------------
test('SECURITY: permissions.changed drops subscriptions immediately, not on reconnect', () => {
  const reg = new ConnectionRegistry();
  const c = fakeConn({ policy: policyFor('user-1', ['asset:read', 'schedule:read']) });
  reg.add(c);
  reg.subscribe('c1', 'atlas.ch12.asset.>');
  reg.subscribe('c1', 'atlas.ch12.schedule.>');
  assert.equal(reg.subscriptionsOf('c1').length, 2);

  // Schedule access revoked.
  const { dropped } = reg.applyPolicyChange('user-1', policyFor('user-1', ['asset:read']));

  assert.deepEqual(dropped, ['atlas.ch12.schedule.>']);
  assert.deepEqual(reg.subscriptionsOf('c1'), ['atlas.ch12.asset.>']);
  assert.equal(c.sent.at(-1)?.type, 'permissions-changed');

  // And the stream really stops — no waiting for the client to disconnect.
  reg.publish('atlas.ch12.schedule.updated', {});
  assert.equal(events(c).length, 0);
  reg.publish('atlas.ch12.asset.approved', {});
  assert.equal(events(c).length, 1, 'still-permitted subscriptions survive');
});

test('a policy change for another user leaves this connection alone', () => {
  const reg = new ConnectionRegistry();
  const c = fakeConn();
  reg.add(c);
  reg.subscribe('c1', 'atlas.ch12.asset.>');

  reg.applyPolicyChange('someone-else', policyFor('someone-else', []));
  assert.deepEqual(reg.subscriptionsOf('c1'), ['atlas.ch12.asset.>']);
});

// --- lifecycle -------------------------------------------------------------
test('removing a connection stops delivery and clears its subscriptions', () => {
  const reg = new ConnectionRegistry();
  const c = fakeConn();
  reg.add(c);
  reg.subscribe('c1', 'atlas.ch12.asset.>');
  assert.deepEqual(reg.stats(), { connections: 1, subscriptions: 1 });

  reg.remove('c1');
  assert.deepEqual(reg.stats(), { connections: 0, subscriptions: 0 });
  assert.equal(reg.publish('atlas.ch12.asset.approved', {}), 0);
});

test('unsubscribe stops delivery and acknowledges', () => {
  const reg = new ConnectionRegistry();
  const c = fakeConn();
  reg.add(c);
  reg.subscribe('c1', 'atlas.ch12.asset.>');
  reg.unsubscribe('c1', 'atlas.ch12.asset.>');

  assert.equal(c.sent.at(-1)?.type, 'unsubscribed');
  assert.equal(reg.publish('atlas.ch12.asset.approved', {}), 0);
});

// --- EP-09.3 the broker bridge --------------------------------------------
test('the bridge carries broker messages to eligible sockets', async () => {
  const broker = new InMemoryBroker();
  const reg = new ConnectionRegistry();
  startBridge({ broker, registry: reg });

  const c = fakeConn();
  reg.add(c);
  reg.subscribe('c1', 'atlas.ch12.asset.>');

  await broker.publish({ id: 'm1', subject: 'atlas.ch12.asset.approved', body: { assetId: 'a1' } });

  assert.equal(events(c).length, 1);
  assert.deepEqual(events(c)[0]?.payload, { assetId: 'a1' });
});

test('LIVE subjects pass the SAME gates as events: tenant, then the domain read', () => {
  const sub = { userId: 'user-1', channelId: 'ch12', policy: policyFor('user-1', ['*:read']) };
  assert.deepEqual(parseSubject('live.ch12.transcode.progress'), {
    channelId: 'ch12',
    domain: 'transcode',
    rest: ['progress'],
  });
  // A progress message of another tenant is as foreign as its events: a broad grant does not
  // carry across, whichever root the subject is under.
  assert.equal(mayReceive(sub, 'live.ch99.transcode.progress').allowed, false);
  assert.equal(maySubscribe(sub, 'live.ch99.transcode.progress').allowed, false);
  assert.equal(maySubscribe(sub, 'live.*.transcode.progress').allowed, false);
  // Any other root is still refused rather than defaulted open.
  assert.equal(mayReceive(sub, 'kept.ch12.transcode.progress').allowed, false);
});

test('transcode messages read under asset:read on the files group — the grant MTS enforces', () => {
  const librarian = {
    userId: 'u',
    channelId: 'ch12',
    policy: compile({
      subjectId: 'u',
      permVersion: 1,
      rules: [{ id: 'r', permissions: ['asset:read'], fieldGroups: ['files'] }],
    }),
  };
  const coreOnly = {
    userId: 'u',
    channelId: 'ch12',
    policy: compile({
      subjectId: 'u',
      permVersion: 1,
      rules: [{ id: 'r', permissions: ['asset:read'], fieldGroups: ['core'] }],
    }),
  };
  const transcodeRead = {
    userId: 'u',
    channelId: 'ch12',
    policy: policyFor('u', ['transcode:read']),
  };
  for (const subject of ['live.ch12.transcode.progress', 'atlas.ch12.transcode.completed']) {
    assert.equal(mayReceive(librarian, subject).allowed, true, subject);
    // A reader of the core fields only does not see the file set's work in progress.
    assert.equal(mayReceive(coreOnly, subject).allowed, false, subject);
    // And `transcode:read` — in no role, in no catalogue — grants nothing here.
    assert.equal(mayReceive(transcodeRead, subject).allowed, false, subject);
  }
  assert.equal(maySubscribe(librarian, 'live.ch12.transcode.progress').allowed, true);
  assert.equal(maySubscribe(coreOnly, 'live.ch12.transcode.progress').allowed, false);
  // Other domains keep the default rule.
  assert.equal(mayReceive(librarian, 'atlas.ch12.schedule.updated').allowed, false);
});

test('#384: file messages read as the file set does — asset:read on the files group, never file:read', () => {
  const as = (rules: NonNullable<Parameters<typeof compile>[0]['rules']>) => ({
    userId: 'u',
    channelId: 'ch12',
    policy: compile({ subjectId: 'u', permVersion: 1, rules }),
  });
  const librarian = as([{ id: 'r', permissions: ['asset:read'], fieldGroups: ['files'] }]);
  const coreOnly = as([{ id: 'r', permissions: ['asset:read'], fieldGroups: ['core'] }]);
  const fileRead = as([{ id: 'r', permissions: ['file:read'] }]);
  for (const subject of [
    'atlas.ch12.file.placed',
    'atlas.ch12.file.moved',
    'atlas.ch12.restore.completed',
    'atlas.ch12.checksum.mismatch',
  ]) {
    assert.equal(mayReceive(librarian, subject).allowed, true, subject);
    assert.equal(mayReceive(coreOnly, subject).allowed, false, subject);
    assert.equal(
      mayReceive(fileRead, subject).allowed,
      false,
      `${subject}: file:read is in no role`,
    );
  }
  assert.equal(maySubscribe(librarian, 'atlas.ch12.file.>').allowed, true);
  assert.equal(maySubscribe(coreOnly, 'atlas.ch12.file.>').allowed, false);
  // Still a tenant boundary.
  assert.equal(mayReceive(librarian, 'atlas.ch99.file.placed').allowed, false);
});

test("EP-31.7: how an export to the control room ended is the schedule's news, in its channel", () => {
  const as = (permission: string) => ({
    userId: 'u',
    channelId: 'ch12',
    policy: compile({
      subjectId: 'u',
      permVersion: 1,
      rules: [{ id: 'r', permissions: [permission] }],
    }),
  });
  for (const subject of [
    'atlas.ch12.playout.export.completed',
    'atlas.ch12.playout.export.failed',
  ]) {
    assert.equal(mayReceive(as('schedule:read'), subject).allowed, true, subject);
    assert.equal(mayReceive(as('asset:read'), subject).allowed, false, subject);
  }
  const elsewhere = 'atlas.ch99.playout.export.completed';
  assert.equal(mayReceive(as('schedule:read'), elsewhere).allowed, false);
});

test('EP-38.1: rundowns and stories are the newsroom’s news, in its channel', () => {
  const as = (permission: string) => ({
    userId: 'u',
    channelId: 'ch12',
    policy: compile({
      subjectId: 'u',
      permVersion: 1,
      rules: [{ id: 'r', permissions: [permission] }],
    }),
  });
  for (const noun of ['rundown', 'story', 'wire']) {
    const subject = `atlas.ch12.${noun}.updated`;
    assert.equal(mayReceive(as('news:read'), subject).allowed, true, subject);
    assert.equal(maySubscribe(as('news:read'), `atlas.ch12.${noun}.>`).allowed, true, noun);
    for (const other of ['schedule:read', 'asset:read', `${noun}:read`])
      assert.equal(mayReceive(as(other), subject).allowed, false, `${subject} with ${other}`);
    assert.equal(mayReceive(as('news:read'), `atlas.ch99.${noun}.updated`).allowed, false);
  }
  // EP-38.3: who is in a script is told to who may read it.
  assert.equal(mayReceive(as('news:read'), 'live.ch12.story.presence').allowed, true);
  assert.equal(maySubscribe(as('news:read'), 'live.ch12.story.presence').allowed, true);
  assert.equal(mayReceive(as('asset:read'), 'live.ch12.story.presence').allowed, false);
  assert.equal(mayReceive(as('news:read'), 'live.ch99.story.presence').allowed, false);
});

test('the bridge relays progress from live.> to an eligible socket — once, and it is kept by nothing', async () => {
  const broker = new InMemoryBroker();
  const reg = new ConnectionRegistry();
  startBridge({ broker, registry: reg });
  const c = fakeConn();
  reg.add(c);
  reg.subscribe('c1', 'live.ch12.transcode.progress');

  await broker.publishLive({
    id: 'p1',
    subject: 'live.ch12.transcode.progress',
    body: { jobId: 'j1', percent: 40 },
  });
  assert.equal(events(c).length, 1);
  assert.deepEqual(events(c)[0]?.payload, { jobId: 'j1', percent: 40 });
  assert.equal(broker.published.length, 0, 'nothing went into the durable path');
});

test('the bridge asks for a fresh policy on permissions.changed, then re-checks', async () => {
  const broker = new InMemoryBroker();
  const reg = new ConnectionRegistry();
  const c = fakeConn({ policy: policyFor('user-1', ['asset:read', 'schedule:read']) });
  reg.add(c);

  startBridge({
    broker,
    registry: reg,
    onPermissionsChanged: (userId) => {
      // In production this refetches /users/me/effective-permissions for the new permVersion.
      reg.applyPolicyChange(userId, policyFor(userId, ['asset:read']));
    },
  });

  reg.subscribe('c1', 'atlas.ch12.schedule.>');
  assert.equal(reg.subscriptionsOf('c1').length, 1);

  // What IAM will actually put on the bus: an ENVELOPE, with the payload inside it — the shape
  // every producer on this platform emits through `buildEnvelope`. This test used to publish the
  // bare payload `{ userId }` as the body, and the bridge read `body.userId` — so the test passed
  // and the bridge would never have fired against a real message. `EventPayloads` is what makes
  // the wrong level a compile error rather than an `undefined` at runtime.
  const payload: EventPayloads['permissions.changed'] = {
    userId: 'user-1',
    permVersion: 2,
  };
  await broker.publish({
    id: 'm2',
    subject: 'atlas.ch12.permissions.changed',
    body: buildEnvelope({ type: 'permissions.changed', channelId: 'ch12', payload }),
  });

  assert.deepEqual(reg.subscriptionsOf('c1'), [], 'revoked subscription dropped by the bridge');
});

test('onDelivered reports the fan-out, including when it reaches nobody', async () => {
  // websocket.md §12 asks for delivered-per-second and a fan-out ratio, and the registry is the
  // only thing that knows the count — `publish` returns it and, without this, the bridge threw it
  // away. The zero case is the one worth wiring deliberately: "nothing is being published" and
  // "everything is being published to nobody" are indistinguishable on a delivery-only counter,
  // and the second is a permissions bug wearing the first one's clothes.
  const broker = new InMemoryBroker();
  const reg = new ConnectionRegistry();
  const seen: { subject: string; count: number }[] = [];
  startBridge({
    broker,
    registry: reg,
    onDelivered: (subject, count) => seen.push({ subject, count }),
  });

  const c = fakeConn();
  reg.add(c);
  reg.subscribe('c1', 'atlas.ch12.asset.>');

  await broker.publish({ id: 'm1', subject: 'atlas.ch12.asset.approved', body: { assetId: 'a1' } });
  await broker.publish({ id: 'm2', subject: 'atlas.ch99.asset.approved', body: { assetId: 'a2' } });

  assert.deepEqual(seen, [
    { subject: 'atlas.ch12.asset.approved', count: 1 },
    // Another tenant's event: bridged, offered, delivered to nobody. Still reported.
    { subject: 'atlas.ch99.asset.approved', count: 0 },
  ]);
});

// --- EP-25.7 personal messages: an identity match, not a permission -------------------------------
// HELD FOR THE PRODUCT OWNER'S SECURITY REVIEW (#456): a new eligibility rule.

const inboxChanged = (recipientUserId: string | undefined, channelId = 'ch12') =>
  buildEnvelope({
    type: 'inbox.changed',
    channelId,
    payload: {
      ...(recipientUserId !== undefined ? { recipientUserId } : {}),
      kind: 'message',
      id: '01K00000000000000000000MSG',
      at: '2026-11-07T10:00:00.000Z',
    } as EventPayloads['inbox.changed'],
    actor: { kind: 'service', id: 'notifications' },
  });

test('EP-25.7: a personal message reaches the user it names — and nobody else, whatever their grants', () => {
  const ana = { userId: 'ana', channelId: 'ch12', policy: policyFor('ana', []) };
  const admin = { userId: 'admin', channelId: 'ch12', policy: policyFor('admin', ['*:*']) };
  const subject = 'atlas.ch12.inbox.changed';
  // No permission is needed by the person it names…
  assert.deepEqual(mayReceive(ana, subject, inboxChanged('ana')), { allowed: true });
  // …and none admits anyone else: a wildcard grant is not an identity.
  const stolen = mayReceive(admin, subject, inboxChanged('ana'));
  assert.equal(stolen.allowed, false);
  assert.match(stolen.reason ?? '', /another user/);
});

test('EP-25.7: a personal message that names nobody, or is judged without its body, reaches nobody', () => {
  const ana = { userId: 'ana', channelId: 'ch12', policy: policyFor('ana', ['*:*']) };
  const subject = 'atlas.ch12.inbox.changed';
  assert.equal(mayReceive(ana, subject, inboxChanged(undefined)).allowed, false);
  assert.equal(mayReceive(ana, subject).allowed, false, 'no body is no recipient: refused');
  // The recipient is read from the ENVELOPE's payload: a bare payload is not an envelope.
  assert.equal(mayReceive(ana, subject, { recipientUserId: 'ana' }).allowed, false);
  assert.equal(
    mayReceive(ana, subject, { payload: { recipientUserId: '' } }).allowed,
    false,
    'an empty id names nobody',
  );
});

test('EP-25.7: a personal message stays in its channel — by subject AND by envelope (EP-30.2)', () => {
  const ana = { userId: 'ana', channelId: 'ch12', policy: policyFor('ana', []) };
  // The same user id in another channel's subject: tenant isolation comes first.
  assert.equal(
    mayReceive(ana, 'atlas.ch99.inbox.changed', inboxChanged('ana', 'ch99')).allowed,
    false,
  );
  // A ch99 envelope on a ch12 subject (a producer bug) is refused too, on the envelope's word.
  const mislabelled = mayReceive(ana, 'atlas.ch12.inbox.changed', inboxChanged('ana', 'ch99'));
  assert.equal(mislabelled.allowed, false);
  assert.match(mislabelled.reason ?? '', /another channel/);
});

test('EP-25.7: anyone in the channel may subscribe to the personal domain — never to another channel’s', () => {
  const nobody = { userId: 'ana', channelId: 'ch12', policy: policyFor('ana', []) };
  assert.equal(maySubscribe(nobody, 'atlas.ch12.inbox.>').allowed, true);
  assert.equal(maySubscribe(nobody, 'atlas.ch12.inbox.changed').allowed, true);
  assert.equal(maySubscribe(nobody, 'atlas.ch99.inbox.>').allowed, false);
  assert.equal(maySubscribe(nobody, 'atlas.*.inbox.>').allowed, false);
});

test('EP-25.7 over the bridge: the named user’s connections get the frame; another user’s, even subscribed to everything, do not', async () => {
  const broker = new InMemoryBroker();
  const reg = new ConnectionRegistry();
  startBridge({ broker, registry: reg });
  const anaPhone = fakeConn({ id: 'c1', userId: 'ana', policy: policyFor('ana', []) });
  const anaLaptop = fakeConn({ id: 'c2', userId: 'ana', policy: policyFor('ana', []) });
  const admin = fakeConn({ id: 'c3', userId: 'admin', policy: policyFor('admin', ['*:*']) });
  const rival = fakeConn({
    id: 'c4',
    userId: 'ana',
    channelId: 'ch99',
    policy: policyFor('ana', ['*:*']),
  });
  for (const c of [anaPhone, anaLaptop, admin, rival]) reg.add(c);
  reg.subscribe('c1', 'atlas.ch12.inbox.>');
  reg.subscribe('c2', 'atlas.ch12.>');
  reg.subscribe('c3', 'atlas.ch12.>');
  reg.subscribe('c4', 'atlas.ch99.>');

  const envelope = inboxChanged('ana');
  await broker.publish({
    id: envelope.messageId,
    subject: 'atlas.ch12.inbox.changed',
    body: envelope,
  });
  assert.equal(events(anaPhone).length, 1);
  assert.equal(events(anaLaptop).length, 1, 'every connection of the person');
  assert.equal(events(admin).length, 0, 'not the administrator, subscribed to everything');
  assert.equal(events(rival).length, 0, 'not the same id in another channel');
});

// --- #833: audit records are never live ------------------------------------
test('#833: an audit record reaches nobody, whatever their grants, and other events are untouched', () => {
  for (const permissions of [['*:*'], ['*:read'], ['audit:read'], ['audit:*'], ['logs:read']]) {
    const sub = { userId: 'admin', channelId: 'ch12', policy: policyFor('admin', permissions) };
    for (const subject of ['atlas.ch12.audit.recorded', 'live.ch12.audit.recorded']) {
      const decision = mayReceive(sub, subject);
      assert.equal(decision.allowed, false, `${subject} to ${permissions.join()}`);
      assert.match(decision.reason ?? '', /never sent live/);
    }
    // Refused at the door too, however the pattern spells it.
    for (const pattern of [
      'atlas.ch12.audit.>',
      'atlas.ch12.audit.recorded',
      'atlas.ch12.audit.*',
      'live.ch12.audit.>',
    ]) {
      const decision = maySubscribe(sub, pattern);
      assert.equal(decision.allowed, false, `${pattern} by ${permissions.join()}`);
      assert.match(decision.reason ?? '', /never sent live/);
    }
  }
  // The change's own event is what a screen refreshes on, and it still arrives.
  const admin = { userId: 'admin', channelId: 'ch12', policy: policyFor('admin', ['*:*']) };
  assert.equal(mayReceive(admin, 'atlas.ch12.asset.updated').allowed, true);
  assert.equal(mayReceive(admin, 'atlas.ch12.config.changed').allowed, true);
  assert.equal(maySubscribe(admin, 'atlas.ch12.>').allowed, true);
  // Another channel's is still refused as another channel's: isolation answers first.
  assert.match(mayReceive(admin, 'atlas.ch99.audit.recorded').reason ?? '', /another channel/);
});

test('#833 over the bridge: an administrator subscribed to everything gets the event and not its audit record', async () => {
  const broker = new InMemoryBroker();
  const reg = new ConnectionRegistry();
  const counts: [string, number][] = [];
  startBridge({ broker, registry: reg, onDelivered: (subject, n) => counts.push([subject, n]) });
  const admin = fakeConn({ userId: 'admin', policy: policyFor('admin', ['*:*']) });
  reg.add(admin);
  // Neither names the domain, so neither is refused at the door: each message is judged.
  assert.equal(reg.subscribe('c1', 'atlas.ch12.>').ok, true);
  assert.equal(reg.subscribe('c1', 'atlas.ch12.*.recorded').ok, true);
  assert.equal(reg.subscribe('c1', 'atlas.ch12.audit.>').ok, false);

  const audited = buildEnvelope({
    type: 'audit.recorded',
    channelId: 'ch12',
    correlationId: '01JZAAAAAAAAAAAAAAAAAAAAAA',
    payload: {
      entityType: 'setting',
      entityId: 'mam.uploads.maxSizeGb@deployment',
      revision: 2,
      action: 'setting.set',
      origin: { service: 'mam' },
      delta: { value: { before: 10, after: 20 } },
    } satisfies EventPayloads['audit.recorded'],
    actor: { kind: 'user', id: 'someone' },
  });
  await broker.publish({
    id: audited.messageId,
    subject: 'atlas.ch12.audit.recorded',
    body: audited,
  });
  await broker.publish({ id: 'm-2', subject: 'atlas.ch12.config.changed', body: {} });

  assert.deepEqual(
    events(admin).map((f) => f.subject),
    ['atlas.ch12.config.changed'],
  );
  assert.deepEqual(counts, [
    ['atlas.ch12.audit.recorded', 0],
    ['atlas.ch12.config.changed', 1],
  ]);
});

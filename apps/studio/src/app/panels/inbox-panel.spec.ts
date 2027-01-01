// The Inbox (EP-25.9): since #768 a tree whose leaves open the caller's tasks, notifications and
// messages as grids acted on in their pane, and the preferences as a page — panel and tabs reading
// ONE inbox (core/inbox.store.ts), kept current while any of them is open.

import { ReviewContextStore } from '../core/review-context.store.ts';
import { HttpErrorResponse } from '@angular/common/http';
import { type Type } from '@angular/core';
import { TestBed, type ComponentFixture } from '@angular/core/testing';
import { Announcer } from '../core/announcer.ts';
import { Subject } from 'rxjs';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  Inbox,
  InboxTask,
  Message,
  MessageRecipient,
  MessagePage,
  Notification,
  Preferences,
} from '../core/generated/notifications.types.ts';
import { InboxService } from '../core/inbox.service.ts';
import { LocaleService } from '../core/locale.service.ts';
import { SessionStore } from '../core/session.store.ts';
import { WebSocketService } from '../core/websocket.service.ts';
import { LivePause } from '../core/live-pause.ts';
import { EditorStore } from '../workbench/editor.store.ts';
import { MessagesCollection } from '../editors/collection/inbox/messages-collection.ts';
import { NotificationsCollection } from '../editors/collection/inbox/notifications-collection.ts';
import { TasksCollection } from '../editors/collection/inbox/tasks-collection.ts';
import { INBOX_REFRESH_MS, InboxPanel, parseRecipients } from './inbox-panel.ts';
import { PreferencesView } from './inbox/preferences-view.ts';
import { expectAccessible } from '../testing/accessible.ts';
import { channelWritesIn, langsOf } from '../testing/language.ts';
import { refusal } from '../testing/refusal.ts';

const task = (overrides: Partial<InboxTask> = {}): InboxTask => ({
  id: '01K0000000000000000000TASK',
  channelId: 'ch12',
  assignee: 'u1',
  assigneeKind: 'user',
  kind: 'review',
  state: 'open',
  createdAt: '2026-10-20T09:00:00.000Z',
  version: 1,
  participants: ['u1'],
  ...overrides,
});

const notification = (overrides: Partial<Notification> = {}): Notification => ({
  id: '01K0000000000000000000NOTE',
  channelId: 'ch12',
  userId: 'u1',
  type: 'asset.approved',
  severity: 'info',
  title: 'An asset you created was approved',
  titles: { en: 'An asset you created was approved', ar: 'تمت الموافقة' },
  subjectRef: { entityType: 'asset', entityId: '01K00000000000000000000AST' },
  read: false,
  createdAt: '2026-10-20T09:00:00.000Z',
  ...overrides,
});

class FakeInbox {
  readonly inboxes: Subject<Inbox>[] = [];
  readonly claims: Array<{ id: string; result: Subject<InboxTask> }> = [];
  readonly completes: Array<{ id: string; outcome?: string; result: Subject<InboxTask> }> = [];
  readonly reads: Array<{ id: string; read: boolean; result: Subject<void> }> = [];
  readonly messageLists: Subject<MessagePage>[] = [];
  readonly sends: Array<{ to: MessageRecipient[]; body: string; result: Subject<Message> }> = [];
  readonly prefLoads: Subject<Preferences>[] = [];
  readonly saves: Array<{
    version: number;
    types: Record<string, boolean>;
    result: Subject<Preferences>;
  }> = [];

  readonly inboxOptions: Array<{ overdue?: boolean }> = [];
  inbox(options: { overdue?: boolean } = {}) {
    const s = new Subject<Inbox>();
    this.inboxes.push(s);
    this.inboxOptions.push(options);
    return s;
  }
  claim(id: string) {
    const result = new Subject<InboxTask>();
    this.claims.push({ id, result });
    return result;
  }
  complete(id: string, outcome?: string) {
    const result = new Subject<InboxTask>();
    this.completes.push({ id, ...(outcome !== undefined ? { outcome } : {}), result });
    return result;
  }
  markRead(id: string, read: boolean) {
    const result = new Subject<void>();
    this.reads.push({ id, read, result });
    return result;
  }
  messages() {
    const s = new Subject<MessagePage>();
    this.messageLists.push(s);
    return s;
  }
  send(to: MessageRecipient[], body: string) {
    const result = new Subject<Message>();
    this.sends.push({ to, body, result });
    return result;
  }
  preferences() {
    const s = new Subject<Preferences>();
    this.prefLoads.push(s);
    return s;
  }
  savePreferences(version: number, types: Record<string, boolean>) {
    const result = new Subject<Preferences>();
    this.saves.push({ version, types, result });
    return result;
  }
}

class FakeLocale {
  locale = () => 'en';
  loading = () => false;
  t(key: string): string {
    return key;
  }
  setLocale(_locale: 'en' | 'ar'): Promise<void> {
    return Promise.resolve();
  }
}

function setup(permissions: string[] = []) {
  localStorage.clear();
  const fake = new FakeInbox();
  const extra = {
    creates: [] as unknown[],
    forwards: [] as Array<{ id: string; assignee: string; kind: string }>,
    cancels: [] as string[],
  };
  Object.assign(fake, {
    createTask: (input: unknown) => (extra.creates.push(input), new Subject()),
    forward: (id: string, assignee: string, kind: string) => (
      extra.forwards.push({ id, assignee, kind }),
      new Subject()
    ),
    cancel: (id: string) => (extra.cancels.push(id), new Subject()),
  });
  const ws = {
    resync$: new Subject<string>(),
    events$: new Subject<{ subject: string; payload: unknown }>(),
    patterns: [] as string[],
    subscribe(pattern: string) {
      this.patterns.push(pattern);
      return Promise.resolve({ ok: true });
    },
  };
  TestBed.configureTestingModule({
    providers: [
      EditorStore,
      { provide: InboxService, useValue: fake },
      { provide: LocaleService, useClass: FakeLocale },
      { provide: WebSocketService, useValue: ws },
    ],
  });
  TestBed.inject(SessionStore).signIn({
    userId: 'u1',
    channelId: 'ch12',
    // No permission at all by default: the inbox is everyone's own.
    policy: {
      subjectId: 'u1',
      permVersion: 1,
      rules: permissions.length ? [{ id: 'r', permissions, scope: { channelIds: ['ch12'] } }] : [],
    },
  });
  const fixtures: ComponentFixture<unknown>[] = [];
  const mount = <T>(type: Type<T>, key?: string) => {
    const fixture = TestBed.createComponent(type);
    if (key) fixture.componentRef.setInput('tabId', 'collection:' + key);
    fixture.detectChanges();
    fixtures.push(fixture);
    return { fixture, root: fixture.nativeElement as HTMLElement };
  };
  const detect = () => fixtures.forEach((f) => f.detectChanges());
  const deliver = (inbox: Partial<Inbox>) => {
    fake.inboxes.at(-1)?.next({
      tasks: [],
      notifications: [],
      unreadCount: 0,
      partial: false,
      ...inbox,
    });
    detect();
  };
  return { fake, ws, mount, detect, deliver, editors: TestBed.inject(EditorStore), ...extra };
}

const conflict = () => new HttpErrorResponse({ status: 409, error: { detail: 'taken' } });

const row = (root: HTMLElement, id: string) =>
  root.querySelector<HTMLElement>(`tbody tr[data-row="${id}"]`);

/** The Tasks tab with these tasks, the one given chosen. */
function tasksTab(permissions: string[], tasks: InboxTask[], chosen?: string) {
  const t = setup(permissions);
  const tab = t.mount(TasksCollection, 'inbox/tasks');
  t.deliver({ tasks });
  if (chosen) {
    row(tab.root, chosen)!.click();
    t.detect();
  }
  const buttons = () =>
    [...tab.root.querySelectorAll('.task .actions button')].map((b) => b.textContent?.trim());
  return { ...t, ...tab, buttons };
}

describe('InboxPanel', () => {
  beforeEach(() => TestBed.resetTestingModule());

  it('the Tasks tab, a task chosen, breaks no WCAG rule axe can check', async () => {
    const t = tasksTab([], [task()], task().id);
    await expectAccessible(t.root);
  });

  it('reads the inbox on opening and again when the socket resyncs', () => {
    const t = setup();
    t.mount(InboxPanel);
    expect(t.fake.inboxes.length).toBe(1);
    t.ws.resync$.next('reconnected');
    expect(t.fake.inboxes.length).toBe(2);
  });

  it('is read on a timer as well, but not while live updates are paused (EP-45.10)', () => {
    vi.useFakeTimers();
    const t = setup();
    t.mount(InboxPanel);
    vi.advanceTimersByTime(INBOX_REFRESH_MS);
    expect(t.fake.inboxes.length).toBe(2);
    TestBed.inject(LivePause).pause();
    vi.advanceTimersByTime(INBOX_REFRESH_MS * 3);
    expect(t.fake.inboxes.length).toBe(2);
    TestBed.inject(LivePause).resume();
    vi.advanceTimersByTime(INBOX_REFRESH_MS);
    expect(t.fake.inboxes.length).toBe(3);
    vi.useRealTimers();
  });

  it('EP-25.7: subscribes to its own personal stream, and reads again when a frame says it changed', () => {
    const t = setup();
    t.mount(InboxPanel);
    expect(t.ws.patterns).toContain('atlas.ch12.inbox.>');
    const before = t.fake.inboxes.length;
    t.ws.events$.next({
      subject: 'atlas.ch12.inbox.changed',
      payload: { payload: { recipientUserId: 'u1', kind: 'task', id: 't1' } },
    });
    expect(t.fake.inboxes.length).toBe(before + 1);
    // Another domain's event is not the inbox's business.
    t.ws.events$.next({ subject: 'atlas.ch12.asset.updated', payload: {} });
    expect(t.fake.inboxes.length).toBe(before + 1);
  });

  it('the tree counts the open tasks and the unread; a leaf opens its tab', () => {
    const t = setup();
    const { root } = t.mount(InboxPanel);
    t.deliver({ tasks: [task(), task({ id: 'b' })], unreadCount: 3 });
    const badge = (id: string) =>
      root.querySelector(`[data-node="${id}"] .badge`)?.textContent?.trim();
    expect(badge('tasks')).toBe('2');
    expect(badge('notifications')).toBe('3');
    expect(badge('messages')).toBeUndefined();
    (root.querySelector('[data-node="preferences"]') as HTMLElement).click();
    expect(t.editors.activeTab()).toMatchObject({
      type: 'collection',
      resourceId: 'inbox/preferences',
    });
  });

  it('stops following once nothing shows the inbox', () => {
    const t = setup();
    const { fixture } = t.mount(InboxPanel);
    fixture.destroy();
    const before = t.fake.inboxes.length;
    t.ws.resync$.next('reconnected');
    expect(t.fake.inboxes.length).toBe(before);
  });

  it('parses recipients — a bare id is a user, # a group — and nothing usable as none', () => {
    expect(parseRecipients('u1  #desk,u2')).toEqual([
      { kind: 'user', id: 'u1' },
      { kind: 'group', id: 'desk' },
      { kind: 'user', id: 'u2' },
    ]);
    expect(parseRecipients('  ')).toBeNull();
    expect(parseRecipients('#')).toBeNull();
  });
});

describe('TasksCollection', () => {
  beforeEach(() => TestBed.resetTestingModule());

  it('EP-34.6: an overdue task is flagged; "only overdue" asks the server for those alone', () => {
    const t = tasksTab(
      [],
      [
        task({ id: 'late', dueAt: '2026-12-06T11:00:00.000Z', overdue: true }),
        task({ id: 'ontime', dueAt: '2026-12-06T13:00:00.000Z' }),
      ],
    );
    expect(row(t.root, 'late')?.querySelector('[data-tone=danger]')).not.toBeNull();
    expect(row(t.root, 'ontime')?.querySelector('[data-tone=danger]')).toBeNull();
    expect(t.fake.inboxOptions.at(-1)).toEqual({ overdue: false });

    const box = t.root.querySelector('.only-overdue input') as HTMLInputElement;
    box.checked = true;
    box.dispatchEvent(new Event('change'));
    expect(t.fake.inboxOptions.at(-1)).toEqual({ overdue: true });
  });

  it('a task offered to a role is claimed first — and someone else’s claim is said so', () => {
    const offered = task({ assigneeKind: 'role', assignee: 'editor' });
    const t = tasksTab([], [offered], offered.id);
    expect(t.buttons()).toEqual(['inboxPanel.claim']);
    (t.root.querySelector('button.claim') as HTMLButtonElement).click();
    expect(t.fake.claims[0]?.id).toBe(offered.id);
    t.fake.claims[0]?.result.error(conflict());
    t.detect();
    expect(t.root.querySelector('.task [role=alert]')?.textContent).toContain(
      'inboxPanel.claimTaken',
    );
  });

  it('a task the caller holds is completed with an outcome; an approval offers approve and reject', () => {
    const approve = task({ kind: 'approve' });
    const t = tasksTab([], [approve], approve.id);
    expect(t.buttons()).toEqual(['inboxPanel.outcome.approved', 'inboxPanel.outcome.rejected']);
    const reads = t.fake.inboxes.length;
    ([...t.root.querySelectorAll('button.outcome')][1] as HTMLButtonElement).click();
    expect(t.fake.completes[0]).toMatchObject({ id: approve.id, outcome: 'rejected' });
    t.fake.completes[0]?.result.next({ ...approve, state: 'done' });
    // Read again after the action, and said: the row leaves the list (WCAG 4.1.3).
    expect(t.fake.inboxes.length).toBe(reads + 1);
    expect(TestBed.inject(Announcer).message()).toBe('inboxPanel.done.completed');
  });

  it('a task about a story opens it (EP-38.10)', () => {
    const about = task({ subjectRef: { entityType: 'story', entityId: 'st1' } });
    const t = tasksTab([], [about], about.id);
    (t.root.querySelector('button.open-story') as HTMLButtonElement).click();
    expect(TestBed.inject(EditorStore).activeTab()).toMatchObject({
      type: 'story',
      resourceId: 'st1',
    });
  });

  it('a review task is never completed here: it points at MAM and opens the asset for that review', () => {
    const review = task({
      kind: 'approve',
      reviewPointId: 'pre-schedule',
      approving: false,
      subjectRef: { entityType: 'asset', entityId: '01K00000000000000000000AST' },
    });
    const t = tasksTab([], [review], review.id);
    expect(t.buttons()).toEqual(['inboxPanel.openAsset']);
    expect(t.root.querySelector('.task')?.textContent).toContain('pre-schedule');
    (t.root.querySelector('button.open-review') as HTMLButtonElement).click();
    expect(t.editors.activeTab()).toMatchObject({
      type: 'asset',
      resourceId: '01K00000000000000000000AST',
    });
    // EP-24.7: the asset opens FOR this review — its point, and that it only passes the asset on.
    expect(TestBed.inject(ReviewContextStore).for('01K00000000000000000000AST')).toEqual({
      reviewPointId: 'pre-schedule',
      approving: false,
    });
  });

  it('a task’s own title is in the channel’s language; one named by its kind is in Studio’s (EP-45.11)', () => {
    const t = setup();
    const tab = t.mount(TasksCollection, 'inbox/tasks');
    channelWritesIn('fa');
    t.deliver({ tasks: [task({ title: 'بازبینی' }), task({ id: 'plain' })] });
    expect(langsOf(tab.root, `[data-row="${task().id}"] td`, '[data-row="plain"] td')).toEqual([
      'fa',
      null,
    ]);
    row(tab.root, task().id)!.click();
    t.detect();
    expect(langsOf(tab.root, '.pane-title')).toEqual(['fa']);
  });

  it('a notification with no title in the reader’s language says which one it is in (EP-45.11)', () => {
    const t = setup();
    const tab = t.mount(NotificationsCollection, 'inbox/notifications');
    channelWritesIn('fa');
    t.deliver({
      notifications: [
        notification(),
        notification({ id: 'arabic', title: 'تمت الموافقة', titles: { ar: 'تمت الموافقة' } }),
      ],
      unreadCount: 2,
    });
    expect(
      langsOf(tab.root, `[data-row="${notification().id}"] td`, '[data-row="arabic"] td'),
    ).toEqual([null, 'ar']);
  });

  it('a claim in the tab is the panel’s count too: one inbox', () => {
    const offered = task({ assigneeKind: 'role', assignee: 'editor' });
    const t = setup();
    const panel = t.mount(InboxPanel);
    const tab = t.mount(TasksCollection, 'inbox/tasks');
    t.deliver({ tasks: [offered, task({ id: 'b' })] });
    expect(panel.root.querySelector('[data-node="tasks"] .badge')?.textContent?.trim()).toBe('2');
    expect(tab.root.querySelectorAll('tbody tr[data-row]')).toHaveLength(2);
    t.deliver({ tasks: [task({ id: 'b' })] });
    expect(panel.root.querySelector('[data-node="tasks"] .badge')?.textContent?.trim()).toBe('1');
    expect(tab.root.querySelectorAll('tbody tr[data-row]')).toHaveLength(1);
  });

  it('task:assign offers New, and sends who, what and about which asset', () => {
    const t = tasksTab(['task:assign'], []);
    expect(t.root.querySelector('button.new')).not.toBeNull();
    (t.root.querySelector('button.new') as HTMLButtonElement).click();
    t.detect();
    const c = t.fixture.componentInstance as unknown as {
      newKindOfAssignee: string;
      newAssignee: string;
      newTitle: string;
      newAsset: string;
      assign(): void;
    };
    c.newKindOfAssignee = 'group';
    c.newAssignee = ' g-desk ';
    c.newTitle = 'Check the captions';
    c.newAsset = '01K00000000000000000000AST';
    c.assign();
    expect(t.creates).toEqual([
      {
        assignee: 'g-desk',
        assigneeKind: 'group',
        kind: 'generic',
        title: 'Check the captions',
        subjectRef: { entityType: 'asset', entityId: '01K00000000000000000000AST' },
      },
    ]);
  });

  it('nobody without task:assign is offered New; a holder may forward; only task:admin cancels, never a workflow task', () => {
    const plain = tasksTab([], [task({ kind: 'generic' }), task({ id: 'other', assignee: 'u2' })]);
    expect(plain.root.querySelector('button.new')).toBeNull();
    row(plain.root, task().id)!.click();
    plain.detect();
    expect(plain.root.querySelector('button.forward')).not.toBeNull(); // u1 holds it
    expect(plain.root.querySelector('button.cancel-task')).toBeNull();
    row(plain.root, 'other')!.click();
    plain.detect();
    expect(plain.root.querySelector('button.forward')).toBeNull(); // u2's

    TestBed.resetTestingModule();
    const admin = tasksTab(
      ['task:admin'],
      [
        task({ kind: 'generic' }),
        task({ id: 'wf', workflowInstanceId: '01K0000000000000000000WFIN' }),
      ],
      'wf',
    );
    expect(admin.root.querySelector('button.cancel-task')).toBeNull(); // a workflow's
    row(admin.root, task().id)!.click();
    admin.detect();
    expect(admin.root.querySelector('button.cancel-task')).not.toBeNull();
    const c = admin.fixture.componentInstance as unknown as {
      forwardKind: string;
      forwardTo: string;
      forward(t: InboxTask): void;
    };
    c.forwardKind = 'role';
    c.forwardTo = 'editor';
    c.forward(task({ kind: 'generic' }));
    expect(admin.forwards).toEqual([
      { id: '01K0000000000000000000TASK', assignee: 'editor', kind: 'role' },
    ]);
  });

  it('task:admin cancels a task that is not a workflow’s', () => {
    const admin = tasksTab(['task:admin'], [task({ kind: 'generic' })], task().id);
    (admin.root.querySelector('button.cancel-task') as HTMLButtonElement).click();
    expect(admin.cancels).toEqual(['01K0000000000000000000TASK']);
  });
});

describe('NotificationsCollection', () => {
  beforeEach(() => TestBed.resetTestingModule());

  it('choosing an unread notification marks it read — the panel’s count too — and its asset opens from the pane', () => {
    const t = setup();
    const panel = t.mount(InboxPanel);
    const tab = t.mount(NotificationsCollection, 'inbox/notifications');
    const n = notification();
    t.deliver({ notifications: [n], unreadCount: 1 });
    expect(row(tab.root, n.id)?.textContent).toContain('An asset you created was approved');
    expect(
      panel.root.querySelector('[data-node="notifications"] .badge')?.textContent?.trim(),
    ).toBe('1');
    row(tab.root, n.id)!.click();
    t.detect();
    expect(t.fake.reads[0]).toMatchObject({ id: n.id, read: true });
    t.fake.reads[0]?.result.next();
    t.detect();
    expect(panel.root.querySelector('[data-node="notifications"] .badge')).toBeNull();
    (tab.root.querySelector('button.open-asset') as HTMLButtonElement).click();
    expect(t.editors.activeTab()?.resourceId).toBe('01K00000000000000000000AST');
  });

  it('one that could not be marked read says why, and still counts (EP-45.14)', () => {
    const t = setup();
    const panel = t.mount(InboxPanel);
    const tab = t.mount(NotificationsCollection, 'inbox/notifications');
    const n = notification();
    t.deliver({ notifications: [n], unreadCount: 1 });
    row(tab.root, n.id)!.click();
    t.detect();
    t.fake.reads[0]?.result.error(refusal(404, `notification ${n.id}`));
    t.detect();
    expect(tab.root.querySelector('[role="alert"]')?.textContent).toContain(`notification ${n.id}`);
    expect(panel.root.querySelector('[data-node="notifications"] .badge')).not.toBeNull();
  });

  it('a story that was given to somebody opens from the pane (EP-38.10)', () => {
    const t = setup();
    const tab = t.mount(NotificationsCollection, 'inbox/notifications');
    const subjectRef = { entityType: 'story', entityId: '01K00000000000000000000STR' };
    const n = { ...notification(), type: 'story.assigned', subjectRef };
    t.deliver({ notifications: [n], unreadCount: 1 });
    row(tab.root, n.id)!.click();
    t.detect();
    expect(tab.root.querySelector('button.open-asset')).toBeNull();
    (tab.root.querySelector('button.open-story') as HTMLButtonElement).click();
    expect(t.editors.activeTab()).toMatchObject({
      type: 'story',
      resourceId: subjectRef.entityId,
    });
  });
});

describe('MessagesCollection', () => {
  beforeEach(() => TestBed.resetTestingModule());

  it('lists the messages when the tab opens; New sends to users and #groups', () => {
    const t = setup();
    const tab = t.mount(MessagesCollection, 'inbox/messages');
    expect(t.fake.messageLists.length).toBe(1);
    t.fake.messageLists[0]?.next({ items: [], partial: false });
    t.detect();
    (tab.root.querySelector('button.new') as HTMLButtonElement).click();
    t.detect();
    const c = tab.fixture.componentInstance as unknown as {
      to: string;
      body: string;
      send(): void;
    };
    c.to = 'u2, #g-desk';
    c.body = 'Rundown at 6';
    c.send();
    expect(t.fake.sends[0]).toMatchObject({
      to: [
        { kind: 'user', id: 'u2' },
        { kind: 'group', id: 'g-desk' },
      ],
      body: 'Rundown at 6',
    });
    t.fake.sends[0]?.result.next({
      id: '01K000000000000000000000MS',
      channelId: 'ch12',
      from: 'u1',
      to: [{ kind: 'user', id: 'u2' }],
      body: 'Rundown at 6',
      sentAt: '2026-10-20T09:00:00.000Z',
    });
    t.detect();
    expect(row(tab.root, '01K000000000000000000000MS')?.textContent).toContain('inboxPanel.you');
    expect(tab.root.querySelector('.message .body')?.textContent).toBe('Rundown at 6');
  });
});

describe('PreferencesView', () => {
  beforeEach(() => TestBed.resetTestingModule());

  it('a mandatory type cannot be switched; a save sends the whole set over the version read', () => {
    const t = setup();
    const { root, fixture } = t.mount(PreferencesView);
    t.fake.prefLoads[0]?.next({
      version: 3,
      items: [
        { key: 'asset.approved', on: true, defaultOn: true, mandatory: false, chosen: false },
        { key: 'transcode.failed', on: false, defaultOn: true, mandatory: false, chosen: true },
        { key: 'asset.re-review-due', on: true, defaultOn: true, mandatory: true, chosen: false },
      ],
    });
    fixture.detectChanges();
    const boxes = [...root.querySelectorAll<HTMLInputElement>('.pref input')];
    expect(boxes.map((b) => [b.checked, b.disabled])).toEqual([
      [true, false],
      [false, false],
      [true, true],
    ]);
    boxes[0]!.checked = false;
    boxes[0]!.dispatchEvent(new Event('change'));
    fixture.detectChanges();
    (root.querySelector('button.save') as HTMLButtonElement).click();
    expect(t.fake.saves[0]).toMatchObject({
      version: 3,
      types: { 'transcode.failed': false, 'asset.approved': false },
    });
    // Saved elsewhere meanwhile: read again, never retried.
    t.fake.saves[0]?.result.error(conflict());
    fixture.detectChanges();
    expect(root.querySelector('[role=alert]')?.textContent).toContain(
      'inboxPanel.preferencesMoved',
    );
    expect(t.fake.prefLoads.length).toBe(2);
  });
});

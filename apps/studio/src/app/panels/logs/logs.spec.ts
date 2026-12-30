// The Logs & Analytics panel (Studio coverage of the logging service): the views each permission
// reveals, the log browse's filter and paging, an entry's way into its entity's history, the
// retention policy, and the History view itself.

import { TestBed } from '@angular/core/testing';
import { Subject } from 'rxjs';
import { beforeEach, describe, expect, it } from 'vitest';
import type {
  AuditPage,
  History,
  LogQuery,
  RetentionPolicy,
  RetentionPolicyInput,
} from '../../core/generated/logging.types.ts';
import { LocaleService } from '../../core/locale.service.ts';
import { LogsService } from '../../core/logs.service.ts';
import { SessionStore } from '../../core/session.store.ts';
import { changesOf } from '../../editors/history-values.ts';
import { HistoryView } from '../../editors/history-view.ts';
import { EditorStore } from '../../workbench/editor.store.ts';
import { LOGS_PERMISSIONS } from '../../workbench/panels.ts';
import { LOGS_VIEWS, LogsPanel } from '../logs-panel.ts';
import { LogCollection } from '../../editors/collection/logs/log-collection.ts';
import { logQuery, NO_LOG_FILTER } from './log.model.ts';
import { RetentionView } from './retention-view.ts';

class FakeLogs {
  readonly browses: Array<{ query: LogQuery; result: Subject<AuditPage> }> = [];
  readonly histories: Array<{ type: string; id: string; result: Subject<History> }> = [];
  readonly retentions: Subject<RetentionPolicy>[] = [];
  readonly puts: Array<{ input: RetentionPolicyInput; result: Subject<RetentionPolicy> }> = [];
  browse(query: LogQuery) {
    const result = new Subject<AuditPage>();
    this.browses.push({ query, result });
    return result;
  }
  history(type: string, id: string) {
    const result = new Subject<History>();
    this.histories.push({ type, id, result });
    return result;
  }
  retention() {
    const s = new Subject<RetentionPolicy>();
    this.retentions.push(s);
    return s;
  }
  putRetention(input: RetentionPolicyInput) {
    const result = new Subject<RetentionPolicy>();
    this.puts.push({ input, result });
    return result;
  }
}

class FakeLocale {
  locale = () => 'en';
  loading = () => false;
  t(key: string): string {
    return key;
  }
}

function setup() {
  const logs = new FakeLogs();
  TestBed.configureTestingModule({
    providers: [
      EditorStore,
      { provide: LogsService, useValue: logs },
      { provide: LocaleService, useClass: FakeLocale },
    ],
  });
  return { logs, editors: TestBed.inject(EditorStore) };
}

function signIn(permissions: string[]) {
  TestBed.inject(SessionStore).signIn({
    userId: 'u1',
    channelId: 'ch12',
    policy: {
      subjectId: 'u1',
      permVersion: 1,
      rules: [{ id: 'r', permissions, scope: { channelIds: ['ch12'] } }],
    },
  });
}

const event = (seq: number, over: Record<string, unknown> = {}) => ({
  messageId: `m${seq}`,
  channelId: 'ch12',
  seq,
  type: 'asset.created',
  occurredAt: '2026-11-30T10:00:00.000Z',
  actorKind: 'user' as const,
  actorId: 'u1',
  correlationId: `c${seq}`,
  payload: { assetId: 'a1' },
  prevHash: 'x',
  hash: 'y',
  ...over,
});

describe('LogsPanel', () => {
  beforeEach(() => {
    localStorage.clear();
    TestBed.resetTestingModule();
  });

  const leaves = (root: HTMLElement) =>
    [...root.querySelectorAll('[role=treeitem]')].map((t) => t.textContent?.trim());

  it('logs:read shows the log; compliance:admin adds retention; a leaf opens its tab', () => {
    const t = setup();
    signIn(['logs:read']);
    const fixture = TestBed.createComponent(LogsPanel);
    fixture.detectChanges();
    const root = fixture.nativeElement as HTMLElement;
    expect(leaves(root)).toEqual(['logs.view.log']);

    signIn(['logs:read', 'compliance:admin']);
    fixture.detectChanges();
    expect(leaves(root)).toEqual(['logs.view.log', 'logs.view.retention']);

    signIn(['compliance:admin']);
    fixture.detectChanges();
    expect(leaves(root)).toEqual(['logs.view.retention']);
    (root.querySelector('[data-node="retention"]') as HTMLElement).click();
    fixture.detectChanges();
    expect(t.editors.activeTab()).toMatchObject({
      type: 'collection',
      resourceId: 'logs/retention',
    });
    expect(root.querySelector('[aria-selected=true]')?.getAttribute('data-node')).toBe('retention');
  });
});

describe('the reports in the Logs & Analytics panel (EP-41.4)', () => {
  beforeEach(() => {
    localStorage.clear();
    TestBed.resetTestingModule();
  });

  it('activity needs ops:read, the reports analytics:read; they fold as one group', () => {
    const t = setup();
    signIn(['ops:read']);
    const fixture = TestBed.createComponent(LogsPanel);
    fixture.detectChanges();
    const root = fixture.nativeElement as HTMLElement;
    const nodes = () =>
      [...root.querySelectorAll('[role=treeitem]')].map(
        (n) => `${n.getAttribute('aria-level')} ${n.getAttribute('data-node')}`,
      );
    expect(nodes()).toEqual(['1 activity']);

    signIn(['logs:read', 'analytics:read']);
    fixture.detectChanges();
    expect(nodes()).toEqual([
      '1 log',
      '1 reports',
      '2 ingest-volume',
      '2 transcode-throughput',
      '2 restore-times',
      '2 user-activity',
    ]);
    (root.querySelector('[data-node="restore-times"]') as HTMLElement).click();
    expect(t.editors.activeTab()).toMatchObject({ resourceId: 'logs/restore-times' });
  });

  it('the panel and its route open for any view’s permission, and for no other', () => {
    expect([...LOGS_PERMISSIONS].sort()).toEqual(
      [...new Set(LOGS_VIEWS.flatMap((v) => v.permissions))].sort(),
    );
  });
});

function logGrid() {
  const fixture = TestBed.createComponent(LogCollection);
  fixture.componentRef.setInput('tabId', 'collection:logs/log');
  fixture.detectChanges();
  const root = fixture.nativeElement as HTMLElement;
  return {
    fixture,
    root,
    view: fixture.componentInstance as unknown as {
      query: { types: string; actorId: string; from: string };
      apply(): void;
      choose(e: unknown): void;
    },
    types: () =>
      [...root.querySelectorAll('tbody tr[data-row]')].map((tr) =>
        tr.querySelectorAll('td')[1]?.textContent?.trim(),
      ),
  };
}

describe('LogCollection', () => {
  beforeEach(() => TestBed.resetTestingModule());

  it('browses newest first, sends only the filters given, and pages on the cursor', () => {
    const t = setup();
    const g = logGrid();
    expect(t.logs.browses[0]?.query).toEqual({ limit: 50 });
    t.logs.browses[0]!.result.next({ items: [event(9), event(8)], nextCursor: 8 });
    g.fixture.detectChanges();
    expect(g.types()).toEqual(['asset.created', 'asset.created']);

    (g.root.querySelector('button.more') as HTMLButtonElement).click();
    expect(t.logs.browses[1]?.query).toEqual({ limit: 50, before: 8 });
    t.logs.browses[1]!.result.next({ items: [event(7)] });
    g.fixture.detectChanges();
    expect(g.types()).toHaveLength(3);
    expect(g.root.querySelector('button.more')).toBeNull(); // the log ran out

    g.view.query.types = ' audit.recorded, asset.created ,';
    g.view.query.actorId = ' u2 ';
    g.view.query.from = '2026-11-30T09:00';
    g.view.apply();
    const q = t.logs.browses[2]!.query;
    expect(q.types).toEqual(['audit.recorded', 'asset.created']);
    expect(q.actorId).toBe('u2');
    expect(q.from).toBe(new Date('2026-11-30T09:00').toISOString());
    expect('correlationId' in q).toBe(false);
    expect(logQuery(NO_LOG_FILTER)).toEqual({ limit: 50 });
  });

  it('an audit record, in the pane, opens its entity’s history; its correlation id filters to its request', () => {
    const t = setup();
    const g = logGrid();
    t.logs.browses[0]!.result.next({
      items: [
        event(3, {
          type: 'audit.recorded',
          correlationId: 'corr-1',
          payload: { entityType: 'asset', entityId: 'a/1', action: 'asset.updated', revision: 4 },
        }),
      ],
    });
    g.fixture.detectChanges();
    expect(g.root.querySelector('tbody tr[data-row="m3"]')?.textContent).toContain('#4');
    (g.root.querySelector('tbody tr[data-row="m3"]') as HTMLElement).click();
    g.fixture.detectChanges();
    expect(g.root.querySelector('.payload')?.textContent).toContain('asset.updated');
    (g.root.querySelector('button.history') as HTMLButtonElement).click();
    const tab = t.editors.layout().groups.flatMap((gr) => gr.tabs)[0]!;
    expect(tab).toMatchObject({ type: 'history', resourceId: 'asset/a/1' });

    (g.root.querySelector('button.correlation') as HTMLButtonElement).click();
    expect(t.logs.browses.at(-1)?.query).toEqual({ limit: 50, correlationId: 'corr-1' });
  });

  it('a 503 says the index is catching up, not that the log is down', () => {
    const t = setup();
    const g = logGrid();
    t.logs.browses[0]!.result.error({ status: 503 });
    g.fixture.detectChanges();
    expect(g.root.querySelector('.error')?.textContent).toContain('logs.indexing');
  });
});

describe('RetentionView', () => {
  beforeEach(() => TestBed.resetTestingModule());

  const policy = (over: Partial<RetentionPolicy> = {}): RetentionPolicy => ({
    channelId: 'ch12',
    hotDays: 30,
    coldDays: 365,
    legalHold: false,
    version: 0,
    updatedAt: '',
    updatedBy: '',
    defaults: true,
    ...over,
  });

  it('says when the defaults are in force, and saves the policy whole as numbers', () => {
    const t = setup();
    const fixture = TestBed.createComponent(RetentionView);
    fixture.detectChanges();
    t.logs.retentions[0]!.next(policy());
    fixture.detectChanges();
    const root = fixture.nativeElement as HTMLElement;
    expect(root.textContent).toContain('retention.defaults');
    const view = fixture.componentInstance as unknown as {
      hotDays: number | string;
      legalHold: boolean;
      save(): void;
    };
    view.hotDays = '45';
    view.legalHold = true;
    view.save();
    expect(t.logs.puts[0]?.input).toEqual({ hotDays: 45, coldDays: 365, legalHold: true });
    t.logs.puts[0]!.result.next(
      policy({ hotDays: 45, legalHold: true, version: 1, defaults: false, updatedBy: 'u1' }),
    );
    fixture.detectChanges();
    expect(root.textContent).toContain('retention.saved');
    expect(root.textContent).toContain('v1');
  });

  it('refuses a value outside its bounds before sending it', () => {
    const t = setup();
    const fixture = TestBed.createComponent(RetentionView);
    fixture.detectChanges();
    t.logs.retentions[0]!.next(policy());
    const view = fixture.componentInstance as unknown as { hotDays: number; save(): void };
    view.hotDays = 0;
    view.save();
    expect(t.logs.puts).toHaveLength(0);
  });
});

describe('HistoryView', () => {
  beforeEach(() => TestBed.resetTestingModule());

  it('shows revisions newest first, each field before and after', () => {
    const t = setup();
    const fixture = TestBed.createComponent(HistoryView);
    fixture.componentRef.setInput('entityType', 'asset');
    fixture.componentRef.setInput('entityId', 'a1');
    fixture.detectChanges();
    expect(t.logs.histories[0]).toMatchObject({ type: 'asset', id: 'a1' });
    t.logs.histories[0]!.result.next({
      entityType: 'asset',
      entityId: 'a1',
      revisions: [
        {
          revision: 1,
          action: 'asset.created',
          at: '2026-11-30T09:00:00.000Z',
          actorId: 'u1',
          messageId: 'm1',
          delta: { title: { after: 'Clip' } },
        },
        {
          revision: 2,
          action: 'asset.updated',
          at: '2026-11-30T10:00:00.000Z',
          actorId: 'u2',
          messageId: 'm2',
          delta: { title: { before: 'Clip', after: 'Final cut' }, tags: { before: ['a'] } },
        },
      ],
    });
    fixture.detectChanges();
    const root = fixture.nativeElement as HTMLElement;
    const revisions = [...root.querySelectorAll('.revision')];
    expect(revisions.map((r) => r.getAttribute('data-revision'))).toEqual(['2', '1']);
    const rows = [...revisions[0]!.querySelectorAll('tbody tr')].map((tr) =>
      [...tr.children].map((c) => c.textContent?.trim()),
    );
    expect(rows).toEqual([
      ['tags', '["a"]', 'history.removed'],
      ['title', 'Clip', 'Final cut'],
    ]);
  });

  it('a 403 says the history is not the caller’s to read', () => {
    const t = setup();
    const fixture = TestBed.createComponent(HistoryView);
    fixture.componentRef.setInput('entityType', 'user');
    fixture.componentRef.setInput('entityId', 'u9');
    fixture.detectChanges();
    t.logs.histories[0]!.result.error({ status: 403 });
    fixture.detectChanges();
    expect((fixture.nativeElement as HTMLElement).textContent).toContain('history.forbidden');
  });

  it('renders values as text: strings bare, everything else as JSON', () => {
    expect(changesOf({ b: { before: 1, after: null }, a: { after: { x: true } } })).toEqual([
      { field: 'a', after: '{"x":true}' },
      { field: 'b', before: '1', after: 'null' },
    ]);
  });
});

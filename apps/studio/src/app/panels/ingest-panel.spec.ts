// EP-20.3 — the Ingest/Import panel.
//
// Written while the panel was `available: false` (RIM did not exist), which is precisely why it
// needed a spec: nothing else exercised it for months. What it got wrong was reading the contract
// — three fields the contract leaves OPTIONAL were typed required in a hand-written "generated"
// file, so the panel rendered "NaN GB" and a raw undefined against a perfectly valid response.
// Since EP-15.6 the queue is a PAGE (`{ items, nextCursor }`), like every list on the platform.
// Since #768 the panel is the upload and a tree; the queue is a collection tab of its own.

import { TestBed } from '@angular/core/testing';
import { Announcer } from '../core/announcer.ts';
import { Subject } from 'rxjs';
import { beforeEach, describe, expect, it } from 'vitest';
import type { IngestJob, IngestQueuePage, Recorder, Watcher } from '../core/generated/rim.types.ts';
import { IngestService } from '../core/ingest.service.ts';
import { LocaleService } from '../core/locale.service.ts';
import { PermissionService } from '../core/permission.service.ts';
import type { Transfer } from '../core/transfer.store.ts';
import { UploadService } from '../core/upload.service.ts';
import { RecordersService } from '../core/recorders.service.ts';
import { WatchersService } from '../core/watchers.service.ts';
import { CategoriesService } from '../core/categories.service.ts';
import { TransferStore } from '../core/transfer.store.ts';
import { QueueCollection } from '../editors/collection/ingest/queue-collection.ts';
import {
  formatSize,
  formatTech,
  NO_SOURCE_NAMES,
  sourceLabel,
} from '../editors/collection/ingest/job.model.ts';
import { EditorStore } from '../workbench/editor.store.ts';
import { IngestPanel } from './ingest-panel.ts';
import { failureIn, refusal } from '../testing/refusal.ts';

const job = (over: Partial<IngestJob> = {}): IngestJob => ({
  id: '01ABC',
  channelId: 'ch12',
  source: 'watch/news',
  state: 'quarantined',
  sizeBytes: 1024,
  createdAt: '2026-09-14T12:00:00.000Z',
  updatedAt: '2026-09-14T12:00:00.000Z',
  version: 1,
  ...over,
});

/**
 * A job the contract allows and the old types did not: detected, not yet sized or sourced.
 *
 * Written as a literal rather than `job({ sizeBytes: undefined })` because
 * `exactOptionalPropertyTypes` is on — an absent key and a key holding `undefined` are different
 * statements, and only the absent one is what RIM would actually send.
 */
const unsizedJob: IngestJob = {
  id: '01DEF',
  channelId: 'ch12',
  state: 'detected',
  createdAt: '2026-09-14T12:00:00.000Z',
  updatedAt: '2026-09-14T12:00:00.000Z',
  version: 1,
};

class FakeIngest {
  listCalls: { limit?: number; cursor?: string }[] = [];
  lists: Subject<IngestQueuePage>[] = [];
  accepts: Subject<IngestJob>[] = [];
  rejectCalls: { id: string; reason: string }[] = [];
  rejects: Subject<IngestJob>[] = [];

  list(options: { limit?: number; cursor?: string } = {}) {
    this.listCalls.push(options);
    const subject = new Subject<IngestQueuePage>();
    this.lists.push(subject);
    return subject;
  }
  accept(_id: string) {
    const subject = new Subject<IngestJob>();
    this.accepts.push(subject);
    return subject;
  }
  reject(id: string, reason: string) {
    this.rejectCalls.push({ id, reason });
    const subject = new Subject<IngestJob>();
    this.rejects.push(subject);
    return subject;
  }
}

class FakeLocale {
  locale = () => 'en';
  loading = () => false;
  t(key: string): string {
    return key;
  }
}

/** The uploader: records what it was handed, and settles each transfer when the test says. */
class FakeUploads {
  started: { file: File; settle: (t: Transfer) => void }[] = [];
  start(file: File): Promise<Transfer> {
    return new Promise((settle) => this.started.push({ file, settle }));
  }
}

/**
 * The panel's own template gates on `ingest:*`; most tests drive the class, not the gate, and
 * hold everything. `withoutAdmin` is the operator who may review but not administer sources.
 */
class FakePermissions {
  denied = new Set<string>();
  can(permission: string): boolean {
    return !this.denied.has(permission);
  }
}

/** Always faked: the panel lists recorders when it may (EP-39), for the same reason. */
class FakeRecorders {
  lists: Subject<Recorder[]>[] = [];
  status() {
    return new Subject();
  }
  list() {
    const subject = new Subject<Recorder[]>();
    this.lists.push(subject);
    return subject;
  }
}

/** Always faked: the panel lists watchers when it may, and a real client would really call. */
class FakeWatchers {
  lists: Subject<Watcher[]>[] = [];
  list() {
    const subject = new Subject<Watcher[]>();
    this.lists.push(subject);
    return subject;
  }
}

const watcher = (over: Partial<Watcher> = {}): Watcher => ({
  id: '01WATCHER0000000000000000A',
  channelId: 'ch12',
  name: 'Playout drops',
  path: 'playout',
  settleSeconds: 10,
  afterPickup: 'delete',
  enabled: true,
  createdBy: 'admin',
  createdAt: '2026-09-26T10:00:00.000Z',
  updatedAt: '2026-09-26T10:00:00.000Z',
  version: 1,
  ...over,
});

function configure(options: { withoutAdmin?: boolean } = {}) {
  localStorage.clear();
  const fake = new FakeIngest();
  const uploads = new FakeUploads();
  const watchers = new FakeWatchers();
  const recorders = new FakeRecorders();
  const permissions = new FakePermissions();
  if (options.withoutAdmin) permissions.denied.add('ingest:admin');
  TestBed.configureTestingModule({
    providers: [
      EditorStore,
      { provide: IngestService, useValue: fake },
      { provide: UploadService, useValue: uploads },
      { provide: WatchersService, useValue: watchers },
      { provide: RecordersService, useValue: recorders },
      { provide: CategoriesService, useValue: { list: () => new Subject() } },
      { provide: LocaleService, useClass: FakeLocale },
      { provide: PermissionService, useValue: permissions },
    ],
  });
  return { fake, uploads, watchers, recorders, editors: TestBed.inject(EditorStore) };
}

function queue(options: { withoutAdmin?: boolean } = {}) {
  const t = configure(options);
  const fixture = TestBed.createComponent(QueueCollection);
  fixture.componentRef.setInput('tabId', 'collection:ingest/queue');
  fixture.detectChanges();
  const root = fixture.nativeElement as HTMLElement;
  const ids = () =>
    [...root.querySelectorAll('tbody tr[data-row]')].map((r) => r.getAttribute('data-row'));
  const choose = (id: string) => {
    (root.querySelector(`tbody tr[data-row="${id}"]`) as HTMLElement).click();
    fixture.detectChanges();
  };
  return { ...t, fixture, root, ids, choose };
}

/** A `change` on a file input whose files are these — jsdom lets the list be set this way. */
function picked(files: File[]): Event {
  const input = document.createElement('input');
  input.type = 'file';
  Object.defineProperty(input, 'files', { value: files });
  const event = new Event('change');
  Object.defineProperty(event, 'target', { value: input });
  return event;
}

const t = (k: string) => k;

describe('ingest job model', () => {
  it('a job with no size yet reads as unknown, not as NaN', () => {
    // rim.yaml requires only id, channelId and state: a `detected` job exists before the watcher
    // has finished sizing the file. `undefined / 1024**3` is NaN, and "NaN GB" is a bug report
    // from the operator, not a size.
    expect(formatSize(undefined)).toBe('—');
    expect(formatSize(0)).toBe('0 B');
    expect(formatSize(2048)).toBe('2.0 KB');
    expect(formatSize(5 * 1024 * 1024)).toBe('5.0 MB');
    expect(formatSize(3 * 1024 ** 3)).toBe('3.0 GB');
  });

  it('what the probe read is one line, with only what is known', () => {
    expect(
      formatTech({
        container: 'mxf',
        videoCodec: 'mpeg2video',
        width: 1920,
        height: 1080,
        aspectRatio: '16:9',
        frameRate: 25,
        audioCodec: 'pcm_s24le',
        audioChannels: 2,
        durationSec: 12.5,
      }),
    ).toBe('mxf · mpeg2video 1920×1080 16:9 25 fps · pcm_s24le 2ch · 12.5 s');
    // Audio only: no picture segment at all, not a row of dashes.
    expect(
      formatTech({ container: 'wav', audioCodec: 'pcm_s16le', audioChannels: 1, durationSec: 1 }),
    ).toBe('wav · pcm_s16le 1ch · 1 s');
    expect(formatTech({})).toBe('');
  });

  it("names a job's source: the web upload, a watcher or recorder by name — or by kind when it is not listed", () => {
    const w = watcher();
    const names = {
      watchers: new Map([[w.id, w.name]]),
      recorders: new Map([['01REC', 'Channel 1 air']]),
    };
    expect(sourceLabel(job({ sourceKind: 'upload', source: 'upload' }), names, t)).toBe(
      'ingest.source.upload',
    );
    expect(sourceLabel(job({ sourceKind: 'watch', source: w.id }), names, t)).toBe('Playout drops');
    expect(sourceLabel(job({ sourceKind: 'watch', source: '01GONE' }), names, t)).toBe(
      'ingest.source.watch',
    );
    expect(sourceLabel(job({ sourceKind: 'recorder', source: '01REC' }), names, t)).toBe(
      'Channel 1 air',
    );
    expect(sourceLabel(job({ sourceKind: 'recorder', source: '01OTHER' }), names, t)).toBe(
      'ingest.source.recorder',
    );
    expect(sourceLabel(job({ sourceKind: 'watch', source: w.id }), NO_SOURCE_NAMES, t)).toBe(
      'ingest.source.watch',
    );
  });
});

describe('IngestPanel', () => {
  beforeEach(() => TestBed.resetTestingModule());

  it('an administrator gets Watchers, Recorders and Rules leaves; an operator the queue only', () => {
    const admin = configure();
    const fixture = TestBed.createComponent(IngestPanel);
    fixture.detectChanges();
    const root = fixture.nativeElement as HTMLElement;
    const leaves = () =>
      [...root.querySelectorAll('[role=treeitem]')].map((r) => r.getAttribute('data-node'));
    expect(leaves()).toEqual(['queue', 'watchers', 'recorders', 'rules']);
    (root.querySelector('[data-node="watchers"]') as HTMLElement).click();
    expect(admin.editors.activeTab()).toMatchObject({
      type: 'collection',
      resourceId: 'ingest/watchers',
    });

    TestBed.resetTestingModule();
    configure({ withoutAdmin: true });
    const plain = TestBed.createComponent(IngestPanel);
    plain.detectChanges();
    expect(
      [...(plain.nativeElement as HTMLElement).querySelectorAll('[role=treeitem]')].map((r) =>
        r.getAttribute('data-node'),
      ),
    ).toEqual(['queue']);
  });

  it('picking files hands each to the uploader and opens the queue', () => {
    const t = configure();
    const fixture = TestBed.createComponent(IngestPanel);
    fixture.detectChanges();
    const a = new File([new Uint8Array(3)], 'a.mxf');
    const b = new File([new Uint8Array(3)], 'b.mxf');
    (fixture.componentInstance as unknown as { onFilesPicked(e: Event): void }).onFilesPicked(
      picked([a, b]),
    );
    expect(t.uploads.started.map((s) => s.file.name)).toEqual(['a.mxf', 'b.mxf']);
    expect(t.editors.activeTab()).toMatchObject({ type: 'collection', resourceId: 'ingest/queue' });
  });
});

describe('QueueCollection', () => {
  beforeEach(() => TestBed.resetTestingModule());

  it('loads the queue and shows each job’s state; a job with no size yet is "—", not NaN', () => {
    const q = queue();
    expect(q.fake.listCalls).toEqual([{ limit: 100 }]);
    q.fake.lists[0]?.next({ items: [job(), unsizedJob] });
    q.fixture.detectChanges();
    expect(q.ids()).toEqual(['01ABC', '01DEF']);
    expect(q.root.querySelector('tbody tr[data-row="01DEF"]')?.textContent).toContain('—');
    expect(
      q.root.querySelector('tbody tr[data-row="01ABC"] [data-tone=warning]')?.textContent,
    ).toContain('ingest.state.quarantined');
  });

  it('accepting, in the pane, splices the returned job in rather than refetching the whole queue', () => {
    const q = queue();
    q.fake.lists[0]?.next({ items: [job(), job({ id: '01DEF' })] });
    q.fixture.detectChanges();
    q.choose('01ABC');
    (q.root.querySelector('button.accept') as HTMLButtonElement).click();
    q.fake.accepts[0]?.next(job({ state: 'accepted' }));
    q.fixture.detectChanges();
    expect(q.root.querySelector('tbody tr[data-row="01ABC"]')?.textContent).toContain(
      'ingest.state.accepted',
    );
    expect(q.fake.listCalls).toHaveLength(1);
    expect(q.root.querySelector('button.accept')).toBeNull(); // no longer held
    expect(TestBed.inject(Announcer).message()).toBe('ingest.done.accepted');
  });

  it('a decision RIM refuses says which, and why (EP-45.14)', () => {
    const q = queue();
    q.fake.lists[0]?.next({ items: [job()] });
    q.fixture.detectChanges();
    q.choose('01ABC');
    (q.root.querySelector('button.accept') as HTMLButtonElement).click();
    const decided = 'ingest job 01ABC is rejected, not quarantined';
    q.fake.accepts[0]!.error(refusal(409, decided));
    q.fixture.detectChanges();
    expect(failureIn(q.root)).toEqual({ what: 'ingest.acceptError', why: [decided] });

    const view = q.fixture.componentInstance as unknown as {
      reason: string;
      reject(j: IngestJob): void;
    };
    view.reason = 'x'.repeat(1001);
    view.reject(job());
    q.fixture.detectChanges();
    expect(failureIn(q.root), 'the next decision starts clean').toBeNull();
    q.fake.rejects[0]!.error(refusal(422, 'reason must be 1..1000 characters'));
    q.fixture.detectChanges();
    expect(failureIn(q.root)).toEqual({
      what: 'ingest.rejectError',
      why: ['reason must be 1..1000 characters'],
    });
    expect(view.reason, 'what was typed is kept').toHaveLength(1001);
  });

  it('rejecting carries the operator’s reason through to the service', () => {
    const q = queue();
    q.fake.lists[0]?.next({ items: [job()] });
    q.fixture.detectChanges();
    q.choose('01ABC');
    const view = q.fixture.componentInstance as unknown as {
      reason: string;
      reject(j: IngestJob): void;
    };
    view.reason = ' wrong aspect ratio ';
    view.reject(job());
    expect(q.fake.rejectCalls).toEqual([{ id: '01ABC', reason: 'wrong aspect ratio' }]);
    q.fake.rejects[0]?.next(job({ state: 'rejected', reason: 'wrong aspect ratio' }));
    q.fixture.detectChanges();
    expect(q.root.querySelector('.job-reason')?.textContent).toContain('wrong aspect ratio');
  });

  it('a registered job opens its asset — the asset id is the job id — as a tab (EP-15.5)', () => {
    const q = queue();
    q.fake.lists[0]?.next({
      items: [
        job({ state: 'registered', assetId: '01ASSETREGISTERED000000001', filename: 'news.mov' }),
      ],
    });
    q.fixture.detectChanges();
    q.choose('01ABC');
    (q.root.querySelector('button.job-asset') as HTMLButtonElement).click();
    expect(q.editors.activeTab()).toMatchObject({
      type: 'asset',
      resourceId: '01ASSETREGISTERED000000001',
      title: 'news.mov',
    });
  });

  it('a failed load says so without leaving the grid on "loading"', () => {
    const q = queue();
    q.fake.lists[0]?.error(new Error('502 upstream "rim" unreachable'));
    q.fixture.detectChanges();
    expect(q.root.querySelector('[role=alert]')?.textContent).toContain('admin.loadError');
  });

  it('a transfer that settles with a job — started anywhere — joins the grid once; a newer version replaces it', () => {
    const q = queue();
    q.fake.lists[0]?.next({ items: [job()] });
    q.fixture.detectChanges();
    const transfers = TestBed.inject(TransferStore);
    const a = transfers.add({ name: 'b.mxf', sizeBytes: 3 });
    transfers.update(a.id, { state: 'done', job: job({ id: '01NEW', state: 'accepted' }) });
    const b = transfers.add({ name: 'a.mxf', sizeBytes: 3 });
    transfers.update(b.id, { state: 'cancelled' }); // no job to add
    q.fixture.detectChanges();
    expect(q.ids()).toEqual(['01NEW', '01ABC']);
    transfers.update(a.id, { job: job({ id: '01NEW', state: 'registered', version: 2 }) });
    q.fixture.detectChanges();
    expect(q.ids()).toEqual(['01NEW', '01ABC']);
    expect(q.root.querySelector('tbody tr[data-row="01NEW"]')?.textContent).toContain(
      'ingest.state.registered',
    );
    expect(q.fake.listCalls).toHaveLength(1);
  });

  it('names sources only when it may list them: an operator without ingest:admin does not ask', () => {
    const admin = queue();
    expect(admin.watchers.lists).toHaveLength(1);
    expect(admin.recorders.lists).toHaveLength(1);
    TestBed.resetTestingModule();
    const operator = queue({ withoutAdmin: true });
    expect(operator.watchers.lists).toHaveLength(0);
  });
});

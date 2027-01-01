// Inbound feeds in Studio (EP-32.7): the form's body is what Integration is sent, whole; its 422
// lands under the control or the mapping ROW it names, its 409 above the form; the preview runs the
// mapping AS EDITED; a new feed is created disabled and opens as its own tab; the activity reads
// runs and the delivery log, narrows the log to a run, and pages it. EP-38.5: a feed's items become
// assets or wires, and a mapping can start from a ready-made one.

import { TestBed } from '@angular/core/testing';
import { Subject } from 'rxjs';
import { beforeEach, describe, expect, it } from 'vitest';
import { FeedsService, type DeliveryQuery } from '../core/feeds.service.ts';
import type {
  DeliveryPage,
  FeedRun,
  FeedTemplate,
  InboundFeed,
  InboundFeedInput,
  MappingPreview,
  MappingPreviewRequest,
} from '../core/generated/integration.types.ts';
import { LocaleService } from '../core/locale.service.ts';
import { SessionStore } from '../core/session.store.ts';
import { rulesIn } from '../core/refusals.model.ts';
import { FeedsPanel } from '../panels/feeds-panel.ts';
import { EditorStore } from '../workbench/editor.store.ts';
import { FeedActivity } from './feed-activity.ts';
import { FeedEditor } from './feed-editor.ts';
import {
  draftOf,
  emptyRow,
  KNOWN_TARGETS,
  inputOf,
  mappingOf,
  missingTargets,
  placeFeedProblems,
  starterRows,
  transformOf,
  withTemplate,
} from './feed.model.ts';

const ID = '01FEED00000000000000000000';
const RUN = '01RUN000000000000000000000';

const mapping = {
  items: '/rss/channel/item',
  key: 'guid',
  fields: [
    { source: 'title', target: 'title', transform: { kind: 'trim' as const } },
    { target: 'mediaType', transform: { kind: 'default' as const, value: 'document' } },
    { target: 'fileType', transform: { kind: 'default' as const, value: 'xml' } },
    {
      source: 'pubDate',
      target: 'productionDate',
      transform: { kind: 'date' as const, format: 'rfc-2822' },
    },
  ],
};

const stored = (over: Partial<InboundFeed> = {}): InboundFeed => ({
  id: ID,
  channelId: 'ch12',
  name: 'Wire',
  format: 'xml',
  source: { url: 'https://wire.example.com/rss' },
  mapping,
  schedule: { everyMinutes: 15 },
  enabled: true,
  version: 3,
  createdBy: 'admin',
  createdAt: '2026-12-05T10:00:00.000Z',
  updatedAt: '2026-12-05T10:00:00.000Z',
  ...over,
});

const TEMPLATE: FeedTemplate = {
  id: 'ninjs-1',
  name: 'IPTC ninjs 1.x',
  format: 'json',
  targetType: 'wire',
  mapping: {
    items: '$',
    fields: [
      { source: '$.body_html', target: 'body', transform: { kind: 'html' } },
      { source: '$.headline', target: 'headline', transform: { kind: 'trim' } },
    ],
  },
};

const run = (over: Partial<FeedRun> = {}): FeedRun => ({
  id: RUN,
  channelId: 'ch12',
  feedId: ID,
  feedVersion: 3,
  trigger: 'manual',
  state: 'succeeded',
  attempt: 1,
  notBefore: '2026-12-05T10:00:00.000Z',
  createdAt: '2026-12-05T10:00:00.000Z',
  itemCount: 3,
  itemsNew: 2,
  itemsDuplicate: 1,
  itemsWithProblems: 0,
  revision: 3,
  ...over,
});

const page = (over: Partial<DeliveryPage> = {}): DeliveryPage => ({
  items: [
    {
      feedId: ID,
      itemKey: 'guid-1',
      channelId: 'ch12',
      assetId: '01ASSET0000000000000000000',
      runId: RUN,
      firstSeenAt: '2026-12-05T10:00:01.000Z',
      status: 'created',
      settledAt: '2026-12-05T10:00:02.000Z',
    },
    {
      feedId: ID,
      itemKey: 'guid-2',
      channelId: 'ch12',
      assetId: '01ASSET0000000000000000001',
      runId: RUN,
      firstSeenAt: '2026-12-05T10:00:01.000Z',
      status: 'rejected',
      problems: ['genre: "Comedy" names no live term in the genre vocabulary'],
    },
  ],
  counts: { announced: 0, created: 1, rejected: 1 },
  ...over,
});

class FakeFeeds {
  readonly lists: Subject<InboundFeed[]>[] = [];
  readonly gets: Subject<InboundFeed>[] = [];
  readonly creates: { body: InboundFeedInput; result: Subject<InboundFeed> }[] = [];
  readonly replaces: {
    id: string;
    body: InboundFeedInput;
    version: number;
    result: Subject<InboundFeed>;
  }[] = [];
  readonly previews: { body: MappingPreviewRequest; result: Subject<MappingPreview> }[] = [];
  readonly templatesAsked: Subject<FeedTemplate[]>[] = [];
  readonly runsAsked: { id: string; result: Subject<FeedRun[]> }[] = [];
  readonly runNows: { id: string; result: Subject<FeedRun> }[] = [];
  readonly logs: { id: string; query: DeliveryQuery; result: Subject<DeliveryPage> }[] = [];
  list() {
    const s = new Subject<InboundFeed[]>();
    this.lists.push(s);
    return s;
  }
  get() {
    const s = new Subject<InboundFeed>();
    this.gets.push(s);
    return s;
  }
  create(body: InboundFeedInput) {
    const result = new Subject<InboundFeed>();
    this.creates.push({ body, result });
    return result;
  }
  replace(id: string, body: InboundFeedInput, version: number) {
    const result = new Subject<InboundFeed>();
    this.replaces.push({ id, body, version, result });
    return result;
  }
  templates() {
    const s = new Subject<FeedTemplate[]>();
    this.templatesAsked.push(s);
    return s;
  }
  preview(body: MappingPreviewRequest) {
    const result = new Subject<MappingPreview>();
    this.previews.push({ body, result });
    return result;
  }
  runs(id: string) {
    const result = new Subject<FeedRun[]>();
    this.runsAsked.push({ id, result });
    return result;
  }
  run(id: string) {
    const result = new Subject<FeedRun>();
    this.runNows.push({ id, result });
    return result;
  }
  deliveries(id: string, query: DeliveryQuery = {}) {
    const result = new Subject<DeliveryPage>();
    this.logs.push({ id, query, result });
    return result;
  }
}

function configure(permissions: string[] = ['feed:admin']) {
  TestBed.configureTestingModule({
    providers: [
      EditorStore,
      { provide: FeedsService, useValue: new FakeFeeds() },
      { provide: LocaleService, useValue: { t: (k: string) => k, locale: () => 'en-US' } },
    ],
  });
  TestBed.inject(SessionStore).signIn({
    userId: 'admin',
    channelId: 'ch12',
    policy: {
      subjectId: 'admin',
      permVersion: 1,
      rules: [{ id: 'r', permissions, scope: { channelIds: ['ch12'] } }],
    },
  });
  return {
    api: TestBed.inject(FeedsService) as unknown as FakeFeeds,
    editors: TestBed.inject(EditorStore),
  };
}

describe('feed form model', () => {
  it('round-trips, so opening a feed is not an edit', () => {
    const f = stored();
    expect(inputOf(draftOf(f))).toEqual({
      name: f.name,
      format: f.format,
      targetType: 'asset',
      source: f.source,
      mapping,
      schedule: { everyMinutes: 15 },
      enabled: true,
    });
  });

  it('a transform is sent with only the parameters its kind takes; a numeric default is a number', () => {
    const t = { ...emptyRow().transform, to: 'lower' as const, separator: ';', zone: '+03:30' };
    expect(transformOf({ ...t, kind: 'trim' }, 'title')).toEqual({ kind: 'trim' });
    expect(transformOf({ ...t, kind: 'case' }, 'title')).toEqual({ kind: 'case', to: 'lower' });
    expect(transformOf({ ...t, kind: 'split' }, 'tags')).toEqual({ kind: 'split', separator: ';' });
    expect(transformOf({ ...t, kind: 'date', format: 'yyyy-MM-dd' }, 'productionDate')).toEqual({
      kind: 'date',
      format: 'yyyy-MM-dd',
      zone: '+03:30',
    });
    expect(transformOf({ ...t, kind: 'default', value: '7' }, 'episodeNo')).toEqual({
      kind: 'default',
      value: 7,
    });
    expect(transformOf({ ...t, kind: 'default', value: '7' }, 'title')).toEqual({
      kind: 'default',
      value: '7',
    });
    expect(transformOf({ ...t, kind: 'default', value: '3' }, 'urgency')).toEqual({
      kind: 'default',
      value: 3,
    });
    expect(transformOf({ ...t, kind: '' }, 'title')).toBeUndefined();
  });

  it('a feed can say which language its media’s titles are in (EP-45.11)', () => {
    expect(KNOWN_TARGETS.asset).toContain('textLanguage');
    expect(KNOWN_TARGETS.wire, 'a wire has one language, and names it so').toContain('language');
  });

  it('no mapping is sent until the form has one; a constant row has no source', () => {
    const { mapping: _mapped, ...unmapped } = stored();
    const d = draftOf(unmapped);
    expect(mappingOf(d)).toBeUndefined();
    expect(inputOf(d)).not.toHaveProperty('mapping');
    const rows = starterRows('asset');
    expect(rows.map((r) => r.target)).toEqual(['title', 'mediaType', 'fileType']);
    expect(missingTargets({ ...d, rows: rows.slice(1) })).toEqual(['title']);
    expect(inputOf({ ...d, everyMinutes: null })).not.toHaveProperty('schedule');
    const constant = mappingOf({
      ...d,
      items: '/rss/channel/item',
      rows: [
        {
          ...emptyRow('mediaType'),
          transform: { ...emptyRow().transform, kind: 'default', value: 'document' },
        },
      ],
    });
    expect(constant?.fields[0]).toEqual({
      target: 'mediaType',
      transform: { kind: 'default', value: 'document' },
    });
  });

  it('a wire needs its headline only; a ready-made mapping brings its format and target along', () => {
    const d = draftOf(stored({ targetType: 'wire' }));
    expect(inputOf(d).targetType).toBe('wire');
    expect(starterRows('wire').map((r) => r.target)).toEqual(['headline']);
    expect(missingTargets(d)).toEqual(['headline']);
    const taken = withTemplate(draftOf(stored()), TEMPLATE);
    expect(missingTargets(taken)).toEqual([]);
    const { name, format, targetType, mapping: sent, schedule } = inputOf(taken);
    expect([name, format, targetType]).toEqual(['Wire', 'json', 'wire']);
    expect(sent).toEqual(TEMPLATE.mapping);
    expect(schedule).toEqual({ everyMinutes: 15 });
  });

  it("places Integration's problems by row, by control, or above the form — its text unchanged", () => {
    const placed = placeFeedProblems(
      rulesIn(
        [
          'name: must not be blank',
          'source.url: must be http or https',
          'targetType: must be one of asset, wire',
          'mapping.items: is required — the path to the items',
          'mapping.fields[2].transform.format: is required — a date is parsed with a STATED format',
          'mapping.fields[2].source: is not a path',
          'mapping.fields: title, mediaType and fileType must be mapped',
        ].join('; '),
      ),
    );
    expect(placed.fields['name']).toEqual(['name: must not be blank']);
    expect(placed.fields['source.url']).toEqual(['source.url: must be http or https']);
    expect(placed.fields['targetType']).toHaveLength(1);
    expect(placed.fields['mapping.items']).toHaveLength(1);
    expect(placed.rows[2]).toEqual([
      'mapping.fields[2].transform.format: is required — a date is parsed with a STATED format',
      'mapping.fields[2].source: is not a path',
    ]);
    expect(placed.general).toEqual([
      'mapping.fields: title, mediaType and fileType must be mapped',
    ]);
  });
});

describe('FeedsPanel', () => {
  beforeEach(() => TestBed.resetTestingModule());

  it('lists the feeds; creates a new one DISABLED and opens it; a refusal is shown as said', () => {
    const { api, editors } = configure();
    const fixture = TestBed.createComponent(FeedsPanel);
    fixture.detectChanges();
    api.lists[0]?.next([stored({ enabled: false })]);
    fixture.detectChanges();
    const root = fixture.nativeElement as HTMLElement;
    expect(root.querySelector('.list')?.textContent).toContain('wire.example.com');
    expect(root.querySelector('.list')?.textContent).toContain('feeds.disabled');

    const panel = fixture.componentInstance as unknown as {
      name: string;
      url: string;
      format: string;
      create(): void;
    };
    panel.name = ' Agency ';
    panel.url = ' https://agency.example.com/feed.json ';
    panel.format = 'json';
    panel.create();
    expect(api.creates[0]?.body).toEqual({
      name: 'Agency',
      format: 'json',
      source: { url: 'https://agency.example.com/feed.json' },
      enabled: false,
    });
    api.creates[0]?.result.next(stored({ id: '01AGENCY', name: 'Agency', enabled: false }));
    expect(editors.activeTab()?.type).toBe('feed');
    expect(editors.activeTab()?.resourceId).toBe('01AGENCY');

    panel.name = 'Bad';
    panel.url = 'ftp://x';
    panel.create();
    api.creates[1]?.result.error({
      status: 422,
      error: { message: 'source.url: must be http or https' },
    });
    fixture.detectChanges();
    expect(root.querySelector('[role=alert]')?.textContent).toContain('must be http or https');
  });

  it('offers no "new feed" without feed:admin', () => {
    configure(['feed:read']);
    const fixture = TestBed.createComponent(FeedsPanel);
    fixture.detectChanges();
    expect((fixture.nativeElement as HTMLElement).querySelector('details.new')).toBeNull();
  });
});

describe('FeedEditor', () => {
  beforeEach(() => TestBed.resetTestingModule());

  function open(permissions?: string[], feed = stored()) {
    const ctx = configure(permissions);
    const fixture = TestBed.createComponent(FeedEditor);
    fixture.componentRef.setInput('feedId', ID);
    fixture.componentRef.setInput('tabId', `feed:${ID}`);
    fixture.detectChanges();
    ctx.api.gets[0]?.next(feed);
    fixture.detectChanges();
    const editor = fixture.componentInstance as unknown as {
      set(key: string, value: unknown): void;
      setRow(i: number, patch: object): void;
      setTransform(i: number, patch: object): void;
      addRow(): void;
      save(): void;
      runPreview(): void;
      startMapping(): void;
      targets(): readonly string[];
      sample: { set(v: string): void };
      dirty(): boolean;
      readOnly(): boolean;
    };
    return { ...ctx, fixture, editor, root: fixture.nativeElement as HTMLElement };
  }

  it('saves the whole feed over its version; the edited row is what is sent', () => {
    const { api, editor } = open();
    expect(editor.dirty()).toBe(false);
    editor.setRow(0, { source: 'headline' });
    editor.set('everyMinutes', 60);
    expect(editor.dirty()).toBe(true);
    editor.save();
    expect(api.replaces[0]?.version).toBe(3);
    expect(api.replaces[0]?.body.mapping?.fields[0]).toEqual({
      source: 'headline',
      target: 'title',
      transform: { kind: 'trim' },
    });
    expect(api.replaces[0]?.body.schedule).toEqual({ everyMinutes: 60 });
    api.replaces[0]?.result.next(stored({ version: 4 }));
    expect(editor.dirty()).toBe(false);
  });

  it('puts a 422 under the row it names, and a 409 above the form', () => {
    const { api, editor, fixture, root } = open();
    editor.setTransform(3, { format: '' });
    editor.save();
    api.replaces[0]?.result.error({
      status: 422,
      error: {
        message:
          'mapping.fields[3].transform.format: is required — a date is parsed with a STATED format',
      },
    });
    fixture.detectChanges();
    const rowProblem = root.querySelector('tr.row-problem');
    expect(rowProblem?.textContent).toContain('mapping.fields[3].transform.format');

    editor.save();
    api.replaces[1]?.result.error({ status: 409, error: { message: 'version 3 is stale' } });
    fixture.detectChanges();
    expect(root.querySelector('p.error[role=alert]')?.textContent).toContain('feeds.stale');
  });

  it('previews the mapping AS EDITED over the pasted sample, and shows each item', () => {
    const { api, editor, fixture, root } = open();
    editor.setRow(0, { source: 'headline' });
    editor.sample.set('<rss><channel><item><headline>A</headline></item></channel></rss>');
    editor.runPreview();
    expect(api.previews[0]?.body.format).toBe('xml');
    expect(api.previews[0]?.body.targetType).toBe('asset');
    expect(api.previews[0]?.body.mapping.fields[0]?.source).toBe('headline');
    expect(api.replaces).toHaveLength(0);
    api.previews[0]?.result.next({
      itemCount: 1,
      shown: 1,
      items: [
        {
          index: 0,
          fields: { title: 'A', genre: { lookup: 'genre', label: 'Drama' } },
          problems: ['productionDate: no value'],
        },
      ],
    });
    fixture.detectChanges();
    const preview = root.querySelector('.preview')?.textContent ?? '';
    expect(preview).toContain('Drama (feeds.lookupIn genre)');
    expect(preview).toContain('productionDate: no value');
  });

  it('starts a mapping from nothing or from a ready-made one, and the preview says what it is for', async () => {
    const { mapping: _mapped, ...unmapped } = stored();
    const { api, editor, fixture, root } = open(undefined, unmapped);
    const picker = () => root.querySelector<HTMLSelectElement>('select[name=template]');
    expect(picker()).toBeNull();
    api.templatesAsked[0]?.next([TEMPLATE]);
    fixture.detectChanges();
    expect([...picker()!.options].map((o) => o.text.trim())).toEqual([
      'feeds.blank',
      TEMPLATE.name,
    ]);
    // A control inside a form is wired up a tick later.
    await fixture.whenStable();
    picker()!.value = TEMPLATE.id;
    picker()!.dispatchEvent(new Event('change'));
    editor.startMapping();
    fixture.detectChanges();
    expect(picker()).toBeNull();
    expect(editor.targets()).toContain('headline');
    editor.sample.set('{"headline":"H"}');
    editor.runPreview();
    expect(api.previews[0]?.body).toEqual({
      format: 'json',
      targetType: 'wire',
      mapping: TEMPLATE.mapping,
      sample: '{"headline":"H"}',
    });
    editor.save();
    expect(api.replaces[0]?.body).toMatchObject({ targetType: 'wire', mapping: TEMPLATE.mapping });
  });

  it('an empty mapping has the rows its target needs', () => {
    const { mapping: _mapped, ...unmapped } = stored();
    const { api, editor } = open(undefined, unmapped);
    api.templatesAsked[0]?.error({ status: 502 });
    editor.set('targetType', 'wire');
    editor.startMapping();
    editor.save();
    expect(api.replaces[0]?.body.mapping?.fields).toEqual([{ target: 'headline' }]);
  });

  it('is read-only without feed:admin — no save, no preview', () => {
    const { api, editor, root } = open(['feed:read']);
    expect(api.templatesAsked).toHaveLength(0);
    expect(editor.readOnly()).toBe(true);
    expect(root.querySelector('button[type=submit]')).toBeNull();
    expect(root.querySelector('textarea.sample')).toBeNull();
  });
});

describe('FeedActivity', () => {
  beforeEach(() => TestBed.resetTestingModule());

  function mount(feed: InboundFeed = stored(), permissions?: string[]) {
    const ctx = configure(permissions);
    const fixture = TestBed.createComponent(FeedActivity);
    fixture.componentRef.setInput('feed', feed);
    fixture.detectChanges();
    const activity = fixture.componentInstance as unknown as {
      runNow(): void;
      filterRun(id: string | null): void;
      filterStatus(s: string): void;
      more(): void;
    };
    return { ...ctx, fixture, activity, root: fixture.nativeElement as HTMLElement };
  }

  it('reads runs and the log; run now puts the queued run first', () => {
    const { api, activity, fixture, root } = mount();
    api.runsAsked[0]?.result.next([run()]);
    api.logs[0]?.result.next(page());
    fixture.detectChanges();
    expect(root.querySelector('.runs')?.textContent).toContain('feeds.runState.succeeded');
    expect(root.querySelector('.log')?.textContent).toContain('names no live term');
    expect(root.querySelector('.counts')?.textContent).toContain('feeds.status.created 1');

    activity.runNow();
    api.runNows[0]?.result.next(run({ id: '01RUN000000000000000000001', state: 'queued' }));
    fixture.detectChanges();
    expect(root.querySelector('.runs tbody tr')?.textContent).toContain('feeds.runState.queued');
  });

  it('narrows the log to a run or a status, and pages it with the cursor', () => {
    const { api, activity, fixture, root } = mount();
    api.logs[0]?.result.next(page({ next: 'CURSOR' }));
    activity.filterRun(RUN);
    expect(api.logs[1]?.query).toEqual({ limit: 50, runId: RUN });
    activity.filterStatus('rejected');
    expect(api.logs[2]?.query).toEqual({ limit: 50, runId: RUN, status: 'rejected' });
    api.logs[2]?.result.next(page({ next: 'CURSOR' }));
    activity.more();
    expect(api.logs[3]?.query).toEqual({
      limit: 50,
      runId: RUN,
      status: 'rejected',
      cursor: 'CURSOR',
    });
    api.logs[3]?.result.next(page());
    fixture.detectChanges();
    expect(root.querySelectorAll('.log li')).toHaveLength(4);
  });

  it('an item that became an asset opens it; a wire is no asset', () => {
    const { api, editors, fixture, root } = mount();
    const { assetId: _asset, ...item } = page().items[0]!;
    api.logs[0]?.result.next(page({ items: [{ ...item, wireId: '01WIRE' }, page().items[0]!] }));
    fixture.detectChanges();
    const links = root.querySelectorAll<HTMLButtonElement>('.log li button');
    expect(links).toHaveLength(1);
    links[0]!.click();
    expect(editors.activeTab()?.type).toBe('asset');
    expect(editors.activeTab()?.resourceId).toBe('01ASSET0000000000000000000');
  });

  it('says why a disabled or unmapped feed cannot run, and offers no run without the grant', () => {
    const disabled = mount(stored({ enabled: false }));
    const button = disabled.root.querySelector<HTMLButtonElement>('.row button:not(.link)');
    expect(button?.disabled).toBe(true);
    expect(disabled.root.textContent).toContain('feeds.notRunnable');
    TestBed.resetTestingModule();
    const reader = mount(stored(), ['feed:read']);
    expect(reader.root.textContent).not.toContain('feeds.runNow');
  });
});

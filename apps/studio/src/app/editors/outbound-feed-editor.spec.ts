// Outbound feeds in Studio (EP-37.12): the definition is sent whole with its fixed slug; a key's
// secret is shown ONCE — in the answer that issued it — and forgotten when dismissed; the list never
// carries one; a revoked key stays listed; a reader sees no keys at all.

import { TestBed } from '@angular/core/testing';
import { Subject } from 'rxjs';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type {
  DeliveryReceipt,
  FeedKey,
  IssuedFeedKey,
  OutboundFeed,
  OutboundFeedInput,
  PushState,
  ReceiptPage,
} from '../core/generated/integration.types.ts';
import { CategoriesService } from '../core/categories.service.ts';
import type { Category } from '../core/generated/mam.types.ts';
import { LocaleService } from '../core/locale.service.ts';
import { expectAccessible } from '../testing/accessible.ts';
import { OutboundFeedsService } from '../core/outbound-feeds.service.ts';
import { SessionStore } from '../core/session.store.ts';
import { EditorStore } from '../workbench/editor.store.ts';
import { of } from 'rxjs';
import { OutboundFeedEditor, draftOf, inputOf } from './outbound-feed-editor.ts';

const ID = '01OUT000000000000000000000';
const SECRET = `afk_${'S'.repeat(43)}`;

const feed = (over: Partial<OutboundFeed> = {}): OutboundFeed => ({
  id: ID,
  channelId: 'ch12',
  name: 'EPG for Partner A',
  slug: 'partner-a-epg',
  kind: 'epg-xmltv',
  enabled: true,
  version: 2,
  createdBy: 'admin',
  createdAt: '2026-12-10T10:00:00.000Z',
  updatedAt: '2026-12-10T10:00:00.000Z',
  ...over,
});

const key = (over: Partial<FeedKey> = {}): FeedKey => ({
  id: '01KEY000000000000000000000',
  feedId: ID,
  channelId: 'ch12',
  prefix: 'SSSSSSSS',
  createdBy: 'admin',
  createdAt: '2026-12-10T10:05:00.000Z',
  ...over,
});

class FakeOutbound {
  readonly gets: Subject<OutboundFeed>[] = [];
  readonly keyLists: Subject<FeedKey[]>[] = [];
  readonly replaces: { body: OutboundFeedInput; version: number; result: Subject<OutboundFeed> }[] =
    [];
  readonly issues: { label?: string; result: Subject<IssuedFeedKey> }[] = [];
  readonly revokes: { keyId: string; result: Subject<FeedKey> }[] = [];
  readonly receiptQueries: {
    query: { kind?: string; cursor?: string };
    result: Subject<ReceiptPage>;
  }[] = [];
  readonly pushStates: Subject<PushState>[] = [];
  readonly pushNows: Subject<PushState>[] = [];
  readonly pushSecrets: Subject<{ secret: string }>[] = [];
  receipts(_id: string, query: { kind?: string; cursor?: string } = {}) {
    const result = new Subject<ReceiptPage>();
    this.receiptQueries.push({ query, result });
    return result;
  }
  pushState() {
    const s = new Subject<PushState>();
    this.pushStates.push(s);
    return s;
  }
  pushNow() {
    const s = new Subject<PushState>();
    this.pushNows.push(s);
    return s;
  }
  issuePushSecret() {
    const s = new Subject<{ secret: string }>();
    this.pushSecrets.push(s);
    return s;
  }
  get() {
    const s = new Subject<OutboundFeed>();
    this.gets.push(s);
    return s;
  }
  keys() {
    const s = new Subject<FeedKey[]>();
    this.keyLists.push(s);
    return s;
  }
  replace(_id: string, body: OutboundFeedInput, version: number) {
    const result = new Subject<OutboundFeed>();
    this.replaces.push({ body, version, result });
    return result;
  }
  issueKey(_id: string, label?: string) {
    const result = new Subject<IssuedFeedKey>();
    this.issues.push({ ...(label !== undefined ? { label } : {}), result });
    return result;
  }
  revokeKey(_id: string, keyId: string) {
    const result = new Subject<FeedKey>();
    this.revokes.push({ keyId, result });
    return result;
  }
}

function mount(permissions: string[] = ['feed:admin']) {
  TestBed.configureTestingModule({
    providers: [
      EditorStore,
      { provide: OutboundFeedsService, useValue: new FakeOutbound() },
      { provide: CategoriesService, useValue: { list: () => of(CATEGORIES) } },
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
  const api = TestBed.inject(OutboundFeedsService) as unknown as FakeOutbound;
  const fixture = TestBed.createComponent(OutboundFeedEditor);
  fixture.componentRef.setInput('feedId', ID);
  fixture.componentRef.setInput('tabId', 'tab-1');
  fixture.detectChanges();
  const el = fixture.nativeElement as HTMLElement;
  const render = () => fixture.detectChanges();
  return { api, fixture, el, render };
}

const CATEGORIES = [
  { id: 'news', channelId: 'ch12', key: 'news', path: '/news/', depth: 0, labels: { en: 'News' } },
] as unknown as Category[];

const button = (el: HTMLElement, text: string) =>
  [...el.querySelectorAll('button')].find((b) => b.textContent?.trim() === text)!;

afterEach(() => vi.restoreAllMocks());

describe('the outbound feed model', () => {
  it('round-trips, the slug sent as it is', () => {
    const f = feed({ description: 'Nightly' });
    expect(inputOf(f, draftOf(f))).toEqual({
      name: 'EPG for Partner A',
      description: 'Nightly',
      slug: 'partner-a-epg',
      kind: 'epg-xmltv',
      enabled: true,
    });
    expect(inputOf(f, { ...draftOf(f), description: '  ' })).not.toHaveProperty('description');
  });

  it('a launcher feed keeps its apps through a save — the five common fields alone erased them', () => {
    const f = feed({
      kind: 'hbbtv-launcher',
      launcher: {
        apps: [
          { name: 'Weather', url: 'https://apps.example/weather' },
          { name: 'News', url: 'https://apps.example/news', categoryId: 'news' },
        ],
      },
    });
    expect(inputOf(f, draftOf(f)).launcher).toEqual(f.launcher);
    // A blank row is dropped; the launcher never carries a push.
    const d = { ...draftOf(f), pushUrl: 'https://p.example/hook' };
    d.apps = [...d.apps, { name: ' ', url: '', categoryId: '' }];
    expect(inputOf(f, d).launcher?.apps).toHaveLength(2);
    expect(inputOf(f, d)).not.toHaveProperty('push');
  });

  it('a custom feed sends its definition, and only a custom feed does', () => {
    const custom = {
      source: { type: 'assets' as const, categoryId: 'news' },
      format: 'xml' as const,
      fields: [
        { from: 'title', as: 'headline' },
        { from: 'createdAt', as: 'published' },
      ],
    };
    const f = feed({ kind: 'custom', custom });
    expect(inputOf(f, draftOf(f)).custom).toEqual(custom);
    const schedule = {
      ...draftOf(f),
      custom: { ...draftOf(f).custom, source: 'schedule' as const },
    };
    expect(inputOf(f, schedule).custom?.source).toEqual({ type: 'schedule' });
    // A field with no published name is not sent.
    const half = {
      ...draftOf(f),
      custom: { ...draftOf(f).custom, fields: [{ from: 'id', as: '  ' }] },
    };
    expect(inputOf(f, half).custom?.fields).toEqual([]);
    expect(inputOf(feed(), { ...draftOf(feed()), custom: draftOf(f).custom })).not.toHaveProperty(
      'custom',
    );
  });

  it('a push URL is sent when set, and dropped when cleared', () => {
    const f = feed({ push: { url: 'https://partner.example/hook' } });
    expect(inputOf(f, draftOf(f)).push).toEqual({ url: 'https://partner.example/hook' });
    expect(inputOf(f, { ...draftOf(f), pushUrl: ' ' })).not.toHaveProperty('push');
  });
});

describe('the outbound feed editor', () => {
  it('a key’s secret is shown once, then forgotten; the list never carries it', () => {
    const { api, el, render } = mount();
    api.gets[0]!.next(feed());
    api.keyLists[0]!.next([]);
    render();
    expect(el.textContent).toContain('/pub/partner-a-epg');
    expect(el.textContent).toContain('outbound.noKeys');

    button(el, 'outbound.issue').click();
    expect(api.issues).toHaveLength(1);
    api.issues[0]!.result.next({ key: key(), secret: SECRET });
    render();
    expect(el.querySelector('.secret')?.textContent).toContain(SECRET);
    expect(el.querySelector('table')?.textContent).toContain('afk_SSSSSSSS…');
    expect(el.querySelector('table')?.textContent).not.toContain(SECRET);

    button(el, 'outbound.stored').click();
    render();
    expect(el.textContent).not.toContain(SECRET);
    expect(el.querySelector('.secret')).toBeNull();
  });

  it('revoking asks first, and the key stays listed as revoked', () => {
    vi.spyOn(globalThis, 'confirm').mockReturnValue(true);
    const { api, el, render } = mount();
    api.gets[0]!.next(feed());
    api.keyLists[0]!.next([key()]);
    render();
    button(el, 'outbound.revoke').click();
    expect(api.revokes.map((r) => r.keyId)).toEqual([key().id]);
    api.revokes[0]!.result.next(key({ revokedAt: '2026-12-10T11:00:00.000Z', revokedBy: 'admin' }));
    render();
    expect(el.querySelector('tr.revoked')).not.toBeNull();
    expect(button(el, 'outbound.revoke')).toBeUndefined();
  });

  it('five live keys: issuing is held back until one is revoked', () => {
    const { api, el, render } = mount();
    api.gets[0]!.next(feed());
    api.keyLists[0]!.next(
      Array.from({ length: 5 }, (_, i) => key({ id: `01KEY00000000000000000000${i}` })),
    );
    render();
    expect(button(el, 'outbound.issue').disabled).toBe(true);
    expect(el.textContent).toContain('outbound.keyCap');
  });

  it('a save sends the whole definition over the version read', async () => {
    const { api, el, render, fixture } = mount();
    api.gets[0]!.next(feed());
    api.keyLists[0]!.next([]);
    render();
    await fixture.whenStable();
    const name = el.querySelector<HTMLInputElement>('input[name="name"]')!;
    name.value = 'EPG for Partner B';
    name.dispatchEvent(new Event('input'));
    await fixture.whenStable();
    render();
    button(el, 'admin.save').click();
    expect(api.replaces).toEqual([
      expect.objectContaining({
        version: 2,
        body: {
          name: 'EPG for Partner B',
          slug: 'partner-a-epg',
          kind: 'epg-xmltv',
          enabled: true,
        },
      }),
    ]);
  });

  it('a custom feed shows its definition: the category picker, fields by source, a field added and saved', async () => {
    const custom = {
      source: { type: 'assets' as const, categoryId: 'news' },
      format: 'json' as const,
      fields: [{ from: 'title', as: 'headline' }],
    };
    const { api, el, render, fixture } = mount();
    api.gets[0]!.next(feed({ kind: 'custom', custom }));
    api.keyLists[0]!.next([]);
    render();
    await fixture.whenStable();
    render();
    const section = el.querySelector('[data-part="custom"]')!;
    expect(section).not.toBeNull();
    expect(section.querySelector('select[name="customCategory"]')?.textContent).toContain('/news/');
    expect(el.querySelector('[data-part="launcher"]')).toBeNull();

    button(el, 'outbound.custom.addField').click();
    render();
    await fixture.whenStable();
    const row = el.querySelectorAll('[data-part="custom"] tbody tr')[1]!;
    const as = row.querySelector<HTMLInputElement>('input')!;
    as.value = 'ref';
    as.dispatchEvent(new Event('input'));
    const from = row.querySelector<HTMLSelectElement>('select')!;
    from.value = 'id';
    from.dispatchEvent(new Event('change'));
    await fixture.whenStable();
    render();
    button(el, 'admin.save').click();
    expect(api.replaces[0]?.body.custom).toEqual({
      ...custom,
      fields: [
        { from: 'title', as: 'headline' },
        { from: 'id', as: 'ref' },
      ],
    });
  });

  it('a launcher feed shows its apps and no push; another kind shows the push address', async () => {
    const launcher = mount();
    launcher.api.gets[0]!.next(
      feed({
        kind: 'hbbtv-launcher',
        launcher: { apps: [{ name: 'Weather', url: 'https://a.example' }] },
      }),
    );
    launcher.api.keyLists[0]!.next([]);
    launcher.render();
    expect(launcher.el.querySelector('[data-part="launcher"]')).not.toBeNull();
    expect(launcher.el.querySelector('[data-part="push"]')).toBeNull();
    await expectAccessible(launcher.el); // EP-45.4: each app's cells are named by their column
    TestBed.resetTestingModule();

    const epg = mount();
    epg.api.gets[0]!.next(feed());
    epg.api.keyLists[0]!.next([]);
    epg.render();
    expect(epg.el.querySelector('[data-part="push"] input[name="pushUrl"]')).not.toBeNull();
  });

  it('deliveries: newest first with the key that pulled, a failure marked, filtered by kind, older pages appended', () => {
    const { api, el, render } = mount();
    api.gets[0]!.next(feed());
    api.keyLists[0]!.next([key()]);
    const receipt = (over: Partial<DeliveryReceipt>): DeliveryReceipt => ({
      id: '01REC000000000000000000000',
      feedId: ID,
      channelId: 'ch12',
      kind: 'pull',
      at: '2026-12-20T10:00:00.000Z',
      status: 200,
      ...over,
    });
    api.receiptQueries[0]!.result.next({
      items: [
        receipt({ keyId: key().id, bytes: 1234 }),
        receipt({ id: '01REC000000000000000000001', kind: 'push', status: 0, detail: 'refused' }),
      ],
      next: 'cursor-1',
    });
    render();
    const rows = el.querySelectorAll('[data-part="deliveries"] tbody tr');
    expect(rows).toHaveLength(2);
    expect(rows[0]!.textContent).toContain('afk_SSSSSSSS…');
    expect(rows[0]!.textContent).toContain('1234');
    expect(rows[1]!.classList.contains('failed')).toBe(true);
    expect(rows[1]!.textContent).toContain('outbound.deliveries.noAnswer');

    button(el, 'outbound.deliveries.more').click();
    expect(api.receiptQueries[1]!.query).toEqual({ cursor: 'cursor-1' });
    api.receiptQueries[1]!.result.next({ items: [receipt({ id: '01REC000000000000000000002' })] });
    render();
    expect(el.querySelectorAll('[data-part="deliveries"] tbody tr')).toHaveLength(3);
    expect(button(el, 'outbound.deliveries.more')).toBeUndefined();
  });

  it('push: the state shown, a secret shown once, push now only once a secret exists', () => {
    const { api, el, render } = mount();
    api.gets[0]!.next(feed({ push: { url: 'https://partner.example/hook' } }));
    api.keyLists[0]!.next([]);
    api.receiptQueries[0]!.result.next({ items: [] });
    api.pushStates[0]!.next({ feedId: ID, hasSecret: false, attempt: 0 });
    render();
    const section = () => el.querySelector('[data-part="push-state"]')!;
    expect(section().textContent).toContain('outbound.push.noSecret');
    expect(button(el, 'outbound.push.now').disabled).toBe(true);

    button(el, 'outbound.push.issue').click();
    api.pushSecrets[0]!.next({ secret: `aps_${'P'.repeat(43)}` });
    api.pushStates[1]!.next({ feedId: ID, hasSecret: true, attempt: 0 });
    render();
    expect(section().querySelector('.secret')?.textContent).toContain(`aps_${'P'.repeat(43)}`);
    expect(button(el, 'outbound.push.now').disabled).toBe(false);

    button(el, 'outbound.push.now').click();
    expect(api.pushNows).toHaveLength(1);
    api.pushNows[0]!.next({ feedId: ID, hasSecret: true, attempt: 0, forced: true });
    render();
    expect(button(el, 'outbound.push.queued').disabled).toBe(true);
  });

  it('a save that adds a push address reads the push state, so the panel can act at once', async () => {
    const { api, el, render, fixture } = mount();
    api.gets[0]!.next(feed());
    api.keyLists[0]!.next([]);
    api.receiptQueries[0]!.result.next({ items: [] });
    render();
    await fixture.whenStable();
    const url = el.querySelector<HTMLInputElement>('input[name="pushUrl"]')!;
    url.value = 'https://partner.example/hook';
    url.dispatchEvent(new Event('input'));
    await fixture.whenStable();
    render();
    button(el, 'admin.save').click();
    expect(api.pushStates).toHaveLength(0);
    api.replaces[0]!.result.next(
      feed({ version: 3, push: { url: 'https://partner.example/hook' } }),
    );
    expect(api.pushStates).toHaveLength(1);
    api.pushStates[0]!.next({ feedId: ID, hasSecret: false, attempt: 0 });
    render();
    expect(button(el, 'outbound.push.issue')).toBeDefined();
  });

  it('a feed without a push address shows no push panel', () => {
    const { api, el, render } = mount();
    api.gets[0]!.next(feed());
    api.keyLists[0]!.next([]);
    render();
    expect(api.pushStates).toHaveLength(0);
    expect(el.querySelector('[data-part="push-state"]')).toBeNull();
  });

  it('a reader sees the definition read-only and no keys at all', () => {
    const { api, el, render } = mount(['feed:read']);
    api.gets[0]!.next(feed());
    render();
    expect(api.keyLists).toHaveLength(0);
    expect(api.receiptQueries).toHaveLength(0);
    expect(el.querySelector('.keys')).toBeNull();
    expect(el.querySelector('[data-part="deliveries"]')).toBeNull();
    expect(el.querySelector('fieldset')?.disabled).toBe(true);
  });
});

// Outbound feeds in Studio (EP-37.12): the definition is sent whole with its fixed slug; a key's
// secret is shown ONCE — in the answer that issued it — and forgotten when dismissed; the list never
// carries one; a revoked key stays listed; a reader sees no keys at all.

import { TestBed } from '@angular/core/testing';
import { Subject } from 'rxjs';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type {
  FeedKey,
  IssuedFeedKey,
  OutboundFeed,
  OutboundFeedInput,
} from '../core/generated/integration.types.ts';
import { LocaleService } from '../core/locale.service.ts';
import { OutboundFeedsService } from '../core/outbound-feeds.service.ts';
import { SessionStore } from '../core/session.store.ts';
import { EditorStore } from '../workbench/editor.store.ts';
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

  it('a reader sees the definition read-only and no keys at all', () => {
    const { api, el, render } = mount(['feed:read']);
    api.gets[0]!.next(feed());
    render();
    expect(api.keyLists).toHaveLength(0);
    expect(el.querySelector('.keys')).toBeNull();
    expect(el.querySelector('fieldset')?.disabled).toBe(true);
  });
});

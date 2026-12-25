// The feeds panel creates an outbound feed from its name, slug and kind. A custom feed cannot be made
// that way alone — Integration requires its definition (EP-37.5) — so it starts as the schedule's
// titles, which its tab then edits; every other kind is sent as it was.

import { TestBed } from '@angular/core/testing';
import { of, Subject } from 'rxjs';
import { describe, expect, it } from 'vitest';
import { FeedsService } from '../core/feeds.service.ts';
import type { OutboundFeed, OutboundFeedInput } from '../core/generated/integration.types.ts';
import { LocaleService } from '../core/locale.service.ts';
import { OutboundFeedsService } from '../core/outbound-feeds.service.ts';
import { SessionStore } from '../core/session.store.ts';
import { WebConnectorService } from '../core/web-connector.service.ts';
import { WebSitesStore } from '../core/web-sites.store.ts';
import type { WebTarget, WebTargetInput } from '../core/generated/integration.types.ts';
import { EditorStore } from '../workbench/editor.store.ts';
import { FeedsPanel } from './feeds-panel.ts';

class FakeOutbound {
  readonly creates: Array<{ input: OutboundFeedInput; result: Subject<OutboundFeed> }> = [];
  list() {
    return of([] as OutboundFeed[]);
  }
  create(input: OutboundFeedInput) {
    const result = new Subject<OutboundFeed>();
    this.creates.push({ input, result });
    return result;
  }
}

const SITE: WebTarget = {
  id: '01SITE00000000000000000001',
  channelId: 'ch12',
  key: 'main-site',
  name: 'Main site',
  url: 'https://www.example/atlas',
  enabled: true,
  version: 1,
  hasSecret: false,
  createdBy: 'admin',
  createdAt: '2026-12-20T10:00:00.000Z',
  updatedAt: '2026-12-20T10:00:00.000Z',
};

class FakeWeb {
  readonly creates: Array<{ input: WebTargetInput; result: Subject<WebTarget> }> = [];
  list: WebTarget[] = [];
  sites() {
    return of(this.list);
  }
  createSite(input: WebTargetInput) {
    const result = new Subject<WebTarget>();
    this.creates.push({ input, result });
    return result;
  }
}

function mount(sites: WebTarget[] = []) {
  const fakeWeb = new FakeWeb();
  fakeWeb.list = sites;
  TestBed.configureTestingModule({
    providers: [
      EditorStore,
      { provide: FeedsService, useValue: { list: () => of([]) } },
      { provide: OutboundFeedsService, useValue: new FakeOutbound() },
      { provide: WebConnectorService, useValue: fakeWeb },
      { provide: LocaleService, useValue: { t: (k: string) => k, locale: () => 'en-US' } },
    ],
  });
  TestBed.inject(SessionStore).signIn({
    userId: 'admin',
    channelId: 'ch12',
    policy: {
      subjectId: 'admin',
      permVersion: 1,
      rules: [{ id: 'r', permissions: ['feed:admin'], scope: { channelIds: ['ch12'] } }],
    },
  });
  const fixture = TestBed.createComponent(FeedsPanel);
  fixture.detectChanges();
  const api = TestBed.inject(OutboundFeedsService) as unknown as FakeOutbound;
  const web = TestBed.inject(WebConnectorService) as unknown as FakeWeb;
  return { fixture, api, web, el: fixture.nativeElement as HTMLElement };
}

async function create(kind: string) {
  const { fixture, api, el } = mount();
  await fixture.whenStable();
  const type = (name: string, value: string) => {
    const field = el.querySelector<HTMLInputElement | HTMLSelectElement>(`[name="${name}"]`)!;
    field.value = value;
    field.dispatchEvent(new Event(field.tagName === 'SELECT' ? 'change' : 'input'));
  };
  type('outName', 'Partner');
  type('outSlug', 'partner-feed');
  type('outKind', kind);
  await fixture.whenStable();
  fixture.detectChanges();
  // The panel has two forms (inbound and outbound): submit the one the outbound fields are in.
  el.querySelector('[name="outName"]')!.closest('form')!.dispatchEvent(new Event('submit'));
  return api.creates;
}

describe('the feeds panel', () => {
  it('a new custom feed starts with a definition Integration accepts', async () => {
    const creates = await create('custom');
    expect(creates[0]?.input).toEqual({
      name: 'Partner',
      slug: 'partner-feed',
      kind: 'custom',
      enabled: true,
      custom: {
        source: { type: 'schedule' },
        format: 'json',
        fields: [
          { from: 'start', as: 'start' },
          { from: 'title', as: 'title' },
        ],
      },
    });
  });

  it('any other kind is created from its name, slug and kind alone', async () => {
    const creates = await create('epg-xmltv');
    expect(creates[0]?.input).toEqual({
      name: 'Partner',
      slug: 'partner-feed',
      kind: 'epg-xmltv',
      enabled: true,
    });
  });
});

describe('the web sites section', () => {
  it('creates a site enabled, from its name, key and address', async () => {
    const { fixture, web, el } = mount();
    await fixture.whenStable();
    const type = (name: string, value: string) => {
      const field = el.querySelector<HTMLInputElement>(`[name="${name}"]`)!;
      field.value = value;
      field.dispatchEvent(new Event('input'));
    };
    type('siteName', 'Main site');
    type('siteKey', 'main-site');
    type('siteUrl', 'https://www.example/atlas');
    await fixture.whenStable();
    fixture.detectChanges();
    el.querySelector('[name="siteName"]')!.closest('form')!.dispatchEvent(new Event('submit'));
    expect(web.creates[0]?.input).toEqual({
      key: 'main-site',
      name: 'Main site',
      url: 'https://www.example/atlas',
      enabled: true,
    });
    expect(el.textContent).toContain('webSites.none');
  });
});

describe('#766: the sites stay current', () => {
  it('a secret the site’s tab issued shows in the panel without reading it again', async () => {
    const { fixture, el } = mount([SITE]);
    await fixture.whenStable();
    const state = () => el.querySelector('[data-part="sites"] .decoration')?.textContent?.trim();
    expect(state()).toBe('webSites.noSecretShort');
    // The site tab adopts Integration's answer after issuing (web-target-editor.ts).
    TestBed.inject(WebSitesStore).put({ ...SITE, hasSecret: true, version: 2 });
    fixture.detectChanges();
    expect(state()).toBe('webSites.ready');
  });
});

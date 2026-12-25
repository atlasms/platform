// A web site in Studio (EP-37.10): its definition is sent whole with its fixed key; its signing
// secret is shown ONCE, replacing it asks first, and a reader sees neither the controls nor the panel.

import { TestBed } from '@angular/core/testing';
import { Subject } from 'rxjs';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { WebTarget, WebTargetInput } from '../core/generated/integration.types.ts';
import { LocaleService } from '../core/locale.service.ts';
import { SessionStore } from '../core/session.store.ts';
import { WebConnectorService } from '../core/web-connector.service.ts';
import { WebSitesStore } from '../core/web-sites.store.ts';
import { EditorStore } from '../workbench/editor.store.ts';
import { WebTargetEditor, siteDraftOf, siteInputOf } from './web-target-editor.ts';

const ID = '01SITE00000000000000000000';
const SECRET = `aws_${'W'.repeat(43)}`;

const site = (over: Partial<WebTarget> = {}): WebTarget => ({
  id: ID,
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
  ...over,
});

class FakeWeb {
  readonly gets: Subject<WebTarget>[] = [];
  readonly replaces: { body: WebTargetInput; version: number; result: Subject<WebTarget> }[] = [];
  readonly secrets: Subject<{ secret: string }>[] = [];
  site() {
    const s = new Subject<WebTarget>();
    this.gets.push(s);
    return s;
  }
  replaceSite(_id: string, body: WebTargetInput, version: number) {
    const result = new Subject<WebTarget>();
    this.replaces.push({ body, version, result });
    return result;
  }
  issueSecret() {
    const s = new Subject<{ secret: string }>();
    this.secrets.push(s);
    return s;
  }
}

function mount(permissions: string[] = ['feed:admin']) {
  TestBed.configureTestingModule({
    providers: [
      EditorStore,
      { provide: WebConnectorService, useValue: new FakeWeb() },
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
  const api = TestBed.inject(WebConnectorService) as unknown as FakeWeb;
  const fixture = TestBed.createComponent(WebTargetEditor);
  fixture.componentRef.setInput('siteId', ID);
  fixture.componentRef.setInput('tabId', 'tab-1');
  fixture.detectChanges();
  return {
    api,
    fixture,
    el: fixture.nativeElement as HTMLElement,
    render: () => fixture.detectChanges(),
  };
}

const button = (el: HTMLElement, text: string) =>
  [...el.querySelectorAll('button')].find((b) => b.textContent?.trim() === text)!;

afterEach(() => vi.restoreAllMocks());

describe('the web site model', () => {
  it('round-trips, the key sent as it is', () => {
    const t = site();
    expect(siteInputOf(t, siteDraftOf(t))).toEqual({
      key: 'main-site',
      name: 'Main site',
      url: 'https://www.example/atlas',
      enabled: true,
    });
    expect(
      siteInputOf(t, { ...siteDraftOf(t), name: '  Main  ', url: ' https://x.example ' }),
    ).toEqual(expect.objectContaining({ name: 'Main', url: 'https://x.example' }));
  });
});

describe('the web site editor', () => {
  it('a save sends the whole site over the version read', async () => {
    const { api, el, render, fixture } = mount();
    api.gets[0]!.next(site());
    render();
    await fixture.whenStable();
    const url = el.querySelector<HTMLInputElement>('input[name="url"]')!;
    url.value = 'https://www.example/v2';
    url.dispatchEvent(new Event('input'));
    await fixture.whenStable();
    render();
    button(el, 'admin.save').click();
    expect(api.replaces[0]).toEqual(
      expect.objectContaining({
        version: 1,
        body: { key: 'main-site', name: 'Main site', url: 'https://www.example/v2', enabled: true },
      }),
    );
  });

  it('the secret is shown once, then forgotten; replacing it asks first', () => {
    const { api, el, render } = mount();
    api.gets[0]!.next(site());
    render();
    expect(el.textContent).toContain('webSites.noSecret');
    button(el, 'webSites.issue').click();
    api.secrets[0]!.next({ secret: SECRET });
    api.gets[1]!.next(site({ hasSecret: true, version: 2 }));
    render();
    expect(el.querySelector('.secret')?.textContent).toContain(SECRET);
    button(el, 'outbound.stored').click();
    render();
    expect(el.textContent).not.toContain(SECRET);

    const confirm = vi.spyOn(globalThis, 'confirm').mockReturnValue(false);
    button(el, 'webSites.rotate').click();
    expect(confirm).toHaveBeenCalled();
    expect(api.secrets).toHaveLength(1);
  });

  it('#766: what Integration answers for the site is what every other view shows', () => {
    const { api, el, render } = mount();
    const sites = TestBed.inject(WebSitesStore);
    api.gets[0]!.next(site());
    expect(sites.sites().map((t) => t.hasSecret)).toEqual([false]);
    render();
    button(el, 'webSites.issue').click();
    api.secrets[0]!.next({ secret: SECRET });
    api.gets[1]!.next(site({ hasSecret: true, version: 2 }));
    // The feeds panel and every category tab read this list: no stale "No secret" anywhere.
    expect(sites.sites()).toEqual([expect.objectContaining({ hasSecret: true, version: 2 })]);
  });

  it('a reader sees the site read-only and no secret panel', () => {
    const { api, el, render } = mount(['feed:read']);
    api.gets[0]!.next(site());
    render();
    expect(el.querySelector('fieldset')?.disabled).toBe(true);
    expect(el.querySelector('[data-part="secret"]')).toBeNull();
  });
});

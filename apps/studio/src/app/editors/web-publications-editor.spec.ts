// The web publications tab (EP-37.10): newest first, filtered by state; publish an approved asset;
// withdraw a published record after a confirm; a reader sees the list and nothing to act with.

import { TestBed } from '@angular/core/testing';
import { Subject } from 'rxjs';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { WebPublication } from '../core/generated/integration.types.ts';
import { LocaleService } from '../core/locale.service.ts';
import { expectAccessible } from '../testing/accessible.ts';
import { SessionStore } from '../core/session.store.ts';
import { WebConnectorService } from '../core/web-connector.service.ts';
import { WebPublicationsEditor } from './web-publications-editor.ts';

const ASSET = '01ASSET0000000000000000000';

const publication = (over: Partial<WebPublication> = {}): WebPublication => ({
  id: '01PUB000000000000000000000',
  channelId: 'ch12',
  targetKey: 'main-site',
  assetId: ASSET,
  source: 'approval',
  state: 'published',
  publishedAt: '2026-12-20T10:00:00.000Z',
  attempt: 0,
  createdAt: '2026-12-20T09:59:00.000Z',
  revision: 3,
  ...over,
});

class FakeWeb {
  readonly lists: { query: { state?: string }; result: Subject<WebPublication[]> }[] = [];
  readonly publishes: { assetId: string; result: Subject<WebPublication> }[] = [];
  readonly withdraws: { id: string; result: Subject<WebPublication> }[] = [];
  publications(query: { state?: string } = {}) {
    const result = new Subject<WebPublication[]>();
    this.lists.push({ query, result });
    return result;
  }
  publish(assetId: string) {
    const result = new Subject<WebPublication>();
    this.publishes.push({ assetId, result });
    return result;
  }
  withdraw(id: string) {
    const result = new Subject<WebPublication>();
    this.withdraws.push({ id, result });
    return result;
  }
}

function mount(permissions: string[] = ['feed:admin']) {
  TestBed.configureTestingModule({
    providers: [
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
  const fixture = TestBed.createComponent(WebPublicationsEditor);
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

describe('the web publications tab', () => {
  it('lists publications, and filtering by state reads again', async () => {
    const { api, el, render, fixture } = mount();
    api.lists[0]!.result.next([
      publication(),
      publication({ id: '01PUB000000000000000000001', state: 'failed', lastError: 'HTTP 503' }),
    ]);
    render();
    const rows = el.querySelectorAll('tbody tr');
    expect(rows).toHaveLength(2);
    expect(rows[1]!.getAttribute('data-state')).toBe('failed');
    expect(rows[1]!.textContent).toContain('HTTP 503');

    await fixture.whenStable();
    const state = el.querySelector<HTMLSelectElement>('select[name="state"]')!;
    state.value = 'failed';
    state.dispatchEvent(new Event('change'));
    expect(api.lists[1]!.query).toEqual({ state: 'failed' });
    await expectAccessible(el); // EP-45.4: the asset box and the state filter are named
  });

  it('publishes an asset by id, and withdraws a published record after a confirm', async () => {
    vi.spyOn(globalThis, 'confirm').mockReturnValue(true);
    const { api, el, render, fixture } = mount();
    api.lists[0]!.result.next([publication()]);
    render();
    await fixture.whenStable();
    const input = el.querySelector<HTMLInputElement>('input[name="assetId"]')!;
    input.value = '01ASSET0000000000000000009';
    input.dispatchEvent(new Event('input'));
    await fixture.whenStable();
    render();
    el.querySelector<HTMLFormElement>('[data-part="publish"]')!.dispatchEvent(new Event('submit'));
    expect(api.publishes.map((p) => p.assetId)).toEqual(['01ASSET0000000000000000009']);
    api.publishes[0]!.result.next(
      publication({
        id: '01PUB000000000000000000002',
        assetId: '01ASSET0000000000000000009',
        state: 'queued',
      }),
    );
    render();
    expect(el.querySelectorAll('tbody tr')).toHaveLength(2);

    button(el, 'webPublications.withdraw').click();
    expect(api.withdraws.map((w) => w.id)).toEqual(['01PUB000000000000000000000']);
    api.withdraws[0]!.result.next(publication({ withdrawRequested: true }));
    render();
    expect(button(el, 'webPublications.withdraw')).toBeUndefined();
  });

  it('a reader sees the list and nothing to act with', () => {
    const { api, el, render } = mount(['feed:read']);
    api.lists[0]!.result.next([publication()]);
    render();
    expect(el.querySelectorAll('tbody tr')).toHaveLength(1);
    expect(el.querySelector('[data-part="publish"]')).toBeNull();
    expect(button(el, 'webPublications.withdraw')).toBeUndefined();
  });
});

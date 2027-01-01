// EP-30.4 — the status bar's channel picker: offered only where IAM would grant another channel;
// refused while a tab is unsaved (the tabs belong to the channel being left); a switch closes the
// tabs and re-opens the live connection under the new token; IAM's refusal is said as IAM said it.

import { signal } from '@angular/core';
import { provideHttpClient } from '@angular/common/http';
import { provideHttpClientTesting } from '@angular/common/http/testing';
import { TestBed } from '@angular/core/testing';
import { provideRouter } from '@angular/router';
import { Subject } from 'rxjs';
import { beforeEach, describe, expect, it } from 'vitest';
import { AuthService } from '../core/auth.service.ts';
import { LocaleService } from '../core/locale.service.ts';
import { SessionStore } from '../core/session.store.ts';
import { WebSocketService } from '../core/websocket.service.ts';
import { WorkflowCatalogStore } from '../core/workflow-catalog.store.ts';
import { EditorStore } from './editor.store.ts';
import { Workbench } from './workbench.ts';

class FakeAuth {
  readonly switches: string[] = [];
  refuse: unknown = undefined;
  private readonly session: SessionStore;
  constructor(session: SessionStore) {
    this.session = session;
  }
  token = () => 'test-token';
  signOut = () => Promise.resolve();
  async switchChannel(channelId: string): Promise<void> {
    this.switches.push(channelId);
    if (this.refuse !== undefined) throw this.refuse;
    this.session.moveTo(channelId);
  }
}

class FakeSocket {
  readonly calls: string[] = [];
  readonly events$ = new Subject<{ subject: string }>();
  readonly resync$ = new Subject<void>();
  degraded = signal(false);
  lastError = signal<string | null>(null);
  connect() {
    this.calls.push('connect');
  }
  disconnect() {
    this.calls.push('disconnect');
  }
  subscribe() {
    return Promise.resolve();
  }
  unsubscribe() {
    return Promise.resolve();
  }
}

interface Internal {
  channels(): string[] | null;
  switchTo(select: HTMLSelectElement, channelId: string): Promise<void>;
  channelError(): string | null;
}

function setup(channelIds: string[] | undefined, locale = 'en-US') {
  localStorage.clear();
  const session = new SessionStore();
  const auth = new FakeAuth(session);
  const socket = new FakeSocket();
  TestBed.resetTestingModule();
  TestBed.configureTestingModule({
    providers: [
      provideRouter([]),
      provideHttpClient(),
      provideHttpClientTesting(),
      { provide: SessionStore, useValue: session },
      { provide: AuthService, useValue: auth },
      { provide: WebSocketService, useValue: socket },
      { provide: WorkflowCatalogStore, useValue: { start: () => undefined } },
      {
        provide: LocaleService,
        useValue: {
          t: (k: string) => k,
          locale: () => locale,
          direction: () => 'ltr',
          loading: () => false,
        },
      },
    ],
  });
  session.signIn({
    userId: 'sam',
    channelId: 'ch12',
    policy: {
      subjectId: 'sam',
      permVersion: 1,
      rules: [
        {
          id: 'r',
          permissions: ['asset:read'],
          ...(channelIds ? { scope: { channelIds } } : {}),
        },
      ],
    },
  });
  const fixture = TestBed.createComponent(Workbench);
  fixture.detectChanges();
  const select = document.createElement('select');
  return {
    fixture,
    session,
    auth,
    socket,
    editors: TestBed.inject(EditorStore),
    wb: fixture.componentInstance as unknown as Internal,
    select,
  };
}

describe('Workbench — the current channel', () => {
  beforeEach(() => localStorage.clear());

  it('offers a picker only where IAM would grant another channel', () => {
    expect(setup(['ch12', 'ch99']).wb.channels()).toEqual(['ch12', 'ch99']);
    expect(setup(undefined).wb.channels(), 'an unscoped grant pins the session home').toBeNull();
  });

  it('the socket’s own words are shown to who reads English, and said plainly to who does not', () => {
    for (const [locale, title] of [
      ['en-US', 'message belongs to another channel'],
      ['fa-IR', 'workbench.statusBar.liveRefused'],
    ] as const) {
      const t = setup(['ch12'], locale);
      const live = t.fixture.nativeElement.querySelector('.status-bar .live') as HTMLElement;
      expect(live.title).toBe('workbench.statusBar.live');
      t.socket.lastError.set('message belongs to another channel');
      t.fixture.detectChanges();
      expect(live.title).toBe(title);
    }
  });

  it('refuses while a tab is unsaved; otherwise switches, closes the tabs, re-opens the socket', async () => {
    const t = setup(['ch12', 'ch99']);
    t.editors.open({ type: 'asset', resourceId: 'a1', title: 'A', icon: '▤' });
    const tab = t.editors.activeTab()!;
    t.editors.setDirty(tab.id, true);
    await t.wb.switchTo(t.select, 'ch99');
    expect(t.auth.switches).toEqual([]);
    expect(t.wb.channelError()).toBe('workbench.statusBar.channelUnsaved');

    t.editors.setDirty(tab.id, false);
    t.socket.calls.length = 0;
    await t.wb.switchTo(t.select, 'ch99');
    expect(t.auth.switches).toEqual(['ch99']);
    expect(t.session.channelId()).toBe('ch99');
    expect(t.editors.isEmpty(), "the old channel's tabs are closed").toBe(true);
    expect(t.socket.calls).toEqual(['disconnect', 'connect']);
    expect(t.wb.channelError()).toBeNull();
  });

  it("says IAM's refusal as IAM said it, and stays where it was", async () => {
    const t = setup(['ch12', 'ch99']);
    t.auth.refuse = { status: 403, error: { detail: 'no grant in channel ch99' } };
    await t.wb.switchTo(t.select, 'ch99');
    expect(t.wb.channelError()).toBe('no grant in channel ch99');
    expect(t.session.channelId()).toBe('ch12');
  });
});

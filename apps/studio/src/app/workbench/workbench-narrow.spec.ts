// EP-45.9 (WCAG 1.4.10) — the workbench in a narrow window: the side bar lies over the editor, only
// when it was asked for, and the focus is never left on something covered or gone. What is drawn
// over what is the stylesheet's (`side-open`), and was walked in a browser at 320px.

import { Component, signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { provideRouter } from '@angular/router';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { AuthService } from '../core/auth.service.ts';
import { LocaleService } from '../core/locale.service.ts';
import { SessionStore } from '../core/session.store.ts';
import { Viewport } from '../core/viewport.ts';
import { WebSocketService } from '../core/websocket.service.ts';
import { WorkflowCatalogStore } from '../core/workflow-catalog.store.ts';
import { expectAccessible } from '../testing/accessible.ts';
import { EditorStore } from './editor.store.ts';
import { Workbench } from './workbench.ts';
import { WorkspaceStore } from './workspace.store.ts';

@Component({ template: `<button type="button" class="in-panel">row</button>` })
class Panel {}

const fixtures: { nativeElement: HTMLElement }[] = [];

function setup(isNarrow = true) {
  const narrow = signal(isNarrow);
  const session = new SessionStore();
  TestBed.configureTestingModule({
    providers: [
      provideRouter([{ path: '**', component: Panel }]),
      { provide: SessionStore, useValue: session },
      { provide: Viewport, useValue: { narrow } },
      { provide: AuthService, useValue: { token: () => 'x' } },
      {
        provide: WebSocketService,
        useValue: {
          connect: () => undefined,
          disconnect: () => undefined,
          degraded: signal(false),
          lastError: signal(null),
        },
      },
      { provide: WorkflowCatalogStore, useValue: { start: () => undefined } },
      {
        provide: WorkspaceStore,
        useValue: {
          start: () => undefined,
          flush: () => undefined,
          panelId: signal('newsroom'),
          sideBarWidth: signal(240),
          loadedKey: signal(null),
        },
      },
      {
        provide: LocaleService,
        useValue: {
          t: (k: string) => k,
          locale: () => 'en-US',
          direction: () => 'ltr',
          loading: () => false,
        },
      },
    ],
  });
  session.signIn({
    userId: 'jo',
    channelId: 'ch12',
    policy: {
      subjectId: 'jo',
      permVersion: 1,
      rules: [{ id: 'r', permissions: ['news:read', 'asset:read'] }],
    },
  });
  const editors = TestBed.inject(EditorStore);
  editors.open({ type: 'note', resourceId: 'a', title: 'A' });
  const fixture = TestBed.createComponent(Workbench);
  fixtures.push(fixture);
  document.body.append(fixture.nativeElement as HTMLElement);
  fixture.detectChanges();
  const root = fixture.nativeElement as HTMLElement;
  const icon = (id: string) => root.querySelector<HTMLElement>(`.activity-item[href="/${id}"]`)!;
  const side = root.querySelector<HTMLElement>('.side-bar')!;
  // What a panel holds, without waiting for the router.
  const row = document.createElement('button');
  side.append(row);
  return {
    narrow,
    editors,
    fixture,
    root,
    icon,
    side,
    row,
    frame: root.querySelector<HTMLElement>('.workbench')!,
    open: () => root.querySelector('.workbench')!.classList.contains('side-open'),
    press: (el: HTMLElement) => {
      el.focus();
      el.click();
      fixture.detectChanges();
    },
    escape: (el: HTMLElement) => {
      const event = new KeyboardEvent('keydown', {
        key: 'Escape',
        bubbles: true,
        cancelable: true,
      });
      el.dispatchEvent(event);
      fixture.detectChanges();
      return event;
    },
  };
}

describe('the workbench in a narrow window', () => {
  beforeEach(() => TestBed.resetTestingModule());
  afterEach(() => fixtures.splice(0).forEach((f) => f.nativeElement.remove()));

  it('starts with the editor; a panel’s icon brings its side bar over it, and the focus', () => {
    const t = setup();
    expect(t.frame.classList.contains('narrow')).toBe(true);
    expect(t.open()).toBe(false);
    expect(t.icon('newsroom').getAttribute('aria-expanded')).toBe('false');
    t.press(t.icon('newsroom'));
    expect(t.open()).toBe(true);
    expect(document.activeElement).toBe(t.side);
    expect(t.icon('newsroom').getAttribute('aria-expanded')).toBe('true');
  });

  it('another panel’s icon changes what is in it; the same one again puts it away', () => {
    const t = setup();
    t.press(t.icon('newsroom'));
    t.press(t.icon('media'));
    expect(t.open()).toBe(true);
    expect(t.icon('media').getAttribute('aria-expanded')).toBe('true');
    expect(t.icon('newsroom').getAttribute('aria-expanded')).toBe('false');
    expect(document.activeElement).toBe(t.side);
    t.press(t.icon('media'));
    expect(t.open()).toBe(false);
    expect(document.activeElement).toBe(t.icon('media'));
  });

  it('Escape puts it away and gives the icon the focus back; one that was for something in it does not', () => {
    const t = setup();
    t.press(t.icon('newsroom'));
    t.row.addEventListener('keydown', (e) => e.preventDefault(), { once: true });
    t.escape(t.row);
    expect(t.open()).toBe(true);
    t.escape(t.row);
    expect(t.open()).toBe(false);
    expect(document.activeElement).toBe(t.icon('newsroom'));
  });

  it('reaching for the editor puts it away: by a press, and by the focus going there', () => {
    const t = setup();
    const main = t.root.querySelector<HTMLElement>('main')!;
    t.press(t.icon('newsroom'));
    main.dispatchEvent(new Event('pointerdown', { bubbles: true }));
    t.fixture.detectChanges();
    expect(t.open()).toBe(false);
    t.press(t.icon('newsroom'));
    main.querySelector<HTMLElement>('[role=tab]')!.focus();
    t.fixture.detectChanges();
    expect(t.open()).toBe(false);
  });

  it('opening something uncovers it, and its tab has the focus; also when it was in front already', () => {
    const t = setup();
    for (const title of ['B', 'B']) {
      t.press(t.icon('newsroom'));
      t.row.focus();
      t.editors.open({ type: 'note', resourceId: 'b', title });
      t.fixture.detectChanges();
      expect(t.open()).toBe(false);
      expect(document.activeElement?.id).toBe('tab-' + t.editors.activeTab()!.id);
      expect(t.editors.activeTab()?.resourceId).toBe('b');
    }
  });

  it('what opens while the focus is elsewhere does not take it', () => {
    const t = setup();
    t.press(t.icon('newsroom'));
    t.icon('media').focus();
    t.editors.open({ type: 'note', resourceId: 'b', title: 'B' });
    t.fixture.detectChanges();
    expect(t.open()).toBe(false);
    expect(document.activeElement).toBe(t.icon('media'));
  });

  it('a window narrowed while the person is in the side bar keeps it under them, else it closes', () => {
    const t = setup(false);
    t.row.focus();
    t.narrow.set(true);
    t.fixture.detectChanges();
    expect(t.open()).toBe(true);
    t.narrow.set(false);
    t.fixture.detectChanges();
    t.icon('media').focus();
    t.narrow.set(true);
    t.fixture.detectChanges();
    expect(t.open()).toBe(false);
  });

  it('a window widened while the side bar is over the editor has it beside the editor again', () => {
    const t = setup();
    t.press(t.icon('newsroom'));
    expect(t.open()).toBe(true);
    t.narrow.set(false);
    t.fixture.detectChanges();
    expect(t.open()).toBe(false);
    t.row.focus();
    t.escape(t.row);
    expect(document.activeElement).toBe(t.row);
  });

  it('in a wide window the side bar stands beside the editor, and nothing of this happens', () => {
    const t = setup(false);
    expect(t.frame.classList.contains('narrow')).toBe(false);
    expect(t.icon('newsroom').hasAttribute('aria-expanded')).toBe(false);
    expect(t.side.hasAttribute('tabindex')).toBe(false);
    t.press(t.icon('media'));
    expect(t.open()).toBe(false);
    expect(document.activeElement).toBe(t.icon('media'));
    t.row.focus();
    t.escape(t.row);
    t.editors.open({ type: 'note', resourceId: 'b', title: 'B' });
    t.fixture.detectChanges();
    expect(document.activeElement).toBe(t.row);
  });

  it('what loses its words in the status bar keeps them for a screen reader and in a tooltip', () => {
    const t = setup();
    for (const words of t.root.querySelectorAll('.status-bar .words')) {
      const text = words.textContent!.trim();
      expect(text).not.toBe('');
      expect(words.closest('.status-item')?.getAttribute('title')).toBe(text);
    }
    expect(t.root.querySelectorAll('.status-bar .words')).toHaveLength(3);
  });

  it('breaks no WCAG rule axe can check, its side bar open', async () => {
    const t = setup();
    t.row.textContent = 'row';
    t.press(t.icon('newsroom'));
    await expectAccessible(t.root);
  });
});

// EP-11.6 — the workbench under RTL.
//
// EP-11.6 set `dir="rtl"` on <html> and stopped there. The workbench is a CSS grid, and grid tracks
// run along the INLINE axis, so `dir="rtl"` moves the activity bar and side bar to the right of the
// screen and the divider's "grow" direction with them. The drag arithmetic and the arrow keys kept
// measuring in physical pixels, so in Arabic the side bar shrank when you dragged it open.
//
// It also renders the panel names, and those were the one part of the shell EP-11.6 never
// translated: the activity bar printed a hard-coded English `title` while `workbench.panels.*`
// sat unused in both locale files.

import { signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { provideRouter, Router } from '@angular/router';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { AuthService } from '../core/auth.service.ts';
import { LocaleService } from '../core/locale.service.ts';
import { ErrorReferenceStore } from '../core/error-reference.ts';
import { SessionStore } from '../core/session.store.ts';
import { EditorStore } from './editor.store.ts';
import { PANELS } from './panels.ts';
import { Workbench } from './workbench.ts';

/** Translations exist for every key, so an untranslated string in the output is visible as English. */
class FakeLocale {
  readonly dir = signal<'ltr' | 'rtl'>('ltr');
  locale = () => (this.dir() === 'rtl' ? 'ar-AE' : 'en-US');
  direction = () => this.dir();
  loading = () => false;
  t(key: string): string {
    const ar: Record<string, string> = {
      'workbench.panels.media': 'الوسائط',
      'workbench.panels.schedule': 'الجدولة',
      'workbench.panels.newsroom': 'غرفة الأخبار',
      'workbench.panels.notBuilt': 'لم يُبنَ بعد',
    };
    return this.dir() === 'rtl' ? (ar[key] ?? key) : key;
  }
  setLocale() {
    return Promise.resolve();
  }
}

class FakeAuth {
  token = () => 'test-token';
  signOut() {
    return Promise.resolve();
  }
}

interface InternalWorkbench {
  sideBarWidth: () => number;
  minWidth: number;
  maxWidth: number;
  onResizeKey(event: KeyboardEvent): void;
  startResize(event: PointerEvent): void;
  panelTitle(panel: (typeof PANELS)[number]): string;
}

function setup() {
  const locale = new FakeLocale();
  TestBed.configureTestingModule({
    providers: [
      provideRouter([]),
      { provide: LocaleService, useValue: locale },
      { provide: AuthService, useValue: new FakeAuth() },
    ],
  });
  // Left signed OUT on purpose: an authenticated session opens the dashboard tab and connects the
  // websocket, neither of which this file is about.
  TestBed.inject(SessionStore).signOut();
  const fixture = TestBed.createComponent(Workbench);
  return { fixture, component: fixture.componentInstance as unknown as InternalWorkbench, locale };
}

/** The divider element, with the pointer-capture jsdom does not implement stubbed out. */
function divider(fixture: ReturnType<typeof setup>['fixture']): HTMLElement {
  const el = fixture.nativeElement.querySelector('.resizer') as HTMLElement;
  el.setPointerCapture = () => undefined;
  return el;
}

/**
 * Start a drag by dispatching on the divider itself rather than calling `startResize` with a
 * hand-made event: `Event.target` is read-only, and the handler reads it to attach the move
 * listeners. Going through the real template binding is also what the user does.
 */
const dragFrom = (el: HTMLElement, clientX: number): void => {
  el.dispatchEvent(new MouseEvent('pointerdown', { clientX, cancelable: true }));
};

const moveTo = (el: HTMLElement, clientX: number): void => {
  el.dispatchEvent(new MouseEvent('pointermove', { clientX }));
};

describe('Workbench', () => {
  beforeEach(() => TestBed.resetTestingModule());

  it('closing the browser tab, or signing out, with unsaved changes asks first (#795)', async () => {
    const { component } = setup();
    const store = TestBed.inject(EditorStore);
    const unload = () => {
      const event = new Event('beforeunload', { cancelable: true });
      window.dispatchEvent(event);
      return event.defaultPrevented;
    };
    store.open({ type: 'asset', resourceId: '01K0', title: 'Evening news' });
    expect(unload(), 'nothing unsaved: the tab just closes').toBe(false);
    store.setDirty(store.activeTab()!.id, true);
    expect(unload(), 'unsaved: the browser asks').toBe(true);

    const auth = TestBed.inject(AuthService) as unknown as FakeAuth;
    const signOut = vi.spyOn(auth, 'signOut');
    vi.spyOn(TestBed.inject(Router), 'navigateByUrl').mockResolvedValue(true);
    const confirm = vi.spyOn(window, 'confirm').mockReturnValue(false);
    const signOutNow = () => (component as unknown as { signOut(): Promise<void> }).signOut();
    try {
      await signOutNow();
      expect(confirm).toHaveBeenCalledWith('workbench.signOutUnsaved');
      expect(signOut, 'cancelled: still signed in').not.toHaveBeenCalled();
      confirm.mockReturnValue(true);
      await signOutNow();
      expect(signOut).toHaveBeenCalledOnce();
    } finally {
      confirm.mockRestore();
    }
  });

  it('the window is titled by the tab in hand, and by Studio alone without one (WCAG 2.4.2)', () => {
    const { fixture } = setup();
    fixture.detectChanges();
    expect(document.title).toBe('app.title');
    TestBed.inject(EditorStore).open({ type: 'asset', resourceId: '01K0', title: 'Evening news' });
    fixture.detectChanges();
    expect(document.title).toBe('Evening news — app.title');
    fixture.destroy();
    expect(document.title).toBe('app.title');
  });

  describe('the error reference (EP-21.5)', () => {
    it('shows the last refused request’s status and reference, and dismisses it', () => {
      const { fixture } = setup();
      const errors = TestBed.inject(ErrorReferenceStore);
      fixture.detectChanges();
      expect(fixture.nativeElement.querySelector('.ref')).toBeNull();

      errors.record({
        correlationId: '01K8ZQ0A1B2C3D4E5F6G7H8J9K',
        status: 500,
        method: 'POST',
        path: '/api/v1/assets',
        at: '2026-10-09T10:00:00.000Z',
      });
      fixture.detectChanges();
      const ref = fixture.nativeElement.querySelector('.ref') as HTMLElement;
      expect(ref.textContent).toContain('500');
      expect(ref.textContent).toContain('01K8ZQ0A1B2C3D4E5F6G7H8J9K');

      (ref.nextElementSibling as HTMLButtonElement).click();
      fixture.detectChanges();
      expect(fixture.nativeElement.querySelector('.ref')).toBeNull();
    });

    it('with what the service said, as English, when Studio has no translation of it (EP-45.12)', () => {
      const { fixture } = setup();
      const errors = TestBed.inject(ErrorReferenceStore);
      const said = () => fixture.nativeElement.querySelector('.said') as HTMLElement | null;
      const reference = {
        correlationId: '01K8ZQ0A1B2C3D4E5F6G7H8J9K',
        status: 409,
        method: 'POST',
        path: '/api/v1/assets',
        at: '2026-10-09T10:00:00.000Z',
      };
      errors.record(reference);
      fixture.detectChanges();
      expect(said()).toBeNull();

      expect(errors.said(reference.correlationId, 'the moon is full')).toBe(true);
      fixture.detectChanges();
      expect(said()?.textContent).toBe('the moon is full');
      expect([said()?.lang, said()?.dir]).toEqual(['en', 'ltr']);

      // Another request's words are not put beside this one's reference.
      expect(errors.said('01K0', 'something else')).toBe(false);
      fixture.detectChanges();
      expect(said()?.textContent).toBe('the moon is full');

      errors.record({ ...reference, correlationId: '01K8ZQ0A1B2C3D4E5F6G7H8J9L' });
      fixture.detectChanges();
      expect(said()).toBeNull();
    });
  });

  describe('the side-bar divider', () => {
    it('LTR: dragging right widens the side bar', () => {
      const { fixture, component } = setup();
      fixture.detectChanges();
      const el = divider(fixture);
      const start = component.sideBarWidth();

      dragFrom(el, 300);
      moveTo(el, 360);
      expect(component.sideBarWidth()).toBe(start + 60);
    });

    it('RTL: dragging LEFT widens the side bar, because the side bar is on the right', () => {
      const { fixture, component, locale } = setup();
      locale.dir.set('rtl');
      fixture.detectChanges();
      const el = divider(fixture);
      const start = component.sideBarWidth();

      dragFrom(el, 300);
      moveTo(el, 240);
      expect(component.sideBarWidth()).toBe(start + 60);

      // ...and dragging right closes it, rather than widening it off the screen.
      moveTo(el, 360);
      expect(component.sideBarWidth()).toBe(start - 60);
    });

    it('the arrow keys follow the same inline axis the drag does', () => {
      const { fixture, component, locale } = setup();
      fixture.detectChanges();
      const start = component.sideBarWidth();

      component.onResizeKey(new KeyboardEvent('keydown', { key: 'ArrowRight' }));
      expect(component.sideBarWidth()).toBe(start + 10);

      locale.dir.set('rtl');
      component.onResizeKey(new KeyboardEvent('keydown', { key: 'ArrowRight' }));
      expect(component.sideBarWidth()).toBe(start); // back where it started
    });

    it('Shift is the coarse step, and the width stays inside its bounds', () => {
      const { fixture, component } = setup();
      fixture.detectChanges();

      component.onResizeKey(new KeyboardEvent('keydown', { key: 'ArrowRight', shiftKey: true }));
      expect(component.sideBarWidth()).toBe(290); // 240 + the coarse 50, not the fine 10

      for (let i = 0; i < 20; i++) {
        component.onResizeKey(new KeyboardEvent('keydown', { key: 'ArrowLeft', shiftKey: true }));
      }
      expect(component.sideBarWidth()).toBe(component.minWidth);
    });

    it('a key that is not an arrow is left to the browser', () => {
      const { fixture, component } = setup();
      fixture.detectChanges();
      const start = component.sideBarWidth();

      const event = new KeyboardEvent('keydown', { key: 'Tab', cancelable: true });
      component.onResizeKey(event);
      expect(component.sideBarWidth()).toBe(start);
      expect(event.defaultPrevented).toBe(false);
    });
  });

  describe('panel names', () => {
    it('are translated, not hard-coded English', () => {
      const { fixture, component, locale } = setup();
      locale.dir.set('rtl');
      fixture.detectChanges();

      const media = PANELS.find((p) => p.id === 'media')!;
      expect(media.titleKey).toBe('workbench.panels.media');
      expect(component.panelTitle(media)).toBe('الوسائط');
    });

    it('an unbuilt panel says so in the reader’s language too', () => {
      const { fixture, component, locale } = setup();
      locale.dir.set('rtl');
      fixture.detectChanges();

      // Every panel of the design is built since Newsroom was (EP-38.8); the next one starts as this.
      expect(PANELS.filter((p) => !p.available)).toEqual([]);
      const newsroom = { ...PANELS.find((p) => p.id === 'newsroom')!, available: false };
      expect(component.panelTitle(newsroom)).toBe('غرفة الأخبار — لم يُبنَ بعد');
    });

    it('every panel names a key both locale files actually carry', async () => {
      // The keys used to cover six of eleven panels, so five would have rendered their raw key.
      const [en, ar] = await Promise.all([
        import('../../locales/en-US.json').then((m) => m.default as unknown),
        import('../../locales/ar-AE.json').then((m) => m.default as unknown),
      ]);
      const read = (src: unknown, key: string): unknown =>
        key.split('.').reduce<unknown>((o, k) => (o as Record<string, unknown> | null)?.[k], src);

      for (const panel of PANELS) {
        expect(read(en, panel.titleKey), `en: ${panel.titleKey}`).toBeTypeOf('string');
        expect(read(ar, panel.titleKey), `ar: ${panel.titleKey}`).toBeTypeOf('string');
      }
      expect(read(en, 'workbench.panels.notBuilt')).toBeTypeOf('string');
      expect(read(ar, 'workbench.panels.notBuilt')).toBeTypeOf('string');
    });
  });
});

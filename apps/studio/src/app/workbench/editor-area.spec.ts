// The editor area's tabs are a WAI-ARIA tab list (EP-45.2): one stop in the tab order, the arrows,
// Home and End to move, Enter and Space to select, Delete or Ctrl+F4 to close. The close mark is
// the pointer's alone — a control inside a tab would be a control inside a control.

import { signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { Subject } from 'rxjs';
import { ProfilesService } from '../core/profiles.service.ts';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { Announcer } from '../core/announcer.ts';
import { LocaleService } from '../core/locale.service.ts';
import { Viewport } from '../core/viewport.ts';
import { EditorArea } from './editor-area.ts';
import { EditorStore } from './editor.store.ts';
import { expectAccessible } from '../testing/accessible.ts';
import { channelWritesIn } from '../testing/language.ts';

function setup() {
  TestBed.configureTestingModule({
    providers: [
      EditorStore,
      { provide: LocaleService, useValue: { t: (k: string) => k, locale: () => 'en-US' } },
    ],
  });
  const store = TestBed.inject(EditorStore);
  // Tab types with no editor render the placeholder pane, so nothing else needs providing.
  store.open({ type: 'note', resourceId: 'a', title: 'A', icon: '·' });
  store.open({ type: 'note', resourceId: 'b', title: 'B', icon: '·' });
  const fixture = TestBed.createComponent(EditorArea);
  fixture.detectChanges();
  const root = fixture.nativeElement as HTMLElement;
  const tab = (title: string) =>
    Array.from(root.querySelectorAll<HTMLElement>('[role=tab]')).find(
      (t) => t.querySelector('.label')?.textContent === title,
    )!;
  return { store, fixture, root, tab };
}

const key = (target: HTMLElement, name: string) =>
  target.dispatchEvent(
    new KeyboardEvent('keydown', { key: name, bubbles: true, cancelable: true }),
  );

describe('EditorArea tabs', () => {
  beforeEach(() => TestBed.resetTestingModule());

  it('are tabs in a tablist that holds nothing else, the selected one its only stop, each tied to its panel', () => {
    const { root, tab } = setup();
    const list = root.querySelector('[role=tablist]')!;
    expect([...list.children].every((c) => c.getAttribute('role') === 'tab')).toBe(true);
    expect(tab('B').getAttribute('aria-selected')).toBe('true');
    expect(tab('A').getAttribute('aria-selected')).toBe('false');
    expect(tab('B').tabIndex).toBe(0);
    expect(tab('A').tabIndex).toBe(-1);
    const panel = root.querySelector('#' + CSS.escape(tab('B').getAttribute('aria-controls')!));
    expect(panel?.getAttribute('role')).toBe('tabpanel');
    expect(panel?.getAttribute('aria-labelledby')).toBe(tab('B').id);
    // The pointer's close is no control: not a button, not focusable, not in the accessibility tree.
    const close = tab('A').querySelector<HTMLElement>('.close')!;
    expect(close.tagName).not.toBe('BUTTON');
    expect(close.tabIndex).toBe(-1);
    expect(close.getAttribute('aria-hidden')).toBe('true');
  });

  it('a title in the customer’s language says so; a view of Studio’s own does not (EP-45.11)', () => {
    const { store, fixture, root } = setup();
    channelWritesIn('fa');
    store.open({ type: 'story', resourceId: 's1', title: 'PORT' });
    store.open({ type: 'asset', resourceId: 'm1', title: 'Hafen' });
    store.setLanguage('asset:m1', 'de');
    store.open({ type: 'collection', resourceId: 'inbox/tasks', title: 'Tasks' });
    store.open({ type: 'feed', resourceId: 'f1', title: 'Agency' });
    fixture.detectChanges();
    const labels = [...root.querySelectorAll('[role=tab] .label')];
    expect(labels.map((l) => l.getAttribute('lang'))).toEqual([null, null, 'fa', 'de', null, null]);
  });

  it('move with the arrows, Home and End — selecting as they go, mirrored right to left', () => {
    const { store, fixture, root, tab } = setup();
    store.open({ type: 'note', resourceId: 'c', title: 'C', icon: '·' });
    fixture.detectChanges();
    key(tab('C'), 'ArrowRight'); // wraps to the first
    fixture.detectChanges();
    expect(store.activeTab()?.resourceId).toBe('a');
    expect(document.activeElement).toBe(tab('A'));
    key(tab('A'), 'End');
    fixture.detectChanges();
    expect(store.activeTab()?.resourceId).toBe('c');
    key(tab('C'), 'ArrowLeft');
    fixture.detectChanges();
    expect(store.activeTab()?.resourceId).toBe('b');
    key(tab('B'), 'Home');
    fixture.detectChanges();
    expect(store.activeTab()?.resourceId).toBe('a');

    const list = root.querySelector<HTMLElement>('[role=tablist]')!;
    list.style.direction = 'rtl';
    key(tab('A'), 'ArrowLeft'); // in Arabic and Persian ← reads forward
    fixture.detectChanges();
    expect(store.activeTab()?.resourceId).toBe('b');
  });

  it('close on Delete and on Ctrl+F4, focus moving to the tab shown in its place', async () => {
    const { store, fixture, tab } = setup();
    tab('B').focus();
    key(tab('B'), 'Delete');
    fixture.detectChanges();
    await new Promise((r) => setTimeout(r));
    expect(store.activeTab()?.resourceId).toBe('a');
    expect(document.activeElement).toBe(tab('A'));
    tab('A').dispatchEvent(
      new KeyboardEvent('keydown', { key: 'F4', ctrlKey: true, bubbles: true, cancelable: true }),
    );
    fixture.detectChanges();
    expect(store.activeTab()).toBeFalsy();
  });

  it('move by keyboard as a drag would (EP-45.8): Ctrl+Shift along the strip, Ctrl+Alt between groups', async () => {
    const { store, fixture, root, tab } = setup();
    const press = (el: HTMLElement, k: string, mods: KeyboardEventInit) =>
      el.dispatchEvent(
        new KeyboardEvent('keydown', { key: k, ...mods, bubbles: true, cancelable: true }),
      );
    const order = () => store.groups().map((g) => g.tabs.map((t) => t.resourceId));
    const said = () => TestBed.inject(Announcer).message().trim();

    // Along the strip: B to the front. The arrow alone would only have selected A.
    press(tab('B'), 'ArrowLeft', { ctrlKey: true, shiftKey: true });
    fixture.detectChanges();
    expect(order()).toEqual([['b', 'a']]);
    expect(said()).toBe('editor.movedTo');
    expect(store.activeTab()?.resourceId).toBe('b');
    // At the end it stops rather than wrapping.
    press(tab('B'), 'ArrowLeft', { ctrlKey: true, shiftKey: true });
    expect(order()).toEqual([['b', 'a']]);

    // Into the next group: there is none, so B opens one, as Split does; the focus follows it.
    press(tab('B'), 'ArrowRight', { ctrlKey: true, altKey: true });
    fixture.detectChanges();
    expect(order()).toEqual([['a'], ['b']]);
    expect(said()).toBe('editor.movedToGroup');
    await new Promise((r) => setTimeout(r));
    expect(document.activeElement).toBe(tab('B'));

    // And back: the group it leaves empty goes away.
    press(tab('B'), 'ArrowLeft', { ctrlKey: true, altKey: true });
    fixture.detectChanges();
    expect(order()).toEqual([['a', 'b']]);

    // Right to left, → reads backwards: Ctrl+Shift+→ moves B towards the front.
    root.querySelector<HTMLElement>('[role=tablist]')!.style.direction = 'rtl';
    press(tab('B'), 'ArrowRight', { ctrlKey: true, shiftKey: true });
    fixture.detectChanges();
    expect(order()).toEqual([['b', 'a']]);
  });

  it('close on a middle click; one with unsaved changes asks first, whichever way it is closed (#795)', () => {
    const { store, fixture, tab } = setup();
    const middle = (el: HTMLElement) => {
      const down = new MouseEvent('mousedown', { button: 1, bubbles: true, cancelable: true });
      el.dispatchEvent(down);
      expect(down.defaultPrevented, 'no autoscroll or paste').toBe(true);
      el.dispatchEvent(new MouseEvent('auxclick', { button: 1, bubbles: true, cancelable: true }));
      fixture.detectChanges();
    };
    const ids = () => store.groups().flatMap((g) => g.tabs.map((t) => t.resourceId));
    const asked: string[] = [];
    let answer = false;
    const confirm = vi.spyOn(window, 'confirm').mockImplementation((q) => {
      asked.push(String(q));
      return answer;
    });
    try {
      // A clean tab closes at once.
      store.open({ type: 'note', resourceId: 'c', title: 'C', icon: '·' });
      fixture.detectChanges();
      middle(tab('C'));
      expect(ids()).toEqual(['a', 'b']);
      expect(asked).toEqual([]);

      // A dirty one asks, naming it; cancelled, it stays.
      const b = store.groups()[0]!.tabs.find((t) => t.resourceId === 'b')!;
      store.setDirty(b.id, true);
      fixture.detectChanges();
      middle(tab('B'));
      expect(asked).toEqual(['editor.closeDirty'.replace('{title}', 'B')]);
      expect(ids()).toEqual(['a', 'b']);
      // The close mark and the keyboard ask the same.
      tab('B').querySelector<HTMLElement>('.close')!.click();
      key(tab('B'), 'Delete');
      expect(asked).toHaveLength(3);
      expect(ids()).toEqual(['a', 'b']);
      // Confirmed, it closes.
      answer = true;
      middle(tab('B'));
      expect(ids()).toEqual(['a']);
      // Another button's auxclick (the right one) closes nothing.
      tab('A').dispatchEvent(new MouseEvent('auxclick', { button: 2, bubbles: true }));
      expect(ids()).toEqual(['a']);
    } finally {
      confirm.mockRestore();
    }
  });

  it('breaks no WCAG rule axe can check', async () => {
    const { root } = setup();
    await expectAccessible(root);
  });

  it('the one in hand is brought onto the strip, whoever opened it (EP-45.9)', () => {
    const seen: string[] = [];
    const proto = Element.prototype as { scrollIntoView?: unknown };
    const was = proto.scrollIntoView;
    proto.scrollIntoView = function (this: Element, how: unknown) {
      seen.push(this.id + JSON.stringify(how));
    };
    try {
      const { store, fixture } = setup();
      const nearest = '{"block":"nearest","inline":"nearest"}';
      expect(seen).toEqual(['tab-' + store.activeTab()!.id + nearest]);
      store.open({ type: 'note', resourceId: 'c', title: 'C', icon: '·' });
      fixture.detectChanges();
      expect(seen[1]).toBe('tab-' + store.activeTab()!.id + nearest);
      store.setDirty(store.activeTab()!.id, true);
      fixture.detectChanges();
      expect(seen, 'a change to the tab itself scrolls nothing').toHaveLength(2);
    } finally {
      proto.scrollIntoView = was;
    }
  });

  it('select on Enter and on Space, which does not scroll', () => {
    const { store, fixture, tab } = setup();
    key(tab('A'), 'Enter');
    fixture.detectChanges();
    expect(store.activeTab()?.resourceId).toBe('a');

    const notCancelled = key(tab('B'), ' ');
    fixture.detectChanges();
    expect(store.activeTab()?.resourceId).toBe('b');
    expect(notCancelled).toBe(false); // preventDefault'ed
  });

  it('close on a click of the close mark, without selecting the tab on the way', () => {
    const { store, fixture, tab } = setup();
    tab('A').querySelector<HTMLElement>('.close')!.click();
    fixture.detectChanges();
    expect(store.activeTab()?.resourceId).toBe('b');
    expect(tab('A')).toBeUndefined();
  });
});

describe('EditorArea in a narrow window (EP-45.9)', () => {
  const narrow = signal(true);
  beforeEach(() => {
    TestBed.resetTestingModule();
    TestBed.configureTestingModule({ providers: [{ provide: Viewport, useValue: { narrow } }] });
    narrow.set(true);
  });
  const shown = (root: HTMLElement) =>
    [...root.querySelectorAll('.group')].map((g) => !g.classList.contains('away'));
  const next = (root: HTMLElement) =>
    root.querySelector<HTMLButtonElement>('.group:not(.away) button.split');

  it('one group is shown, the one in use; the button goes round them, with the focus and its place said', async () => {
    const { store, fixture, root, tab } = setup();
    expect(next(root), 'one group: nothing to go to, and no room to split').toBeNull();
    store.splitTo(store.groups()[0]!.id, store.activeTab()!.id);
    fixture.detectChanges();
    expect(shown(root)).toEqual([false, true]);
    expect(next(root)!.textContent).toContain('2/2');
    expect(next(root)!.getAttribute('aria-label')).toBe('editor.nextGroup');
    const say = vi.spyOn(TestBed.inject(Announcer), 'say');

    next(root)!.click();
    fixture.detectChanges();
    expect(shown(root)).toEqual([true, false]);
    expect(next(root)!.textContent).toContain('1/2');
    await new Promise((r) => setTimeout(r));
    expect(document.activeElement).toBe(tab('A'));
    expect(say).toHaveBeenCalledWith('editor.movedToGroup');

    next(root)!.click();
    fixture.detectChanges();
    expect(shown(root)).toEqual([false, true]);
  });

  it('a wider window shows them side by side again, and can split', () => {
    const { store, fixture, root } = setup();
    store.splitTo(store.groups()[0]!.id, store.activeTab()!.id);
    narrow.set(false);
    store.open({ type: 'note', resourceId: 'c', title: 'C', icon: '·' });
    fixture.detectChanges();
    expect(shown(root)).toEqual([true, true]);
    expect(next(root)!.getAttribute('aria-label')).toBe('editor.split');
  });
});

describe('EditorArea editors', () => {
  beforeEach(() => TestBed.resetTestingModule());

  // Each editor kind is `@defer`red out of the initial bundle. The risk of that is quiet: a
  // wrapper that never resolves still compiles, and the pane shows "Opening…" forever.
  it('render a deferred editor once its chunk has loaded, with a placeholder meanwhile', async () => {
    TestBed.configureTestingModule({
      providers: [
        EditorStore,
        { provide: LocaleService, useValue: { t: (k: string) => k, locale: () => 'en-US' } },
        { provide: ProfilesService, useValue: { get: () => new Subject() } },
      ],
    });
    TestBed.inject(EditorStore).open({
      type: 'profile',
      resourceId: 'channel/broadcast',
      title: 'Broadcast',
      icon: '⚙',
    });
    const fixture = TestBed.createComponent(EditorArea);
    fixture.detectChanges();
    const root = fixture.nativeElement as HTMLElement;
    expect(root.querySelector('atlas-profile-editor')).toBeNull();
    expect(root.textContent).toContain('editor.loading');

    await fixture.whenStable();
    fixture.detectChanges();
    expect(root.querySelector('atlas-profile-editor')).not.toBeNull();
    expect(root.textContent).not.toContain('editor.loading');
  });
});

// EP-45.9 (WCAG 1.4.10) — a collection too narrow for its grid and its pane side by side shows one at
// a time. The pane takes the grid's place, except while the arrows go through the rows: they choose
// each row they reach, and the second would be out of reach if the first one's pane hid the grid.

import { Component, signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { LocaleService } from '../../core/locale.service.ts';
import { expectAccessible } from '../../testing/accessible.ts';
import { CollectionLayout } from './collection-layout.ts';
import { DataGrid, type GridColumn } from './data-grid.ts';

@Component({
  imports: [CollectionLayout, DataGrid],
  template: `
    <atlas-collection-layout
      heading="Wires"
      [canCreate]="true"
      createLabel="New"
      [paneOpen]="chosen() !== null"
      [paneTitle]="chosen() ?? ''"
      (create)="chosen.set('new')"
      (closePane)="close()"
    >
      <button tools type="button" class="open-one" (click)="chosen.set('b')">Open b</button>
      <atlas-data-grid
        grid
        [columns]="columns"
        [rows]="rows"
        [rowId]="id"
        [selected]="chosen()"
        (chosen)="chosen.set($event)"
      />
      <input detail aria-label="Slug" />
    </atlas-collection-layout>
  `,
})
class Host {
  readonly columns: GridColumn<string>[] = [{ key: 'name', label: 'Name', value: (r) => r }];
  readonly rows = ['a', 'b', 'c'];
  readonly id = (r: string) => r;
  readonly chosen = signal<string | null>(null);
  stays = false;
  close(): void {
    if (!this.stays) this.chosen.set(null);
  }
}

let resized: () => void = () => undefined;
let host: HTMLElement | null = null;

function setup(width: number) {
  const fixture = TestBed.createComponent(Host);
  host = fixture.nativeElement as HTMLElement;
  document.body.append(host);
  fixture.detectChanges();
  const root = host;
  const layout = root.querySelector<HTMLElement>('atlas-collection-layout')!;
  const to = (w: number): void => {
    Object.defineProperty(root.querySelector('.body')!, 'clientWidth', {
      value: w,
      configurable: true,
    });
    resized();
    fixture.detectChanges();
  };
  to(width);
  const row = (id: string) => root.querySelector<HTMLElement>(`tr[data-row="${id}"]`)!;
  return {
    fixture,
    root,
    to,
    row,
    chosen: fixture.componentInstance.chosen,
    host: fixture.componentInstance,
    pane: () => root.querySelector<HTMLElement>('aside.pane'),
    /** What is drawn: the stylesheet hides one or the other by these classes. */
    shown: () => {
      const has = (c: string) => layout.classList.contains(c);
      if (!has('single')) return root.querySelector('aside.pane') ? 'both' : 'grid';
      return has('replaced') ? 'pane' : 'grid';
    },
    browsing: () => layout.classList.contains('browsing'),
    press: async (el: HTMLElement) => {
      el.focus();
      el.click();
      await fixture.whenStable();
      fixture.detectChanges();
    },
    key: async (key: string) => {
      document.activeElement!.dispatchEvent(
        new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }),
      );
      fixture.detectChanges();
      await fixture.whenStable();
      fixture.detectChanges();
    },
  };
}

describe('a collection with no room for its grid and its pane', () => {
  beforeEach(() => {
    vi.stubGlobal(
      'ResizeObserver',
      class {
        constructor(told: () => void) {
          resized = told;
        }
        observe = () => undefined;
        disconnect = () => undefined;
      },
    );
    TestBed.resetTestingModule();
    TestBed.configureTestingModule({
      providers: [
        {
          provide: LocaleService,
          useValue: { t: (k: string) => k, locale: () => 'en-US', loading: () => false },
        },
      ],
    });
  });
  afterEach(() => {
    host?.remove();
    vi.unstubAllGlobals();
  });

  it('a row that is pressed opens in the grid’s place, and the pane has the focus the row had', async () => {
    const t = setup(272);
    expect(t.shown()).toBe('grid');
    await t.press(t.row('a'));
    expect(t.shown()).toBe('pane');
    expect(document.activeElement).toBe(t.pane());
  });

  it('closing it brings the grid back, the focus on the row it came from', async () => {
    const t = setup(272);
    await t.press(t.row('b'));
    await t.key('Escape');
    expect(t.shown()).toBe('grid');
    expect(document.activeElement).toBe(t.row('b'));
  });

  it('the arrows go through the rows without leaving the grid; Enter opens the one reached', async () => {
    const t = setup(272);
    t.row('a').focus();
    await t.key('ArrowDown');
    expect([t.chosen(), t.shown(), t.browsing()]).toEqual(['b', 'grid', true]);
    await t.key('ArrowDown');
    await t.key('ArrowUp');
    await t.key('ArrowDown');
    expect([t.chosen(), t.shown()]).toEqual(['c', 'grid']);
    expect(document.activeElement).toBe(t.row('c'));
    await t.key('Enter');
    expect([t.shown(), t.browsing()]).toEqual(['pane', false]);
    expect(document.activeElement).toBe(t.pane());
  });

  it('the first arrow may also go up', async () => {
    const t = setup(272);
    t.row('a').focus();
    await t.key('ArrowUp');
    expect([t.chosen(), t.shown()]).toEqual(['a', 'grid']);
    expect(document.activeElement).toBe(t.row('a'));
  });

  it('a press opens the row the arrows had reached', async () => {
    const t = setup(272);
    t.row('a').focus();
    await t.key('ArrowDown');
    await t.press(t.row('b'));
    expect(t.shown()).toBe('pane');
  });

  it('New takes the grid’s place at its first field, also after the arrows', async () => {
    const t = setup(272);
    t.row('a').focus();
    await t.key('ArrowDown');
    await t.press(t.root.querySelector<HTMLElement>('button.new')!);
    expect(t.shown()).toBe('pane');
    expect(document.activeElement).toBe(t.root.querySelector('input[detail]'));
  });

  it('a pane its view opens by itself takes the focus only from what it hid', async () => {
    const t = setup(272);
    await t.press(t.root.querySelector<HTMLElement>('.open-one')!);
    expect(t.shown()).toBe('pane');
    expect(document.activeElement).toBe(t.pane());

    t.chosen.set(null);
    t.fixture.detectChanges();
    const elsewhere = document.createElement('button');
    document.body.append(elsewhere);
    elsewhere.focus();
    t.chosen.set('a');
    t.fixture.detectChanges();
    await t.fixture.whenStable();
    expect(t.shown()).toBe('pane');
    expect(document.activeElement).toBe(elsewhere);
    elsewhere.remove();
  });

  it('a close the view refuses leaves the pane, and the focus in it', async () => {
    const t = setup(272);
    await t.press(t.row('a'));
    t.host.stays = true;
    t.root.querySelector<HTMLElement>('input[detail]')!.focus();
    await t.key('Escape');
    expect(t.shown()).toBe('pane');
    expect(document.activeElement).toBe(t.root.querySelector('input[detail]'));
  });

  it('are side by side from 560px; narrowed, what the person is in stays', async () => {
    const t = setup(560);
    await t.press(t.row('a'));
    expect(t.shown()).toBe('both');
    expect(document.activeElement).toBe(t.row('a'));
    t.to(559);
    expect(t.shown()).toBe('grid');
    expect(document.activeElement).toBe(t.row('a'));

    t.to(800);
    t.root.querySelector<HTMLElement>('input[detail]')!.focus();
    t.to(400);
    expect(t.shown()).toBe('pane');
    expect(document.activeElement).toBe(t.root.querySelector('input[detail]'));
  });

  it('a pane that is written in stays when the window narrows, though the arrows were used before', async () => {
    const t = setup(800);
    t.row('a').focus();
    await t.key('ArrowDown');
    t.root.querySelector<HTMLElement>('input[detail]')!.focus();
    (document.activeElement as HTMLElement).blur();
    t.to(300);
    expect(t.shown()).toBe('pane');
  });

  it('a tab in the background has no width, and keeps its layout', async () => {
    const t = setup(800);
    await t.press(t.row('a'));
    t.to(0);
    expect(t.shown()).toBe('both');
  });

  it('breaks no WCAG rule axe can check, the pane in the grid’s place', async () => {
    const t = setup(272);
    await t.press(t.row('a'));
    await expectAccessible(t.root);
  });
});

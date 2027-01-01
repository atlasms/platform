// The collection tabs (#768): the grid (filter, sort, choose, keys), the pane's scoped editor
// store (an editor written for a tab of its own, reused unchanged), the navigation tree and the
// one-row view tabs — then the Users and Field schemas grids over their services.

import { Component, inject, input, signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { Subject } from 'rxjs';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { CategoriesService } from '../../core/categories.service.ts';
import { FieldSchemasService } from '../../core/field-schemas.service.ts';
import type { CreateUser, User, UserPage } from '../../core/generated/iam.types.ts';
import type { Category, FieldSchema } from '../../core/generated/mam.types.ts';
import { LocaleService } from '../../core/locale.service.ts';
import { MediaTypesStore } from '../../core/media-types.store.ts';
import { UsersService } from '../../core/users.service.ts';
import { EditorStore } from '../../workbench/editor.store.ts';
import { NavTree, type NavNode } from '../../workbench/nav-tree.ts';
import { FieldSchemaEditor } from '../field-schema-editor.ts';
import { UserEditor } from '../user-editor.ts';
import { SchemasCollection } from './admin/schemas-collection.ts';
import { UsersCollection } from './admin/users-collection.ts';
import { CollectionLayout, CollectionPane } from './collection-layout.ts';
import { formatWhen } from '../../core/format.ts';
import { DataGrid, type GridColumn } from './data-grid.ts';
import { expectAccessible } from '../../testing/accessible.ts';
import { channelWritesIn, langsOf } from '../../testing/language.ts';

const locale = { t: (k: string) => k, locale: () => 'en-US', loading: () => false };

interface Row {
  id: string;
  name: string;
  size: number;
}
const ROWS: Row[] = [
  { id: 'a', name: 'Beta', size: 10 },
  { id: 'b', name: 'alpha', size: 2 },
  { id: 'c', name: 'Gamma', size: 30 },
];
const COLUMNS: GridColumn<Row>[] = [
  { key: 'name', label: 'Name', value: (r) => r.name },
  { key: 'size', label: 'Size', value: (r) => String(r.size), align: 'end' },
];

@Component({
  selector: 'atlas-grid-host',
  imports: [DataGrid],
  template: `<atlas-data-grid
    [columns]="columns"
    [rows]="rows"
    [rowId]="rowId"
    [selected]="selected()"
    [filter]="filter()"
    empty="none"
    (chosen)="chosen.push($event.id); selected.set($event.id)"
  />`,
})
class GridHost {
  columns = COLUMNS;
  rows = ROWS;
  rowId = (r: Row) => r.id;
  readonly selected = signal<string | null>(null);
  readonly filter = signal('');
  chosen: string[] = [];
}

const names = (root: HTMLElement) =>
  Array.from(root.querySelectorAll('tbody tr')).map(
    (tr) => tr.querySelector('td')?.textContent?.trim() ?? '',
  );

describe('DataGrid', () => {
  beforeEach(() => {
    TestBed.resetTestingModule();
    TestBed.configureTestingModule({ providers: [{ provide: LocaleService, useValue: locale }] });
  });

  it('a date column sorts by its moment, not by the words a calendar writes it in (EP-45.6)', () => {
    const fixture = TestBed.createComponent(GridHost);
    const at: Record<string, string> = {
      a: '2027-04-03T09:00:00Z',
      b: '2026-12-26T09:00:00Z',
      c: '2026-01-05T09:00:00Z',
    };
    fixture.componentInstance.columns = [
      { key: 'name', label: 'Name', value: (r) => r.name },
      {
        key: 'at',
        label: 'When',
        value: (r) => formatWhen('en-US', at[r.id], 'date'),
        sortValue: (r) => at[r.id]!,
      },
    ];
    fixture.detectChanges();
    const root = fixture.nativeElement as HTMLElement;
    root.querySelectorAll<HTMLButtonElement>('th button')[1]!.click();
    fixture.detectChanges();
    // Alphabetically, "Apr 3, 2027" would come first and "Jan 5, 2026" after "Dec 26, 2026".
    expect(names(root)).toEqual(['Gamma', 'alpha', 'Beta']);
  });

  it('filters over every column, sorts by a header (numbers as numbers), and says when nothing matches', () => {
    const fixture = TestBed.createComponent(GridHost);
    fixture.detectChanges();
    const root = fixture.nativeElement as HTMLElement;
    expect(names(root)).toEqual(['Beta', 'alpha', 'Gamma']);

    const [byName, bySize] = Array.from(root.querySelectorAll<HTMLButtonElement>('th button'));
    bySize!.click();
    fixture.detectChanges();
    expect(names(root)).toEqual(['alpha', 'Beta', 'Gamma']); // 2 < 10 < 30, not "10" < "2"
    expect(root.querySelector('th[aria-sort]')?.getAttribute('aria-sort')).toBe('ascending');
    bySize!.click();
    fixture.detectChanges();
    expect(names(root)).toEqual(['Gamma', 'Beta', 'alpha']);
    byName!.click();
    fixture.detectChanges();
    expect(names(root)).toEqual(['alpha', 'Beta', 'Gamma']);

    fixture.componentInstance.filter.set('MM');
    fixture.detectChanges();
    expect(names(root)).toEqual(['Gamma']);
    fixture.componentInstance.filter.set('zzz');
    fixture.detectChanges();
    expect(root.querySelector('tr.empty')?.textContent).toContain('grid.noMatch');
  });

  it('breaks no WCAG rule axe can check', async () => {
    const fixture = TestBed.createComponent(GridHost);
    fixture.detectChanges();
    await expectAccessible(fixture.nativeElement as HTMLElement);
  });

  it('a click chooses a row; ↓ and ↑ choose the next and the previous', () => {
    const fixture = TestBed.createComponent(GridHost);
    fixture.detectChanges();
    const root = fixture.nativeElement as HTMLElement;
    (root.querySelectorAll('tbody tr')[0] as HTMLElement).click();
    fixture.detectChanges();
    expect(root.querySelector('tr[aria-selected=true]')?.textContent).toContain('Beta');
    const grid = root.querySelector('atlas-data-grid') as HTMLElement;
    grid.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }));
    fixture.detectChanges();
    grid.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }));
    fixture.detectChanges();
    grid.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowUp', bubbles: true }));
    expect(fixture.componentInstance.chosen).toEqual(['a', 'b', 'c', 'b']);
  });
});

/** An editor written for a tab of its own: it marks the tab dirty, renames it, closes it. */
@Component({ selector: 'atlas-fake-editor', template: '' })
class FakeEditor {
  readonly tabId = input.required<string>();
  readonly editors = inject(EditorStore);
}

@Component({
  selector: 'atlas-pane-host',
  imports: [CollectionPane, FakeEditor],
  template: `<atlas-collection-pane
    paneId="collection:admin/x#1"
    (saved)="events.push('saved')"
    (closed)="events.push('closed')"
    (dirtyChange)="events.push('dirty:' + $event)"
  >
    <atlas-fake-editor tabId="collection:admin/x#1" />
  </atlas-collection-pane>`,
})
class PaneHost {
  events: string[] = [];
}

describe('CollectionPane', () => {
  beforeEach(() => TestBed.resetTestingModule());

  it("turns the editor's own-tab calls into the pane's events, and passes every other call through", () => {
    localStorage.clear();
    TestBed.configureTestingModule({ providers: [EditorStore] });
    const fixture = TestBed.createComponent(PaneHost);
    fixture.detectChanges();
    const root = TestBed.inject(EditorStore);
    const editor = fixture.debugElement.query((d) => d.name === 'atlas-fake-editor')
      .componentInstance as FakeEditor;
    const store = editor.editors;
    expect(store).not.toBe(root);

    store.setDirty('collection:admin/x#1', true);
    store.setDirty('collection:admin/x#1', false); // dirty → clean: the editor saved
    store.setTitle('collection:admin/x#1', 'Renamed');
    store.closeTab('collection:admin/x#1');
    expect(fixture.componentInstance.events).toEqual([
      'dirty:true',
      'dirty:false',
      'saved',
      'saved',
      'closed',
    ]);

    // Anything else is the workbench's: an editor opening the history opens a real tab.
    store.open({ type: 'history', resourceId: 'asset/1', title: 'History' });
    expect(root.activeTab()?.id).toBe('history:asset/1');
    const close = vi.spyOn(root, 'closeTab');
    store.closeTab('history:asset/1');
    expect(close).toHaveBeenCalledWith('history:asset/1');
  });
});

const TREE: NavNode[] = [
  {
    id: 'group:a',
    label: 'Group A',
    children: [
      { id: 'one', label: 'One', icon: 'codicon-person' },
      { id: 'two', label: 'Two', icon: 'codicon-person' },
    ],
  },
  { id: 'group:b', label: 'Group B', children: [{ id: 'three', label: 'Three', text: '' }] },
];

@Component({
  selector: 'atlas-tree-host',
  imports: [NavTree],
  template: `<atlas-nav-tree [nodes]="nodes" [active]="active" (opened)="opened.push($event)" />`,
})
class TreeHost {
  nodes = TREE;
  active: string | null = 'two';
  opened: string[] = [];
}

describe('the customer’s text in a list (EP-45.11)', () => {
  beforeEach(() => {
    TestBed.resetTestingModule();
    TestBed.configureTestingModule({ providers: [{ provide: LocaleService, useValue: locale }] });
    channelWritesIn('fa');
  });

  it('a column says whose text its cells hold; one that does not says nothing', () => {
    const fixture = TestBed.createComponent(GridHost);
    fixture.componentInstance.columns = [
      { ...COLUMNS[0]!, text: (r) => (r.id === 'b' ? 'de' : '') },
      COLUMNS[1]!,
    ];
    fixture.detectChanges();
    const cells = (n: number) => [
      `tbody tr:nth-child(${n}) td`,
      `tbody tr:nth-child(${n}) td + td`,
    ];
    expect(langsOf(fixture.nativeElement as HTMLElement, ...cells(1), ...cells(2))).toEqual([
      'fa',
      null,
      'de',
      null,
    ]);
  });

  it('a leaf of the tree says it of its label, and the pane of its title', () => {
    const tree = TestBed.createComponent(TreeHost);
    tree.detectChanges();
    expect(
      langsOf(
        tree.nativeElement as HTMLElement,
        '[data-node="three"] .label',
        '[data-node="one"] .label',
      ),
    ).toEqual(['fa', null]);

    const layout = TestBed.createComponent(CollectionLayout);
    layout.componentRef.setInput('heading', 'Stories');
    layout.componentRef.setInput('icon', 'codicon-book');
    layout.componentRef.setInput('paneOpen', true);
    layout.componentRef.setInput('paneTitle', 'PORT');
    layout.detectChanges();
    const root = layout.nativeElement as HTMLElement;
    expect(langsOf(root, '.pane-title')).toEqual([null]);
    layout.componentRef.setInput('paneText', '');
    layout.detectChanges();
    expect(langsOf(root, '.pane-title')).toEqual(['fa']);
  });
});

describe('NavTree', () => {
  beforeEach(() => {
    TestBed.resetTestingModule();
    TestBed.configureTestingModule({ providers: [{ provide: LocaleService, useValue: locale }] });
  });

  it('opens a leaf, folds a group, marks the active leaf, and walks with the keys', () => {
    const fixture = TestBed.createComponent(TreeHost);
    fixture.detectChanges();
    const root = fixture.nativeElement as HTMLElement;
    const rows = () =>
      Array.from(root.querySelectorAll('[role=treeitem]')).map((r) => r.textContent?.trim());
    expect(rows()).toEqual(['Group A', 'One', 'Two', 'Group B', 'Three']);
    expect(root.querySelector('[aria-selected=true]')?.textContent?.trim()).toBe('Two');
    // The active leaf is the one row in the tab order.
    expect(root.querySelector('[tabindex="0"]')?.textContent?.trim()).toBe('Two');

    (root.querySelector('[data-node="one"]') as HTMLElement).click();
    expect(fixture.componentInstance.opened).toEqual(['one']);

    (root.querySelector('[data-node="group:a"]') as HTMLElement).click();
    fixture.detectChanges();
    expect(rows()).toEqual(['Group A', 'Group B', 'Three']);
    expect(root.querySelector('[data-node="group:a"]')?.getAttribute('aria-expanded')).toBe(
      'false',
    );

    // → opens the folded group; ↓ steps into it; Enter opens the leaf.
    const key = (node: string, k: string) => {
      root
        .querySelector(`[data-node="${node}"]`)
        ?.dispatchEvent(new KeyboardEvent('keydown', { key: k, bubbles: true }));
      fixture.detectChanges();
    };
    key('group:a', 'ArrowRight');
    expect(rows()).toEqual(['Group A', 'One', 'Two', 'Group B', 'Three']);
    key('group:a', 'ArrowDown');
    expect(root.querySelector('[tabindex="0"]')?.textContent?.trim()).toBe('One');
    key('one', 'Enter');
    expect(fixture.componentInstance.opened).toEqual(['one', 'one']);
  });

  it('breaks no WCAG rule axe can check', async () => {
    const fixture = TestBed.createComponent(TreeHost);
    fixture.detectChanges();
    await expectAccessible(fixture.nativeElement as HTMLElement);
  });

  it('a leaf carries its count and its quiet text; a zero count is no badge', () => {
    const fixture = TestBed.createComponent(TreeHost);
    fixture.componentInstance.nodes = [
      { id: 'tasks', label: 'Tasks', badge: 3, badgeLabel: 'open' },
      { id: 'none', label: 'Nothing', badge: 0 },
      { id: 'day', label: '2026-12-25', decoration: 'draft' },
    ];
    fixture.detectChanges();
    const root = fixture.nativeElement as HTMLElement;
    const badges = Array.from(root.querySelectorAll('.badge'));
    expect(badges.map((b) => b.textContent?.trim())).toEqual(['3']);
    expect(badges[0]?.getAttribute('aria-label')).toBe('3 open');
    expect(root.querySelector('[data-node="day"] .decoration')?.textContent?.trim()).toBe('draft');
  });
});

const user = (over: Partial<User> = {}): User => ({
  id: '01H0000000000000000000000A',
  channelId: 'ch12',
  username: 'ops',
  state: 'active',
  permVersion: 1,
  version: 1,
  createdAt: '2026-09-21T00:00:00.000Z',
  ...over,
});

class FakeUsers {
  readonly lists: { options: Record<string, unknown>; result: Subject<UserPage> }[] = [];
  readonly creates: { body: CreateUser; result: Subject<User> }[] = [];
  list(options: Record<string, unknown>) {
    const result = new Subject<UserPage>();
    this.lists.push({ options, result });
    return result;
  }
  create(body: CreateUser) {
    const result = new Subject<User>();
    this.creates.push({ body, result });
    return result;
  }
}

@Component({ selector: 'atlas-user-editor', template: '' })
class StubUserEditor {
  readonly userId = input.required<string>();
  readonly tabId = input.required<string>();
}

function usersGrid() {
  localStorage.clear();
  const fake = new FakeUsers();
  TestBed.configureTestingModule({
    providers: [
      EditorStore,
      { provide: UsersService, useValue: fake },
      { provide: LocaleService, useValue: locale },
    ],
  });
  TestBed.overrideComponent(UsersCollection, {
    remove: { imports: [UserEditor] },
    add: { imports: [StubUserEditor] },
  });
  const fixture = TestBed.createComponent(UsersCollection);
  fixture.componentRef.setInput('tabId', 'collection:admin/users');
  fixture.detectChanges();
  return {
    fixture,
    fake,
    root: fixture.nativeElement as HTMLElement,
    component: fixture.componentInstance as unknown as {
      username: string;
      password: string;
      service: boolean;
      createError: () => string | null;
      create(): void;
    },
    pane: () =>
      fixture.debugElement.query((d) => d.name === 'atlas-user-editor')?.componentInstance as
        StubUserEditor | undefined,
  };
}

describe('UsersCollection', () => {
  beforeEach(() => TestBed.resetTestingModule());

  it('reads every page IAM serves, keyset after keyset, and edits the chosen user in the pane', () => {
    const t = usersGrid();
    expect(t.fake.lists[0]?.options).toEqual({ limit: 200 });
    t.fake.lists[0]?.result.next({
      items: [user(), user({ id: '01H0000000000000000000000B', username: 'anchor' })],
      nextCursor: '01H0000000000000000000000B',
    });
    expect(t.fake.lists[1]?.options).toEqual({ limit: 200, after: '01H0000000000000000000000B' });
    t.fake.lists[1]?.result.next({
      items: [user({ id: '01H0000000000000000000000C', username: 'third', state: 'locked' })],
    });
    t.fake.lists.forEach((l) => l.result.complete());
    t.fixture.detectChanges();
    expect(names(t.root)).toEqual(['ops', 'anchor', 'third']);
    expect(t.root.querySelector('td[data-tone=danger]')?.textContent).toContain(
      'admin.state.locked',
    );

    (t.root.querySelectorAll('tbody tr')[1] as HTMLElement).click();
    t.fixture.detectChanges();
    expect(t.pane()?.userId()).toBe('01H0000000000000000000000B');
    expect(t.pane()?.tabId()).toBe('collection:admin/users#01H0000000000000000000000B');
  });

  it('by keyboard: Enter opens a row into the pane, Escape closes it and gives the row the focus back (EP-45.3)', () => {
    const t = usersGrid();
    t.fake.lists[0]?.result.next({
      items: [user(), user({ id: '01H0000000000000000000000B', username: 'anchor' })],
    });
    t.fake.lists[0]?.result.complete();
    t.fixture.detectChanges();
    const rowOf = (id: string) => t.root.querySelector<HTMLElement>(`tr[data-row="${id}"]`)!;
    const key = (el: Element, k: string) =>
      el.dispatchEvent(new KeyboardEvent('keydown', { key: k, bubbles: true, cancelable: true }));

    // ↓ chooses the next row and keeps the focus in the grid: the pane is a preview.
    const first = t.root.querySelector<HTMLElement>('tbody tr')!;
    first.focus();
    key(first, 'ArrowDown');
    t.fixture.detectChanges();
    expect(t.root.querySelector('aside.pane')).not.toBeNull();
    expect(t.root.querySelector('aside.pane')!.contains(document.activeElement)).toBe(false);

    // Enter opens the focused row: the pane takes the focus.
    const anchor = rowOf('01H0000000000000000000000B');
    anchor.focus();
    key(anchor, 'Enter');
    t.fixture.detectChanges();
    expect(t.pane()?.userId()).toBe('01H0000000000000000000000B');
    expect(document.activeElement).toBe(t.root.querySelector('aside.pane'));

    // Escape closes the pane, and the row it came from has the focus again.
    key(document.activeElement!, 'Escape');
    t.fixture.detectChanges();
    expect(t.root.querySelector('aside.pane')).toBeNull();
    expect(document.activeElement).toBe(rowOf('01H0000000000000000000000B'));
  });

  it('by keyboard: the pane’s divider takes the focus and the arrows resize it (EP-45.8)', () => {
    localStorage.removeItem('atlas.collectionPane'); // the pane's own default, 460px
    const t = usersGrid();
    t.fake.lists[0]?.result.next({ items: [user()] });
    t.fake.lists[0]?.result.complete();
    t.fixture.detectChanges();
    (t.root.querySelector('tbody tr') as HTMLElement).click();
    t.fixture.detectChanges();
    const sash = t.root.querySelector<HTMLElement>('.sash')!;
    expect(sash.tabIndex).toBe(0);
    // jsdom lays nothing out: give the body a width, so the pane may take up to 70% of it.
    Object.defineProperty(sash.parentElement!, 'clientWidth', { value: 1000, configurable: true });
    const width = () => Number(sash.getAttribute('aria-valuenow'));
    const press = (k: string, shiftKey = false) => {
      sash.dispatchEvent(
        new KeyboardEvent('keydown', { key: k, shiftKey, bubbles: true, cancelable: true }),
      );
      t.fixture.detectChanges();
    };
    // The pane is at the inline end: in LTR, moving the divider left widens it.
    press('ArrowLeft');
    expect(width()).toBe(470);
    press('ArrowRight', true);
    expect(width()).toBe(420);
    // Never past 70% of the body, never under its least.
    for (let i = 0; i < 20; i++) press('ArrowLeft', true);
    expect(width()).toBe(700);
    for (let i = 0; i < 20; i++) press('ArrowRight', true);
    expect(width()).toBe(320);
    expect(sash.getAttribute('aria-valuemin')).toBe('320');

    // Chosen wide, then the body narrows (a smaller window): the first press to widen starts from
    // the width the pane is drawn at, so it does not narrow the pane, and stops at the room there is.
    for (let i = 0; i < 20; i++) press('ArrowLeft', true);
    Object.defineProperty(sash.parentElement!, 'clientWidth', { value: 600, configurable: true });
    press('ArrowRight'); // 420 drawn (70% of 600) → 410
    expect(width()).toBe(410);
    press('ArrowLeft', true);
    expect(width()).toBe(420);
  });

  it('by keyboard: New puts the focus on the create form, and closing it gives New the focus back', () => {
    const t = usersGrid();
    t.fake.lists[0]?.result.next({ items: [] });
    t.fake.lists[0]?.result.complete();
    t.fixture.detectChanges();
    t.root.querySelector<HTMLButtonElement>('button.new')!.click();
    t.fixture.detectChanges();
    const pane = t.root.querySelector('aside.pane')!;
    expect(pane.contains(document.activeElement)).toBe(true);
    expect(document.activeElement?.tagName).toMatch(/INPUT|SELECT|TEXTAREA/);
    pane.querySelector<HTMLButtonElement>('.pane-bar button')!.click();
    t.fixture.detectChanges();
    expect(document.activeElement).toBe(t.root.querySelector('button.new'));
  });

  it('a half-filled New form marks the tab unsaved: closing the pane asks, and a create settles it (#795)', async () => {
    const t = usersGrid();
    t.fake.lists[0]?.result.next({ items: [] });
    t.fake.lists[0]?.result.complete();
    t.fixture.detectChanges();
    const store = TestBed.inject(EditorStore);
    const setDirty = vi.spyOn(store, 'setDirty');
    const lastDirty = () => setDirty.mock.calls.at(-1)?.[1];
    const settle = async () => {
      await t.fixture.whenStable();
      t.fixture.detectChanges();
    };

    // Typing in the filter is not work.
    const filter = t.root.querySelector<HTMLInputElement>(
      'input[type=search], .filters input, header input',
    );
    filter?.dispatchEvent(new Event('input', { bubbles: true }));
    expect(setDirty).not.toHaveBeenCalled();

    t.root.querySelector<HTMLButtonElement>('button.new')!.click();
    t.fixture.detectChanges();
    const username = t.root.querySelector<HTMLInputElement>('aside.pane input[name=username]')!;
    username.value = 'half';
    username.dispatchEvent(new Event('input', { bubbles: true }));
    expect(setDirty).toHaveBeenLastCalledWith('collection:admin/users', true);

    // Closing the pane asks; cancelled, the form and its words stay.
    const confirm = vi.spyOn(window, 'confirm').mockReturnValue(false);
    try {
      t.root.querySelector<HTMLButtonElement>('aside.pane .pane-bar button')!.click();
      t.fixture.detectChanges();
      expect(confirm).toHaveBeenCalledWith('grid.discardChanges');
      expect(t.root.querySelector('aside.pane input[name=username]')).not.toBeNull();
      expect(lastDirty()).toBe(true);
    } finally {
      confirm.mockRestore();
    }

    // Created: the pane moves to the new user and the tab holds nothing unsaved.
    t.component.username = 'half';
    t.component.password = 'secret-pass-1';
    t.component.create();
    t.fake.creates[0]?.result.next(user({ id: '01H0000000000000000000000N', username: 'half' }));
    await settle();
    expect(lastDirty()).toBe(false);
  });

  it('a collection tab, its grid and its pane, breaks no WCAG rule axe can check', async () => {
    const t = usersGrid();
    t.fake.lists[0]?.result.next({ items: [user()] });
    t.fake.lists[0]?.result.complete();
    t.fixture.detectChanges();
    (t.root.querySelector('tbody tr') as HTMLElement).click();
    t.fixture.detectChanges();
    await expectAccessible(t.root);
  });

  it('creates a user, leads the grid with it, edits it — and says when the username is taken', () => {
    const t = usersGrid();
    t.fake.lists[0]?.result.next({ items: [] });
    t.fake.lists[0]?.result.complete();
    t.component.username = ' newbie ';
    t.component.password = 'secret-pass-1';
    t.component.create();
    expect(t.fake.creates[0]?.body).toEqual({ username: 'newbie', password: 'secret-pass-1' });
    t.fake.creates[0]?.result.next(user({ id: '01H0000000000000000000000N', username: 'newbie' }));
    t.fixture.detectChanges();
    expect(names(t.root)).toEqual(['newbie']);
    expect(t.pane()?.userId()).toBe('01H0000000000000000000000N');
    expect(t.component.username).toBe('');

    t.component.username = 'newbie';
    t.component.create();
    t.fake.creates[1]?.result.error({ status: 409, error: { message: 'username taken' } });
    expect(t.component.createError()).toBe('admin.usernameTaken');
  });

  it('creates a service principal: kind service, never a password; the grid says so', () => {
    const t = usersGrid();
    t.fake.lists[0]?.result.next({ items: [] });
    t.fake.lists[0]?.result.complete();
    t.component.username = 'svc-integration';
    t.component.password = 'left-over';
    t.component.service = true;
    t.component.create();
    expect(t.fake.creates[0]?.body).toEqual({ username: 'svc-integration', kind: 'service' });
    t.fake.creates[0]?.result.next(
      user({ id: '01H0000000000000000000000S', username: 'svc-integration', kind: 'service' }),
    );
    t.fixture.detectChanges();
    expect(t.root.querySelector('tbody')?.textContent).toContain('admin.service.badge');
    expect(t.component.service).toBe(false);
  });

  it('a failed read reports rather than staying on "loading"', () => {
    const t = usersGrid();
    t.fake.lists[0]?.result.error(new Error('403'));
    t.fixture.detectChanges();
    expect(t.root.querySelector('[role=alert]')?.textContent).toContain('admin.loadError');
  });
});

class FakeSchemas {
  readonly lists: Subject<FieldSchema[]>[] = [];
  readonly puts: { schema: FieldSchema; result: Subject<FieldSchema> }[] = [];
  list() {
    const s = new Subject<FieldSchema[]>();
    this.lists.push(s);
    return s;
  }
  put(schema: FieldSchema) {
    const result = new Subject<FieldSchema>();
    this.puts.push({ schema, result });
    return result;
  }
}

@Component({ selector: 'atlas-field-schema-editor', template: '' })
class StubSchemaEditor {
  readonly schemaId = input.required<string>();
  readonly tabId = input.required<string>();
}

describe('SchemasCollection', () => {
  beforeEach(() => TestBed.resetTestingModule());

  function schemasGrid() {
    const fake = new FakeSchemas();
    TestBed.configureTestingModule({
      providers: [
        EditorStore,
        { provide: FieldSchemasService, useValue: fake },
        { provide: CategoriesService, useValue: { list: () => new Subject<Category[]>() } },
        { provide: MediaTypesStore, useValue: { ensure: () => undefined, keys: () => ['video'] } },
        { provide: LocaleService, useValue: locale },
      ],
    });
    TestBed.overrideComponent(SchemasCollection, {
      remove: { imports: [FieldSchemaEditor] },
      add: { imports: [StubSchemaEditor] },
    });
    const fixture = TestBed.createComponent(SchemasCollection);
    fixture.componentRef.setInput('tabId', 'collection:admin/schemas');
    fixture.detectChanges();
    return { fixture, fake, root: fixture.nativeElement as HTMLElement };
  }

  it('lists each schema by where it applies and how many fields it defines', () => {
    const t = schemasGrid();
    t.fake.lists[0]?.next([
      { id: 'a', mediaType: 'video', fields: [{ name: 'x', label: 'X', type: 'string' }] },
      { id: 'b', mediaType: 'audio', categoryPath: '/news/', fields: [] },
    ]);
    t.fixture.detectChanges();
    const rows = Array.from(t.root.querySelectorAll('tbody tr')).map((tr) =>
      Array.from(tr.querySelectorAll('td')).map((td) => td.textContent?.trim()),
    );
    expect(rows).toEqual([
      ['video', 'admin.wholeChannel', '1'],
      ['audio', '/news/', '0'],
    ]);
  });

  it('creates a schema with no fields — a browser-minted ULID, the branch chosen — and edits it', () => {
    const t = schemasGrid();
    t.fake.lists[0]?.next([]);
    const c = t.fixture.componentInstance as unknown as {
      mediaType: string;
      categoryPath: string;
      create(): void;
    };
    c.mediaType = 'image';
    c.categoryPath = '/sports/';
    c.create();
    const sent = t.fake.puts[0]!;
    expect(sent.schema.id).toMatch(/^[0-9A-HJKMNP-TV-Z]{26}$/);
    expect(sent.schema).toMatchObject({ mediaType: 'image', categoryPath: '/sports/', fields: [] });
    sent.result.next({ ...sent.schema, version: 1 });
    t.fixture.detectChanges();
    const editor = t.fixture.debugElement.query((d) => d.name === 'atlas-field-schema-editor');
    expect(editor.componentInstance.schemaId()).toBe(sent.schema.id);
  });
});

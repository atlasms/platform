// The Admin panel as a navigation tree (#768): its groups and leaves by permission, a leaf opening
// its collection tab — and the Groups and Roles grids: each lists what IAM gives, creates, and
// edits the chosen item in its pane.

import { Component, input, type Type } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { Subject } from 'rxjs';
import { beforeEach, describe, expect, it } from 'vitest';
import type { Group, GroupInput, Role, RoleInput } from '../../core/generated/iam.types.ts';
import { GroupsService } from '../../core/groups.service.ts';
import { LocaleService } from '../../core/locale.service.ts';
import { RolesService } from '../../core/roles.service.ts';
import { SessionStore } from '../../core/session.store.ts';
import { GroupsCollection } from '../../editors/collection/admin/groups-collection.ts';
import { RolesCollection } from '../../editors/collection/admin/roles-collection.ts';
import { GroupEditor } from '../../editors/group-editor.ts';
import { RoleEditor } from '../../editors/role-editor.ts';
import { EditorStore } from '../../workbench/editor.store.ts';
import { AdminPanel } from '../admin-panel.ts';

class FakeGroups {
  readonly lists: Subject<Group[]>[] = [];
  readonly creates: { body: GroupInput; result: Subject<Group> }[] = [];
  list() {
    const s = new Subject<Group[]>();
    this.lists.push(s);
    return s;
  }
  create(body: GroupInput) {
    const result = new Subject<Group>();
    this.creates.push({ body, result });
    return result;
  }
}

class FakeRoles {
  readonly lists: Subject<Role[]>[] = [];
  readonly creates: { body: RoleInput; result: Subject<Role> }[] = [];
  list() {
    const s = new Subject<Role[]>();
    this.lists.push(s);
    return s;
  }
  create(body: RoleInput) {
    const result = new Subject<Role>();
    this.creates.push({ body, result });
    return result;
  }
}

/** The pane's editors, as stand-ins: the grid's job is to give them the right id. */
@Component({ selector: 'atlas-group-editor', template: '' })
class StubGroupEditor {
  readonly groupId = input.required<string>();
  readonly tabId = input.required<string>();
}
@Component({ selector: 'atlas-role-editor', template: '' })
class StubRoleEditor {
  readonly roleId = input.required<string>();
  readonly tabId = input.required<string>();
}

function providers() {
  return [
    EditorStore,
    { provide: GroupsService, useValue: new FakeGroups() },
    { provide: RolesService, useValue: new FakeRoles() },
    { provide: LocaleService, useValue: { t: (k: string) => k, locale: () => 'en-US' } },
  ];
}

function signIn(permissions: string[], scope?: { channelIds: string[] }) {
  TestBed.inject(SessionStore).signIn({
    userId: 'admin',
    channelId: 'ch12',
    policy: {
      subjectId: 'admin',
      permVersion: 1,
      rules: [{ id: 'r', permissions, ...(scope ? { scope } : {}) }],
    },
  });
}

const treeRows = (root: HTMLElement) =>
  Array.from(root.querySelectorAll('[role=treeitem]')).map((t) => t.textContent?.trim());

describe('AdminPanel', () => {
  beforeEach(() => TestBed.resetTestingModule());

  it('is a tree: the groups as roots, the views as leaves; a leaf opens its collection tab', () => {
    localStorage.clear();
    TestBed.configureTestingModule({ providers: providers() });
    signIn(['user:admin']);
    const fixture = TestBed.createComponent(AdminPanel);
    fixture.detectChanges();
    const root = fixture.nativeElement as HTMLElement;
    expect(treeRows(root)).toEqual([
      'admin.group.users',
      'admin.users',
      'admin.groups',
      'admin.roles',
    ]);
    (root.querySelector('[data-node="groups"]') as HTMLElement).click();
    fixture.detectChanges();
    const editors = TestBed.inject(EditorStore);
    expect(editors.activeTab()?.type).toBe('collection');
    expect(editors.activeTab()?.resourceId).toBe('admin/groups');
    expect(editors.activeTab()?.title).toBe('admin.groups');
    // The focused tab's leaf is the selected row.
    expect(root.querySelector('[data-node="groups"]')?.getAttribute('aria-selected')).toBe('true');

    // A group folds: its leaves go, and Enter on it opens it again.
    (root.querySelector('[data-node="group:users"]') as HTMLElement).click();
    fixture.detectChanges();
    expect(treeRows(root)).toEqual(['admin.group.users']);
  });

  it('shows each view by its own permission: config alone shows Transcode profiles, Settings and Registries', () => {
    localStorage.clear();
    TestBed.configureTestingModule({ providers: providers() });
    signIn(['config:read'], { channelIds: ['ch12'] });
    const fixture = TestBed.createComponent(AdminPanel);
    fixture.detectChanges();
    const root = fixture.nativeElement as HTMLElement;
    // No user:admin: the people views and their group are not offered.
    expect(treeRows(root)).toEqual([
      'admin.group.processing',
      'admin.profiles',
      'admin.group.configuration',
      'admin.settings',
      'admin.registries',
    ]);
  });

  it('the rundown templates are for whoever may write configuration and read the news (EP-38.10)', () => {
    localStorage.clear();
    TestBed.configureTestingModule({ providers: providers() });
    signIn(['config:admin', 'news:read']);
    const fixture = TestBed.createComponent(AdminPanel);
    fixture.detectChanges();
    const root = fixture.nativeElement as HTMLElement;
    (root.querySelector('[data-node="rundownTemplates"]') as HTMLElement).click();
    expect(TestBed.inject(EditorStore).activeTab()?.resourceId).toBe('admin/rundownTemplates');
    signIn(['config:read', 'news:read']);
    fixture.detectChanges();
    expect(treeRows(root)).not.toContain('admin.rundownTemplates');
  });

  it('drops a view — and an emptied group — when its grant goes mid-session', () => {
    localStorage.clear();
    TestBed.configureTestingModule({ providers: providers() });
    signIn(['user:admin', 'config:admin']);
    const fixture = TestBed.createComponent(AdminPanel);
    fixture.detectChanges();
    const root = fixture.nativeElement as HTMLElement;
    expect(treeRows(root)).toEqual([
      'admin.group.users',
      'admin.users',
      'admin.groups',
      'admin.roles',
      'admin.group.processing',
      'admin.profiles',
      'admin.group.configuration',
      'admin.settings',
      'admin.registries',
      'admin.notifications',
    ]);
    signIn(['user:admin']);
    fixture.detectChanges();
    expect(treeRows(root)).toEqual([
      'admin.group.users',
      'admin.users',
      'admin.groups',
      'admin.roles',
    ]);
  });
});

function collection<T>(type: Type<T>, stubs: [Type<unknown>, Type<unknown>]) {
  localStorage.clear();
  TestBed.configureTestingModule({ providers: providers() });
  TestBed.overrideComponent(type, {
    remove: { imports: [stubs[0]] },
    add: { imports: [stubs[1]] },
  });
  const fixture = TestBed.createComponent(type);
  fixture.componentRef.setInput('tabId', 'collection:admin/x');
  fixture.detectChanges();
  return { fixture, root: fixture.nativeElement as HTMLElement };
}

const cells = (root: HTMLElement) =>
  Array.from(root.querySelectorAll('tbody tr')).map((tr) =>
    Array.from(tr.querySelectorAll('td')).map((td) => td.textContent?.trim()),
  );

describe('GroupsCollection', () => {
  beforeEach(() => TestBed.resetTestingModule());

  it('lists the groups, marks the platform-wide ones, edits the chosen one in the pane', () => {
    const t = collection(GroupsCollection, [GroupEditor, StubGroupEditor]);
    const fake = TestBed.inject(GroupsService) as unknown as FakeGroups;
    fake.lists[0]?.next([
      { id: 'g1', channelId: 'ch12', name: 'Desk', version: 1 },
      { id: 'g2', name: 'Everyone', description: 'all staff', version: 1 },
    ]);
    t.fixture.detectChanges();
    expect(cells(t.root)).toEqual([
      ['Desk', '', 'admin.scopeChannel'],
      ['Everyone', 'all staff', 'admin.platformWide'],
    ]);
    (t.root.querySelectorAll('tbody tr')[1] as HTMLElement).click();
    t.fixture.detectChanges();
    const editor = t.fixture.debugElement.query((d) => d.name === 'atlas-group-editor');
    expect(editor.componentInstance.groupId()).toBe('g2');
    // The editor is given the pane's id, never the tab's: its close and dirty calls mean the pane.
    expect(editor.componentInstance.tabId()).toBe('collection:admin/x#g2');
    expect(t.root.querySelector('tbody tr[aria-selected=true]')?.textContent).toContain('Everyone');
  });

  it('creates a group from the pane and moves the pane to it', () => {
    const t = collection(GroupsCollection, [GroupEditor, StubGroupEditor]);
    const fake = TestBed.inject(GroupsService) as unknown as FakeGroups;
    fake.lists[0]?.next([]);
    t.fixture.detectChanges();
    (t.root.querySelector('button.new') as HTMLButtonElement).click();
    t.fixture.detectChanges();
    expect(t.root.querySelector('form.create-form')).not.toBeNull();
    const c = t.fixture.componentInstance as unknown as { name: string; create(): void };
    c.name = 'Night desk';
    c.create();
    expect(fake.creates[0]?.body).toEqual({ name: 'Night desk' });
    fake.creates[0]?.result.next({ id: 'g9', channelId: 'ch12', name: 'Night desk', version: 1 });
    t.fixture.detectChanges();
    expect(cells(t.root)[0]?.[0]).toBe('Night desk');
    const editor = t.fixture.debugElement.query((d) => d.name === 'atlas-group-editor');
    expect(editor.componentInstance.groupId()).toBe('g9');
  });

  it('a failed list reports rather than staying on "loading"', () => {
    const t = collection(GroupsCollection, [GroupEditor, StubGroupEditor]);
    (TestBed.inject(GroupsService) as unknown as FakeGroups).lists[0]?.error(new Error('403'));
    t.fixture.detectChanges();
    expect(t.root.querySelector('[role=alert]')?.textContent).toContain('admin.loadError');
  });
});

describe('RolesCollection', () => {
  beforeEach(() => TestBed.resetTestingModule());

  it('lists the roles with their rule counts, refuses a bad id, creates with a kebab id', () => {
    const t = collection(RolesCollection, [RoleEditor, StubRoleEditor]);
    const fake = TestBed.inject(RolesService) as unknown as FakeRoles;
    fake.lists[0]?.next([
      {
        id: 'editor',
        name: 'Editor',
        rules: [{ id: 'r', permissions: ['asset:read'] }],
        version: 1,
      },
    ]);
    t.fixture.detectChanges();
    expect(cells(t.root)).toEqual([['Editor', 'editor', '1', 'admin.platformWide']]);

    const c = t.fixture.componentInstance as unknown as {
      id: string;
      name: string;
      create(): void;
      idOk(): boolean;
    };
    c.name = 'News editor';
    c.id = 'News Editor';
    expect(c.idOk()).toBe(false);
    c.create();
    expect(fake.creates).toHaveLength(0);
    c.id = 'news-editor';
    c.create();
    expect(fake.creates[0]?.body).toEqual({ name: 'News editor', rules: [], id: 'news-editor' });
  });
});

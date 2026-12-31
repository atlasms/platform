// EP-31.12 — the channel's export profiles: made, changed and removed at the version they were read
// at; each refusal beside the field it is about; and unsaved edits never saved over a version the
// person has not seen.

import { HttpErrorResponse } from '@angular/common/http';
import { TestBed } from '@angular/core/testing';
import { of, Subject } from 'rxjs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Announcer } from '../core/announcer.ts';
import { ApiClient } from '../core/api-client.ts';
import { ExportProfilesService } from '../core/export-profiles.service.ts';
import type { ExportProfile, ExportProfileInput } from '../core/generated/scheduling.types.ts';
import { LocaleService } from '../core/locale.service.ts';
import { SchedulesService } from '../core/schedules.service.ts';
import { SessionStore } from '../core/session.store.ts';
import { SchedulePanel } from '../panels/schedule-panel.ts';
import { expectAccessible } from '../testing/accessible.ts';
import { EditorStore } from '../workbench/editor.store.ts';
import {
  draftComplete,
  draftOf,
  inputOf,
  pathStyleOf,
  playoutFolder,
  rootOf,
} from './collection/schedule/export-profile.model.ts';
import { ExportProfilesCollection } from './collection/schedule/export-profiles-collection.ts';

const TAB = 'collection:schedule/export-profiles';
const T0 = '2026-12-06T10:00:00.000Z';
const SHARE = '\\\\PLAYOUT01\\atlas';

const stored = (id: string, over: Partial<ExportProfile> = {}): ExportProfile => ({
  id,
  channelId: 'ch12',
  name: `Profile ${id}`,
  format: 'mcrlist',
  destination: `room-${id}`,
  pathRewrite: { playoutRoot: SHARE, pathStyle: 'windows' },
  version: 3,
  createdBy: 'admin',
  createdAt: T0,
  updatedAt: T0,
  ...over,
});

const refused = (status: number, message?: string) =>
  new HttpErrorResponse({ status, error: message === undefined ? {} : { message } });

class FakeProfiles {
  readonly lists: Subject<ExportProfile[]>[] = [];
  readonly creates: { body: ExportProfileInput; result: Subject<ExportProfile> }[] = [];
  readonly replaces: {
    id: string;
    version: number;
    body: ExportProfileInput;
    result: Subject<ExportProfile>;
  }[] = [];
  readonly removes: { id: string; version: number; result: Subject<void> }[] = [];
  list() {
    const s = new Subject<ExportProfile[]>();
    this.lists.push(s);
    return s;
  }
  create(body: ExportProfileInput) {
    const result = new Subject<ExportProfile>();
    this.creates.push({ body, result });
    return result;
  }
  replace(id: string, version: number, body: ExportProfileInput) {
    const result = new Subject<ExportProfile>();
    this.replaces.push({ id, version, body, result });
    return result;
  }
  remove(id: string, version: number) {
    const result = new Subject<void>();
    this.removes.push({ id, version, result });
    return result;
  }
}

function configure(permissions: string[] = ['schedule:read', 'schedule:admin']) {
  const api = new FakeProfiles();
  TestBed.configureTestingModule({
    providers: [
      EditorStore,
      { provide: ExportProfilesService, useValue: api },
      { provide: SchedulesService, useValue: { list: () => new Subject() } },
      { provide: LocaleService, useValue: { t: (k: string) => k, locale: () => 'en-US' } },
    ],
  });
  TestBed.inject(SessionStore).signIn({
    userId: 'u1',
    channelId: 'ch12',
    policy: { subjectId: 'u1', permVersion: 1, rules: [{ id: 'r', permissions }] },
  });
  return { api, editors: TestBed.inject(EditorStore) };
}

function open(rows: ExportProfile[] = [stored('a'), stored('b')], permissions?: string[]) {
  const { api, editors } = configure(permissions);
  editors.open({ type: 'collection', resourceId: 'schedule/export-profiles', title: 'x' });
  const fixture = TestBed.createComponent(ExportProfilesCollection);
  fixture.componentRef.setInput('tabId', TAB);
  fixture.detectChanges();
  const root = fixture.nativeElement as HTMLElement;
  const settle = () => fixture.detectChanges();
  const answer = (list: ExportProfile[]) => {
    api.lists.at(-1)!.next(list);
    settle();
  };
  answer(rows);
  const input = (name: string) => root.querySelector<HTMLInputElement>(`input[name=${name}]`)!;
  return {
    api,
    editors,
    fixture,
    root,
    settle,
    answer,
    input,
    type: (name: string, value: string) => {
      input(name).value = value;
      input(name).dispatchEvent(new Event('input', { bubbles: true }));
      settle();
    },
    click: (selector: string) => {
      root.querySelector<HTMLElement>(selector)!.click();
      settle();
    },
    pick: (id: string) => {
      root.querySelector<HTMLElement>(`[data-row="${id}"]`)!.click();
      settle();
    },
    form: () => ['name', 'destination', 'playoutRoot'].map((n) => input(n)?.value),
    save: () => root.querySelector<HTMLButtonElement>('.save'),
    /** The messages beside a field, and whether its control is marked. */
    problem: (name: string) => ({
      text: [...input(name).closest('label')!.querySelectorAll('.error')].map((e) => e.textContent),
      invalid: input(name).getAttribute('aria-invalid'),
    }),
    dirty: () => editors.activeTab()?.dirty === true,
  };
}

describe('the export profile model', () => {
  it('tells whose paths a root is written in, and where this channel’s files will be under it', () => {
    expect([SHARE, 'D:\\', 'D:\\air', ' /mnt/air '].map(pathStyleOf)).toEqual([
      'windows',
      'windows',
      'windows',
      'posix',
    ]);
    expect(playoutFolder(SHARE, 'ch12')).toBe('\\\\PLAYOUT01\\atlas\\ch12');
    expect(playoutFolder('D:\\', 'ch12')).toBe('D:\\ch12');
    expect(playoutFolder('/mnt/air', 'ch12')).toBe('/mnt/air/ch12');
    expect(playoutFolder('/', 'ch12')).toBe('/ch12');
    expect(playoutFolder('  ', 'ch12')).toBe('');
  });

  it('drops the separator a pasted folder ends in, and only that one', () => {
    expect([`${SHARE}\\`, 'D:\\air\\', 'D:\\', '/mnt/air/', '/'].map(rootOf)).toEqual([
      SHARE,
      'D:\\air',
      'D:\\',
      '/mnt/air',
      '/',
    ]);
    expect(rootOf('/mnt/air\\'), 'not this style’s').toBe('/mnt/air\\');
  });

  it('round-trips, trims, and keeps the format a profile has', () => {
    const p = stored('a');
    expect(inputOf(draftOf(p), p.format)).toEqual({
      name: p.name,
      format: 'mcrlist',
      destination: p.destination,
      pathRewrite: p.pathRewrite,
    });
    const typed = { name: ' Main ', destination: ' mcr-a ', playoutRoot: ' /mnt/air ' };
    expect(inputOf(typed)).toEqual({
      name: 'Main',
      format: 'mcrlist',
      destination: 'mcr-a',
      pathRewrite: { playoutRoot: '/mnt/air', pathStyle: 'posix' },
    });
    expect(draftComplete(typed)).toBe(true);
    expect(draftComplete({ ...typed, playoutRoot: ' ' })).toBe(false);
  });
});

describe('ExportProfilesService', () => {
  beforeEach(() => TestBed.resetTestingModule());

  it('moves its revision with each write, not with a read', () => {
    const call = vi.fn(() => ({ as: () => of({}) }));
    TestBed.configureTestingModule({ providers: [{ provide: ApiClient, useValue: { call } }] });
    const service = TestBed.inject(ExportProfilesService);
    const body = inputOf(draftOf(stored('a')));
    service.list().subscribe();
    expect(service.revision()).toBe(0);
    service.create(body).subscribe();
    service.replace('a', 3, body).subscribe();
    service.remove('a', 4).subscribe();
    expect(service.revision()).toBe(3);
    expect(call).toHaveBeenCalledWith(expect.objectContaining({ method: 'PUT' }), {
      params: { id: 'a' },
      query: { version: 3 },
      body,
    });
  });
});

describe('ExportProfilesCollection', () => {
  beforeEach(() => TestBed.resetTestingModule());
  afterEach(() => vi.restoreAllMocks());

  it('makes a profile, showing where the playout will look while the root is typed', async () => {
    const t = open();
    t.click('button.new');
    expect(t.form()).toEqual(['', '', '']);
    expect(t.save()!.disabled).toBe(true);
    const offered = [...t.root.querySelectorAll('datalist option')].map((o) =>
      o.getAttribute('value'),
    );
    expect(offered, 'the destinations the channel’s profiles use').toEqual(['room-a', 'room-b']);
    t.type('name', 'Main');
    t.type('destination', 'mcr-a');
    expect(t.root.querySelector('.folder')).toBeNull();
    t.type('playoutRoot', SHARE);
    expect(t.root.querySelector('.folder code')?.textContent).toBe('\\\\PLAYOUT01\\atlas\\ch12');
    expect(t.dirty()).toBe(true);
    await expectAccessible(t.root);

    t.click('.save');
    expect(t.api.creates[0]!.body).toEqual({
      name: 'Main',
      format: 'mcrlist',
      destination: 'mcr-a',
      pathRewrite: { playoutRoot: SHARE, pathStyle: 'windows' },
    });
    expect(t.save()!.disabled, 'asked once').toBe(true);
    expect(t.input('name').readOnly).toBe(true);
    const made = stored('n', { name: 'Main', destination: 'mcr-a', version: 1 });
    t.api.creates[0]!.result.next(made);
    t.settle();
    t.answer([made, stored('a'), stored('b')]);
    expect(t.form()).toEqual(['Main', 'mcr-a', SHARE]);
    expect(t.root.querySelector('[data-row="n"]')?.getAttribute('aria-selected')).toBe('true');
    expect(t.dirty()).toBe(false);
    expect(TestBed.inject(Announcer).message()).toContain('editor.saved');
  });

  it('New while a new one is being typed keeps it', () => {
    const t = open();
    const confirm = vi.spyOn(window, 'confirm').mockReturnValue(true);
    t.click('button.new');
    t.type('name', 'Main');
    t.click('button.new');
    expect(t.input('name').value).toBe('Main');
    expect(confirm).not.toHaveBeenCalled();
  });

  it('changes a profile at the version it was read at; Revert puts it back', () => {
    const t = open();
    t.pick('a');
    expect(t.form()).toEqual(['Profile a', 'room-a', SHARE]);
    expect(t.save()!.disabled, 'nothing to save').toBe(true);
    t.type('name', 'Renamed ');
    t.click('.revert');
    expect(t.form()[0]).toBe('Profile a');
    expect(t.dirty()).toBe(false);

    t.type('playoutRoot', '/mnt/air');
    t.click('.save');
    expect(t.api.replaces[0]).toMatchObject({
      id: 'a',
      version: 3,
      body: { name: 'Profile a', pathRewrite: { playoutRoot: '/mnt/air', pathStyle: 'posix' } },
    });
    const saved = stored('a', {
      version: 4,
      pathRewrite: { playoutRoot: '/mnt/air', pathStyle: 'posix' },
    });
    t.api.replaces[0]!.result.next(saved);
    t.settle();
    expect(t.dirty()).toBe(false);
    t.type('name', 'Again');
    t.click('.save');
    expect(t.api.replaces[1]!.version, 'over what it just saved').toBe(4);
  });

  it('puts a refusal beside the field it is about, and marks the control', () => {
    const t = open();
    t.pick('a');
    const send = (error: HttpErrorResponse) => {
      t.type('name', `N${t.api.replaces.length}`);
      t.click('.save');
      t.api.replaces.at(-1)!.result.error(error);
      t.settle();
    };
    const destination = 'destination room-a is not an export destination for this channel';
    send(refused(422, destination));
    expect(t.problem('destination')).toEqual({ text: [destination], invalid: 'true' });
    expect(t.problem('name')).toEqual({ text: [], invalid: null });

    const root = 'pathRewrite: a windows playoutRoot uses \\, not /';
    send(refused(422, root));
    expect(t.problem('playoutRoot')).toEqual({ text: [root], invalid: 'true' });
    expect(t.problem('destination')).toEqual({ text: [], invalid: null });

    const taken = 'this channel already has an export profile named N2';
    send(refused(409, taken));
    expect(t.problem('name')).toEqual({ text: [taken], invalid: 'true' });
    expect(t.root.querySelector('.reload'), 'a name taken is no conflict').toBeNull();

    send(refused(503, 'export destinations cannot be checked now; try again'));
    expect(t.root.querySelector('.general')?.textContent).toContain('cannot be checked now');
    expect(t.form()[0], 'the edits stay').toBe('N3');
    expect(t.save()!.disabled, 'and can be sent again').toBe(false);
  });

  it('someone else’s change is never saved over: it is read again first', () => {
    const t = open();
    t.pick('a');
    t.type('name', 'Mine');
    // A refresh brings their version to the grid; the form keeps the one it was read at.
    t.click('button.codicon-refresh');
    t.answer([stored('a', { name: 'Theirs', version: 4 }), stored('b')]);
    expect(t.form()[0]).toBe('Mine');
    t.click('.save');
    expect(t.api.replaces[0]!.version).toBe(3);
    t.api.replaces[0]!.result.error(
      refused(409, 'export profile a is not at version 3; reload it'),
    );
    t.settle();
    expect(t.save()!.disabled, 'not until it is read again').toBe(true);
    expect(t.form()[0]).toBe('Mine');

    const reads = t.api.lists.length;
    t.click('.reload');
    expect(t.api.lists).toHaveLength(reads + 1);
    t.answer([stored('a', { name: 'Theirs', version: 4 }), stored('b')]);
    expect(t.form()[0]).toBe('Theirs');
    t.type('name', 'Mine after all');
    t.click('.save');
    expect(t.api.replaces[1]!.version).toBe(4);
    // Removed meanwhile: the same answer, and reading again closes the pane.
    t.api.replaces[1]!.result.error(refused(404, 'no export profile a'));
    t.settle();
    t.click('.reload');
    t.answer([stored('b')]);
    expect(t.input('name')).toBeNull();
  });

  it('a refresh shows what others changed when nothing here is unsaved', () => {
    const t = open();
    t.pick('a');
    t.click('button.codicon-refresh');
    t.answer([stored('a', { name: 'Theirs', version: 4 }), stored('b')]);
    expect(t.form()[0]).toBe('Theirs');
  });

  it('removes a profile once confirmed, at its version, and closes its pane', () => {
    const t = open();
    t.pick('a');
    const confirm = vi.spyOn(window, 'confirm').mockReturnValue(false);
    t.click('.delete');
    expect(t.api.removes).toHaveLength(0);
    confirm.mockReturnValue(true);
    t.click('.delete');
    expect(t.api.removes[0]).toMatchObject({ id: 'a', version: 3 });
    t.api.removes[0]!.result.next();
    t.settle();
    t.answer([stored('b')]);
    expect(t.input('name')).toBeNull();
    expect(t.root.querySelector('[data-row="a"]')).toBeNull();
    expect(TestBed.inject(Announcer).message()).toContain('exportProfiles.deleted');
  });

  it('without schedule:admin the profiles can be read, and nothing offers a change', () => {
    const t = open([stored('a')], ['schedule:read']);
    expect(t.root.querySelector('button.new')).toBeNull();
    t.pick('a');
    expect(t.form()).toEqual(['Profile a', 'room-a', SHARE]);
    expect(t.input('playoutRoot').readOnly).toBe(true);
    expect(t.save()).toBeNull();
    expect(t.root.querySelector('.delete')).toBeNull();
  });
});

describe('SchedulePanel tree', () => {
  beforeEach(() => TestBed.resetTestingModule());

  it('offers Export profiles to whoever may change them, opens them, and shows which is open', () => {
    const { editors } = configure();
    const panel = () => {
      const fixture = TestBed.createComponent(SchedulePanel);
      fixture.detectChanges();
      const root = fixture.nativeElement as HTMLElement;
      return {
        fixture,
        leaf: () => root.querySelector<HTMLElement>('[data-node="export-profiles"]'),
      };
    };
    const { fixture, leaf } = panel();
    expect(leaf()?.textContent?.trim()).toBe('schedulePanel.view.exportProfiles');
    leaf()!.click();
    fixture.detectChanges();
    expect(editors.activeTab()).toMatchObject({
      type: 'collection',
      resourceId: 'schedule/export-profiles',
    });
    expect(leaf()?.getAttribute('aria-selected')).toBe('true');

    TestBed.resetTestingModule();
    configure(['schedule:read', 'schedule:send']);
    expect(panel().leaf()).toBeNull();
  });
});

// #830 — the forms a collection keeps in its own pane (Storage targets, People, Vocabularies): a
// save is over the version of the row the form was filled from, a conflict puts the row as it is now
// in the form, and "no" to "discard the changes?" changes nothing.

import type { Type } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { Subject } from 'rxjs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { StorageTarget } from '../../core/generated/hsm.types.ts';
import type { Person, VocabularyTerm } from '../../core/generated/mam.types.ts';
import { LocaleService } from '../../core/locale.service.ts';
import { PeopleService } from '../../core/people.service.ts';
import { SessionStore } from '../../core/session.store.ts';
import { StorageTargetsService } from '../../core/storage-targets.service.ts';
import { VocabulariesService } from '../../core/vocabularies.service.ts';
import { expectAccessible } from '../../testing/accessible.ts';
import { EditorStore } from '../../workbench/editor.store.ts';
import { PeopleCollection } from './admin/people-collection.ts';
import { StorageCollection } from './admin/storage-collection.ts';
import { VocabulariesCollection } from './admin/vocabularies-collection.ts';
import type { CollectionBase } from './collection-base.ts';

const T0 = '2026-12-31T10:00:00.000Z';
const at = { channelId: 'ch12', createdBy: 'u', createdAt: T0, updatedAt: T0 };

/** Every call a screen makes, held open until the test answers it. */
class FakeApi<T> {
  readonly lists: Subject<T[]>[] = [];
  readonly calls: { method: string; args: unknown[]; result: Subject<T> }[] = [];
  list = () => {
    const s = new Subject<T[]>();
    this.lists.push(s);
    return s;
  };
  private call =
    (method: string) =>
    (...args: unknown[]) => {
      const result = new Subject<T>();
      this.calls.push({ method, args, result });
      return result;
    };
  create = this.call('create');
  update = this.call('update');
  merge = this.call('merge');
}

async function open<T extends { id: string; version: number }>(
  screen: Type<CollectionBase<T>>,
  service: Type<unknown>,
  leaf: string,
  rows: T[],
) {
  const api = new FakeApi<T>();
  TestBed.configureTestingModule({
    providers: [
      EditorStore,
      { provide: service, useValue: api },
      { provide: LocaleService, useValue: { t: (k: string) => k, locale: () => 'en-US' } },
    ],
  });
  TestBed.inject(SessionStore).signIn({
    userId: 'u1',
    channelId: 'ch12',
    policy: { subjectId: 'u1', permVersion: 1, rules: [{ id: 'r', permissions: ['*:*'] }] },
  });
  const editors = TestBed.inject(EditorStore);
  editors.open({ type: 'collection', resourceId: leaf, title: 'x' });
  const fixture = TestBed.createComponent(screen);
  fixture.componentRef.setInput('tabId', `collection:${leaf}`);
  const root = fixture.nativeElement as HTMLElement;
  // ngModel writes its control a microtask after the model changes.
  const settle = async () => {
    fixture.detectChanges();
    await Promise.resolve();
    fixture.detectChanges();
  };
  const at = <E extends HTMLElement = HTMLInputElement>(selector: string) =>
    root.querySelector<E>(selector)!;
  await settle();
  const t = {
    api,
    root,
    settle,
    at,
    dirty: () => editors.hasUnsavedChanges(),
    value: (name: string) => at(`form[detail] [name=${name}]`).value,
    alert: () => root.querySelector('form[detail] [role=alert]')?.textContent?.trim(),
    /** Answer the read the screen last asked for. */
    read: async (list: T[]) => {
      api.lists.at(-1)!.next(list);
      await settle();
    },
    row: async (i: number) => {
      root.querySelectorAll<HTMLElement>('atlas-data-grid tbody tr')[i]!.click();
      await settle();
    },
    type: async (name: string, value: string) => {
      const input = at(`form[detail] [name=${name}]`);
      input.value = value;
      input.dispatchEvent(new Event('input', { bubbles: true }));
      await settle();
    },
    click: async (selector: string) => {
      at<HTMLElement>(selector).click();
      await settle();
    },
    save: async () => {
      at<HTMLElement>('form[detail] button[type=submit]').click();
      await settle();
      return api.calls.at(-1)!;
    },
    answer: async (row: T) => {
      api.calls.at(-1)!.result.next(row);
      await settle();
    },
    /** `words`: what the service said, where the message is a translation of it (EP-45.12). */
    refuse: async (status: number, message: string, words = message) => {
      api.calls.at(-1)!.result.error({ status, error: { message, words } });
      await settle();
    },
  };
  await t.read(rows);
  return t;
}

const target = (id: string, over: Partial<StorageTarget> = {}): StorageTarget => ({
  ...at,
  id,
  name: `Target ${id}`,
  tier: 'online',
  kind: 'fs',
  root: `/mnt/${id}`,
  isDefault: false,
  enabled: true,
  version: 1,
  ...over,
});
const person = (id: string, over: Partial<Person> = {}): Person => ({
  ...at,
  id,
  name: `Person ${id}`,
  version: 1,
  ...over,
});
const term = (id: string, over: Partial<VocabularyTerm> = {}): VocabularyTerm => ({
  ...at,
  id,
  vocabulary: 'genre',
  key: id,
  labels: { en: `Term ${id}` },
  sortOrder: 0,
  version: 1,
  ...over,
});

const storage = () =>
  open(StorageCollection, StorageTargetsService, 'admin/storage', [target('a'), target('b')]);
const people = () =>
  open(PeopleCollection, PeopleService, 'admin/people', [person('a'), person('b')]);
const vocabularies = () =>
  open(VocabulariesCollection, VocabulariesService, 'admin/vocabularies', [term('a'), term('b')]);

/** What the three have in common, said once: the field typed in, and where a call names its version. */
const SCREENS = [
  {
    name: 'Storage targets',
    start: storage,
    field: 'root',
    was: ['/mnt/a', '/mnt/b'],
    theirs: target('a', { root: '/mnt/theirs', version: 2 }),
    other: target('b'),
    theirValue: '/mnt/theirs',
    versionAt: 1,
    stale: 'storage target a is not at version 1; reload it',
    conflict: 'storage.conflict',
  },
  {
    name: 'People',
    start: people,
    field: 'editName',
    was: ['Person a', 'Person b'],
    theirs: person('a', { name: 'Theirs', version: 2 }),
    other: person('b'),
    theirValue: 'Theirs',
    versionAt: 1,
    stale: 'person a changed since version 1 was read — reload it',
    conflict: 'vocab.conflict',
  },
  {
    name: 'Vocabularies',
    start: vocabularies,
    field: 'editEn',
    was: ['Term a', 'Term b'],
    theirs: term('a', { labels: { en: 'Theirs' }, version: 2 }),
    other: term('b'),
    theirValue: 'Theirs',
    versionAt: 2,
    stale: 'term a changed since version 1 was read — reload it',
    conflict: 'vocab.conflict',
  },
] as const;

let agree: ReturnType<typeof vi.spyOn>;
beforeEach(() => {
  TestBed.resetTestingModule();
  agree = vi.spyOn(window, 'confirm').mockReturnValue(false);
});
afterEach(() => vi.restoreAllMocks());

for (const s of SCREENS) {
  describe(`${s.name}: the form in the pane`, () => {
    // The table's rows are of three types; each screen is only ever given its own.
    const start = async () => {
      const t = (await s.start()) as unknown as Awaited<ReturnType<typeof storage>>;
      await t.row(0);
      expect(t.value(s.field)).toBe(s.was[0]);
      return t;
    };
    const now = [s.theirs, s.other] as unknown as StorageTarget[];

    it('a conflict puts the row as it is now in the form, and the next save is over that', async () => {
      const t = await start();
      await t.type(s.field, '/mnt/mine');
      expect((await t.save()).args[s.versionAt]).toBe(1);
      const reads = t.api.lists.length;
      await t.refuse(409, 'عوض شده است', s.stale);
      expect(t.api.lists.length, 'it is read again').toBe(reads + 1);
      await t.read(now);
      expect(t.alert()).toBe(s.conflict);
      expect(t.value(s.field), 'theirs, not what was typed over it').toBe(s.theirValue);
      expect(t.dirty()).toBe(false);
      // Changed again, now that it has been seen.
      await t.type(s.field, '/mnt/both');
      expect((await t.save()).args[s.versionAt]).toBe(2);
    });

    it('a refresh leaves what is typed, and the save is still over the version it was typed on', async () => {
      const t = await start();
      await t.type(s.field, '/mnt/mine');
      await t.click('.codicon-refresh');
      await t.read(now);
      expect(t.value(s.field)).toBe('/mnt/mine');
      expect((await t.save()).args[s.versionAt], 'so the service can refuse it').toBe(1);
    });

    it('a refresh with nothing typed shows the row as it is now', async () => {
      const t = await start();
      await t.click('.codicon-refresh');
      await t.read(now);
      expect(t.value(s.field)).toBe(s.theirValue);
    });

    it('"no" to discarding keeps the row, its form and what is typed', async () => {
      const t = await start();
      await t.type(s.field, '/mnt/mine');
      await t.row(1);
      expect(agree).toHaveBeenCalledTimes(1);
      expect(t.value(s.field), 'not the other row’s').toBe('/mnt/mine');
      expect((await t.save()).args.includes('b')).toBe(false);
      expect(t.dirty()).toBe(true);
    });

    it('"yes" moves to the other row, and its form is the other row’s', async () => {
      const t = await start();
      await t.type(s.field, '/mnt/mine');
      agree.mockReturnValue(true);
      await t.row(1);
      expect(t.value(s.field)).toBe(s.was[1]);
      expect(t.dirty()).toBe(false);
    });

    it('a save is the form’s new start: saved again at once, it is over the version just written', async () => {
      const t = await start();
      await t.type(s.field, s.theirValue);
      await t.save();
      await t.answer(s.theirs as unknown as StorageTarget);
      expect(t.dirty()).toBe(false);
      // The list has not been answered yet.
      await t.type(s.field, '/mnt/more');
      expect((await t.save()).args[s.versionAt]).toBe(2);
    });

    it('a refusal is said in the form and forgotten on the next row', async () => {
      const t = await start();
      await t.type(s.field, '/mnt/mine');
      await t.save();
      await t.refuse(422, 'not like that');
      expect(t.alert()).toBe('not like that');
      expect(t.value(s.field)).toBe('/mnt/mine');
      agree.mockReturnValue(true);
      await t.row(1);
      expect(t.alert()).toBeUndefined();
    });

    it('breaks no WCAG rule axe can check', async () => {
      const t = await start();
      await expectAccessible(t.root);
    });
  });
}

describe('Storage targets: its own', () => {
  it('Revert puts the target back, and the tab is saved again', async () => {
    const t = await storage();
    await t.row(0);
    await t.type('root', '/mnt/mine');
    expect(t.dirty()).toBe(true);
    await t.click('form[detail] .link');
    expect(t.value('root')).toBe('/mnt/a');
    expect(t.dirty()).toBe(false);
    expect(agree).not.toHaveBeenCalled();
  });

  it('New on a new form keeps what is typed in it', async () => {
    const t = await storage();
    await t.click('button.new');
    await t.type('name', 'Archive');
    await t.click('button.new');
    expect(t.value('name')).toBe('Archive');
    // Left and come back to, it is a new form again.
    agree.mockReturnValue(true);
    await t.row(0);
    await t.click('button.new');
    expect(t.value('name')).toBe('');
  });

  it('another target in the way is a refusal like any other: what is typed stays, to be tried again', async () => {
    const t = await storage();
    await t.row(0);
    await t.type('root', '/mnt/mine');
    await t.save();
    await t.refuse(409, 'مقصد b عوض شد', 'storage target b changed; retry');
    expect(t.alert()).toBe('مقصد b عوض شد');
    expect(t.value('root')).toBe('/mnt/mine');
  });

  it('a save keeps what the form does not show: HSM drops whatever it leaves out', async () => {
    const t = await storage();
    const archive = target('a', {
      tier: 'offline',
      kind: 's3',
      root: undefined!,
      s3: {
        bucket: 'vault',
        endpoint: 'https://s3.example',
        storageClass: 'DEEP_ARCHIVE',
        retrieval: { tier: 'Bulk', days: 5 },
      },
      credentialRef: 'vault',
      restore: { delaySec: 60, mbPerSec: 40 },
    });
    await t.click('.codicon-refresh');
    await t.read([archive]);
    await t.row(0);
    await t.type('name', 'Vault');
    // One the form does show, and the person cleared.
    await t.type('endpoint', '');
    expect((await t.save()).args[2]).toEqual({
      name: 'Vault',
      tier: 'offline',
      kind: 's3',
      isDefault: false,
      enabled: true,
      s3: {
        bucket: 'vault',
        storageClass: 'DEEP_ARCHIVE',
        retrieval: { tier: 'Bulk', days: 5 },
      },
      credentialRef: 'vault',
      restore: { delaySec: 60, mbPerSec: 40 },
    });
  });

  it('a target just made is the one in the form', async () => {
    const t = await storage();
    await t.click('button.new');
    await t.type('name', 'Third');
    await t.type('root', '/mnt/c');
    await t.save();
    await t.answer(target('c', { name: 'Third', root: '/mnt/c', version: 1 }));
    expect(t.value('root')).toBe('/mnt/c');
    await t.type('root', '/mnt/c2');
    expect((await t.save()).args.slice(0, 2)).toEqual(['c', 1]);
  });
});

describe('People and Vocabularies: the other writes in the pane', () => {
  it('deprecating a person keeps a name still being typed, over the version that made', async () => {
    const t = await people();
    await t.row(0);
    await t.type('editName', 'Renamed');
    await t.click('form[detail] button.danger');
    expect(t.api.calls.at(-1)!.args).toEqual(['a', 1, { deprecated: true }]);
    await t.answer(person('a', { version: 2, deprecatedAt: T0 }));
    await t.read([person('a', { version: 2, deprecatedAt: T0 }), person('b')]);
    expect(t.value('editName')).toBe('Renamed');
    expect(t.dirty()).toBe(true);
    expect((await t.save()).args.slice(0, 2)).toEqual(['a', 2]);
  });

  it('"no" to discarding keeps the vocabulary too', async () => {
    const t = await vocabularies();
    await t.row(0);
    await t.type('editEn', 'Mine');
    const picker = t.at<HTMLSelectElement>('select[tools]');
    const reads = t.api.lists.length;
    picker.value = 'cast-role';
    picker.dispatchEvent(new Event('change', { bubbles: true }));
    await t.settle();
    expect(picker.value).toBe('genre');
    expect(t.api.lists.length).toBe(reads);
    expect(t.value('editEn')).toBe('Mine');
    agree.mockReturnValue(true);
    picker.value = 'cast-role';
    picker.dispatchEvent(new Event('change', { bubbles: true }));
    await t.settle();
    expect(t.api.lists.length).toBe(reads + 1);
    expect(t.root.querySelector('form[detail]')).toBeNull();
  });

  it('a merge is over the version read, and its conflict reads the term again', async () => {
    const t = await vocabularies();
    await t.row(0);
    const into = t.at<HTMLSelectElement>('form[detail] select[name=into]');
    into.value = 'b';
    into.dispatchEvent(new Event('change', { bubbles: true }));
    await t.settle();
    const buttons = [...t.root.querySelectorAll<HTMLButtonElement>('form[detail] button')];
    buttons.find((b) => b.textContent!.trim() === 'vocab.merge')!.click();
    await t.settle();
    expect(t.api.calls.at(-1)!.args).toEqual(['genre', 'a', 'b', 1]);
    await t.refuse(409, 'term a changed since version 1 was read — reload it');
    await t.read([term('a', { labels: { en: 'Theirs' }, version: 2 }), term('b')]);
    expect(t.alert()).toBe('vocab.conflict');
    expect(t.value('editEn')).toBe('Theirs');
  });
});

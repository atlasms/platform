// Tier-1 registries in Studio (EP-33.4): the generic view lists an owner's entries and adds one
// labelled in the interface's language; an entry's tab sends its editable part over the version
// read (0 for a built-in never written), places the owner's 422 by field and says its 409; the
// media-types store resolves a key to the handler it behaves as.

import { Component, input } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { Subject } from 'rxjs';
import { beforeEach, describe, expect, it } from 'vitest';
import { LocaleService } from '../core/locale.service.ts';
import { MediaTypesStore } from '../core/media-types.store.ts';
import {
  RegistriesService,
  type Registry,
  type RegistryClient,
  type RegistryEntry,
  type RegistryEntryInput,
  type RegistryEntryReplace,
} from '../core/registries.service.ts';
import { SessionStore } from '../core/session.store.ts';
import { RegistriesCollection } from './collection/admin/registries-collection.ts';
import { EditorStore } from '../workbench/editor.store.ts';
import { RegistryEntryEditor, draftOf, entryLabel, replaceOf } from './registry-entry-editor.ts';

const video: RegistryEntry = {
  key: 'video',
  kind: 'video',
  labels: { en: 'Video', fa: 'ویدیو' },
  icon: '▶',
  enabled: true,
  sortOrder: 10,
  builtIn: true,
  version: 0,
};
const promo: RegistryEntry = {
  key: 'promo',
  kind: 'video',
  labels: { en: 'Promo', de: 'Werbung' },
  enabled: false,
  sortOrder: 15,
  builtIn: false,
  version: 3,
};
const registry = (): Registry => ({
  registry: 'media-type',
  kinds: ['video', 'audio', 'image', 'document', 'live-event', 'other'],
  entries: [video, promo],
});

class FakeClient implements RegistryClient {
  readonly name = 'media-type';
  readonly titleKey = 'registries.names.media-type';
  readonly lists: Subject<Registry>[] = [];
  readonly creates: { input: RegistryEntryInput; result: Subject<RegistryEntry> }[] = [];
  readonly replaces: { key: string; body: RegistryEntryReplace; result: Subject<RegistryEntry> }[] =
    [];
  list() {
    const s = new Subject<Registry>();
    this.lists.push(s);
    return s;
  }
  create(input: RegistryEntryInput) {
    const result = new Subject<RegistryEntry>();
    this.creates.push({ input, result });
    return result;
  }
  replace(key: string, body: RegistryEntryReplace) {
    const result = new Subject<RegistryEntry>();
    this.replaces.push({ key, body, result });
    return result;
  }
}

function configure(permissions: string[] = ['config:admin'], locale = 'en-US') {
  const client = new FakeClient();
  TestBed.configureTestingModule({
    providers: [
      EditorStore,
      {
        provide: RegistriesService,
        useValue: {
          registries: [client],
          client: (n: string) => (n === client.name ? client : undefined),
        },
      },
      { provide: LocaleService, useValue: { t: (k: string) => k, locale: () => locale } },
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
  return { client, editors: TestBed.inject(EditorStore) };
}

describe('registry entry form model', () => {
  it('a box per interface language; an empty one is dropped, another language kept', () => {
    const d = draftOf(promo);
    expect(d.labels).toEqual({ en: 'Promo', de: 'Werbung', ar: '', fa: '' });
    expect(replaceOf({ ...d, labels: { ...d.labels, fa: ' پیش‌پرده ' } }, 3)).toEqual({
      labels: { en: 'Promo', de: 'Werbung', fa: 'پیش‌پرده' },
      enabled: false,
      sortOrder: 15,
      version: 3,
    });
  });

  it("labels in the interface's language, else English, else any, else the key", () => {
    expect(entryLabel(video, 'fa-IR')).toBe('ویدیو');
    expect(entryLabel(video, 'ar-AE')).toBe('Video');
    expect(entryLabel({ key: 'x', labels: { de: 'X' } }, 'fa-IR')).toBe('X');
    expect(entryLabel({ key: 'x', labels: {} }, 'en-US')).toBe('x');
  });
});

/** The pane's editor, as a stand-in: the grid's job is to give it the right reference. */
@Component({ selector: 'atlas-registry-entry-editor', template: '' })
class StubEntryEditor {
  readonly entryRef = input.required<string>();
  readonly tabId = input.required<string>();
}

/** Before `configure`: a component's metadata cannot change once the module exists. */
function stubPane() {
  TestBed.overrideComponent(RegistriesCollection, {
    remove: { imports: [RegistryEntryEditor] },
    add: { imports: [StubEntryEditor] },
  });
}

function grid() {
  const fixture = TestBed.createComponent(RegistriesCollection);
  fixture.componentRef.setInput('tabId', 'collection:admin/registries');
  fixture.detectChanges();
  return fixture;
}

describe('RegistriesCollection', () => {
  beforeEach(() => TestBed.resetTestingModule());

  it("lists the owner's entries; adds one labelled in the interface's language and edits it in the pane", () => {
    stubPane();
    const { client } = configure(['config:admin'], 'fa-IR');
    const fixture = grid();
    client.lists[0]?.next(registry());
    fixture.detectChanges();
    const root = fixture.nativeElement as HTMLElement;
    const items = root.querySelector('tbody')?.textContent ?? '';
    expect(items).toContain('ویدیو');
    expect(items).toContain('registries.builtIn');
    expect(items).toContain('registries.disabled');
    (root.querySelector('button.new') as HTMLButtonElement).click();
    fixture.detectChanges();
    expect(root.querySelectorAll('select[name=kind] option')).toHaveLength(registry().kinds.length);

    const view = fixture.componentInstance as unknown as {
      key: string;
      kind: string;
      label: string;
      create(): void;
    };
    view.key = ' news-clip ';
    view.kind = 'video';
    view.label = ' خبر ';
    view.create();
    expect(client.creates[0]?.input).toEqual({
      key: 'news-clip',
      kind: 'video',
      labels: { fa: 'خبر' },
    });
    client.creates[0]?.result.next({ ...promo, key: 'news-clip', labels: { fa: 'خبر' } });
    fixture.detectChanges();
    const editor = fixture.debugElement.query((d) => d.name === 'atlas-registry-entry-editor');
    expect(editor.componentInstance.entryRef()).toBe('media-type/news-clip');
  });

  it('offers no New without config:admin', () => {
    stubPane();
    const { client } = configure(['config:read']);
    const fixture = grid();
    client.lists[0]?.next(registry());
    fixture.detectChanges();
    expect((fixture.nativeElement as HTMLElement).querySelector('button.new')).toBeNull();
  });
});

describe('RegistryEntryEditor', () => {
  beforeEach(() => TestBed.resetTestingModule());

  function open(ref: string, permissions?: string[]) {
    const ctx = configure(permissions);
    const fixture = TestBed.createComponent(RegistryEntryEditor);
    fixture.componentRef.setInput('entryRef', ref);
    fixture.componentRef.setInput('tabId', `registry-entry:${ref}`);
    fixture.detectChanges();
    ctx.client.lists[0]?.next(registry());
    fixture.detectChanges();
    const editor = fixture.componentInstance as unknown as {
      setLabel(l: string, t: string): void;
      set(k: string, v: unknown): void;
      save(): void;
      dirty(): boolean;
      readOnly(): boolean;
    };
    return { ...ctx, fixture, editor, root: fixture.nativeElement as HTMLElement };
  }

  it('overrides a built-in from version 0; the saved entry is adopted', () => {
    const { client, editor } = open('media-type/video');
    expect(editor.dirty()).toBe(false);
    editor.setLabel('ar', 'فيديو');
    editor.set('enabled', false);
    editor.save();
    expect(client.replaces[0]?.key).toBe('video');
    expect(client.replaces[0]?.body).toEqual({
      labels: { en: 'Video', fa: 'ویدیو', ar: 'فيديو' },
      icon: '▶',
      enabled: false,
      sortOrder: 10,
      version: 0,
    });
    client.replaces[0]?.result.next({ ...video, enabled: false, version: 1 });
    expect(editor.dirty()).toBe(false);
  });

  it("places the owner's 422 under the label it names, and says its 409", () => {
    const { client, editor, fixture, root } = open('media-type/promo');
    editor.setLabel('en', 'x');
    editor.save();
    client.replaces[0]?.result.error({
      status: 422,
      error: {
        message: 'labels.en: is longer than 120 characters; sortOrder: must be a whole number',
      },
    });
    fixture.detectChanges();
    expect(root.textContent).toContain('labels.en: is longer than 120 characters');
    editor.save();
    client.replaces[1]?.result.error({ status: 409, error: { message: 'stale' } });
    fixture.detectChanges();
    expect(root.querySelector('p.error[role=alert]')?.textContent).toContain('registries.stale');
  });

  it('an entry no longer there says so; without config:admin it is read-only', () => {
    const gone = open('media-type/nope');
    expect(gone.root.textContent).toContain('registries.gone');
    TestBed.resetTestingModule();
    const reader = open('media-type/video', ['config:read']);
    expect(reader.editor.readOnly()).toBe(true);
    expect(reader.root.querySelector('button[type=submit]')).toBeNull();
  });
});

describe('MediaTypesStore', () => {
  beforeEach(() => TestBed.resetTestingModule());

  it("resolves a key to its entry's handler; an old key to itself; picks the enabled keys", () => {
    TestBed.configureTestingModule({});
    const store = TestBed.inject(MediaTypesStore);
    expect(store.keys()).toEqual(['video', 'audio', 'image', 'document']);
    store.entries.set([
      { key: 'video', kind: 'video' },
      { key: 'promo', kind: 'video' },
    ]);
    expect(store.handlerOf('promo')).toBe('video');
    expect(store.handlerOf('audio')).toBe('audio');
    expect(store.handlerOf('photo')).toBe('image');
    expect(store.handlerOf('clip')).toBeUndefined();
    expect(store.keys()).toEqual(['video', 'promo']);
  });
});

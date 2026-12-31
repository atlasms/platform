// The Admin panel's Storage targets grid (#768), Notifications and Maintenance views (Studio coverage, 2026-11-30):
// HSM's storage targets, the notification-type registry, and the search reindex.

import { TestBed } from '@angular/core/testing';
import { of, Subject } from 'rxjs';
import { beforeEach, describe, expect, it } from 'vitest';
import { AssetsService } from '../../core/assets.service.ts';
import type { StorageTarget, StorageTargetInput } from '../../core/generated/hsm.types.ts';
import type { NotificationType } from '../../core/generated/notifications.types.ts';
import { Announcer } from '../../core/announcer.ts';
import { LocaleService } from '../../core/locale.service.ts';
import {
  NotificationTypesService,
  type NotificationTypeChange,
} from '../../core/notification-types.service.ts';
import { StorageTargetsService } from '../../core/storage-targets.service.ts';
import { MaintenanceView } from './maintenance-view.ts';
import { changeOf, NotificationTypesView, unknownSlots } from './notification-types-view.ts';
import { StorageCollection } from '../../editors/collection/admin/storage-collection.ts';
import {
  draftComplete,
  draftOf,
  emptyDraft,
  inputOf,
} from '../../editors/collection/admin/storage.model.ts';

class FakeLocale {
  locale = () => 'en';
  loading = () => false;
  t(key: string): string {
    return key;
  }
}

const target = (over: Partial<StorageTarget> = {}): StorageTarget => ({
  id: 't1',
  name: 'Online A',
  tier: 'online',
  kind: 'fs',
  root: '/mnt/atlas/a',
  isDefault: true,
  enabled: true,
  channelId: 'ch12',
  version: 3,
  createdBy: 'u1',
  createdAt: '2026-11-30T10:00:00.000Z',
  updatedAt: '2026-11-30T10:00:00.000Z',
  ...over,
});

/** A platform-wide target: no channel at all. */
function platform(): StorageTarget {
  const { channelId: _none, ...rest } = target({ id: 't2', name: 'Platform' });
  return rest;
}

describe('storage targets', () => {
  beforeEach(() => TestBed.resetTestingModule());

  it('sends only the fields of the target’s own kind — never a credential, only its name', () => {
    const fs = { ...emptyDraft(), name: ' Online ', root: ' /mnt/x ', bucket: 'ignored' };
    expect(inputOf(fs)).toEqual({
      name: 'Online',
      tier: 'online',
      kind: 'fs',
      root: '/mnt/x',
      isDefault: false,
      enabled: true,
    });
    const s3 = {
      ...emptyDraft(),
      name: 'Archive',
      tier: 'offline' as const,
      kind: 's3' as const,
      bucket: 'atlas',
      endpoint: 'https://s3.example',
      credentialRef: 'archive',
      root: '/ignored',
    };
    expect(inputOf(s3)).toEqual({
      name: 'Archive',
      tier: 'offline',
      kind: 's3',
      isDefault: false,
      enabled: true,
      s3: { bucket: 'atlas', endpoint: 'https://s3.example' },
      credentialRef: 'archive',
    });
    // A file-system root is absolute; an S3 target needs its bucket.
    expect(draftComplete({ ...fs, root: 'relative' })).toBe(false);
    expect(draftComplete({ ...s3, bucket: '' })).toBe(false);
    expect(draftComplete(draftOf(target()))).toBe(true);
  });

  it('lists the targets, creates in the chosen scope, saves over the version read', () => {
    const lists: Subject<StorageTarget[]>[] = [];
    const creates: Array<{ input: StorageTargetInput; scope: string }> = [];
    const updates: Array<{ id: string; version: number; result: Subject<StorageTarget> }> = [];
    TestBed.configureTestingModule({
      providers: [
        { provide: LocaleService, useClass: FakeLocale },
        {
          provide: StorageTargetsService,
          useValue: {
            list: () => {
              const s = new Subject<StorageTarget[]>();
              lists.push(s);
              return s;
            },
            create: (input: StorageTargetInput, scope: string) => {
              creates.push({ input, scope });
              return of(target({ id: 't9' }));
            },
            update: (id: string, version: number) => {
              const result = new Subject<StorageTarget>();
              updates.push({ id, version, result });
              return result;
            },
          },
        },
      ],
    });
    const fixture = TestBed.createComponent(StorageCollection);
    fixture.componentRef.setInput('tabId', 'collection:admin/storage');
    fixture.detectChanges();
    lists[0]!.next([target(), platform()]);
    fixture.detectChanges();
    const root = fixture.nativeElement as HTMLElement;
    expect(
      [...root.querySelectorAll('tbody tr td:first-child')].map((e) => e.textContent?.trim()),
    ).toEqual(['Online A', 'Platform']);

    const view = fixture.componentInstance as unknown as {
      draft: ReturnType<typeof emptyDraft>;
      scope: 'channel' | 'platform';
      create(): void;
      choose(t: StorageTarget): void;
      editDraft: ReturnType<typeof emptyDraft>;
      save(t: StorageTarget): void;
    };
    view.draft = { ...emptyDraft(), name: 'New', root: '/mnt/new' };
    view.scope = 'platform';
    view.create();
    expect(creates[0]?.scope).toBe('platform');
    expect(creates[0]?.input.root).toBe('/mnt/new');

    view.choose(target());
    view.editDraft.enabled = false;
    view.save(target());
    expect(updates[0]).toMatchObject({ id: 't1', version: 3 });
    // Someone saved in between: say so and reload, never overwrite (what the form then holds is
    // pane-forms.spec.ts's).
    updates[0]!.result.error({ status: 409 });
    fixture.detectChanges();
    expect(root.querySelector('.error')?.textContent).toContain('storage.conflict');
    // Loaded at the start, after the create, and again after the conflict.
    expect(lists).toHaveLength(3);
  });
});

const type = (over: Partial<NotificationType> = {}): NotificationType => ({
  key: 'asset.rejected',
  event: 'asset.rejected',
  recipients: "the asset's creator",
  vars: ['reason', 'rejectedBy'],
  severity: 'warning',
  enabled: true,
  defaultOn: true,
  mandatory: false,
  title: { en: 'Rejected: {{reason}}', ar: 'رُفضت: {{reason}}' },
  origin: 'built-in',
  version: 0,
  ...over,
});

describe('notification types', () => {
  beforeEach(() => TestBed.resetTestingModule());

  it('sends only what changed — a title per language, over the override’s version', () => {
    const t = type();
    const draft = {
      severity: 'critical' as const,
      enabled: true,
      defaultOn: true,
      mandatory: true,
      title: { en: 'Rejected: {{reason}}', ar: 'رُفضت: {{reason}}', fa: ' رد شد: {{reason}} ' },
    };
    expect(changeOf(t, draft)).toEqual({
      severity: 'critical',
      mandatory: true,
      title: { fa: 'رد شد: {{reason}}' },
    });
    expect(unknownSlots('By {{rejectedBy}} for {{why}}', t.vars)).toEqual(['why']);
  });

  it('refuses a slot the type does not have, and saves the rest', () => {
    const lists: Subject<NotificationType[]>[] = [];
    const puts: Array<{ key: string; version: number; change: NotificationTypeChange }> = [];
    TestBed.configureTestingModule({
      providers: [
        { provide: LocaleService, useClass: FakeLocale },
        {
          provide: NotificationTypesService,
          useValue: {
            list: () => {
              const s = new Subject<NotificationType[]>();
              lists.push(s);
              return s;
            },
            put: (key: string, version: number, change: NotificationTypeChange) => {
              puts.push({ key, version, change });
              return new Subject();
            },
          },
        },
      ],
    });
    const fixture = TestBed.createComponent(NotificationTypesView);
    fixture.detectChanges();
    lists[0]!.next([type({ origin: 'channel', version: 2 })]);
    fixture.detectChanges();
    const view = fixture.componentInstance as unknown as {
      edit(t: NotificationType): void;
      draft: { title: Record<string, string>; enabled: boolean };
      save(t: NotificationType): void;
    };
    const t = type({ origin: 'channel', version: 2 });
    view.edit(t);
    view.draft.title['fa'] = '{{nope}}';
    fixture.detectChanges();
    expect(
      (fixture.nativeElement as HTMLElement).querySelector('.error.field')?.textContent,
    ).toContain('{{nope}}');
    view.save(t);
    expect(puts).toHaveLength(0);
    view.draft.title['fa'] = 'رد شد: {{reason}}';
    view.draft.enabled = false;
    view.save(t);
    expect(puts[0]).toEqual({
      key: 'asset.rejected',
      version: 2,
      change: { enabled: false, title: { fa: 'رد شد: {{reason}}' } },
    });
  });
});

describe('maintenance', () => {
  beforeEach(() => TestBed.resetTestingModule());

  it('asks to be pressed twice before rebuilding the index, then says how many', () => {
    const results: Subject<{ indexed: number }>[] = [];
    TestBed.configureTestingModule({
      providers: [
        { provide: LocaleService, useClass: FakeLocale },
        {
          provide: AssetsService,
          useValue: {
            reindexSearch: () => {
              const s = new Subject<{ indexed: number }>();
              results.push(s);
              return s;
            },
          },
        },
      ],
    });
    const fixture = TestBed.createComponent(MaintenanceView);
    fixture.detectChanges();
    const button = () =>
      (fixture.nativeElement as HTMLElement).querySelector('button.reindex') as HTMLButtonElement;
    button().click();
    fixture.detectChanges();
    expect(results).toHaveLength(0);
    expect(button().textContent?.trim()).toBe('maintenance.confirm');
    button().click();
    expect(results).toHaveLength(1);
    results[0]!.next({ indexed: 42 });
    fixture.detectChanges();
    expect((fixture.nativeElement as HTMLElement).textContent).toContain('42');
    // Spoken through the workbench's region, which is always there (EP-45.4).
    expect(TestBed.inject(Announcer).message()).toContain('42');
  });
});

// The asset editor's coverage gaps (2026-11-30): tags and custom fields (MAM's extended
// document), where the files are according to HSM, and transcoding again through MTS.

import { TestBed } from '@angular/core/testing';
import { of, Subject } from 'rxjs';
import { beforeEach, describe, expect, it } from 'vitest';
import { AssetsService } from '../core/assets.service.ts';
import type { File as HsmFile } from '../core/generated/hsm.types.ts';
import type {
  AssetExtended,
  ExtendedValues,
  FieldDefinition,
  Tag,
} from '../core/generated/mam.types.ts';
import type { Job } from '../core/generated/mts.types.ts';
import { LocaleService } from '../core/locale.service.ts';
import { ProfilesService } from '../core/profiles.service.ts';
import { AssetLocationService } from '../core/storage-targets.service.ts';
import { TranscodeJobsService } from '../core/transcode-jobs.service.ts';
import { VocabulariesService } from '../core/vocabularies.service.ts';
import { WebSocketService } from '../core/websocket.service.ts';
import { AssetMetadata, parseTags, patchOf } from './asset-metadata.ts';
import { AssetStorage } from './asset-storage.ts';
import { BUILT_IN_PRESETS, TranscodeJobs } from './transcode-jobs.ts';
import { channelWritesIn, langsOf } from '../testing/language.ts';

class FakeLocale {
  locale = () => 'en';
  loading = () => false;
  t(key: string): string {
    return key;
  }
}

const FIELDS: FieldDefinition[] = [
  { name: 'competition', label: 'Competition', type: 'enum', options: ['League', 'Cup'] },
  { name: 'rating', label: 'Rating', type: 'number', required: true },
  { name: 'live', label: 'Live', type: 'boolean' },
  { name: 'notes', label: 'Notes', type: 'text', fieldGroup: 'rights' },
];

describe('custom fields and tags — the pure parts', () => {
  it('sends only what changed: typed values, an emptied field as null, a bad number held back', () => {
    const stored: ExtendedValues = { competition: 'League', rating: 3, notes: 'old' };
    const drafts = { competition: 'Cup', rating: '3', live: 'true', notes: '' };
    expect(patchOf(FIELDS, stored, drafts)).toEqual({
      patch: { competition: 'Cup', live: true, notes: null },
      problems: {},
    });
    expect(patchOf(FIELDS, stored, { ...drafts, rating: 'three' }).problems).toEqual({
      rating: 'number',
    });
    // Nothing changed: nothing to send.
    expect(
      patchOf(FIELDS, stored, { competition: 'League', rating: '3', live: '', notes: 'old' }).patch,
    ).toEqual({});
  });

  it('reads comma-separated tags as a set — trimmed, blanks dropped, once regardless of case', () => {
    expect(parseTags(' Football, football ,, Cup Final,FOOTBALL ')).toEqual([
      'Football',
      'Cup Final',
    ]);
  });
});

describe('AssetMetadata', () => {
  beforeEach(() => TestBed.resetTestingModule());

  function setup(canEdit: (group: string) => boolean = () => true) {
    const extended = new Subject<AssetExtended>();
    const patches: ExtendedValues[] = [];
    const tagWrites: string[][] = [];
    TestBed.configureTestingModule({
      providers: [
        { provide: LocaleService, useClass: FakeLocale },
        { provide: VocabulariesService, useValue: { list: () => of([]) } },
        {
          provide: AssetsService,
          useValue: {
            tagsOf: () =>
              of<Tag[]>([
                { id: 't1', channelId: 'ch12', label: 'Football', normalized: 'football' },
              ]),
            tags: () => of<Tag[]>([]),
            extended: () => extended,
            updateExtended: (_id: string, patch: ExtendedValues) => {
              patches.push(patch);
              return of({ competition: 'Cup', rating: 3 });
            },
            setTags: (_id: string, tags: string[]) => {
              tagWrites.push(tags);
              return of(
                tags.map((label, i) => ({
                  id: `t${i}`,
                  channelId: 'ch12',
                  label,
                  normalized: label.toLowerCase(),
                })),
              );
            },
          },
        },
      ],
    });
    const fixture = TestBed.createComponent(AssetMetadata);
    fixture.componentRef.setInput('assetId', 'a1');
    fixture.componentRef.setInput('canEdit', canEdit);
    let changed = 0;
    fixture.componentInstance.changed.subscribe(() => changed++);
    fixture.detectChanges();
    extended.next({
      values: { competition: 'League', rating: 3 },
      fields: FIELDS,
      orphaned: ['oldKey'],
    });
    fixture.detectChanges();
    return {
      fixture,
      root: fixture.nativeElement as HTMLElement,
      patches,
      tagWrites,
      changed: () => changed,
    };
  }

  it('renders a control per field type, the orphaned keys, and a field the caller may not write disabled', () => {
    const t = setup((group) => group !== 'rights');
    const field = (name: string) => t.root.querySelector(`[data-field="${name}"]`)!;
    expect(field('competition').querySelector('select')).not.toBeNull();
    expect((field('rating').querySelector('input') as HTMLInputElement).type).toBe('number');
    expect((field('notes').querySelector('textarea') as HTMLTextAreaElement).disabled).toBe(true);
    expect(t.root.querySelector('.orphaned')?.textContent).toContain('oldKey');
  });

  it('a field’s name is in the channel’s language, its text in the asset’s, a number in none (EP-45.11)', () => {
    const t = setup();
    channelWritesIn('ar');
    t.fixture.componentRef.setInput('textOf', 'fa');
    t.fixture.detectChanges();
    const field = (name: string, control: string) => `[data-field="${name}"] ${control}`;
    expect(
      langsOf(t.root, field('notes', 'span'), field('notes', 'textarea'), field('rating', 'input')),
    ).toEqual(['ar', 'fa', null]);
  });

  it('saves the changed fields as a merge, and tags as the whole set', () => {
    const t = setup();
    const select = t.root.querySelector('[data-field="competition"] select') as HTMLSelectElement;
    select.value = 'Cup';
    select.dispatchEvent(new Event('change'));
    (t.root.querySelector('button.save-fields') as HTMLButtonElement).click();
    expect(t.patches).toEqual([{ competition: 'Cup' }]);
    expect(t.changed()).toBe(1);

    const tags = t.root.querySelector('input[name="tags"]') as HTMLInputElement;
    tags.value = 'Football, Cup Final';
    tags.dispatchEvent(new Event('input'));
    t.fixture.detectChanges();
    (t.root.querySelector('button.save-tags') as HTMLButtonElement).click();
    expect(t.tagWrites).toEqual([['Football', 'Cup Final']]);
  });
});

describe('AssetStorage', () => {
  beforeEach(() => TestBed.resetTestingModule());

  it('asks HSM on demand, and shows each file’s target, status and replicas', () => {
    const answer = new Subject<HsmFile[]>();
    let asked = 0;
    TestBed.configureTestingModule({
      providers: [
        { provide: LocaleService, useClass: FakeLocale },
        { provide: AssetLocationService, useValue: { of: () => (asked++, answer) } },
      ],
    });
    const fixture = TestBed.createComponent(AssetStorage);
    fixture.componentRef.setInput('assetId', 'a1');
    fixture.detectChanges();
    expect(asked).toBe(0);
    const root = fixture.nativeElement as HTMLElement;
    (root.querySelector('button.locate') as HTMLButtonElement).click();
    expect(asked).toBe(1);
    answer.next([
      {
        id: 'f1',
        channelId: 'ch12',
        assetId: 'a1',
        kind: 'original',
        storage: {
          targetId: 'online-a',
          path: 'ch12/a1/original',
          tier: 'online',
          status: 'available',
        },
        checksum: { algorithm: 'sha256', value: 'x' },
        sizeBytes: 10,
        version: 1,
        createdAt: 'now',
        updatedAt: 'now',
        replicas: [
          { targetId: 'tape-1', path: 'p', tier: 'offline', sizeBytes: 10, createdAt: 'now' },
        ],
      } as HsmFile,
    ]);
    fixture.detectChanges();
    const cells = [...root.querySelectorAll('tbody td')].map((c) => c.textContent?.trim());
    expect(cells[1]).toBe('online-a');
    expect(cells[3]).toBe('assetEditor.fileStatuses.available');
    expect(cells[5]).toContain('tape-1');
  });
});

describe('TranscodeJobs — transcode again', () => {
  beforeEach(() => TestBed.resetTestingModule());

  it('offers the built-ins and the channel’s enabled profiles, and queues the one chosen', () => {
    const enqueued: Array<{ assetId: string; presetIds: string[] }> = [];
    let reads = 0;
    TestBed.configureTestingModule({
      providers: [
        { provide: LocaleService, useClass: FakeLocale },
        {
          provide: WebSocketService,
          useValue: { subscribe: async () => undefined, events$: new Subject() },
        },
        {
          provide: ProfilesService,
          useValue: {
            list: () =>
              of([
                { id: 'house-hd', enabled: true },
                { id: 'old', enabled: false },
              ]),
          },
        },
        {
          provide: TranscodeJobsService,
          useValue: {
            forAsset: () => (reads++, of<Job[]>([])),
            enqueue: (assetId: string, presetIds: string[]) => {
              enqueued.push({ assetId, presetIds });
              return of({});
            },
          },
        },
      ],
    });
    const fixture = TestBed.createComponent(TranscodeJobs);
    fixture.componentRef.setInput('assetId', 'a1');
    fixture.componentRef.setInput('canTranscode', true);
    fixture.detectChanges();
    const root = fixture.nativeElement as HTMLElement;
    const options = [...root.querySelectorAll('.again option')].map((o) => o.textContent?.trim());
    expect(options).toEqual([...BUILT_IN_PRESETS, 'house-hd']);
    const select = root.querySelector('.again select') as HTMLSelectElement;
    select.value = 'house-hd';
    select.dispatchEvent(new Event('change'));
    (root.querySelector('button.transcode') as HTMLButtonElement).click();
    expect(enqueued).toEqual([{ assetId: 'a1', presetIds: ['house-hd'] }]);
    expect(reads).toBe(2); // the list is read again to show the new job
  });

  it('offers nothing to a caller who may not write the files', () => {
    TestBed.configureTestingModule({
      providers: [
        { provide: LocaleService, useClass: FakeLocale },
        {
          provide: WebSocketService,
          useValue: { subscribe: async () => undefined, events$: new Subject() },
        },
        { provide: ProfilesService, useValue: { list: () => of([]) } },
        { provide: TranscodeJobsService, useValue: { forAsset: () => of<Job[]>([]) } },
      ],
    });
    const fixture = TestBed.createComponent(TranscodeJobs);
    fixture.componentRef.setInput('assetId', 'a1');
    fixture.detectChanges();
    expect((fixture.nativeElement as HTMLElement).querySelector('.again')).toBeNull();
  });
});

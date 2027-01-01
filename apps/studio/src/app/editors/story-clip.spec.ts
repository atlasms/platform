// EP-38.9 — what a clip plays: its media found and chosen, its points typed or marked.

import { Component, input, output } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { Subject } from 'rxjs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AssetsService } from '../core/assets.service.ts';
import type { ClipIssue } from '../core/generated/newsroom.types.ts';
import type { Asset } from '../core/generated/mam.types.ts';
import { LocaleService } from '../core/locale.service.ts';
import { expectAccessible } from '../testing/accessible.ts';
import { EnglishLocale, textOf, type } from '../testing/newsroom.ts';
import { EditorStore } from '../workbench/editor.store.ts';
import { EditPlayer } from './edit-player.ts';
import { StoryClip } from './story-clip.ts';
import type { ParagraphDraft } from './story.model.ts';
import { channelWritesIn, langsOf } from '../testing/language.ts';

/** The media editor's player needs a real video: what it is given and what it says is the point. */
@Component({ selector: 'atlas-edit-player', template: '' })
class PlayerStub {
  readonly assetId = input<string>();
  readonly files = input<unknown>();
  readonly markable = input<boolean>();
  readonly mark = output<{ which: 'in' | 'out'; sec: number }>();
}

const asset = (id: string, title: string, over: Partial<Asset> = {}): Asset =>
  ({ id, title, mediaType: 'video', state: 'approved', durationSec: 48, ...over }) as Asset;
const DRAFT: ParagraphDraft = {
  kind: 'clip',
  text: '',
  presenterId: '',
  assetId: 'm1',
  in: '00:00:00.000',
  out: '00:00:20.000',
};
const NONE: ParagraphDraft = { ...DRAFT, assetId: '', in: '', out: '' };

function setup(
  options: {
    draft?: ParagraphDraft;
    editable?: boolean;
    issues?: ClipIssue[];
    lacks?: 'points' | 'order';
  } = {},
) {
  const searches: { body: unknown; answer: Subject<{ items: Asset[] }> }[] = [];
  const files: Subject<unknown>[] = [];
  TestBed.configureTestingModule({
    providers: [
      { provide: LocaleService, useValue: new EnglishLocale() },
      {
        provide: AssetsService,
        useValue: {
          get: (id: string) => {
            const s = new Subject<Asset>();
            queueMicrotask(() => s.next(asset(id, 'Harbour at dawn')));
            return s;
          },
          files: () => {
            const s = new Subject<unknown>();
            files.push(s);
            return s;
          },
          advancedSearch: (body: unknown) => {
            const answer = new Subject<{ items: Asset[] }>();
            searches.push({ body, answer });
            return answer;
          },
        },
      },
    ],
  });
  TestBed.overrideComponent(StoryClip, {
    remove: { imports: [EditPlayer] },
    add: { imports: [PlayerStub] },
  });
  const fixture = TestBed.createComponent(StoryClip);
  const root = fixture.nativeElement as HTMLElement;
  document.body.append(root);
  const changed: Partial<ParagraphDraft>[] = [];
  fixture.componentInstance.changed.subscribe((c) => changed.push(c));
  fixture.componentRef.setInput('draft', options.draft ?? DRAFT);
  fixture.componentRef.setInput('editable', options.editable ?? true);
  fixture.componentRef.setInput('issues', options.issues ?? []);
  fixture.componentRef.setInput('lacks', options.lacks);
  const draw = () => fixture.detectChanges();
  draw();
  const press = (selector: string) => {
    root.querySelector<HTMLElement>(selector)!.click();
    draw();
  };
  const found = () => [...root.querySelectorAll('.result .title')].map((e) => e.textContent);
  const player = () =>
    fixture.debugElement.query((d) => d.componentInstance instanceof PlayerStub)
      ?.componentInstance as PlayerStub | undefined;
  return { fixture, root, draw, press, changed, searches, files, found, player };
}

describe('what a clip plays (EP-38.9)', () => {
  beforeEach(() => TestBed.resetTestingModule());
  afterEach(() => {
    vi.useRealTimers();
    document.querySelectorAll('[ng-version]').forEach((e) => e.remove());
  });

  it('shows its media and its points, and opens the media as a tab', async () => {
    const t = setup();
    await Promise.resolve();
    t.draw();
    expect(textOf(t.root, 'atlas-media-title')).toBe('Harbour at dawn');
    expect(t.root.querySelector<HTMLInputElement>('[name=out]')!.value).toBe('00:00:20.000');
    t.press('.open-media');
    expect(TestBed.inject(EditorStore).activeTab()).toMatchObject({
      type: 'asset',
      resourceId: 'm1',
    });
    await expectAccessible(t.root);
  });

  it('its media’s title, and those found, are in their own language (EP-45.11)', async () => {
    const t = setup();
    channelWritesIn('fa');
    await Promise.resolve();
    t.draw();
    expect(langsOf(t.root, 'atlas-media-title bdi')).toEqual(['fa']);
  });

  it('says why it cannot air, and what keeps it from being saved', () => {
    const t = setup({
      issues: [{ paragraphId: 'p', kind: 'not-approved', assetId: 'm1' }],
      lacks: 'order',
    });
    expect(textOf(t.root, '.issue')).toBe('a clip is not approved');
    expect(textOf(t.root, '.points .error')).toBe('Not saved: it must end after it starts.');
    const out = t.root.querySelector('[name=out]')!;
    expect(out.getAttribute('aria-invalid')).toBe('true');
  });

  it('its points are typed', () => {
    const t = setup();
    type(t.root, '[name=in]', '0:05');
    type(t.root, '[name=out]', '0:12');
    expect(t.changed).toEqual([{ in: '0:05' }, { out: '0:12' }]);
  });

  it('or marked on the frame that is shown', () => {
    const t = setup();
    t.press('button.preview');
    t.files[0]!.next(['a proxy']);
    t.draw();
    const player = t.player()!;
    expect([player.assetId(), player.files(), player.markable()]).toEqual([
      'm1',
      ['a proxy'],
      true,
    ]);
    player.mark.emit({ which: 'in', sec: 5.04 });
    player.mark.emit({ which: 'out', sec: 9 });
    expect(t.changed).toEqual([{ in: '00:00:05.040' }, { out: '00:00:09.000' }]);
    t.press('button.preview');
    expect(t.player()).toBeUndefined();
  });

  it('a preview that could not be read says so', () => {
    const t = setup();
    t.press('button.preview');
    t.files[0]!.error(new Error('down'));
    t.draw();
    expect(textOf(t.root, '[role=alert]')).toBe('Could not load the preview.');
  });

  it('whoever may only read it may watch it, and change nothing', () => {
    const t = setup({ editable: false });
    expect(t.root.querySelector('input, button.choose')).toBeNull();
    expect(t.root.querySelector('button.preview')).not.toBeNull();
  });

  describe('choosing its media', () => {
    it('offers approved video and audio first, and everything that could still be', () => {
      vi.useFakeTimers();
      const t = setup({ draft: NONE });
      expect(textOf(t.root, '.none')).toBe('No media yet');
      t.press('button.choose');
      expect(t.searches[0]!.body).toMatchObject({
        facets: { mediaType: ['video', 'audio'], state: ['approved'] },
      });
      t.searches[0]!.answer.next({ items: [asset('m1', 'Harbour'), asset('m2', 'Strike')] });
      t.draw();
      expect(t.found()).toEqual(['Harbour', 'Strike']);
      t.press('[name=approved]');
      vi.advanceTimersByTime(1000);
      const states = (t.searches[1]!.body as { facets: { state: string[] } }).facets.state;
      expect(states).toContain('ready');
      expect(states).not.toContain('rejected');
    });

    it('asks as the person types, once they pause, and shows the last answer only', () => {
      vi.useFakeTimers();
      const t = setup({ draft: NONE });
      t.press('button.choose');
      for (const q of ['s', 'st', 'str']) type(t.root, '[name=q]', q);
      vi.advanceTimersByTime(1000);
      expect(t.searches).toHaveLength(2);
      expect(t.searches[1]!.body).toMatchObject({ q: 'str' });
      t.searches[0]!.answer.next({ items: [asset('m1', 'An old answer')] });
      t.searches[1]!.answer.next({ items: [] });
      t.draw();
      expect(t.found()).toEqual([]);
      expect(textOf(t.root, 'atlas-clip-picker .none')).toBe('Nothing found.');
    });

    it('plays what was chosen whole, and gives the focus back to the button', () => {
      const t = setup({ draft: NONE });
      t.press('button.choose');
      expect(document.activeElement?.getAttribute('name')).toBe('q');
      t.searches[0]!.answer.next({ items: [asset('m2', 'Strike')] });
      t.draw();
      t.press('.result');
      expect(t.changed).toEqual([{ assetId: 'm2', in: '00:00:00.000', out: '00:00:48.000' }]);
      expect(t.root.querySelector('atlas-clip-picker')).toBeNull();
      expect(document.activeElement?.classList.contains('choose')).toBe(true);
    });

    it('Escape closes it and chooses nothing; a search that failed can be tried again', () => {
      vi.useFakeTimers();
      const t = setup({ draft: NONE });
      t.press('button.choose');
      t.searches[0]!.answer.error(new Error('down'));
      t.draw();
      expect(textOf(t.root, 'atlas-clip-picker .error')).toBe('Could not search.');
      type(t.root, '[name=q]', 'again');
      vi.advanceTimersByTime(1000);
      expect(t.searches).toHaveLength(2);
      t.root
        .querySelector('[name=q]')!
        .dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
      t.draw();
      expect(t.root.querySelector('atlas-clip-picker')).toBeNull();
      expect(t.changed).toEqual([]);
    });
  });
});

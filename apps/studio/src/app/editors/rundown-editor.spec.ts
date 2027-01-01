// EP-38.8 — the rundown editor: the running order is saved as it is changed, over whatever somebody
// else did to it meanwhile, and the details are a form that neither loses nor overwrites anything.

import type { CdkDragDrop } from '@angular/cdk/drag-drop';
import { TestBed } from '@angular/core/testing';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Announcer } from '../core/announcer.ts';
import type { RundownDetail, Story } from '../core/generated/newsroom.types.ts';
import { LocaleService } from '../core/locale.service.ts';
import { NewsroomService } from '../core/newsroom.service.ts';
import { SessionStore } from '../core/session.store.ts';
import { WebSocketService } from '../core/websocket.service.ts';
import { browserZone, wallClock } from '../core/zoned.ts';
import { expectAccessible } from '../testing/accessible.ts';
import {
  EnglishLocale,
  FakeNewsroom,
  FakeSocket,
  RID,
  rundownOf,
  story,
  textOf,
  type,
} from '../testing/newsroom.ts';
import { EditorStore } from '../workbench/editor.store.ts';
import { RundownEditor } from './rundown-editor.ts';
import { channelWritesIn, langsOf } from '../testing/language.ts';

const [A, B, C] = [story('PORT'), story('BUDGET'), story('CUP')];
const WRITER = ['news:read', 'news:write'];

function setup(options: { permissions?: string[]; rundown?: RundownDetail | null } = {}) {
  const api = new FakeNewsroom();
  const socket = new FakeSocket();
  TestBed.configureTestingModule({
    providers: [
      EditorStore,
      { provide: NewsroomService, useValue: api },
      { provide: WebSocketService, useValue: socket },
      { provide: LocaleService, useValue: new EnglishLocale() },
    ],
  });
  TestBed.inject(SessionStore).signIn({
    userId: 'u1',
    channelId: 'ch12',
    policy: {
      subjectId: 'u1',
      permVersion: 1,
      rules: [{ id: 'r', permissions: options.permissions ?? WRITER }],
    },
  });
  const editors = TestBed.inject(EditorStore);
  editors.open({ type: 'rundown', resourceId: RID, title: 'rundown' });
  const tabId = editors.activeTab()!.id;
  const say = vi.spyOn(TestBed.inject(Announcer), 'say');
  const fixture = TestBed.createComponent(RundownEditor);
  // The focus moves only in a page.
  document.body.append(fixture.nativeElement as HTMLElement);
  fixture.componentRef.setInput('rundownId', RID);
  fixture.componentRef.setInput('tabId', tabId);
  fixture.detectChanges();
  const root = fixture.nativeElement as HTMLElement;
  const draw = () => fixture.detectChanges();
  const answer = (name: string, value: unknown) => {
    api.last(name).answer(value);
    draw();
  };
  if (options.rundown !== null) answer('rundown', options.rundown ?? rundownOf([A, B, C]));
  const slugs = () =>
    [...root.querySelectorAll('tbody tr[data-story] .slug')].map((e) => e.textContent!.trim());
  const button = (slug: string, which: string) => {
    const row = [...root.querySelectorAll('tbody tr')].find(
      (r) => r.querySelector('.slug')?.textContent?.trim() === slug,
    );
    return row!.querySelector<HTMLButtonElement>(`button.${which}`)!;
  };
  const press = (b: HTMLElement | null) => {
    b!.click();
    draw();
  };
  const save = () => {
    root.querySelector('form')!.dispatchEvent(new Event('submit', { cancelable: true }));
    draw();
  };
  const tab = () => editors.activeTab();
  return {
    api,
    socket,
    editors,
    fixture,
    root,
    draw,
    answer,
    slugs,
    button,
    press,
    save,
    tab,
    say,
  };
}

/** The same rundown after somebody changed its order. */
const ordered = (stories: readonly Story[], version: number, over: Partial<RundownDetail> = {}) =>
  rundownOf(stories, { version, ...over });

beforeEach(() => TestBed.resetTestingModule());
afterEach(() => {
  vi.useRealTimers();
  document.querySelectorAll('atlas-rundown-editor, [ng-version]').forEach((e) => e.remove());
});

describe('a rundown on screen (EP-38.8)', () => {
  it('a row opens its story', () => {
    const t = setup();
    t.press(t.button('BUDGET', 'slug'));
    expect(t.tab()).toMatchObject({ type: 'story', resourceId: B.id, title: 'BUDGET' });
  });

  it('shows its order with starts and lengths, and how it fits the slot', () => {
    const untimed = story('FLOOD');
    delete untimed.durationSec;
    const t = setup({
      rundown: rundownOf([story('PORT', { durationSec: 95 }), untimed, story('CUP')]),
    });
    expect(t.slugs()).toEqual(['PORT', 'FLOOD', 'CUP']);
    const cells = (n: number, c: string) => textOf(t.root, `tbody tr:nth-child(${n}) ${c}`);
    expect([cells(1, '.dur'), cells(2, '.dur')]).toEqual(['1:35', 'not known']);
    // What follows a story with no length starts at a guess.
    expect([1, 2, 3].map((n) => cells(n, '.time').startsWith('≈'))).toEqual([false, false, true]);
    expect(textOf(t.root, '.timing')).toBe(
      'Stories: 3 · 2:35 of 30:00 · 27:25 short · 1 with no length yet, not counted',
    );
    expect(t.tab()?.title).toBe('\u2068News at six\u2069 · Jan 1');
  });

  it('its title, and its stories’ names and titles, are in the channel’s language (EP-45.11)', () => {
    const t = setup({ rundown: rundownOf([story('PORT', { title: 'Port strike' })]) });
    channelWritesIn('fa');
    t.draw();
    expect(langsOf(t.root, 'h2', 'button.slug', '.story-title', 'tbody .dur')).toEqual([
      'fa',
      'fa',
      'fa',
      null,
    ]);
  });

  it('says when it is too long, and when it fits', () => {
    const t = setup({ rundown: rundownOf([A, B], { plannedSec: 90 }) });
    expect(textOf(t.root, '.timing strong')).toBe('0:30 too long');
    t.fixture.componentInstance['refresh']();
    t.answer('rundown', rundownOf([A, B], { plannedSec: 120, version: 6 }));
    expect(textOf(t.root, '.timing strong')).toBe('fits the slot');
  });

  it('marks what keeps a story from air: its clips, its embargo', () => {
    const t = setup({
      rundown: rundownOf([
        story('PORT', {
          embargoUntil: '2027-01-01T17:00:00.000Z',
          issues: [{ paragraphId: 'p1', kind: 'rejected' }],
        }),
      ]),
    });
    expect(textOf(t.root, '.issue')).toBe('a clip was rejected');
    expect(textOf(t.root, '.embargo')).toMatch(/^Embargo until Jan 1, 2027/);
  });

  it('whoever may only read sees it and can change nothing', () => {
    const t = setup({ permissions: ['news:read'] });
    expect(t.slugs()).toHaveLength(3);
    expect(t.root.querySelector('.row-actions button')).toBeNull();
    expect(t.root.querySelector('.new-story')).toBeNull();
    expect(t.root.querySelector('button[type=submit]')).toBeNull();
    expect(t.root.querySelector('fieldset')!.disabled).toBe(true);
  });

  it('on air, nobody changes it', () => {
    const t = setup({ rundown: rundownOf([A], { state: 'onair' }) });
    expect(t.root.querySelector('.row-actions button')).toBeNull();
    expect(t.root.querySelector('button.delete')).toBeNull();
  });

  it('one that is gone says so; one that could not be read is asked for again', () => {
    const t = setup({ rundown: null });
    t.api.last('rundown').refuse(503);
    t.draw();
    expect(textOf(t.root, '[role=alert]')).toContain('Could not load this rundown.');
    t.press(t.root.querySelector('[role=alert] button'));
    t.api.last('rundown').refuse(404);
    t.draw();
    expect(textOf(t.root, '[role=alert]')).toBe('This rundown has been deleted.');
  });

  it('breaks no accessibility rule, with its details open and a field at fault', async () => {
    const t = setup();
    t.press(t.root.querySelector('.details summary'));
    type(t.root, 'input[name=length]', 'x');
    t.save();
    expect(t.root.querySelector('input[name=length]')!.getAttribute('aria-invalid')).toBe('true');
    await expectAccessible(t.root);
  });
});

describe('the running order', () => {
  it('a move shows at once and is saved over the version that was read', () => {
    const t = setup();
    t.press(t.button('PORT', 'down'));
    expect(t.slugs()).toEqual(['BUDGET', 'PORT', 'CUP']);
    expect(t.api.last('order').args).toEqual([RID, 5, [B.id, A.id, C.id]]);
    expect(t.say).toHaveBeenCalledWith('PORT is now 2 of 3.');
    t.answer('order', ordered([B, A, C], 6));
    expect(t.slugs()).toEqual(['BUDGET', 'PORT', 'CUP']);
    expect(t.api.of('order')).toHaveLength(1);
  });

  it('a story is dragged to its place', () => {
    const t = setup();
    const drop = { previousIndex: 2, currentIndex: 0 } as CdkDragDrop<unknown>;
    t.fixture.componentInstance['dropped'](drop);
    t.draw();
    expect(t.api.last('order').args[2]).toEqual([C.id, A.id, B.id]);
  });

  it('the arrow keys, Home and End move it too, and the focus goes with the row', async () => {
    const t = setup();
    const key = async (slug: string, which: string, k: string) => {
      const b = t.button(slug, which);
      b.focus();
      b.dispatchEvent(new KeyboardEvent('keydown', { key: k, cancelable: true }));
      t.draw();
      await t.fixture.whenStable();
    };
    await key('PORT', 'down', 'ArrowDown');
    expect(t.slugs()).toEqual(['BUDGET', 'PORT', 'CUP']);
    expect(document.activeElement).toBe(t.button('PORT', 'down'));
    // At the end its "down" is off, so the focus is on the one that still works.
    await key('PORT', 'down', 'End');
    expect(t.slugs()).toEqual(['BUDGET', 'CUP', 'PORT']);
    expect(document.activeElement).toBe(t.button('PORT', 'up'));
    await key('PORT', 'up', 'Home');
    expect(t.slugs()).toEqual(['PORT', 'BUDGET', 'CUP']);
    expect(document.activeElement).toBe(t.button('PORT', 'down'));
  });

  it('changes made while one is on its way go together in the next, one request at a time', () => {
    const t = setup();
    t.press(t.button('PORT', 'down'));
    t.press(t.button('PORT', 'down'));
    t.press(t.button('CUP', 'up'));
    expect(t.slugs()).toEqual(['CUP', 'BUDGET', 'PORT']);
    expect(t.api.of('order')).toHaveLength(1);
    t.answer('order', ordered([B, A, C], 6));
    expect(t.slugs()).toEqual(['CUP', 'BUDGET', 'PORT']);
    expect(t.api.last('order').args).toEqual([RID, 6, [C.id, B.id, A.id]]);
    t.answer('order', ordered([C, B, A], 7));
    expect(t.api.of('order')).toHaveLength(2);
  });

  it('when somebody else changed the order first, both changes stand', () => {
    const t = setup();
    t.press(t.button('CUP', 'up')); // CUP goes after PORT
    t.api.last('order').refuse(409, { details: { version: 6 } });
    const D = story('WEATHER');
    t.answer('rundown', ordered([D, A, B, C], 6)); // and they put one before it
    expect(t.api.last('order').args).toEqual([RID, 6, [D.id, A.id, C.id, B.id]]);
  });

  it('when somebody else made the same change first, there is nothing left to send', () => {
    const t = setup();
    t.press(t.button('CUP', 'up'));
    t.api.last('order').refuse(409, { details: { version: 6 } });
    t.answer('rundown', ordered([A, C, B], 6));
    expect(t.api.of('order')).toHaveLength(1);
    expect(t.slugs()).toEqual(['PORT', 'CUP', 'BUDGET']);
  });

  it('a change that cannot be kept goes back to the stored order, with the reason', () => {
    const t = setup();
    t.press(t.button('PORT', 'down'));
    t.api.last('order').refuse(409, { message: 'the rundown is on air' });
    t.draw();
    expect(t.slugs()).toEqual(['PORT', 'BUDGET', 'CUP']);
    expect(textOf(t.root, '.message.error')).toBe('the rundown is on air');
    // It is read again: whatever refused it is news here.
    expect(t.api.of('rundown')).toHaveLength(2);
  });

  it('gives up after a few lost races, and says so', () => {
    const t = setup();
    t.press(t.button('PORT', 'down'));
    for (let v = 6; v < 9; v++) {
      t.api.last('order').refuse(409, { details: { version: v } });
      t.answer('rundown', ordered([A, B, C], v));
    }
    expect(t.api.of('order')).toHaveLength(4);
    t.api.last('order').refuse(409, { details: { version: 9 } });
    t.draw();
    expect(t.api.of('order')).toHaveLength(4);
    expect(textOf(t.root, '.message.error')).toContain('Could not change the running order.');
  });

  it('takes a story out, and the focus goes to the one in its place', async () => {
    const t = setup();
    t.press(t.button('BUDGET', 'out'));
    await t.fixture.whenStable();
    expect(t.api.last('order').args[2]).toEqual([A.id, C.id]);
    expect(t.say).toHaveBeenCalledWith('BUDGET is out of the rundown.');
    expect(document.activeElement).toBe(t.button('CUP', 'out'));
  });

  it('a reading that was asked for before a move does not put the old order back', () => {
    const t = setup();
    t.socket.resync$.next('reconnected');
    t.press(t.button('PORT', 'down'));
    t.answer('rundown', ordered([A, B, C], 5));
    expect(t.slugs()).toEqual(['BUDGET', 'PORT', 'CUP']);
    t.answer('order', ordered([B, A, C], 6));
    expect(t.slugs()).toEqual(['BUDGET', 'PORT', 'CUP']);
  });

  it('nor does one that is answered after the move was', () => {
    const t = setup();
    t.socket.resync$.next('reconnected');
    t.press(t.button('PORT', 'down'));
    t.answer('order', ordered([B, A, C], 6));
    t.answer('rundown', ordered([A, B, C], 5));
    expect(t.slugs()).toEqual(['BUDGET', 'PORT', 'CUP']);
  });

  it('what is heard while it is being read is read after it, once', () => {
    const t = setup();
    for (let i = 0; i < 3; i++) t.socket.resync$.next('reconnected');
    expect(t.api.of('rundown')).toHaveLength(2);
    t.answer('rundown', ordered([A, B, C], 6));
    expect(t.api.of('rundown')).toHaveLength(3);
    t.answer('rundown', ordered([A, C, B], 7));
    expect(t.api.of('rundown')).toHaveLength(3);
    expect(t.slugs()).toEqual(['PORT', 'CUP', 'BUDGET']);
  });
});

describe('stories into a rundown', () => {
  it('a new one goes to the end, with its estimate', () => {
    const t = setup();
    type(t.root, 'input[name=slug]', ' LATE ');
    type(t.root, 'input[name=estimate]', '0:45');
    t.draw();
    t.root.querySelector('.new-story')!.dispatchEvent(new Event('submit', { cancelable: true }));
    expect(t.api.last('createStory').args).toEqual([
      { slug: 'LATE', rundownId: RID, estDurationSec: 45 },
    ]);
    const late = story('LATE', { durationSec: 45 });
    t.answer('createStory', late);
    t.answer('rundown', ordered([A, B, C, late], 6));
    expect(t.slugs()).toEqual(['PORT', 'BUDGET', 'CUP', 'LATE']);
    expect(t.root.querySelector<HTMLInputElement>('input[name=slug]')!.value).toBe('');
  });

  it('an estimate that is no length is said beside it, and nothing is sent', () => {
    const t = setup();
    type(t.root, 'input[name=slug]', 'LATE');
    type(t.root, 'input[name=estimate]', 'soon');
    t.root.querySelector('.new-story')!.dispatchEvent(new Event('submit', { cancelable: true }));
    t.draw();
    expect(textOf(t.root, '.new-story .error')).toBe('Enter a length, such as 28:30.');
    expect(t.api.of('createStory')).toEqual([]);
  });

  it('brings in one that is in no rundown; one that is on air is not offered', () => {
    const t = setup();
    const bring = t.root.querySelector<HTMLDetailsElement>('details.bring')!;
    bring.open = true;
    bring.dispatchEvent(new Event('toggle'));
    expect(t.api.last('stories').args).toEqual([{ rundownId: 'none', limit: 200 }]);
    const loose = story('WEATHER');
    t.answer('stories', { items: [loose, story('OLD', { status: 'onair' })] });
    expect(t.root.querySelectorAll('.bring li')).toHaveLength(1);
    t.press(t.root.querySelector('.bring li button'));
    expect(t.slugs()).toEqual(['PORT', 'BUDGET', 'CUP', 'WEATHER']);
    expect(t.api.last('order').args[2]).toEqual([A.id, B.id, C.id, loose.id]);
  });

  it('one that somebody put in another rundown first is not taken from it', () => {
    const t = setup();
    const bring = t.root.querySelector<HTMLDetailsElement>('details.bring')!;
    bring.open = true;
    bring.dispatchEvent(new Event('toggle'));
    const loose = story('WEATHER');
    t.answer('stories', { items: [loose] });
    t.press(t.root.querySelector('.bring li button'));
    t.api.last('order').refuse(409, { details: { storyId: loose.id, rundownId: 'r2' } });
    t.draw();
    expect(textOf(t.root, '.message.error')).toContain('WEATHER is in another rundown now.');
    expect(t.slugs()).toEqual(['PORT', 'BUDGET', 'CUP']);
  });
});

describe('the details', () => {
  const open = (t: ReturnType<typeof setup>) => t.press(t.root.querySelector('.details summary'));
  const length = (t: ReturnType<typeof setup>) =>
    t.root.querySelector<HTMLInputElement>('input[name=length]')!.value;

  it('only what was changed is saved, and the tab is marked until it is', () => {
    const t = setup();
    open(t);
    type(t.root, 'input[name=title]', 'News at seven');
    t.draw();
    expect(t.tab()?.dirty).toBe(true);
    t.save();
    expect(t.api.last('updateRundown').args).toEqual([RID, { version: 5, title: 'News at seven' }]);
    const saved = rundownOf([A, B, C], { version: 6, title: 'News at seven' });
    t.answer('updateRundown', saved);
    expect(t.tab()).toMatchObject({ dirty: false, title: '\u2068News at seven\u2069 · Jan 1' });
    expect(t.say).toHaveBeenCalledWith('Saved.');
  });

  it('the slot is the time typed on this browser’s clock', () => {
    const t = setup();
    open(t);
    const was = wallClock('2027-01-01T18:00:00.000Z', browserZone())!.time;
    const input = t.root.querySelector<HTMLInputElement>('input[name=time]')!;
    expect(input.value).toBe(was);
    type(t.root, 'input[name=time]', `${was.slice(0, 2)}:30`);
    t.save();
    const sent = t.api.last('updateRundown').args[1] as { slotStart: string };
    expect(Object.keys(sent).sort()).toEqual(['slotStart', 'version']);
    expect(wallClock(sent.slotStart, browserZone())!.time).toBe(`${was.slice(0, 2)}:30`);
  });

  it('what cannot be read is said beside its field, folded or not, and nothing is sent', () => {
    const t = setup();
    open(t);
    type(t.root, 'input[name=title]', '');
    type(t.root, 'input[name=length]', 'x');
    t.draw();
    open(t); // folded again
    t.save();
    expect(t.root.querySelector<HTMLDetailsElement>('.details')!.open).toBe(true);
    expect([...t.root.querySelectorAll('.details .error')].map((e) => e.textContent)).toEqual([
      'Give it a title.',
      'Enter a length, such as 28:30.',
    ]);
    // The browser's own checks would stop a folded form without a word.
    expect(t.root.querySelector('form')!.noValidate).toBe(true);
    expect(t.api.of('updateRundown')).toEqual([]);
  });

  it('the same thing typed another way is no change', () => {
    const t = setup();
    open(t);
    type(t.root, 'input[name=length]', '30');
    t.draw();
    t.save();
    expect(t.api.of('updateRundown')).toEqual([]);
    expect(length(t)).toBe('30:00');
    expect(t.tab()?.dirty).toBe(false);
  });

  it('a reorder by somebody else does not stand in the way of a save', () => {
    const t = setup();
    open(t);
    type(t.root, 'input[name=length]', '28:30');
    t.draw();
    t.save();
    t.api.last('updateRundown').refuse(409, { details: { version: 6 } });
    t.answer('rundown', ordered([C, B, A], 6));
    expect(t.api.last('updateRundown').args).toEqual([RID, { version: 6, plannedSec: 1710 }]);
    expect(t.slugs()).toEqual(['CUP', 'BUDGET', 'PORT']);
  });

  it('the same details changed by somebody else are shown, and never written over', () => {
    vi.useFakeTimers();
    const t = setup();
    open(t);
    type(t.root, 'input[name=title]', 'Mine');
    t.draw();
    t.socket.hear('rundown.updated', { rundownId: RID });
    vi.advanceTimersByTime(300);
    t.answer('rundown', rundownOf([A, B, C], { version: 6, title: 'Theirs' }));
    expect(textOf(t.root, '.theirs')).toContain('Someone else changed these details: Theirs,');
    expect(t.root.querySelector<HTMLInputElement>('input[name=title]')!.value).toBe('Mine');
    t.save();
    expect(t.api.of('updateRundown')).toEqual([]);

    t.press(t.root.querySelector('.theirs button'));
    expect(t.root.querySelector<HTMLInputElement>('input[name=title]')!.value).toBe('Theirs');
    expect(t.root.querySelector('.theirs')).toBeNull();
    expect(t.tab()?.dirty).toBe(false);
  });

  it('found only on saving, they stop it the same way', () => {
    const t = setup();
    open(t);
    type(t.root, 'input[name=title]', 'Mine');
    t.draw();
    t.save();
    t.api.last('updateRundown').refuse(409, { details: { version: 6 } });
    t.answer('rundown', rundownOf([A, B, C], { version: 6, title: 'Theirs' }));
    expect(t.api.of('updateRundown')).toHaveLength(1);
    expect(t.root.querySelector('.theirs')).not.toBeNull();
  });

  it('a reason about one field goes under it', () => {
    const t = setup();
    open(t);
    type(t.root, 'input[name=length]', '28:30');
    t.draw();
    t.save();
    t.api.last('updateRundown').refuse(422, { message: 'plannedSec must be at most 86400' });
    t.draw();
    expect(textOf(t.root, '.details .error')).toContain('at most 86400');
    expect(length(t)).toBe('28:30');
    // In the reader's language it is placed by what the service said (EP-45.12).
    const words = 'plannedSec must be at most 86400';
    t.save();
    t.api.last('updateRundown').refuse(422, { words, rules: [{ words, text: 'خیلی بلند' }] });
    t.draw();
    expect(textOf(t.root, '.details .error')).toBe('خیلی بلند');
  });

  it('deleting asks first, goes by the version on screen, and closes the tab', () => {
    const t = setup();
    const ask = vi.spyOn(window, 'confirm').mockReturnValueOnce(false).mockReturnValueOnce(true);
    t.press(t.root.querySelector('button.delete'));
    expect(t.api.of('deleteRundown')).toEqual([]);
    t.press(t.root.querySelector('button.delete'));
    expect(ask).toHaveBeenCalledWith(
      'Delete the rundown News at six? Its stories stay, in no rundown.',
    );
    expect(t.api.last('deleteRundown').args).toEqual([RID, 5]);
    t.answer('deleteRundown', undefined);
    expect(t.tab()?.type).not.toBe('rundown');
  });

  it('one that somebody changed meanwhile is not deleted', () => {
    const t = setup();
    vi.spyOn(window, 'confirm').mockReturnValueOnce(true);
    t.press(t.root.querySelector('button.delete'));
    t.api.last('deleteRundown').refuse(409, { details: { version: 6 } });
    t.draw();
    expect(textOf(t.root, '.message.error')).toContain('so it was not deleted');
    expect(t.tab()?.type).toBe('rundown');
  });
});

describe('kept current', () => {
  beforeEach(() => vi.useFakeTimers());

  it('a burst of events about it is one reading; another rundown’s, or another channel’s, is none', () => {
    const t = setup();
    expect(t.socket.patterns).toEqual([
      'atlas.ch12.rundown.>',
      'atlas.ch12.story.>',
      'atlas.ch12.asset.>',
    ]);
    const reads = () => t.api.of('rundown').length;
    t.socket.hear('rundown.updated', { rundownId: 'another' });
    t.socket.hear('rundown.updated', { rundownId: RID }, 'ch99');
    t.socket.hear('story.updated', { storyId: 'another', rundownId: 'another' });
    vi.advanceTimersByTime(1000);
    expect(reads()).toBe(1);

    for (let i = 0; i < 5; i++) t.socket.hear('story.updated', { storyId: A.id, rundownId: RID });
    vi.advanceTimersByTime(1000);
    expect(reads()).toBe(2);
  });

  it('the review of media that is in the way is heard of, and no other', () => {
    const issue = { paragraphId: 'p1', kind: 'not-approved' as const, assetId: 'm1' };
    const t = setup({ rundown: rundownOf([{ ...A, issues: [issue] }, B]) });
    t.socket.hear('asset.approved', { assetId: 'another' });
    vi.advanceTimersByTime(5000);
    expect(t.api.of('rundown')).toHaveLength(1);
    t.socket.hear('asset.approved', { assetId: 'm1' });
    vi.advanceTimersByTime(5000);
    expect(t.api.of('rundown')).toHaveLength(2);
  });

  it('a story that left it for another one is news here too', () => {
    const t = setup();
    t.socket.hear('story.updated', { storyId: A.id, rundownId: 'another' });
    vi.advanceTimersByTime(1000);
    expect(t.api.of('rundown')).toHaveLength(2);
  });

  it('what was typed stays when the order changes under it', () => {
    const t = setup();
    type(t.root, 'input[name=title]', 'Mine');
    t.draw();
    t.socket.hear('rundown.updated', { rundownId: RID });
    vi.advanceTimersByTime(300);
    t.answer('rundown', ordered([C, B, A], 6));
    expect(t.slugs()).toEqual(['CUP', 'BUDGET', 'PORT']);
    expect(t.root.querySelector<HTMLInputElement>('input[name=title]')!.value).toBe('Mine');
    expect(t.root.querySelector('.theirs')).toBeNull();
    t.save();
    expect(t.api.last('updateRundown').args).toEqual([RID, { version: 6, title: 'Mine' }]);
  });

  it('one that somebody deletes says so, and its tab can be closed without a question', () => {
    const t = setup();
    type(t.root, 'input[name=title]', 'Mine');
    t.draw();
    t.socket.hear('rundown.updated', { rundownId: RID, deleted: true });
    vi.advanceTimersByTime(300);
    t.api.last('rundown').refuse(404);
    t.draw();
    expect(textOf(t.root, '[role=alert]')).toBe('This rundown has been deleted.');
    expect(t.tab()?.dirty).toBe(false);
  });
});

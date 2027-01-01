// EP-38.9 — the script on screen: written by the key, moved by the key, and both texts shown where
// two people changed one paragraph. What is saved and when is script.store.spec.ts.

import { TestBed } from '@angular/core/testing';
import { of } from 'rxjs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Announcer } from '../core/announcer.ts';
import { AssetsService } from '../core/assets.service.ts';
import type { Paragraph, Script } from '../core/generated/newsroom.types.ts';
import { LocaleService } from '../core/locale.service.ts';
import { NewsroomService } from '../core/newsroom.service.ts';
import { PeopleService } from '../core/people.service.ts';
import { SessionStore } from '../core/session.store.ts';
import { expectAccessible } from '../testing/accessible.ts';
import {
  EnglishLocale,
  FakeNewsroom,
  paragraph,
  scriptOf,
  textOf,
  type,
} from '../testing/newsroom.ts';
import { ScriptStore } from './script.store.ts';
import { StoryScript } from './story-script.ts';
import { channelWritesIn, langsOf } from '../testing/language.ts';

const SID = '01MB-PORT';
const A = paragraph('a', 'one two three', { presenterId: 'mina' });
const B = paragraph('b', '', {
  kind: 'clip',
  mediaRef: { assetId: 'm1', inSec: 0, outSec: 20 },
});
const C = paragraph('c', 'Lights down', { kind: 'note' });
const AT = '2027-01-01T12:00:00.000Z';
const PEOPLE = [
  { id: 'mina', name: 'Mina Kaveh' },
  { id: 'tom', name: 'Tom Hale' },
  { id: 'old', name: 'Gone Since', deprecatedAt: AT },
];

function setup(
  options: {
    paragraphs?: Paragraph[] | null;
    script?: Partial<Script>;
    mayWrite?: boolean;
    permissions?: string[];
    estimateSec?: number;
  } = {},
) {
  const api = new FakeNewsroom();
  const people = vi.fn(() => of(PEOPLE));
  TestBed.configureTestingModule({
    providers: [
      ScriptStore,
      { provide: NewsroomService, useValue: api },
      { provide: LocaleService, useValue: new EnglishLocale() },
      { provide: PeopleService, useValue: { list: people } },
      {
        provide: AssetsService,
        useValue: { get: (id: string) => of({ id, title: 'Harbour at dawn' }) },
      },
    ],
  });
  TestBed.inject(SessionStore).signIn({
    userId: 'u1',
    channelId: 'ch12',
    policy: {
      subjectId: 'u1',
      permVersion: 1,
      rules: [{ id: 'r', permissions: options.permissions ?? ['news:write', 'people:read'] }],
    },
  });
  const store = TestBed.inject(ScriptStore);
  const say = vi.spyOn(TestBed.inject(Announcer), 'say');
  const fixture = TestBed.createComponent(StoryScript);
  const root = fixture.nativeElement as HTMLElement;
  document.body.append(root); // the focus moves only in a page
  fixture.componentRef.setInput('mayWrite', options.mayWrite ?? true);
  fixture.componentRef.setInput('estimateSec', options.estimateSec);
  store.open(SID);
  if (options.paragraphs !== null) {
    api.last('script').answer(scriptOf(options.paragraphs ?? [A, B, C], options.script));
  }
  const draw = () => fixture.detectChanges();
  draw();
  const row = (id: string) => root.querySelector<HTMLElement>(`[data-paragraph="${id}"]`)!;
  const press = (within: Element, selector: string) => {
    within.querySelector<HTMLElement>(selector)!.click();
    draw();
  };
  const write = (id: string, text: string) => {
    type(row(id), 'textarea', text);
    draw();
  };
  const key = (id: string, init: KeyboardEventInit) => {
    const event = new KeyboardEvent('keydown', { ...init, bubbles: true, cancelable: true });
    row(id).querySelector('textarea')!.dispatchEvent(event);
    draw();
    return event;
  };
  return { api, store, root, draw, row, press, write, key, say, people };
}

const focused = () =>
  document.activeElement?.closest('[data-paragraph]')?.getAttribute('data-paragraph');

describe('a script on screen (EP-38.9)', () => {
  beforeEach(() => {
    sessionStorage.clear();
    TestBed.resetTestingModule();
  });
  afterEach(() => {
    vi.restoreAllMocks();
    document.querySelectorAll('[ng-version]').forEach((e) => e.remove());
  });

  it('shows each paragraph with its kind and length, and the whole against the estimate', async () => {
    const t = setup({ estimateSec: 95 });
    expect(textOf(t.root, '.length')).toBe('0:21 of 1:35');
    expect(textOf(t.root, '.speed')).toBe('at 180 words a minute');
    expect(textOf(t.root, '.kept')).toBe('All saved');
    expect(textOf(t.row('a'), '.dur')).toBe('0:01');
    expect(textOf(t.row('b'), '.dur')).toBe('0:20');
    expect(t.row('c').querySelector('.dur')).toBeNull();
    expect(t.row('a').querySelector<HTMLSelectElement>('[name=kind]')!.value).toBe('read');
    expect(textOf(t.row('b'), 'atlas-media-title')).toBe('Harbour at dawn');
    await expectAccessible(t.root);
  });

  it('a paragraph is in the channel’s language, written or read (EP-45.11)', () => {
    const write = setup();
    channelWritesIn('fa');
    write.draw();
    expect(langsOf(write.row('a'), 'textarea', '[name=kind]')).toEqual(['fa', null]);
    TestBed.resetTestingModule();
    const read = setup({ mayWrite: false });
    channelWritesIn('fa');
    read.draw();
    expect(langsOf(read.row('a'), 'p.text')).toEqual(['fa']);
  });

  it('what is typed is not saved yet, and leaving the paragraph saves it', () => {
    const t = setup();
    t.write('a', 'four');
    expect(textOf(t.root, '.kept')).toBe('Not saved yet');
    const leave = (to: Element | null) =>
      t.row('a').dispatchEvent(new FocusEvent('focusout', { relatedTarget: to, bubbles: true }));
    leave(t.row('a').querySelector('select'));
    expect(t.api.of('updateParagraph'), 'still in the paragraph').toHaveLength(0);
    leave(t.row('b').querySelector('textarea'));
    expect(t.api.last('updateParagraph').args).toEqual([SID, 'a', { version: 1, text: 'four' }]);
  });

  it('the others see which paragraph this person is in, and that they left it', () => {
    const t = setup();
    t.row('a').dispatchEvent(new FocusEvent('focusin', { bubbles: true }));
    expect(t.api.last('present').args[1]).toMatchObject({ paragraphId: 'a' });
    t.row('a').dispatchEvent(new FocusEvent('focusout', { relatedTarget: null, bubbles: true }));
    expect(t.api.last('present').args[1]).not.toHaveProperty('paragraphId');
  });

  it('names who else has it open, each once, and where they are writing', () => {
    const t = setup();
    t.store.hear([
      { userId: 'u2', sessionId: 's1', paragraphId: 'b', at: AT },
      { userId: 'u2', sessionId: 's2', paragraphId: 'b', at: AT },
      { userId: 'u3', sessionId: 's3', at: AT },
    ]);
    t.draw();
    expect(textOf(t.root, '.others')).toBe('Also here: u2u3');
    expect(textOf(t.row('b'), '.here')).toBe('Writing here: u2');
    expect(t.row('a').querySelector('.here')).toBeNull();
  });

  describe('by the keyboard', () => {
    it('Ctrl+Enter adds one after this, with the focus in it', () => {
      const t = setup();
      expect(t.key('a', { key: 'Enter', ctrlKey: true }).defaultPrevented).toBe(true);
      expect(t.api.last('addParagraph').args[1]).toMatchObject({ kind: 'read', afterId: 'a' });
      t.api.last('addParagraph').answer(paragraph('n', ''));
      t.draw();
      expect(focused()).toBe('n');
    });

    it('Alt and an arrow move it, say where it is now, and keep the focus in it', () => {
      const t = setup();
      t.key('a', { key: 'ArrowDown', altKey: true });
      expect(t.store.rows().map((r) => r.id)).toEqual(['b', 'a', 'c']);
      expect(t.say).toHaveBeenCalledWith('Paragraph 2 of 3');
      expect(focused()).toBe('a');
      t.key('b', { key: 'ArrowUp', altKey: true });
      expect(t.say, 'the first has nowhere to go').toHaveBeenCalledTimes(1);
    });

    it('any other key writes', () => {
      const t = setup();
      expect(t.key('a', { key: 'Enter' }).defaultPrevented).toBe(false);
      expect(t.key('a', { key: 'ArrowDown' }).defaultPrevented).toBe(false);
      expect(t.api.of('addParagraph')).toHaveLength(0);
      expect(t.api.of('updateParagraph')).toHaveLength(0);
    });

    it('a move by its button leaves the focus on the button, or on the one back at the end', () => {
      const t = setup();
      t.press(t.row('a'), 'button.down');
      expect(document.activeElement?.classList.contains('down')).toBe(true);
      t.api.last('updateParagraph').answer(A);
      t.press(t.row('a'), 'button.down');
      expect(focused()).toBe('a');
      expect(document.activeElement?.classList.contains('up')).toBe(true);
    });
  });

  it('removing asks first, unless there is nothing in it', () => {
    const t = setup({ paragraphs: [A, paragraph('e', '')] });
    const ask = vi.spyOn(window, 'confirm').mockReturnValue(false);
    t.press(t.row('a'), 'button.remove');
    expect(ask).toHaveBeenCalledWith('Remove this paragraph and what is written in it?');
    expect(t.api.of('removeParagraph')).toHaveLength(0);
    t.press(t.row('e'), 'button.remove');
    expect(ask).toHaveBeenCalledTimes(1);
    expect(t.api.last('removeParagraph').args).toEqual([SID, 'e', 1]);
    t.api.last('removeParagraph').answer(undefined);
    ask.mockReturnValue(true);
    t.press(t.row('a'), 'button.remove');
    expect(t.api.last('removeParagraph').args).toEqual([SID, 'a', 1]);
  });

  it('who reads it is chosen from the people register, without those who left it', () => {
    const t = setup();
    const select = t.row('a').querySelector<HTMLSelectElement>('[name=presenter]')!;
    expect([...select.options].map((o) => o.textContent!.trim())).toEqual([
      'Anyone',
      'Mina Kaveh',
      'Tom Hale',
    ]);
    expect(select.value).toBe('mina');
    expect(t.row('b').querySelector('[name=presenter]')).toBeNull();
    type(t.row('a'), '[name=presenter]', 'tom');
    t.store.save('a');
    expect(t.api.last('updateParagraph').args[2]).toEqual({ version: 1, presenterId: 'tom' });
  });

  it('one who left it is still shown on what they were to read', () => {
    const t = setup({ paragraphs: [{ ...A, presenterId: 'old' }] });
    expect(t.row('a').querySelector<HTMLSelectElement>('[name=presenter]')!.value).toBe('old');
  });

  it('without the register nobody is offered, and nothing is asked', () => {
    const t = setup({ permissions: ['news:write'] });
    expect(t.people).not.toHaveBeenCalled();
    expect(t.row('a').querySelector('[name=presenter]')).toBeNull();
  });

  describe('two people in one paragraph', () => {
    const conflicted = () => {
      const t = setup();
      t.write('a', 'Mine');
      t.store.save('a');
      const current = { ...A, text: 'Theirs', version: 2, updatedBy: 'u2' };
      t.api.last('updateParagraph').refuse(409, { details: { current } });
      t.draw();
      return t;
    };

    it('both texts are shown, with who wrote the other', async () => {
      const t = conflicted();
      expect(t.row('a').querySelector('textarea')!.value).toBe('Mine');
      expect(textOf(t.row('a'), '.conflict')).toContain('Someone else changed this paragraph too');
      expect(textOf(t.row('a'), '.conflict blockquote')).toBe('Theirs');
      expect(textOf(t.row('a'), '.conflict atlas-person')).toBe('u2');
      expect(t.row('a').querySelector('.conflict')!.getAttribute('role')).toBe('alert');
      await expectAccessible(t.root);
    });

    it('either is taken', () => {
      const mine = conflicted();
      mine.press(mine.row('a'), 'button.mine');
      expect(mine.api.last('updateParagraph').args[2]).toEqual({ version: 2, text: 'Mine' });
      TestBed.resetTestingModule();
      const theirs = conflicted();
      theirs.press(theirs.row('a'), 'button.theirs');
      expect(theirs.row('a').querySelector('textarea')!.value).toBe('Theirs');
      expect(theirs.row('a').querySelector('.conflict')).toBeNull();
    });

    it('a cut of theirs is shown as the media it plays and from where to where', () => {
      const t = setup();
      type(t.row('b'), '[name=out]', '0:10');
      t.store.save('b');
      const mediaRef = { assetId: 'm2', inSec: 5, outSec: 65 };
      t.api
        .last('updateParagraph')
        .refuse(409, { details: { current: { ...B, mediaRef, version: 2 } } });
      t.draw();
      expect(textOf(t.row('b'), '.conflict blockquote')).toContain('Harbour at dawn 0:05–1:05');
    });

    it('one that was removed is put back or let go', () => {
      const t = setup();
      t.write('a', 'Mine');
      t.store.save('a');
      t.api.last('updateParagraph').refuse(404);
      t.draw();
      expect(textOf(t.row('a'), '.removed')).toContain('Someone removed this paragraph');
      t.press(t.row('a'), 'button.put-back');
      expect(t.api.last('addParagraph').args[1]).toMatchObject({ text: 'Mine' });
      t.press(t.row('a'), 'button.let-go');
      expect(t.row('a')).toBeNull();
    });
  });

  it('one that was not saved says why, and is tried again or let go', () => {
    const t = setup();
    t.write('a', 'Mine');
    t.store.save('a');
    t.api.last('updateParagraph').refuse(422, { message: 'text is too long' });
    t.draw();
    expect(textOf(t.row('a'), '.failed p')).toBe('This paragraph is not saved. text is too long');
    t.press(t.row('a'), 'button.again');
    expect(t.api.of('updateParagraph')).toHaveLength(2);
    t.api.last('updateParagraph').refuse(503);
    t.draw();
    t.press(t.row('a'), 'button.let-go');
    expect(t.row('a').querySelector('textarea')!.value).toBe('one two three');
  });

  it('why a paragraph was not added, moved or removed is said above them', () => {
    const t = setup();
    vi.spyOn(window, 'confirm').mockReturnValue(true);
    const said = () => textOf(t.root, '.refused');
    t.press(t.root, '[data-add=clip]');
    expect(t.api.last('addParagraph').args[1]).toMatchObject({ kind: 'clip', afterId: 'c' });
    t.api.last('addParagraph').refuse(409, { message: 'the script is closed' });
    t.draw();
    expect(said()).toBe('the script is closed');
    t.press(t.root, '[data-add=read]');
    t.api.last('addParagraph').refuse(503);
    t.draw();
    expect(said()).toBe('Could not change the script.');
    t.press(t.row('a'), 'button.remove');
    t.api.last('removeParagraph').refuse(409, { details: { current: { ...A, version: 2 } } });
    t.draw();
    expect(said()).toContain('Someone changed that paragraph meanwhile');
  });

  describe('when it is not to be written', () => {
    it('a closed script says why, and is read as text', async () => {
      const t = setup({ script: { status: 'ready' } });
      expect(textOf(t.root, '.closed')).toContain('The script is closed');
      expect(t.root.querySelector('textarea, select, .actions, .add, .kept')).toBeNull();
      expect(textOf(t.row('a'), '.head')).toBe('1ReadMina Kaveh0:01');
      expect(textOf(t.row('a'), 'p.text')).toBe('one two three');
      t.store.hear([{ userId: 'u2', sessionId: 's1', paragraphId: 'a', at: AT }]);
      t.draw();
      expect(t.root.querySelector('.here'), 'nobody writes in it').toBeNull();
      await expectAccessible(t.root);
    });

    it('but what was typed before it closed is still there to be copied', () => {
      const t = setup();
      t.write('a', 'Mine');
      t.store.load();
      t.api.last('script').answer(scriptOf([A, B, C], { status: 'ready' }));
      t.draw();
      expect(t.row('a').querySelector('textarea')!.value).toBe('Mine');
      expect(t.row('b').querySelector('textarea')).toBeNull();
    });

    it('whoever may only read is offered nothing', () => {
      const t = setup({ mayWrite: false });
      expect(t.root.querySelector('textarea, select, .actions, .add, .kept')).toBeNull();
      expect(t.root.querySelector('.closed')).toBeNull();
    });
  });

  it('an empty one says so, and one that could not be read can be asked for again', () => {
    expect(textOf(setup({ paragraphs: [] }).root, '.empty')).toBe('Nothing is written yet.');
    TestBed.resetTestingModule();
    const t = setup({ paragraphs: null });
    t.api.last('script').refuse(503);
    t.draw();
    expect(textOf(t.root, '[role=alert]')).toContain('Could not load the script.');
    t.press(t.root, '[role=alert] button');
    expect(t.api.of('script')).toHaveLength(2);
  });

  it('closing the page while something is unsaved asks, and sends it', () => {
    const t = setup();
    const leave = () => {
      const event = new Event('beforeunload', { cancelable: true });
      window.dispatchEvent(event);
      return event.defaultPrevented;
    };
    expect(leave()).toBe(false);
    t.write('a', 'Mine');
    expect(leave()).toBe(true);
    expect(t.api.of('updateParagraph')).toHaveLength(1);
  });
});

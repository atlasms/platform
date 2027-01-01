// EP-38.9 — an open script: nothing typed is lost, and nothing is written over unseen.

import { EnvironmentInjector, createEnvironmentInjector } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Paragraph } from '../core/generated/newsroom.types.ts';
import { NewsroomService } from '../core/newsroom.service.ts';
import { LivePause } from '../core/live-pause.ts';
import { FakeNewsroom, paragraph, scriptOf } from '../testing/newsroom.ts';
import { PRESENT_EVERY_MS, SAVE_AFTER_MS, ScriptStore } from './script.store.ts';

const SID = '01MB-PORT';
const A = paragraph('a', 'First.');
const B = paragraph('b', 'Second.');
const C = paragraph('c', 'Third.');

function setup(paragraphs: Paragraph[] | null = [A, B, C]) {
  const api = new FakeNewsroom();
  TestBed.configureTestingModule({ providers: [{ provide: NewsroomService, useValue: api }] });
  const scope = createEnvironmentInjector([ScriptStore], TestBed.inject(EnvironmentInjector));
  const store = scope.get(ScriptStore);
  store.open(SID);
  if (paragraphs !== null) api.last('script').answer(scriptOf(paragraphs));
  const row = (id: string) => store.rows().find((r) => r.id === id)!;
  /** What is on screen: each paragraph's text, and where it stands when that is not "saved". */
  const shown = () =>
    store.rows().map((r) => r.draft.text + (r.state === 'saved' ? '' : ` [${r.state}]`));
  const settle = () => vi.advanceTimersByTime(SAVE_AFTER_MS);
  const changed = (current: Paragraph) =>
    api.last('updateParagraph').refuse(409, { details: { current } });
  /** Newsroom says the script moved, and answers the reading with this. */
  const reads = (now: Paragraph[], over = {}) => {
    store.load();
    api.last('script').answer(scriptOf(now, over));
  };
  return { api, store, row, shown, settle, changed, reads, close: () => scope.destroy() };
}

describe('an open script (EP-38.9)', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    sessionStorage.clear();
    TestBed.resetTestingModule();
  });
  afterEach(() => vi.useRealTimers());

  describe('writing', () => {
    it('saves a paragraph once its writer pauses, over the version it was read at', () => {
      const t = setup();
      t.store.type('a', { text: 'First, and' });
      vi.advanceTimersByTime(SAVE_AFTER_MS - 1);
      t.store.type('a', { text: 'First, and more.' });
      vi.advanceTimersByTime(SAVE_AFTER_MS - 1);
      expect(t.api.of('updateParagraph')).toHaveLength(0);
      expect(t.store.unsaved()).toBe(true);
      vi.advanceTimersByTime(1);
      expect(t.api.last('updateParagraph').args).toEqual([
        SID,
        'a',
        { version: 1, text: 'First, and more.' },
      ]);
      expect(t.row('a').state).toBe('saving');
      t.api.last('updateParagraph').answer({ ...A, text: 'First, and more.', version: 2 });
      expect(t.row('a').state).toBe('saved');
      expect(t.store.unsaved()).toBe(false);
    });

    it('is saved at once when it is left', () => {
      const t = setup();
      t.store.type('a', { text: 'Left' });
      t.store.save('a');
      expect(t.api.of('updateParagraph')).toHaveLength(1);
      t.settle();
      expect(t.api.of('updateParagraph')).toHaveLength(1);
    });

    it('typing back what was there is nothing to save', () => {
      const t = setup();
      t.store.type('a', { text: 'x' });
      t.store.type('a', { text: 'First.' });
      expect(t.store.unsaved()).toBe(false);
      t.settle();
      expect(t.api.of('updateParagraph')).toHaveLength(0);
    });

    it('what is typed while it is being saved is saved after it, over the new version', () => {
      const t = setup();
      t.store.type('a', { text: 'One' });
      t.settle();
      t.store.type('a', { text: 'One two' });
      t.settle();
      expect(t.api.of('updateParagraph')).toHaveLength(1);
      t.api.last('updateParagraph').answer({ ...A, text: 'One', version: 2 });
      expect(t.shown()[0]).toBe('One two [typed]');
      t.settle();
      expect(t.api.last('updateParagraph').args[2]).toEqual({ version: 2, text: 'One two' });
    });

    it('a clip that has no end yet stays on screen and says so, and is saved when it has', () => {
      const clip = paragraph('k', '', { kind: 'clip' });
      const t = setup([clip]);
      t.store.type('k', { assetId: 'm1', in: '0:00', out: '' });
      t.settle();
      expect(t.row('k')).toMatchObject({ state: 'unfinished', lacks: 'points' });
      expect(t.store.stuck()).toBe(true);
      t.store.type('k', { out: '0:10' });
      expect(t.store.stuck()).toBe(false);
      t.settle();
      expect(t.api.last('updateParagraph').args[2]).toEqual({
        version: 1,
        mediaRef: { assetId: 'm1', inSec: 0, outSec: 10 },
      });
    });

    it('one that was refused keeps what was typed, says why, and can be tried again', () => {
      const t = setup();
      t.store.type('a', { text: 'Too long' });
      t.settle();
      t.api.last('updateParagraph').refuse(422, { message: 'a script has at most 10 characters' });
      expect(t.row('a')).toMatchObject({
        state: 'failed',
        draft: { text: 'Too long' },
        message: 'a script has at most 10 characters',
      });
      expect(t.store.stuck()).toBe(true);
      t.store.save('a');
      // The script is read after a refusal: it may have passed review meanwhile.
      expect(t.api.of('script')).toHaveLength(2);
      expect(t.api.of('updateParagraph')).toHaveLength(2);
    });

    it('is as long as what is on screen', () => {
      const t = setup([paragraph('a', 'one two three')]);
      expect(t.store.lengthSec()).toBe(1);
      t.store.type('a', { text: 'one two three four five six' });
      expect(t.store.lengthSec()).toBe(2);
    });
  });

  describe('two people in one script', () => {
    it('what somebody else changed is taken in where nobody typed', () => {
      const t = setup();
      t.store.type('a', { text: 'Mine' });
      t.reads([A, { ...B, text: 'Theirs', version: 2 }, C]);
      expect(t.shown()).toEqual(['Mine [typed]', 'Theirs', 'Third.']);
    });

    it('two texts of one paragraph are both kept, and nothing is saved until one is chosen', () => {
      const t = setup();
      t.store.type('a', { text: 'Mine' });
      t.settle();
      t.changed({ ...A, text: 'Theirs', version: 2 });
      expect(t.row('a')).toMatchObject({
        state: 'conflict',
        draft: { text: 'Mine' },
        theirs: { text: 'Theirs' },
      });
      t.store.type('a', { text: 'Mine, longer' });
      t.settle();
      t.store.save('a');
      t.store.saveTyped();
      expect(t.api.of('updateParagraph')).toHaveLength(1);
      t.store.keepMine('a');
      expect(t.api.last('updateParagraph').args[2]).toEqual({ version: 2, text: 'Mine, longer' });
    });

    it('theirs can be taken instead', () => {
      const t = setup();
      t.store.type('a', { text: 'Mine' });
      t.settle();
      t.changed({ ...A, text: 'Theirs', version: 2 });
      t.store.takeTheirs('a');
      expect(t.shown()[0]).toBe('Theirs');
      t.store.type('a', { text: 'Theirs, and mine' });
      t.settle();
      expect(t.api.last('updateParagraph').args[2]).toMatchObject({ version: 2 });
    });

    it('a conflict is seen as soon as the change is heard of, before anything is sent', () => {
      const t = setup();
      t.store.type('a', { text: 'Mine' });
      t.reads([{ ...A, text: 'Theirs', version: 2 }, B, C]);
      expect(t.row('a')).toMatchObject({ state: 'conflict', theirs: { text: 'Theirs' } });
      t.settle();
      expect(t.api.of('updateParagraph')).toHaveLength(0);
    });

    it('a conflict that the other one takes back is over, and what was typed is saved', () => {
      const t = setup();
      t.store.type('a', { text: 'Mine' });
      t.reads([{ ...A, text: 'Theirs', version: 2 }, B, C]);
      t.settle();
      t.reads([{ ...A, version: 3 }, B, C]);
      expect(t.shown()[0]).toBe('Mine [typed]');
      t.settle();
      expect(t.api.last('updateParagraph').args[2]).toEqual({ version: 3, text: 'Mine' });
    });

    it('changes to different things both stand', () => {
      const t = setup();
      t.store.type('a', { text: 'Mine' });
      t.settle();
      t.changed({ ...A, presenterId: 'mina', version: 2 });
      expect(t.api.last('updateParagraph').args[2]).toEqual({ version: 2, text: 'Mine' });
      expect(t.row('a').draft.presenterId).toBe('mina');
    });

    it('and when the other change is heard of rather than run into', () => {
      const t = setup();
      t.store.type('a', { text: 'Mine' });
      t.reads([{ ...A, presenterId: 'mina', version: 2 }, B, C]);
      expect(t.row('a')).toMatchObject({
        state: 'typed',
        draft: { text: 'Mine', presenterId: 'mina' },
      });
      t.settle();
      expect(t.api.last('updateParagraph').args[2]).toEqual({ version: 2, text: 'Mine' });
    });

    it('one that somebody removed goes, unless something unsaved is in it', () => {
      const t = setup();
      t.store.type('b', { text: 'Mine' });
      t.reads([C]);
      expect(t.shown()).toEqual(['Mine [removed]', 'Third.']);
      expect(t.store.stuck()).toBe(true);
    });

    it('it stays where it was, and is put back there', () => {
      const t = setup();
      t.store.type('b', { text: 'Mine' });
      t.reads([A, C]);
      expect(t.shown()).toEqual(['First.', 'Mine [removed]', 'Third.']);
      t.store.putBack('b');
      expect(t.api.last('addParagraph').args).toEqual([
        SID,
        { kind: 'read', text: 'Mine', afterId: 'a' },
      ]);
      t.api.last('addParagraph').answer(paragraph('n', 'Mine'));
      expect(t.store.rows().map((r) => r.id)).toEqual(['a', 'n', 'c']);
      expect(t.store.unsaved()).toBe(false);
    });

    it('a save of a paragraph that is gone finds out, and can be let go', () => {
      const t = setup();
      t.store.type('a', { text: 'Mine' });
      t.settle();
      t.api.last('updateParagraph').refuse(404);
      expect(t.row('a').state).toBe('removed');
      expect(t.api.of('script')).toHaveLength(2);
      t.store.drop('a');
      expect(t.shown()).toEqual(['Second.', 'Third.']);
    });

    it('a reading that overlapped a write is not believed', () => {
      const t = setup();
      t.store.load();
      t.store.type('a', { text: 'Mine' });
      t.settle(); // leaves while the script is being read
      t.api.last('updateParagraph').answer({ ...A, text: 'Mine', version: 2 });
      t.api.of('script')[1]!.answer(scriptOf([A, B, C])); // as it was before the write
      expect(t.shown()[0]).toBe('Mine');
      expect(t.api.of('script')).toHaveLength(3);
      t.api.last('script').answer(scriptOf([{ ...A, text: 'Mine', version: 2 }, B, C]));
      expect(t.api.of('script')).toHaveLength(3);
    });

    it('a burst of news while it is being read is one more reading', () => {
      const t = setup();
      for (let i = 0; i < 5; i++) t.store.load();
      expect(t.api.of('script')).toHaveLength(2);
      t.api.last('script').answer(scriptOf([A, B, C]));
      expect(t.api.of('script')).toHaveLength(3);
      t.api.last('script').answer(scriptOf([A, B, C]));
      expect(t.api.of('script')).toHaveLength(3);
    });
  });

  describe('its paragraphs', () => {
    const ids = (t: ReturnType<typeof setup>) => t.store.rows().map((r) => r.id);

    it('a new one goes after the one it was asked for at, and is there to be written in', () => {
      const t = setup();
      t.store.add('note', 'a');
      expect(t.api.last('addParagraph').args).toEqual([
        SID,
        { kind: 'note', text: '', afterId: 'a' },
      ]);
      t.api.last('addParagraph').answer(paragraph('n', '', { kind: 'note' }));
      expect(ids(t)).toEqual(['a', 'n', 'b', 'c']);
      expect(t.store.added()).toBe('n');
    });

    it('the first of an empty script', () => {
      const t = setup([]);
      t.store.add('read', null);
      expect(t.api.last('addParagraph').args[1]).toMatchObject({ afterId: null });
      t.api.last('addParagraph').answer(paragraph('n', ''));
      expect(ids(t)).toEqual(['n']);
    });

    it('moves at once, and says after which one', () => {
      const t = setup();
      t.store.move('c', -1);
      expect(ids(t)).toEqual(['a', 'c', 'b']);
      expect(t.api.last('updateParagraph').args).toEqual([SID, 'c', { version: 1, afterId: 'a' }]);
      t.api.last('updateParagraph').answer(C);
      t.store.move('c', -1);
      expect(t.api.last('updateParagraph').args[2]).toEqual({ version: 1, afterId: null });
      t.store.move('c', -1);
      expect(t.api.of('updateParagraph')).toHaveLength(2);
    });

    it('a move waits for the save before it, and goes over the version that made', () => {
      const t = setup();
      t.store.type('a', { text: 'Mine' });
      t.store.save('a');
      t.store.move('a', 1);
      expect(t.api.of('updateParagraph')).toHaveLength(1);
      t.api.last('updateParagraph').answer({ ...A, text: 'Mine', version: 2 });
      expect(t.api.last('updateParagraph').args[2]).toEqual({ version: 2, afterId: 'b' });
    });

    it('what is being typed survives its own move', () => {
      const t = setup();
      t.store.type('a', { text: 'Mine' });
      t.store.move('a', 1);
      t.api.last('updateParagraph').answer(A);
      expect(t.shown()).toEqual(['Second.', 'Mine [typed]', 'Third.']);
    });

    it('a move that was refused is put right by the next reading', () => {
      const t = setup();
      t.store.move('c', -1);
      t.api.last('updateParagraph').refuse(409, { message: 'the script is closed' });
      expect(t.store.error()).toEqual({ kind: 'message', message: 'the script is closed' });
      t.api.last('script').answer(scriptOf([A, B, C]));
      expect(ids(t)).toEqual(['a', 'b', 'c']);
    });

    it('over one that somebody changed, it is read again and nobody is troubled', () => {
      const t = setup();
      t.store.move('c', -1);
      t.changed({ ...C, text: 'Theirs', version: 2 });
      expect(t.store.error()).toBeNull();
      t.api.last('script').answer(scriptOf([A, B, { ...C, text: 'Theirs', version: 2 }]));
      expect(t.shown()).toEqual(['First.', 'Second.', 'Theirs']);
    });

    it('is removed over the version that was seen, and not when somebody changed it', () => {
      const t = setup();
      t.store.remove('b');
      expect(t.api.last('removeParagraph').args).toEqual([SID, 'b', 1]);
      expect(ids(t)).toEqual(['a', 'b', 'c']);
      const current = { ...B, text: 'Theirs', version: 2 };
      t.api.last('removeParagraph').refuse(409, { details: { current } });
      expect(t.store.error()).toMatchObject({ kind: 'changed' });
      t.api.last('script').answer(scriptOf([A, current, C]));
      expect(t.shown()).toEqual(['First.', 'Theirs', 'Third.']);
      t.store.remove('b');
      expect(t.store.error()).toBeNull();
      t.api.last('removeParagraph').answer(undefined);
      expect(ids(t)).toEqual(['a', 'c']);
    });

    it('one that somebody removed first is gone all the same', () => {
      const t = setup();
      t.store.remove('b');
      t.api.last('removeParagraph').refuse(404);
      expect(ids(t)).toEqual(['a', 'c']);
      expect(t.store.error()).toBeNull();
    });

    it('nothing typed in one that is being removed is sent after it', () => {
      const t = setup();
      t.store.type('b', { text: 'Never mind' });
      t.store.remove('b');
      t.api.last('removeParagraph').answer(undefined);
      t.settle();
      expect(t.api.of('updateParagraph')).toHaveLength(0);
    });

    it('a removal that was refused leaves what was typed to be saved', () => {
      const t = setup();
      t.store.type('b', { text: 'Second, still' });
      t.store.remove('b');
      t.api.last('removeParagraph').refuse(503);
      t.api.last('script').answer(scriptOf([A, B, C]));
      t.settle();
      expect(t.api.last('updateParagraph').args[2]).toEqual({ version: 1, text: 'Second, still' });
    });
  });

  describe('who is here', () => {
    const at = '2027-01-01T12:00:00.000Z';

    it('says so on opening, every quarter of a minute, and where it moves to', () => {
      const t = setup();
      const me = { sessionId: t.store.sessionId };
      expect(t.api.last('present').args).toEqual([SID, me]);
      t.store.enter('b');
      expect(t.api.last('present').args).toEqual([SID, { ...me, paragraphId: 'b' }]);
      t.store.enter('b');
      expect(t.api.of('present')).toHaveLength(2);
      vi.advanceTimersByTime(PRESENT_EVERY_MS);
      expect(t.api.of('present')).toHaveLength(3);
    });

    it('shows everybody else, and not this window', () => {
      const t = setup();
      const other = { userId: 'u2', sessionId: 's2', at };
      const mine = { userId: 'u1', sessionId: 's3', at };
      t.store.hear([{ userId: 'u1', sessionId: t.store.sessionId, at }, mine, other]);
      expect(t.store.others()).toEqual([mine, other]);
    });

    it('paused, it still says who is here, and leaves the others as they were shown (EP-45.10)', () => {
      const t = setup();
      const ben = { userId: 'u2', sessionId: 's2', at };
      t.api.last('present').answer([ben]);
      expect(t.store.others()).toEqual([ben]);
      const pause = TestBed.inject(LivePause);
      pause.pause();
      vi.advanceTimersByTime(PRESENT_EVERY_MS);
      expect(t.api.of('present')).toHaveLength(2);
      t.api.last('present').answer([]);
      expect(t.store.others()).toEqual([ben]);
      pause.resume();
      vi.advanceTimersByTime(PRESENT_EVERY_MS);
      t.api.last('present').answer([]);
      expect(t.store.others()).toEqual([]);
    });

    it('is the same window after a reload', () => {
      const first = setup().store.sessionId;
      TestBed.resetTestingModule();
      expect(setup().store.sessionId).toBe(first);
    });

    it('closing saves what was typed, and says it has left', () => {
      const t = setup();
      t.store.type('a', { text: 'Last words' });
      t.close();
      expect(t.api.last('updateParagraph').args[2]).toEqual({ version: 1, text: 'Last words' });
      expect(t.api.last('present').args[1]).toMatchObject({ leaving: true });
      const said = t.api.of('present').length;
      vi.advanceTimersByTime(PRESENT_EVERY_MS * 3);
      expect(t.api.of('present')).toHaveLength(said);
    });
  });

  it('a script that cannot be read says so, and one on screen stays there', () => {
    const t = setup(null);
    t.api.last('script').refuse(503);
    expect(t.store.loadError()).toBe(true);
    t.reads([A]);
    expect(t.store.loadError()).toBe(false);
    t.store.load();
    t.api.last('script').refuse(503);
    expect(t.store.loadError()).toBe(false);
    expect(t.shown()).toEqual(['First.']);
  });

  it('a deleted story is over: nothing more is asked', () => {
    const t = setup();
    t.store.load();
    t.api.last('script').refuse(404);
    expect(t.store.gone()).toBe(true);
    const asked = t.api.calls.length;
    t.store.load();
    vi.advanceTimersByTime(PRESENT_EVERY_MS);
    expect(t.api.calls).toHaveLength(asked);
  });
});

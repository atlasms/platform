import { TestBed } from '@angular/core/testing';
import { describe, expect, it } from 'vitest';
import { paragraph, story } from '../testing/newsroom.ts';
import { EditorStore } from '../workbench/editor.store.ts';
import {
  mediaRefOf,
  movesOf,
  openStory,
  overTheirs,
  paragraphChanges,
  paragraphDraftOf,
  sameStoryDetails,
  scriptClosed,
  secondsOf,
  storyChanges,
  storyDraftOf,
  wholeOf,
  wordsIn,
  type ParagraphDraft,
  type StoryDraft,
} from './story.model.ts';

const ZONE = 'Asia/Tehran';

describe('where a story stands (EP-38.9)', () => {
  const both = { write: true, approve: true };
  const offered = (status: Parameters<typeof movesOf>[0], may = both) =>
    movesOf(status, may).map((m) => (m.back ? '<' : '>') + m.to);

  it('goes forward one step at a time, and back to writing from review and ready', () => {
    expect(offered('assigned')).toEqual(['>writing']);
    expect(offered('writing')).toEqual(['>review']);
    expect(offered('review')).toEqual(['>ready', '<writing']);
    expect(offered('ready')).toEqual(['<writing']);
    expect(offered('onair')).toEqual([]);
  });

  it('a writer does not pass their own story, and who only approves does nothing else', () => {
    expect(offered('review', { write: true, approve: false })).toEqual(['<writing']);
    expect(offered('review', { write: false, approve: true })).toEqual(['>ready']);
    expect(offered('assigned', { write: false, approve: true })).toEqual([]);
  });

  it('a script is closed once it has passed', () => {
    expect((['assigned', 'writing', 'review'] as const).map(scriptClosed)).toEqual([
      false,
      false,
      false,
    ]);
    expect((['ready', 'onair'] as const).map(scriptClosed)).toEqual([true, true]);
  });

  it('opens as a tab named by its slug', () => {
    const editors = TestBed.inject(EditorStore);
    openStory(editors, story('PORT'));
    expect(editors.activeTab()).toMatchObject({
      type: 'story',
      resourceId: '01MB-PORT',
      title: 'PORT',
    });
  });
});

describe('a story’s details as a form (EP-38.9)', () => {
  const full = story('PORT', {
    title: 'Port strike',
    estDurationSec: 95,
    assignee: 'u1',
    assignedRole: 'reporter',
    dueAt: '2027-01-01T14:30:00.000Z',
    embargoUntil: '2027-01-02T20:30:00.000Z',
  });
  const changed = (over: Partial<StoryDraft>, base = full) =>
    storyChanges(base, { ...storyDraftOf(base, ZONE), ...over }, ZONE);

  it('shows moments on this browser’s clock, and nothing where there is nothing', () => {
    expect(storyDraftOf(full, ZONE)).toEqual({
      slug: 'PORT',
      title: 'Port strike',
      estimate: '1:35',
      assignee: 'u1',
      role: 'reporter',
      dueAt: '2027-01-01T18:00',
      embargoUntil: '2027-01-03T00:00',
    });
    expect(storyDraftOf(story('BARE'), ZONE)).toEqual({
      slug: 'BARE',
      title: '',
      estimate: '',
      assignee: '',
      role: '',
      dueAt: '',
      embargoUntil: '',
    });
  });

  it('sends only what was changed, and an emptied field as null', () => {
    expect(changed({})).toEqual({ changes: {} });
    expect(changed({ title: ' Port shut ' })).toEqual({ changes: { title: 'Port shut' } });
    expect(
      changed({ title: '', estimate: '', role: '', dueAt: '', embargoUntil: ' '.trim() }),
    ).toEqual({
      changes: {
        title: null,
        estDurationSec: null,
        assignedRole: null,
        dueAt: null,
        embargoUntil: null,
      },
    });
    expect(changed({ dueAt: '2027-01-01T19:15', estimate: '2' })).toEqual({
      changes: { dueAt: '2027-01-01T15:45:00.000Z', estDurationSec: 120 },
    });
  });

  it('a length typed another way is no change', () => {
    expect(changed({ estimate: '01:35' })).toEqual({ changes: {} });
  });

  it('taking somebody off a story says nothing of their role, which goes with them', () => {
    expect(changed({ assignee: '' })).toEqual({ changes: { assignee: null } });
    expect(changed({ assignee: 'u2', role: 'editor' })).toEqual({
      changes: { assignee: 'u2', assignedRole: 'editor' },
    });
  });

  it('names every field that cannot be read', () => {
    expect(changed({ slug: '  ', estimate: 'soon', dueAt: '2027-13-01T10:00' })).toEqual({
      invalid: ['slug', 'estimate', 'dueAt'],
    });
    expect(changed({ embargoUntil: '2027-01-01T' })).toEqual({ invalid: ['embargoUntil'] });
  });

  it('only the details are compared: a status that moved on is not a change of them', () => {
    expect(sameStoryDetails(full, { ...full, status: 'review', version: 9 })).toBe(true);
    for (const over of [
      { slug: 'X' },
      { title: 'X' },
      { estDurationSec: 1 },
      { assignee: 'X' },
      { assignedRole: 'X' },
      { dueAt: 'X' },
      { embargoUntil: 'X' },
    ]) {
      expect(sameStoryDetails(full, { ...full, ...over }), JSON.stringify(over)).toBe(false);
    }
  });
});

describe('a paragraph as it is typed (EP-38.9)', () => {
  const read = paragraph('p1', 'The port is shut.', { presenterId: 'mina' });
  const clip = paragraph('p2', 'Aerials', {
    kind: 'clip',
    mediaRef: { assetId: 'a1', inSec: 5, outSec: 20.5 },
  });
  const typed = (base: typeof read, over: Partial<ParagraphDraft>) => ({
    ...paragraphDraftOf(base),
    ...over,
  });

  it('a clip’s points are timecodes', () => {
    expect(paragraphDraftOf(clip)).toMatchObject({
      assetId: 'a1',
      in: '00:00:05.000',
      out: '00:00:20.500',
    });
  });

  it('chosen media plays whole, and has no end to offer while its length is not known', () => {
    expect(wholeOf({ id: 'a2', durationSec: 48 })).toEqual({
      assetId: 'a2',
      in: '00:00:00.000',
      out: '00:00:48.000',
    });
    expect(wholeOf({ id: 'a2' }).out).toBe('');
  });

  it('sends only what was changed', () => {
    expect(paragraphChanges(read, typed(read, {}))).toEqual({ changes: {} });
    expect(paragraphChanges(read, typed(read, { text: 'It is open.' }))).toEqual({
      changes: { text: 'It is open.' },
    });
    expect(paragraphChanges(read, typed(read, { presenterId: '' }))).toEqual({
      changes: { presenterId: null },
    });
    expect(paragraphChanges(clip, typed(clip, { out: '0:30' }))).toEqual({
      changes: { mediaRef: { assetId: 'a1', inSec: 5, outSec: 30 } },
    });
    expect(paragraphChanges(clip, typed(clip, { assetId: '', in: '', out: '' }))).toEqual({
      changes: { mediaRef: null },
    });
  });

  it('the same moments typed another way are no change, in any digits', () => {
    expect(paragraphChanges(clip, typed(clip, { in: '0:05' }))).toEqual({ changes: {} });
    expect(paragraphChanges(clip, typed(clip, { in: '۰:۰۵' }))).toEqual({ changes: {} });
  });

  it('of another kind, it takes nothing of the old kind with it', () => {
    expect(paragraphChanges(read, typed(read, { kind: 'note', presenterId: '' }))).toEqual({
      changes: { kind: 'note' },
    });
    expect(paragraphChanges(clip, typed(clip, { kind: 'read', out: 'x' }))).toEqual({
      changes: { kind: 'read' },
    });
  });

  it('a clip is not saved without two moments, the second after the first', () => {
    expect(paragraphChanges(clip, typed(clip, { out: '' }))).toEqual({ invalid: 'points' });
    expect(paragraphChanges(clip, typed(clip, { in: 'start' }))).toEqual({ invalid: 'points' });
    expect(paragraphChanges(clip, typed(clip, { out: '0:05' }))).toEqual({ invalid: 'order' });
    expect(mediaRefOf(typed(clip, { out: '0:04' }))).toBeUndefined();
  });

  describe('over what somebody else left meanwhile', () => {
    const now = (over: object) => ({ ...read, version: 2, ...over });

    it('joins changes to different things', () => {
      expect(
        overTheirs(read, now({ presenterId: 'tom' }), typed(read, { text: 'It is open.' })),
      ).toMatchObject({ text: 'It is open.', presenterId: 'tom' });
      expect(
        overTheirs(
          clip,
          { ...clip, text: 'From the air' },
          typed(clip, { in: '0:06', out: '0:30' }),
        ),
      ).toMatchObject({ text: 'From the air', in: '0:06', out: '0:30' });
    });

    it('two texts are for a person to decide, and so are two cuts of one clip', () => {
      expect(overTheirs(read, now({ text: 'Theirs' }), typed(read, { text: 'Mine' }))).toBeNull();
      expect(
        overTheirs(
          clip,
          { ...clip, mediaRef: { assetId: 'a1', inSec: 5, outSec: 12 } },
          typed(clip, { in: '0:06' }),
        ),
      ).toBeNull();
    });

    it('the same change twice is one', () => {
      expect(overTheirs(read, now({ text: 'Same' }), typed(read, { text: 'Same' }))).toMatchObject({
        text: 'Same',
      });
    });

    it('a paragraph of another kind is another paragraph', () => {
      expect(overTheirs(read, now({ kind: 'note' }), typed(read, { text: 'Mine' }))).toBeNull();
      expect(
        overTheirs(read, now({ presenterId: 'tom' }), typed(read, { kind: 'note' })),
      ).toBeNull();
    });
  });

  it('is timed as Newsroom times it: by its words, or its clip, and a note not at all', () => {
    expect(wordsIn('It’s 3.5 km — no more.')).toBe(5);
    expect(wordsIn('وزیر دارایی بودجه را برد')).toBe(5);
    expect(secondsOf(typed(read, { text: 'one two three' }), 180)).toBe(1);
    expect(secondsOf(typed(clip, {}), 180)).toBe(15.5);
    expect(secondsOf(typed(clip, { out: '' }), 180)).toBe(0);
    expect(secondsOf(typed(read, { kind: 'note' }), 180)).toBe(0);
  });
});

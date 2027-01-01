import { describe, expect, it } from 'vitest';
import type { HandoffProblem } from '../core/generated/newsroom.types.ts';
import { rundownOf, story } from '../testing/newsroom.ts';
import {
  changedDetails,
  detailsOf,
  draftOf,
  inOrder,
  issueKinds,
  lengthText,
  moveWithin,
  parseLength,
  putLast,
  rundownTitle,
  sameDetails,
  slotOf,
  startsOf,
  stillStands,
  takeOut,
} from './rundown.model.ts';

describe('lengths (EP-38.8)', () => {
  it('are written as a timecode, with hours only when there are any', () => {
    expect(lengthText(0)).toBe('0:00');
    expect(lengthText(65)).toBe('1:05');
    expect(lengthText(1695.4)).toBe('28:15');
    expect(lengthText(3750)).toBe('1:02:30');
  });

  it('are read as a person types them: m:ss, h:mm:ss, or a bare number of minutes', () => {
    expect(parseLength(' 1:30 ')).toBe(90);
    expect(parseLength('1:02:30')).toBe(3750);
    expect(parseLength('30')).toBe(1800);
    expect(parseLength('90:00')).toBe(5400);
  });

  it('are read in Persian and Arabic digits too', () => {
    expect(parseLength('۲۸:۳۰')).toBe(1710);
    expect(parseLength('١:٣٠')).toBe(90);
  });

  it('anything else is none, never a guess', () => {
    for (const text of ['', '1:5', '1:75', '1:60:00', 'x', '-3', '1.5']) {
      expect(parseLength(text), text).toBeNull();
    }
  });
});

describe('a change of the running order', () => {
  const ids = ['a', 'b', 'c', 'd'];

  it('moves a story to a place, up and down', () => {
    expect(moveWithin(ids, 'd', 0)?.(ids)).toEqual(['d', 'a', 'b', 'c']);
    expect(moveWithin(ids, 'a', 2)?.(ids)).toEqual(['b', 'c', 'a', 'd']);
    expect(moveWithin(ids, 'b', 99)?.(ids)).toEqual(['a', 'c', 'd', 'b']);
  });

  it('is none where the story is there already, or is not in the order', () => {
    expect(moveWithin(ids, 'b', 1)).toBeNull();
    expect(moveWithin(ids, 'x', 1)).toBeNull();
  });

  it('put to an order that somebody else changed, it keeps both changes', () => {
    const afterB = moveWithin(ids, 'd', 2)!; // d goes after b
    expect(afterB(['b', 'a', 'c', 'd'])).toEqual(['b', 'd', 'a', 'c']);
    expect(afterB(['a', 'b', 'x', 'c', 'd'])).toEqual(['a', 'b', 'd', 'x', 'c']);
  });

  it('where the story it went after was taken out meanwhile, it goes to the place by number', () => {
    expect(moveWithin(ids, 'd', 2)!(['a', 'c', 'd'])).toEqual(['a', 'c', 'd']);
    expect(moveWithin(ids, 'd', 1)!(['b', 'c', 'd'])).toEqual(['b', 'd', 'c']);
  });

  it('brings a story in once, and takes one out', () => {
    expect(putLast('x')(ids)).toEqual(['a', 'b', 'c', 'd', 'x']);
    expect(putLast('b')(ids)).toEqual(ids);
    expect(takeOut('b')(ids)).toEqual(['a', 'c', 'd']);
  });
});

describe('the stories of a rundown', () => {
  it('are shown in its order; one that is not known yet is left out', () => {
    const [a, b] = [story('A'), story('B')];
    expect(inOrder([a, b], [b.id, '01MB-NEW', a.id]).map((s) => s.slug)).toEqual(['B', 'A']);
  });

  it('start one after another; after one with no length, a start is a guess', () => {
    const untimed = story('B');
    delete untimed.durationSec;
    const starts = startsOf(
      [story('A', { durationSec: 90 }), untimed, story('C')],
      '2027-01-01T18:00:00.000Z',
    );
    expect(starts).toEqual([
      { at: '2027-01-01T18:00:00.000Z', sure: true },
      { at: '2027-01-01T18:01:30.000Z', sure: true },
      { at: '2027-01-01T18:01:30.000Z', sure: false },
    ]);
  });

  it('name each kind of trouble once', () => {
    const s = story('A', {
      issues: [
        { paragraphId: 'p1', kind: 'not-approved' },
        { paragraphId: 'p2', kind: 'not-approved' },
        { paragraphId: 'p3', kind: 'deleted' },
      ],
    });
    expect(issueKinds(s)).toEqual(['not-approved', 'deleted']);
    expect(issueKinds(story('B'))).toEqual([]);
  });
});

describe('what kept a bulletin out of the schedule', () => {
  const clip = (paragraphId: string): HandoffProblem => ({
    kind: 'clip',
    storyId: '01MB-A',
    issue: { paragraphId, kind: 'not-approved' },
  });

  it('a story is no longer in the way once it is ready, or out of the rundown', () => {
    const p: HandoffProblem = { kind: 'not-ready', storyId: '01MB-A', status: 'writing' };
    expect(stillStands(p, [story('A', { status: 'review' })])).toBe(true);
    expect(stillStands(p, [story('A', { status: 'ready' })])).toBe(false);
    expect(stillStands(p, [story('B')])).toBe(false);
  });

  it('a clip is, until that clip’s trouble is gone', () => {
    const s = story('A', { issues: [{ paragraphId: 'p1', kind: 'not-approved' }] });
    expect(stillStands(clip('p1'), [s])).toBe(true);
    expect(stillStands(clip('p2'), [s])).toBe(false);
    expect(stillStands(clip('p1'), [story('A')])).toBe(false);
  });

  it('an embargo is, until it is moved or lifted', () => {
    const until = '2027-01-01T20:00:00.000Z';
    const p: HandoffProblem = { kind: 'embargoed', storyId: '01MB-A', embargoUntil: until };
    expect(stillStands(p, [story('A', { embargoUntil: until })])).toBe(true);
    expect(stillStands(p, [story('A')])).toBe(false);
  });

  it('what is not about one story stands until the rundown changes', () => {
    expect(stillStands({ kind: 'too-many-clips', most: 200 }, [])).toBe(true);
  });
});

describe('the details as a form', () => {
  const r = rundownOf([]);

  it('show the slot on the clock of the zone, and come back as the same slot', () => {
    const draft = draftOf(r, 'Asia/Tehran');
    expect(draft).toEqual({
      title: 'News at six',
      date: '2027-01-01',
      time: '21:30',
      days: 0,
      length: '30:00',
    });
    expect(slotOf(draft, 'Asia/Tehran')).toBe('2027-01-01T18:00:00.000Z');
  });

  it('a slot after midnight is on the next day and belongs to the day before', () => {
    const late = rundownOf([], { slotStart: '2027-01-02T00:30:00.000Z' });
    const draft = draftOf(late, 'UTC');
    expect([draft.date, draft.time, draft.days]).toEqual(['2027-01-01', '00:30', 1]);
    expect(slotOf(draft, 'UTC')).toBe('2027-01-02T00:30:00.000Z');
  });

  it('a slot nobody touched is kept to the second, whatever the form could show of it', () => {
    const odd = rundownOf([], { slotStart: '2027-01-01T18:00:42.000Z' });
    const read = detailsOf({ ...draftOf(odd, 'UTC'), title: 'Six' }, 'UTC', odd);
    expect(read).toMatchObject({ details: { slotStart: '2027-01-01T18:00:42.000Z' } });
  });

  it('what cannot be read is named, all of it at once', () => {
    const empty = { title: ' ', date: '2027-01-01', time: '', days: 0, length: 'x' };
    expect(detailsOf(empty, 'UTC')).toEqual({ missing: ['title', 'time', 'length'] });
    expect(detailsOf({ ...empty, date: '', length: '0' }, 'UTC')).toEqual({
      missing: ['title', 'date', 'length'],
    });
  });

  it('only what was changed is sent', () => {
    const after = { ...r, title: 'Six', plannedSec: 1710 };
    expect(changedDetails(r, after)).toEqual({ title: 'Six', plannedSec: 1710 });
    // The same moment written another way is no change.
    expect(sameDetails(r, { ...r, slotStart: '2027-01-01T19:00:00+01:00' })).toBe(true);
    expect(sameDetails(r, after)).toBe(false);
  });

  it('its tab says the day, since a bulletin has the same name every day', () => {
    expect(rundownTitle(r, 'en-US')).toBe('\u2068News at six\u2069 · Jan 1');
  });
});

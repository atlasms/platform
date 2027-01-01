import { HttpErrorResponse } from '@angular/common/http';
import { describe, expect, it } from 'vitest';
import { newsroomRefusal } from './newsroom-refusal.ts';

const refused = (status: number, error?: unknown) =>
  newsroomRefusal(new HttpErrorResponse({ status, error }));

describe('why Newsroom refused a write (EP-38.8)', () => {
  it('a version that moved on is stale', () => {
    expect(refused(409, { message: 'changed', details: { version: 7 } })).toEqual({
      kind: 'stale',
    });
  });

  it('a bulletin that cannot be handed over lists everything in its way', () => {
    const problems = [{ kind: 'not-ready', storyId: 's1', status: 'writing' }];
    expect(refused(409, { details: { problems } })).toEqual({ kind: 'problems', problems });
  });

  it('a story in another rundown says which', () => {
    expect(refused(409, { details: { storyId: 's1', rundownId: 'r2' } })).toEqual({
      kind: 'elsewhere',
      storyId: 's1',
      rundownId: 'r2',
    });
  });

  it('a wire that was used says by which story', () => {
    expect(refused(409, { message: 'already', details: { storyId: 's1' } })).toEqual({
      kind: 'used',
      storyId: 's1',
    });
  });

  it('a paragraph somebody changed comes with what it is now', () => {
    const current = { id: 'p1', text: 'theirs', version: 3 };
    expect(refused(409, { message: 'changed', details: { current } })).toEqual({
      kind: 'changed',
      current,
    });
  });

  it('a script changed since it was read is no stale story', () => {
    expect(refused(409, { details: { scriptVersion: 4 } })).toEqual({ kind: 'script' });
  });

  it('a deleted one is gone', () => {
    expect(refused(404, { message: 'rundown r1' })).toEqual({ kind: 'gone' });
  });

  it('anything else is the service’s own words, or none', () => {
    expect(refused(409, { message: 'the rundown is on air' })).toEqual({
      kind: 'message',
      message: 'the rundown is on air',
    });
    expect(refused(422, { message: 'title must not be empty' })).toEqual({
      kind: 'message',
      message: 'title must not be empty',
    });
    expect(refused(0, new ProgressEvent('error'))).toEqual({ kind: 'message', message: null });
    expect(newsroomRefusal(new Error('boom'))).toEqual({ kind: 'message', message: null });
  });
});

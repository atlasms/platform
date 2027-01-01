// A refusal placed on a form in a language the service does not speak (EP-45.12): by the service's
// own words, which start with the field, and shown in the reader's, which need not.

import { describe, expect, it } from 'vitest';
import { placeFeedProblems } from '../editors/feed.model.ts';
import { splitProblems } from '../editors/profile.model.ts';
import { placeRuleSetProblems } from '../editors/rule-set.model.ts';
import { placeProblems } from './problems.ts';

describe('a translated refusal', () => {
  const isField = (path: string) => path === 'name';

  it('goes under the field the service named, and above the form when it named none', () => {
    expect(
      placeProblems(
        [
          { words: 'name is required', text: 'نام: لازم است' },
          { words: 'mp4 carries h264 video', text: 'name ندارد' },
        ],
        isField,
      ),
    ).toEqual({ fields: { name: ['نام: لازم است'] }, general: ['name ندارد'] });
  });

  it('a reason given twice is said once', () => {
    const twice = { words: 'name names no term', text: 'name names no term' };
    const both = { words: 'no such thing', text: 'no such thing' };
    expect(placeProblems([twice, both, twice, both], isField)).toEqual({
      fields: { name: ['name names no term'] },
      general: ['no such thing'],
    });
  });

  it('as a profile’s, a feed’s and a rule set’s own forms place it', () => {
    expect(
      splitProblems([{ words: 'video.width must be even', text: 'عرض: زوج باشد' }]).fields,
    ).toEqual({ 'video.width': ['عرض: زوج باشد'] });

    const feed = placeFeedProblems([
      { words: 'mapping.fields[2].source: is not a path', text: 'مسیر نیست' },
      { words: 'name: must not be blank', text: 'خالی نباشد' },
      { words: 'mapping.fields: title must be mapped', text: 'عنوان لازم است' },
    ]);
    expect(feed.rows[2]).toEqual(['مسیر نیست']);
    expect(feed.fields['name']).toEqual(['خالی نباشد']);
    expect(feed.general).toEqual(['عنوان لازم است']);

    const rules = placeRuleSetProblems([
      { words: 'rules[1].bytes must be a non-negative integer', text: 'عدد باشد' },
      { words: 'name must be 1..200 characters', text: 'نام' },
      { words: 'rules: ids must be distinct', text: 'تکراری' },
    ]);
    expect(rules).toEqual({
      fields: { 'rules.1': ['عدد باشد'], name: ['نام'] },
      general: ['تکراری'],
    });
  });
});

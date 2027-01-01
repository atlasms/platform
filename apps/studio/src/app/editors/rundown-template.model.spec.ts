// EP-38.10 — what a template's form holds, and what it stands for.

import { describe, expect, it } from 'vitest';
import type { RundownTemplateInput } from '../core/generated/newsroom.types.ts';
import {
  emptyTemplate,
  newStanding,
  templateDraftOf,
  templateOf,
  type TemplateDraft,
} from './rundown-template.model.ts';

const SIX: RundownTemplateInput = {
  name: 'News at six',
  slotTime: '18:00',
  nextDay: false,
  timezone: 'Europe/London',
  plannedSec: 1800,
  stories: [
    { slug: 'HEADLINES', title: 'The headlines', estDurationSec: 60 },
    { slug: 'WEATHER', estDurationSec: 0 },
    { slug: 'CLOSE' },
  ],
};
const six = (over: Partial<TemplateDraft> = {}): TemplateDraft => ({
  ...templateDraftOf(SIX),
  ...over,
});
const problems = (over: Partial<TemplateDraft>) => {
  const read = templateOf(six(over));
  return 'problems' in read ? read.problems : [];
};

describe('a rundown template as its form holds it (EP-38.10)', () => {
  it('a template that nobody touched is itself', () => {
    expect(templateOf(templateDraftOf(SIX))).toEqual({ template: SIX });
  });

  it('is read as a person types it', () => {
    const typed = six({ name: ' Late ', time: '۰۰:۳۰', nextDay: true, length: '45', stories: [] });
    expect(templateOf(typed)).toEqual({
      template: {
        ...SIX,
        name: 'Late',
        slotTime: '00:30',
        nextDay: true,
        plannedSec: 2700,
        stories: [],
      },
    });
  });

  it('says everything that is wrong at once', () => {
    const [a, b] = [newStanding(), { ...newStanding(), slug: 'B', estimate: 'soon' }];
    const empty = { ...emptyTemplate(''), length: '0', stories: [a, b] };
    expect(templateOf(empty)).toEqual({
      problems: ['name', 'time', 'timezone', 'length', `slug:${a.key}`, `estimate:${b.key}`],
    });
  });

  it('the next day is for the small hours', () => {
    expect(problems({ nextDay: true })).toEqual(['nextDay']);
    expect(problems({ nextDay: true, time: '11:59' })).toEqual([]);
  });

  it('a zone is one the browser knows', () => {
    expect(problems({ timezone: 'Mars/Olympus' })).toEqual(['timezone']);
    expect(problems({ timezone: ' Asia/Tehran ' })).toEqual([]);
  });

  it('nothing is longer than a day', () => {
    expect(problems({ length: '24:00:00' })).toEqual([]);
    expect(problems({ length: '24:00:01' })).toEqual(['length']);
    const long = { ...newStanding(), slug: 'X', estimate: '24:00:01' };
    expect(problems({ stories: [long] })).toEqual([`estimate:${long.key}`]);
  });
});

import type { RundownTemplateInput } from '../core/generated/newsroom.types.ts';
import { latinDigits, lengthText, parseLength } from './rundown.model.ts';

// A rundown template as its form holds it (EP-38.10; newsroom.md §13g): plain data and pure
// functions, so every rule here is tested without rendering anything.

/** The most standing stories Newsroom takes. */
export const MAX_STANDING = 50;
const DAY_SEC = 86_400;

/** A story every rundown of the template begins with, as it is typed. */
export interface StandingDraft {
  /** Its own in this form: a row keeps it as it moves. */
  readonly key: number;
  readonly slug: string;
  readonly title: string;
  readonly estimate: string;
}

export interface TemplateDraft {
  readonly name: string;
  /** `HH:MM`, on the clock of `timezone`. */
  readonly time: string;
  readonly nextDay: boolean;
  readonly timezone: string;
  readonly length: string;
  readonly stories: readonly StandingDraft[];
}

/** What keeps a draft from being a template: a field, or one of a standing story's two. */
export type TemplateProblem =
  'name' | 'time' | 'nextDay' | 'timezone' | 'length' | `slug:${number}` | `estimate:${number}`;

let keys = 0;
export const newStanding = (): StandingDraft => ({
  key: ++keys,
  slug: '',
  title: '',
  estimate: '',
});

export const emptyTemplate = (timezone: string): TemplateDraft => ({
  name: '',
  time: '',
  nextDay: false,
  timezone,
  length: '30:00',
  stories: [],
});

export const templateDraftOf = (t: RundownTemplateInput): TemplateDraft => ({
  name: t.name,
  time: t.slotTime,
  nextDay: t.nextDay === true,
  timezone: t.timezone,
  length: lengthText(t.plannedSec),
  stories: t.stories.map((s) => ({
    ...newStanding(),
    slug: s.slug,
    title: s.title ?? '',
    estimate: s.estDurationSec === undefined ? '' : lengthText(s.estDurationSec),
  })),
});

/** What the draft stands for, or everything that is wrong with it. */
export function templateOf(
  draft: TemplateDraft,
): { readonly template: RundownTemplateInput } | { readonly problems: readonly TemplateProblem[] } {
  const problems: TemplateProblem[] = [];
  const name = draft.name.trim();
  const slotTime = latinDigits(draft.time.trim());
  const plannedSec = parseLength(draft.length);
  if (name === '') problems.push('name');
  if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(slotTime)) problems.push('time');
  // A slot that belongs to the day before is one in the small hours.
  else if (draft.nextDay && slotTime >= '12:00') problems.push('nextDay');
  const timezone = zoneOf(draft.timezone);
  if (timezone === null) problems.push('timezone');
  if (plannedSec === null || plannedSec === 0 || plannedSec > DAY_SEC) problems.push('length');
  const stories = draft.stories.map((s) => {
    const typed = s.estimate.trim();
    const estDurationSec = typed === '' ? undefined : parseLength(typed);
    if (s.slug.trim() === '') problems.push(`slug:${s.key}`);
    if (estDurationSec === null || (estDurationSec ?? 0) > DAY_SEC) {
      problems.push(`estimate:${s.key}`);
    }
    return {
      slug: s.slug.trim(),
      ...(s.title.trim() ? { title: s.title.trim() } : {}),
      ...(typeof estDurationSec === 'number' ? { estDurationSec } : {}),
    };
  });
  if (problems.length > 0 || timezone === null || plannedSec === null) return { problems };
  return {
    template: { name, slotTime, nextDay: draft.nextDay, timezone, plannedSec, stories },
  };
}

/** The zone that was typed, or null when there is no such zone: the rule Newsroom has. */
function zoneOf(text: string): string | null {
  const typed = text.trim();
  if (typed === '') return null;
  try {
    new Intl.DateTimeFormat('en', { timeZone: typed });
    return typed;
  } catch {
    return null;
  }
}

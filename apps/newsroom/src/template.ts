// A rundown template: a bulletin that the channel makes again and again (newsroom.md §3). Its slot is
// told on a clock, since a bulletin at six is at six in summer and in winter.

import { addDays, isTimeZone, localToUtc, ValidationError } from '@atlas/service-kit';
import { bodyOf, bool, required, text, versionOf } from './fields.ts';
import { plannedSec } from './rundown.ts';
import { estDurationSec, slug, title } from './story.ts';

/** More than any channel has bulletins: a bound on a list that comes whole. */
export const MAX_TEMPLATES = 200;
/** A rundown holds more (`MAX_STORIES`), and these are only what it begins with. */
const MAX_STANDING = 50;

/** A story that every rundown of the template begins with. */
export interface StandingStory {
  slug: string;
  title?: string;
  estDurationSec?: number;
}

export interface TemplateInput {
  /** The channel's own, and what a rundown made from it is called. */
  name: string;
  /** `HH:MM` in `timezone`. */
  slotTime: string;
  /** After midnight, and still of the broadcast day before. */
  nextDay: boolean;
  timezone: string;
  plannedSec: number;
  stories: StandingStory[];
}

export interface RundownTemplate extends TemplateInput {
  id: string;
  channelId: string;
  version: number;
  createdBy: string;
  createdAt: string;
  updatedAt: string;
}

/** Two names that differ by a capital letter are one name. */
export const nameKey = (name: string): string => name.toLowerCase();

/** When the slot of this broadcast day starts. */
export function slotOf({ slotTime, nextDay, timezone }: TemplateInput, date: string): string {
  const [y = 0, m = 0, d = 0] = date.split('-').map(Number);
  const [hour = 0, minute = 0] = slotTime.split(':').map(Number);
  const day = addDays({ y, m, d }, nextDay ? 1 : 0);
  return new Date(localToUtc(timezone, day, hour * 60 + minute)).toISOString();
}

function slotTime(value: unknown): string {
  if (typeof value !== 'string' || !/^([01]\d|2[0-3]):[0-5]\d$/.test(value)) {
    throw new ValidationError('slotTime must be a time, HH:MM');
  }
  return value;
}

function standing(value: unknown): StandingStory[] {
  if (!Array.isArray(value)) throw new ValidationError('stories must be a list');
  if (value.length > MAX_STANDING) {
    throw new ValidationError(`a template has at most ${MAX_STANDING} stories`);
  }
  return value.map((v, i) => {
    const b = bodyOf(v, ['slug', 'title', 'estDurationSec'], `stories[${i}]`);
    try {
      const fields = {
        title: title(b['title']),
        estDurationSec: estDurationSec(b['estDurationSec']),
      };
      return {
        slug: required(slug(b['slug']), 'slug'),
        ...(fields.title !== undefined ? { title: fields.title } : {}),
        ...(fields.estDurationSec !== undefined ? { estDurationSec: fields.estDurationSec } : {}),
      };
    } catch (err) {
      throw new ValidationError(`stories[${i}]: ${(err as Error).message}`);
    }
  });
}

const FIELDS = ['name', 'slotTime', 'nextDay', 'timezone', 'plannedSec', 'stories'] as const;

function fieldsIn(b: Record<string, unknown>): TemplateInput {
  const { timezone } = b;
  const input = {
    name: required(text(b['name'], 'name', 120), 'name'),
    slotTime: slotTime(b['slotTime']),
    nextDay: bool(b['nextDay'], 'nextDay') ?? false,
    timezone: isTimeZone(timezone) ? timezone : undefined,
    plannedSec: required(plannedSec(b['plannedSec']), 'plannedSec'),
    stories: standing(b['stories']),
  };
  if (input.timezone === undefined) {
    throw new ValidationError('timezone must be an IANA zone, such as Europe/London');
  }
  if (input.nextDay && input.slotTime >= '12:00') {
    throw new ValidationError('nextDay is for a slot after midnight, before noon');
  }
  return { ...input, timezone: input.timezone };
}

export const parseTemplate = (value: unknown): TemplateInput => fieldsIn(bodyOf(value, FIELDS));

export function parseReplaceTemplate(value: unknown): { version: number; input: TemplateInput } {
  const b = bodyOf(value, [...FIELDS, 'version']);
  return { version: versionOf(b['version']), input: fieldsIn(b) };
}

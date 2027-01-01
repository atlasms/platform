// How a service's refusal becomes the reader's language (EP-45.12; studio-frontend.md §5.5).
//
// The services refuse in English sentences, and the codes they send (`VALIDATION`, `CONFLICT`, …)
// are nine kinds of problem, not reasons. So Studio reads the SENTENCE: a catalogue holds each one
// as its English pattern — `this channel already has an export profile named {name}` — with its
// translation. Matching by wording is only safe because something notices a reworded sentence:
// `npm run refusals:check` holds the catalogues to the services' source, with this same code.
//
// Pure, and importable by plain Node: the check runs it outside Angular.

import { fill, formatNumber, formatWhen, joinReasons } from './format.ts';

/** One language's catalogue: `locales/refusals/<locale>.json`. */
export interface Catalogue {
  /**
   * What kind of problem it is, for a refusal the catalogue does not know: one per problem code,
   * `OTHER`, and `WORDS`, which says where the service's own words are.
   */
  readonly codes: Readonly<Record<string, string>>;
  /** The platform's own words: a field's name, a state. Never a person's. */
  readonly words: Readonly<Record<string, string>>;
  /** What can be said of a field, without the field: `must be true or false`. */
  readonly rules: Readonly<Record<string, string>>;
  /** Whole sentences. */
  readonly sentences: Readonly<Record<string, string>>;
}

/**
 * What a placeholder stands for, by its name with any digits at the end taken off (`{id2}` is an
 * `{id}`). A name that is not here is somebody's own text: a title, a file, a list of values.
 *
 * An id holds no space. That is what keeps `schedule {id}`, which says a schedule was not found,
 * from claiming a longer sentence that starts the same way.
 */
const SHAPES: Readonly<Record<string, string>> = {
  /** A ULID, a slug, a user name, an event type, a setting's key. */
  id: '[^\\s";,]*[^\\s";,:.]',
  /** `asset:read`. Its own shape, so that `{permission} required` does not claim `is required`. */
  permission: '[a-z][\\w.-]*:[\\w.-]+',
  /** A number, said in the reader's digits. */
  n: '-?\\d+(?:\\.\\d+)?',
  /** The name of a field, looked up in `words`, else shown as the code it is. */
  field: '[A-Za-z_][\\w.\\-<>]*(?:\\[\\w+\\][\\w.]*)*',
  /** A state or a kind, looked up in `words`. */
  state: '[\\w-]+',
  /** A moment, written as the locale writes one. */
  when: '\\d{4}-\\d{2}-\\d{2}(?:T[\\d:.]+(?:Z|[+-]\\d{2}:\\d{2}))?',
  /** A time of day or a timecode, said as the code it is. */
  time: '\\d{2}(?::\\d{2}){1,3}(?: UTC)?',
  /** Another sentence, translated in its turn. */
  reason: '.+',
  /**
   * What a tool or another system said: ffmpeg, a web server, DNS. Translated where it is one of
   * the platform's own sentences after all, else quoted as it came.
   */
  cause: '.+',
};
const ANYTHING = '[^;]+';

/** Left-to-right, and whatever direction it turns out to have: kept apart from the sentence's. */
const LRI = '\u2066';
const FSI = '\u2068';
const PDI = '\u2069';
const isolate = (mark: string, text: string): string => `${mark}${text}${PDI}`;

interface Pattern {
  readonly test: RegExp;
  readonly names: readonly string[];
  readonly to: string;
  /** How much of it is fixed words: the more, the more surely it is this sentence. */
  readonly weight: number;
}

const kindOf = (name: string): string => name.replace(/\d+$/, '');
const literal = (text: string): string => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

function patternOf(from: string, to: string): Pattern {
  const names: string[] = [];
  let weight = 0;
  const source = from
    .split(/(\{\w+\})/)
    .map((part) => {
      const name = /^\{(\w+)\}$/.exec(part)?.[1];
      if (name === undefined) {
        weight += part.length;
        return literal(part);
      }
      names.push(name);
      return `(${SHAPES[kindOf(name)] ?? ANYTHING})`;
    })
    .join('');
  return { test: new RegExp(`^${source}$`, 's'), names, to, weight };
}

const patternsOf = (entries: Readonly<Record<string, string>>): Pattern[] =>
  Object.entries(entries)
    .map(([from, to]) => patternOf(from, to))
    .sort((a, b) => b.weight - a.weight);

/** One reason of a refusal: the service's words, and what Studio shows for them. */
export interface Rule {
  readonly words: string;
  readonly text: string;
}

/** The reasons a refusal joins. */
export const reasonsIn = (message: string): string[] =>
  message
    .split('; ')
    .map((r) => r.trim())
    .filter(Boolean);

/** A message as it is, in reasons: what an English reader is shown. */
export const rulesIn = (message: string): Rule[] =>
  reasonsIn(message).map((words) => ({ words, text: words }));

/** `name is required`, `video.width: must be …`: the field a reason starts with, and the rest. */
const SUBJECT = new RegExp(`^(${SHAPES['field']})(:)? (.+)$`, 's');
/** How many fields deep a reason goes: `stories[2]: title is longer than 200 characters`. */
const DEPTH = 3;

export class Translator {
  private readonly rules: readonly Pattern[];
  /** Everything it knows, the surest first. */
  private readonly all: readonly Pattern[];

  private readonly catalogue: Catalogue;
  private readonly locale: string;

  constructor(catalogue: Catalogue, locale: string) {
    this.catalogue = catalogue;
    this.locale = locale;
    this.rules = patternsOf(catalogue.rules);
    this.all = patternsOf({ ...catalogue.sentences, ...catalogue.rules });
  }

  /** The whole message in the reader's language, or null if any part of it is not known. */
  say(message: string): string | null {
    const whole = this.reason(message.trim());
    if (whole !== null) return whole;
    const said = reasonsIn(message).map((r) => this.reason(r));
    return said.length > 1 && said.every((s) => s !== null) ? joinReasons(this.locale, said) : null;
  }

  /** What to show for `message`, whose problem code is `code`, and whether any of it is missing. */
  explain(message: string, code: string | undefined): { text: string; complete: boolean } {
    const all = this.say(message);
    if (all !== null) return { text: all, complete: true };
    const known = reasonsIn(message)
      .map((r) => this.reason(r))
      .filter((s) => s !== null);
    const { codes } = this.catalogue;
    return {
      text: joinReasons(this.locale, [...known, codes[code ?? ''] ?? codes['OTHER'] ?? '']),
      complete: false,
    };
  }

  /** The reasons of `message`: its parts, unless only the whole of it is a sentence. */
  reasons(message: string): string[] {
    const parts = reasonsIn(message);
    const whole = parts.some((p) => this.reason(p) === null) && this.reason(message) !== null;
    return whole ? [message] : parts;
  }

  /** Where the words are that could not be translated. */
  get pointer(): string {
    return this.catalogue.codes['WORDS'] ?? '';
  }

  /** One reason: a sentence, or a rule said of a field, or of the field this is shown under. */
  private reason(text: string, depth = DEPTH): string | null {
    const whole = this.match(this.all, text);
    if (whole !== null) return whole;
    const [, field, colon, rest] = SUBJECT.exec(text) ?? [];
    if (field === undefined || rest === undefined || depth === 0) return null;
    // Without a colon the rest is only ever a rule: `asset is …` is not a field called `asset`.
    const said = colon ? this.reason(rest, depth - 1) : this.match(this.rules, rest);
    return said === null ? null : `${this.word(field)}: ${said}`;
  }

  private match(patterns: readonly Pattern[], text: string): string | null {
    for (const p of patterns) {
      const found = p.test.exec(text);
      if (!found) continue;
      const values: Record<string, string> = {};
      const complete = p.names.every((name, i) => {
        const value = this.value(kindOf(name), found[i + 1]!);
        if (value !== null) values[name] = value;
        return value !== null;
      });
      if (complete) return fill(p.to, values, this.locale);
    }
    return null;
  }

  private value(kind: string, raw: string): string | null {
    switch (kind) {
      case 'id':
      case 'permission':
      case 'time':
        return isolate(LRI, raw);
      case 'n':
        return formatNumber(this.locale, Number(raw));
      case 'field':
      case 'state':
        return this.word(raw);
      case 'when':
        return isolate(FSI, formatWhen(this.locale, raw, raw.includes('T') ? 'dateTime' : 'date'));
      case 'reason':
        return this.say(raw);
      case 'cause':
        return this.say(raw) ?? isolate(FSI, raw);
      default:
        return isolate(FSI, raw);
    }
  }

  private word(raw: string): string {
    const { words } = this.catalogue;
    return Object.hasOwn(words, raw) ? words[raw]! : isolate(LRI, raw);
  }
}

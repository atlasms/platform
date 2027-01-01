import { HttpErrorResponse } from '@angular/common/http';
import { Subject } from 'rxjs';
import type {
  Paragraph,
  RundownDetail,
  Script,
  Story,
  WireItem,
} from '../core/generated/newsroom.types.ts';
import english from '../../locales/en-US.json';

// What the newsroom screens' specs stand on (EP-38.8): a rundown and its stories, a Newsroom that
// answers when the spec says so, a socket that says what the spec makes it say, and the real
// English texts, so an assertion reads as the screen does and a key that does not exist shows.

const T0 = '2027-01-01T12:00:00.000Z';
export const RID = '01MB0000000000000000000R1D';

export const story = (slug: string, over: Partial<Story> = {}): Story => ({
  id: `01MB-${slug}`,
  channelId: 'ch12',
  rundownId: RID,
  slug,
  status: 'writing',
  durationSec: 60,
  version: 1,
  createdBy: 'u9',
  createdAt: T0,
  updatedAt: T0,
  ...over,
});

/** A rundown of these stories, its timing worked out as Newsroom does. */
export function rundownOf(
  stories: readonly Story[],
  over: Partial<RundownDetail> = {},
): RundownDetail {
  const plannedSec = over.plannedSec ?? 1800;
  const totalSec = stories.reduce((sum, s) => sum + (s.durationSec ?? 0), 0);
  return {
    id: RID,
    channelId: 'ch12',
    title: 'News at six',
    date: '2027-01-01',
    slotStart: '2027-01-01T18:00:00.000Z',
    plannedSec,
    state: 'draft',
    orderedStoryIds: stories.map((s) => s.id),
    version: 5,
    createdBy: 'u9',
    createdAt: T0,
    updatedAt: T0,
    stories: [...stories],
    timing: {
      plannedSec,
      totalSec,
      differenceSec: totalSec - plannedSec,
      untimedStories: stories.filter((s) => s.durationSec === undefined).length,
    },
    ...over,
  };
}

export const paragraph = (id: string, text: string, over: Partial<Paragraph> = {}): Paragraph => ({
  id,
  storyId: '01MB-PORT',
  channelId: 'ch12',
  kind: 'read',
  text,
  version: 1,
  updatedBy: 'u9',
  updatedAt: T0,
  ...over,
});

/** A script of these paragraphs, read at 180 words a minute. */
export const scriptOf = (paragraphs: readonly Paragraph[], over: Partial<Script> = {}): Script => ({
  storyId: '01MB-PORT',
  status: 'writing',
  version: paragraphs.length,
  paragraphs: [...paragraphs],
  readingSpeed: 180,
  issues: [],
  present: [],
  ...over,
});

/** A wire as an agency's feed brought it. */
export const wire = (id: string, over: Partial<WireItem> = {}): WireItem => ({
  id: `01MW-${id}`,
  channelId: 'ch12',
  source: 'f1',
  sourceName: 'Agency',
  receivedAt: T0,
  headline: id,
  version: 1,
  ...over,
});

/** One question a screen asked, and the answer the spec gives it. */
export interface Call {
  readonly name: string;
  readonly args: readonly unknown[];
  readonly result: Subject<unknown>;
  /** Answer it, once, as HTTP does. */
  answer(value: unknown): void;
  refuse(status: number, body?: unknown): void;
}

/** Every method of Newsroom's client: each call is kept, and waits for the spec to answer it. */
export class FakeNewsroom {
  readonly calls: Call[] = [];

  constructor() {
    return new Proxy(this, {
      get: (target, name: string | symbol) => {
        if (typeof name === 'symbol' || name in target) return Reflect.get(target, name) as unknown;
        // Angular's injector asks every value whether it has one.
        if (name === 'ngOnDestroy') return undefined;
        return (...args: unknown[]) => target.ask(name, args);
      },
    });
  }

  private ask(name: string, args: readonly unknown[]): Subject<unknown> {
    const result = new Subject<unknown>();
    this.calls.push({
      name,
      args,
      result,
      answer: (value) => {
        result.next(value);
        result.complete();
      },
      refuse: (status, body) => result.error(new HttpErrorResponse({ status, error: body })),
    });
    return result;
  }

  /** The calls of one kind, oldest first. */
  of(name: string): Call[] {
    return this.calls.filter((c) => c.name === name);
  }

  last(name: string): Call {
    const call = this.of(name).at(-1);
    if (!call) throw new Error(`nothing asked for ${name}`);
    return call;
  }
}

export class FakeSocket {
  readonly events$ = new Subject<{ subject: string; payload: unknown }>();
  readonly resync$ = new Subject<string>();
  readonly patterns: string[] = [];
  subscribe(pattern: string): Promise<{ ok: boolean }> {
    this.patterns.push(pattern);
    return Promise.resolve({ ok: true });
  }
  unsubscribe(): void {
    // Nothing to stop: a spec says what is heard.
  }

  /** An event as the bridge delivers it: the envelope, under its subject. */
  hear(type: string, payload: Record<string, unknown>, channelId = 'ch12'): void {
    this.events$.next({ subject: `atlas.${channelId}.${type}`, payload: { channelId, payload } });
  }
}

/** The English texts as they are. A key that is in no file shows as itself. */
export class EnglishLocale {
  locale = (): string => 'en-US';
  t(key: string): string {
    const found = key
      .split('.')
      .reduce<unknown>((o, k) => (o as Record<string, unknown> | undefined)?.[k], english);
    return typeof found === 'string' ? found : key;
  }
}

/** What a person sees: the text of the first match, its runs of space as one. */
export const textOf = (root: Element, selector: string): string =>
  (root.querySelector(selector)?.textContent ?? '').replace(/\s+/g, ' ').trim();

export const type = (root: Element, selector: string, value: string): void => {
  const input = root.querySelector<HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement>(
    selector,
  );
  if (!input) throw new Error(`no ${selector}`);
  input.value = value;
  input.dispatchEvent(new Event(input.tagName === 'SELECT' ? 'change' : 'input'));
};

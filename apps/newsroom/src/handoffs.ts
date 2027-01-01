// A bulletin on its way to air (newsroom.md §6.1): handing it over, hearing what became of it, and
// putting it on air by the clock.

import type { EventPayloads } from '@atlas/contracts';
import type { Message } from '@atlas/messaging';
import { Conflict } from '@atlas/service-kit';
import { authorize, rundownToChange, type Author, type Caller } from './caller.ts';
import type { Clips } from './clips.ts';
import { eventIn } from './events.ts';
import {
  afterPlaced,
  afterRefused,
  afterSchedule,
  clipsIn,
  digestOf,
  dueAt,
  handedOver,
  inWords,
  problemsOf,
  type Lined,
} from './handoff.ts';
import { slotEnd, type Rundown } from './rundown.ts';
import type { NewsroomSettings } from './settings.ts';
import type { NewsroomStore } from './store.ts';
import { inRundown, type Story } from './story.ts';
import type { Change, Writer } from './writer.ts';

export type AnswerOutcome = 'applied' | 'unchanged' | 'duplicate' | 'ignored';

/** Scheduling's answers, in a cursor each: which hand-off one is to, it says itself. */
export const ANSWER_PATTERNS = ['atlas.*.rundown.placed', 'atlas.*.rundown.refused'] as const;
/** Every change of a schedule: what is done to a bulletin there is done to it here. */
export const SCHEDULES_PATTERN = 'atlas.*.schedule.updated';

/** Named in the message; the rest are counted, and all of them are in `details`. */
const IN_WORDS = 20;
/** Rundowns moved in one pass of the clock. */
const A_PASS = 50;

export class Handoffs {
  private readonly store: NewsroomStore;
  private readonly writer: Writer;
  private readonly settings: NewsroomSettings;
  private readonly clips: Clips;
  private readonly now: () => Date;

  constructor(options: {
    store: NewsroomStore;
    writer: Writer;
    settings: NewsroomSettings;
    clips: Clips;
    now: () => Date;
  }) {
    this.store = options.store;
    this.writer = options.writer;
    this.settings = options.settings;
    this.clips = options.clips;
    this.now = options.now;
  }

  /**
   * To Scheduling, as it is at the version that was read, or a refusal that names everything in the
   * way. Every story is held while it goes: one that is reopened at that moment is not in it.
   */
  async send(caller: Caller, id: string, version: number): Promise<Rundown> {
    authorize(caller, 'news:send');
    return await this.writer.retrying(async () => {
      const before = await rundownToChange(this.store, caller, id, version);
      const at = this.now();
      if (slotEnd(before) <= at) {
        throw new Conflict(`the slot of ${before.title} is over: it ended at ${slotEnd(before).toISOString()}`); // prettier-ignore
      }
      const stories = await this.storiesOf(before);
      const [scripts, issues, readingSpeed] = await Promise.all([
        Promise.all(stories.map((s) => this.store.script(s.id))),
        this.clips.issuesIn(stories),
        this.settings.readingSpeed(caller.channelId),
      ]);
      const lineup = stories.map((story, i): Lined => ({
        story,
        script: scripts[i],
        issues: issues.get(story.id) ?? [],
      }));
      const clips = clipsIn(lineup, readingSpeed);
      const problems = problemsOf(before, lineup, clips);
      if (problems.length > 0) {
        const slugs = new Map(stories.map((s) => [s.id, s.slug]));
        const words = problems.map((p) => inWords(p, (storyId) => slugs.get(storyId) ?? storyId));
        const more = words.length - IN_WORDS;
        throw new Conflict(
          `${before.title} cannot be handed over: ${words.slice(0, IN_WORDS).join('; ')}${more > 0 ? `; and ${more} more` : ''}`,
          { problems },
        );
      }

      const versions = new Map(stories.map((s, i) => [s.id, scripts[i]?.version ?? 0]));
      const sent = {
        by: caller.userId,
        at: at.toISOString(),
        digest: digestOf(before, stories, versions),
      };
      const after = this.writer.next(before, handedOver(before, sent));
      const event = {
        rundownId: id,
        rundownVersion: after.version,
        title: after.title,
        date: after.date,
        start: after.slotStart,
        durationSec: after.plannedSec,
        clips,
        by: caller.userId,
        readyAt: sent.at,
      } satisfies EventPayloads['rundown.ready'];
      await this.writer.commit(
        caller,
        [
          { kind: 'rundown', before, after },
          ...stories.map((story): Change => ({ kind: 'held-story', story })),
        ],
        { saying: [this.writer.record(caller, 'rundown.ready', event)] },
      );
      return after;
    });
  }

  /** Whether a rundown that Scheduling has, or is about to, is still what was handed over. */
  async changed(rundown: Rundown, stories: readonly Story[]): Promise<boolean | undefined> {
    const { handoff } = rundown;
    if (handoff === undefined || rundown.state !== 'ready') return undefined;
    const scripts = await this.store.scriptVersions(stories.map((s) => s.id));
    return digestOf(rundown, stories, scripts) !== handoff.digest;
  }

  /** `rundown.placed` and `rundown.refused`. */
  async answered(msg: Message): Promise<AnswerOutcome> {
    const event = eventIn<EventPayloads['rundown.placed'] | EventPayloads['rundown.refused']>(msg, [
      'rundown.placed',
      'rundown.refused',
    ]);
    if (event === undefined) return 'ignored';
    const { payload } = event;
    return await this.writer.retrying(async () => {
      const before = await this.store.rundown(payload.rundownId);
      if (before?.channelId !== event.channelId) return 'ignored';
      const fields =
        'scheduleId' in payload ? afterPlaced(before, payload) : afterRefused(before, payload);
      if (fields === undefined) return 'unchanged';
      const after = this.writer.next(before, fields);
      return await this.apply(msg, event, [{ kind: 'rundown', before, after }]);
    });
  }

  /** `schedule.updated`: someone may have moved a bulletin in it, or taken it out. */
  async scheduleChanged(msg: Message): Promise<AnswerOutcome> {
    const event = eventIn<EventPayloads['schedule.updated']>(msg, ['schedule.updated']);
    const { scheduleId, version, liveItems } = event?.payload ?? {};
    if (event === undefined || scheduleId === undefined) return 'ignored';
    // From before schedules said what is live in them, and so from before any bulletin was.
    if (version === undefined || liveItems === undefined) return 'ignored';
    return await this.writer.retrying(async () => {
      const changes = (await this.store.rundownsPlacedIn(scheduleId)).flatMap(
        (before): Change[] => {
          if (before.channelId !== event.channelId) return [];
          const fields = afterSchedule(before, { scheduleId, version, liveItems });
          if (fields === undefined) return [];
          return [{ kind: 'rundown', before, after: this.writer.next(before, fields) }];
        },
      );
      return changes.length === 0 ? 'unchanged' : await this.apply(msg, event, changes);
    });
  }

  /**
   * The clock: every rundown whose bulletin has begun goes on air, and every one whose bulletin has
   * ended is done. A pass, safe on every replica at once. One that fails does not hold up the others.
   */
  async advance(): Promise<{ onair: number; done: number }> {
    const moved = { onair: 0, done: 0 };
    const failures: unknown[] = [];
    for (const { id } of await this.store.rundownsDue(this.now().toISOString(), A_PASS)) {
      try {
        const state = await this.move(id);
        if (state !== undefined) moved[state]++;
      } catch (err) {
        failures.push(err);
      }
    }
    if (failures.length > 0) throw failures[0];
    return moved;
  }

  // --- -------------------------------------------------------------------------------------------

  /**
   * Its Ready stories go on air with it. One that nobody approved does not: it can be finished while
   * the bulletin runs, and if it is not by the end it did not air, and is in no rundown again.
   */
  private async move(id: string): Promise<'onair' | 'done' | undefined> {
    return await this.writer.retrying(async () => {
      const before = await this.store.rundown(id);
      const due = before === undefined ? undefined : dueAt(before);
      // Another replica was here first, or the bulletin was moved.
      if (before === undefined || due === undefined || Date.parse(due) > this.now().getTime()) {
        return undefined;
      }
      const stories = await this.storiesOf(before);
      const airs = stories.filter((s) => s.status === 'ready');
      const state = before.state === 'ready' ? 'onair' : 'done';
      const left =
        state === 'done' ? stories.filter((s) => s.status !== 'ready' && s.status !== 'onair') : [];
      const gone = new Set(left.map((s) => s.id));
      const orderedStoryIds = before.orderedStoryIds.filter((s) => !gone.has(s));
      await this.writer.commit({ channelId: before.channelId }, [
        { kind: 'rundown', before, after: this.writer.next(before, { state, orderedStoryIds }) },
        ...airs.map((s): Change => ({
          kind: 'story',
          before: s,
          after: this.writer.next(s, { status: 'onair' }),
        })),
        ...left.map((s): Change => ({
          kind: 'story',
          before: s,
          after: this.writer.next(inRundown(s, undefined), {}),
        })),
      ]);
      return state;
    });
  }

  private async apply(
    msg: Message,
    event: { channelId: string; correlationId?: string; messageId: string },
    changes: readonly Change[],
  ): Promise<AnswerOutcome> {
    const author: Author = {
      channelId: event.channelId,
      correlationId: event.correlationId ?? event.messageId,
      causationId: event.messageId,
    };
    return (await this.writer.commit(author, changes, { seen: msg.id })) ? 'applied' : 'duplicate';
  }

  /** In running order. */
  private async storiesOf(rundown: Rundown): Promise<Story[]> {
    const rows = await this.store.storiesById(rundown.orderedStoryIds);
    const byId = new Map(rows.map((s) => [s.id, s]));
    return rundown.orderedStoryIds.flatMap((id) => byId.get(id) ?? []);
  }
}

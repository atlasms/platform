// What the Newsroom does with rundowns and stories (newsroom.md), apart from HTTP and from where it is
// kept. Scripts are scripts.ts, the wires wires.ts, and what every change commits is writer.ts.

import { ulid } from '@atlas/contracts';
import type { Message } from '@atlas/messaging';
import { canEnforce, type EffectivePolicy } from '@atlas/policy';
import { Conflict, ValidationError } from '@atlas/service-kit';
import { authorize, mustBeAt, rundownOf, rundownToChange, storyOf, type Caller } from './caller.ts';
import {
  checkSlot,
  MAX_STORIES,
  mustBeOpen,
  timingOf,
  type Rundown,
  type FromTemplate,
  type RundownInput,
  type RundownOrder,
  type RundownPatch,
  type RundownState,
  type Timing,
} from './rundown.ts';
import { Clips } from './clips.ts';
import { handoffView, type HandoffView } from './handoff.ts';
import { Handoffs } from './handoffs.ts';
import { cursorOf, pageSize, parseCursor, type Page } from './page.ts';
import type { Paragraph, Script } from './script.ts';
import { Scripts } from './scripts.ts';
import { NewsroomSettings } from './settings.ts';
import type { NewsroomStore, StoryQuery } from './store.ts';
import {
  inRundown,
  moveOf,
  storyView,
  type Story,
  type StoryInput,
  type StoryMove,
  type StoryPatch,
  type StoryView,
} from './story.ts';
import { paragraphsIn, shortened, type Promotion, type WireItem } from './wire.ts';
import { slotOf, type StandingStory } from './template.ts';
import { Templates } from './templates.ts';
import { Wires } from './wires.ts';
import { differs, Writer, type Change } from './writer.ts';

export interface NewsroomServiceOptions {
  store: NewsroomStore;
  /** Anyone's compiled policy, from IAM: a story is given only to someone who may write it. */
  policyFor: (userId: string) => Promise<EffectivePolicy | undefined> | EffectivePolicy | undefined;
  /** What is said and not kept: who is in a script. Left out, nobody is told live. */
  publishLive?: (msg: Message) => Promise<void>;
  now?: () => Date;
  /** Trace context captured into the event where it is created (EP-13.3). */
  traceHeaders?: () => Record<string, string> | undefined;
}

export type RundownView = Omit<Rundown, 'handoff'> & { handoff?: HandoffView };
export type RundownDetail = RundownView & { stories: StoryView[]; timing: Timing };

export class NewsroomService {
  readonly scripts: Scripts;
  readonly clips: Clips;
  readonly wires: Wires;
  readonly handoffs: Handoffs;
  readonly templates: Templates;
  readonly settings: NewsroomSettings;
  private readonly store: NewsroomStore;
  private readonly writer: Writer;
  private readonly policyFor: NewsroomServiceOptions['policyFor'];
  private readonly now: () => Date;

  constructor(options: NewsroomServiceOptions) {
    const { store, publishLive } = options;
    const now = options.now ?? (() => new Date());
    const writer = new Writer({
      store,
      now,
      traceHeaders: options.traceHeaders ?? (() => undefined),
    });
    this.store = store;
    this.writer = writer;
    this.policyFor = options.policyFor;
    this.now = now;
    this.settings = new NewsroomSettings({ store, writer, now });
    this.clips = new Clips({ store, now });
    this.wires = new Wires({ store, writer });
    this.templates = new Templates({ store, writer, now });
    this.handoffs = new Handoffs({
      store,
      writer,
      settings: this.settings,
      clips: this.clips,
      now,
    });
    this.scripts = new Scripts({
      store,
      writer,
      settings: this.settings,
      clips: this.clips,
      now,
      ...(publishLive !== undefined ? { publishLive } : {}),
    });
  }

  // --- rundowns ----------------------------------------------------------------------------------

  async listRundowns(
    caller: Caller,
    query: { date?: string; state?: RundownState; after?: string; limit?: number } = {},
  ): Promise<Page<RundownView>> {
    authorize(caller, 'news:read');
    const { after, limit: asked, ...filter } = query;
    const limit = pageSize(asked);
    const items = await this.store.rundowns(caller.channelId, {
      ...filter,
      ...(after !== undefined ? { after: parseCursor(after) } : {}),
      limit,
    });
    const last = items[items.length - 1];
    return {
      items: items.map((r) => rundownView(r)),
      ...(items.length === limit && last
        ? { nextCursor: cursorOf({ at: last.slotStart, id: last.id }) }
        : {}),
    };
  }

  async getRundown(caller: Caller, id: string): Promise<RundownDetail> {
    authorize(caller, 'news:read');
    return await this.detail(caller, await rundownOf(this.store, caller, id));
  }

  /** Empty, or from a template with the stories it begins with, all in one transaction. */
  async createRundown(caller: Caller, asked: RundownInput | FromTemplate): Promise<RundownView> {
    authorize(caller, 'news:write');
    const { standing, ...input } = await this.begun(caller, asked);
    checkSlot(input);
    const id = ulid();
    const stories = standing.map((s) => this.newStory(caller, s, id));
    const at = this.now().toISOString();
    const rundown: Rundown = {
      id,
      channelId: caller.channelId,
      ...input,
      state: 'draft',
      orderedStoryIds: stories.map((s) => s.id),
      version: 1,
      createdBy: caller.userId,
      createdAt: at,
      updatedAt: at,
    };
    await this.writer.commit(caller, [
      { kind: 'rundown', after: rundown },
      ...stories.map((story): Change => ({ kind: 'story', after: story })),
    ]);
    return rundownView(rundown);
  }

  /** What was asked for, and the template's word where nothing was said. */
  private async begun(
    caller: Caller,
    asked: RundownInput | FromTemplate,
  ): Promise<RundownInput & { templateId?: string; standing: readonly StandingStory[] }> {
    if (!('templateId' in asked)) return { ...asked, standing: [] };
    const template = await this.templates.found(caller, asked.templateId);
    return {
      title: template.name,
      slotStart: slotOf(template, asked.date),
      plannedSec: template.plannedSec,
      ...asked,
      standing: template.stories,
    };
  }

  async updateRundown(caller: Caller, id: string, patch: RundownPatch): Promise<RundownView> {
    authorize(caller, 'news:write');
    return await this.writer.retrying(async () => {
      const before = await rundownToChange(this.store, caller, id, patch.version);
      const after = this.writer.next<Rundown>(before, patch.fields);
      checkSlot(after);
      if (!differs(before, after)) return rundownView(before);
      await this.writer.commit(caller, [{ kind: 'rundown', before, after }]);
      return rundownView(after);
    });
  }

  /** The whole order as it should be: what it adds comes in, what it leaves out goes to no rundown. */
  async orderRundown(caller: Caller, id: string, order: RundownOrder): Promise<RundownDetail> {
    authorize(caller, 'news:write');
    return await this.writer.retrying(async () => {
      const before = await rundownToChange(this.store, caller, id, order.version);
      const after = this.writer.next(before, { orderedStoryIds: order.orderedStoryIds });
      const all = [...new Set([...before.orderedStoryIds, ...after.orderedStoryIds])];
      const stories = new Map((await this.storiesIn(caller, all)).map((s) => [s.id, s]));

      const now = new Map(stories);
      const changes: Change[] = [];
      for (const storyId of all) {
        const story = stories.get(storyId);
        const wanted = after.orderedStoryIds.includes(storyId);
        if (story === undefined) {
          if (wanted) throw new ValidationError(`story ${storyId} does not exist`);
          continue;
        }
        if (wanted && story.rundownId !== undefined && story.rundownId !== id) {
          throw new Conflict(
            `story ${story.slug} is in another rundown; take it out of that first`,
            {
              storyId,
              rundownId: story.rundownId,
            },
          );
        }
        if (wanted === (story.rundownId === id)) continue;
        const moved = this.placed(story, wanted ? id : undefined);
        now.set(storyId, moved);
        changes.push({ kind: 'story', before: story, after: moved });
      }
      if (!differs(before, after)) return await this.detail(caller, before);
      await this.writer.commit(caller, [{ kind: 'rundown', before, after }, ...changes]);
      return await this.assemble(caller, after, now);
    });
  }

  /** To Scheduling (handoffs.ts). */
  async handOffRundown(caller: Caller, id: string, version: number): Promise<RundownView> {
    return rundownView(await this.handoffs.send(caller, id, version), false);
  }

  /** A draft only: what was handed over or aired is a record. Its stories stay, in no rundown. */
  async deleteRundown(caller: Caller, id: string, version: number): Promise<void> {
    authorize(caller, 'news:write');
    await this.writer.retrying(async () => {
      const before = await rundownToChange(this.store, caller, id, version);
      if (before.state !== 'draft') {
        throw new Conflict(`rundown ${before.title} was handed over; only a draft can be deleted`);
      }
      const stories = await this.storiesIn(caller, before.orderedStoryIds);
      await this.writer.commit(caller, [
        { kind: 'rundown', before },
        ...stories.map((s): Change => ({
          kind: 'story',
          before: s,
          after: this.placed(s, undefined),
        })),
      ]);
    });
  }

  // --- stories -----------------------------------------------------------------------------------

  async listStories(
    caller: Caller,
    query: Omit<StoryQuery, 'limit'> & { limit?: number } = {},
  ): Promise<Page<StoryView>> {
    authorize(caller, 'news:read');
    const limit = pageSize(query.limit);
    const rows = await this.store.stories(caller.channelId, { ...query, limit });
    const last = rows[rows.length - 1];
    return {
      items: await this.views(caller, rows),
      ...(rows.length === limit && last ? { nextCursor: last.id } : {}),
    };
  }

  async getStory(caller: Caller, id: string): Promise<StoryView> {
    authorize(caller, 'news:read');
    return await this.view(caller, await storyOf(this.store, caller, id));
  }

  async createStory(caller: Caller, input: StoryInput, rundownId?: string): Promise<StoryView> {
    authorize(caller, 'news:write');
    if (input.assignedRole !== undefined && input.assignee === undefined) {
      throw new ValidationError('assignedRole says what the assignee is: it needs an assignee');
    }
    if (input.assignee !== undefined) await this.mayHave(caller, input.assignee);
    const story = this.newStory(caller, input, rundownId);
    return await this.writer.retrying(async () => {
      await this.writer.commit(caller, await this.made(caller, story));
      return storyView(story);
    });
  }

  /**
   * A story from a wire item: its headline is the slug, its text the first paragraphs, its embargo the
   * story's. Once: of two people who both see the item unused, the second is told of the first's story.
   */
  async promoteWire(
    caller: Caller,
    id: string,
    { slug, rundownId }: Promotion,
  ): Promise<StoryView> {
    authorize(caller, 'news:write');
    return await this.writer.retrying(async () => {
      const { wire } = await this.wires.found(caller, id);
      if (wire.usedInStoryId !== undefined) {
        throw new Conflict('a story was already made from this item', {
          storyId: wire.usedInStoryId,
        });
      }
      const input: StoryInput = {
        slug: slug ?? shortened(wire.headline, 120),
        title: shortened(wire.headline, 300),
        ...(wire.embargoUntil !== undefined ? { embargoUntil: wire.embargoUntil } : {}),
      };
      const story: Story = { ...this.newStory(caller, input, rundownId), wireId: id };
      const changes = await this.made(caller, story);
      changes.push({ kind: 'wire', before: wire, after: usedIn(wire, story.id) });
      if (wire.body !== undefined) {
        changes.push({ kind: 'script', story, after: scriptOf(story, paragraphsIn(wire.body)) });
      }
      await this.writer.commit(caller, changes);
      return await this.view(caller, story);
    });
  }

  async updateStory(caller: Caller, id: string, patch: StoryPatch): Promise<StoryView> {
    authorize(caller, 'news:write');
    return await this.writer.retrying(async () => {
      const before = await this.storyToChange(caller, id, patch.version);
      const { version: _read, ...fields } = patch;
      void _read;
      if (typeof fields.assignee === 'string' && fields.assignee !== before.assignee) {
        await this.mayHave(caller, fields.assignee);
      }
      const merged = { ...before, ...fields };
      if ((merged.assignee ?? null) === null) {
        if (typeof fields.assignedRole === 'string') {
          throw new ValidationError('assignedRole says what the assignee is: it needs an assignee');
        }
        // Nobody has it, so nobody is its reporter.
        merged.assignedRole = null;
      }
      const after = this.writer.next(
        // `null` clears: the field is gone, not kept as a null every reader has to know about.
        Object.fromEntries(
          Object.entries(merged).filter(([, v]) => v !== null),
        ) as unknown as Story,
        {},
      );
      if (!differs(before, after)) return await this.view(caller, before);
      await this.writer.commit(caller, [{ kind: 'story', before, after }]);
      return await this.view(caller, after);
    });
  }

  /**
   * One step along (§3.1). Passing a story to Ready is `news:approve`'s, and only that: who
   * approves need not write, and who writes does not approve.
   */
  async moveStory(caller: Caller, id: string, move: StoryMove): Promise<StoryView> {
    authorize(caller, move.to === 'ready' ? 'news:approve' : 'news:write');
    return await this.writer.retrying(async () => {
      const before = await this.storyToChange(caller, id, move.version);
      const step = moveOf(before.status, move.to);
      if (step === undefined) {
        throw new Conflict(`story ${before.slug} is ${before.status}; it cannot go to ${move.to}`);
      }
      if (step.back && move.reason === undefined) {
        throw new ValidationError('a story that goes back needs a reason');
      }
      if (!step.back && move.reason !== undefined) {
        throw new ValidationError('a reason is given when a story goes back, and only then');
      }
      const { statusReason: _was, ...rest } = before;
      void _was;
      const after = this.writer.next<Story>(
        { ...rest, ...(move.reason !== undefined ? { statusReason: move.reason } : {}) },
        { status: move.to },
      );
      const changes: Change[] = [{ kind: 'story', before, after }];
      if (move.to === 'ready') changes.push(await this.scriptRead(before, move.scriptVersion));
      await this.writer.commit(caller, changes);
      return await this.view(caller, after);
    });
  }

  /**
   * What is approved is what was read: a script that changed since is not. The one it has is held
   * while the story moves, so that a paragraph saved at that moment is in neither by accident.
   */
  private async scriptRead(story: Story, read: number | undefined): Promise<Change> {
    const version = (await this.store.script(story.id))?.version ?? 0;
    if (version > 0 && read === undefined) {
      throw new ValidationError('scriptVersion is required: the version of the script you read');
    }
    if ((read ?? 0) !== version) {
      throw new Conflict(`the script of ${story.slug} was changed since you read it: reload it`, {
        scriptVersion: version,
      });
    }
    return { kind: 'held-script', storyId: story.id, version };
  }

  async deleteStory(caller: Caller, id: string, version: number): Promise<void> {
    authorize(caller, 'news:write');
    await this.writer.retrying(async () => {
      const before = await this.storyToChange(caller, id, version);
      const script = await this.store.script(id);
      const changes: Change[] = [
        { kind: 'story', before },
        script !== undefined
          ? { kind: 'script', story: before, before: script }
          : { kind: 'held-script', storyId: id, version: 0 },
      ];
      if (before.rundownId !== undefined) {
        const rundown = await rundownOf(this.store, caller, before.rundownId);
        mustBeOpen(rundown);
        const orderedStoryIds = rundown.orderedStoryIds.filter((s) => s !== id);
        changes.push({
          kind: 'rundown',
          before: rundown,
          after: this.writer.next(rundown, { orderedStoryIds }),
        });
      }
      if (before.wireId !== undefined) {
        // Nobody has it any more, so another story can be made from it.
        const wire = (await this.store.wire(before.wireId))?.wire;
        if (wire !== undefined) {
          changes.push({ kind: 'wire', before: wire, after: usedIn(wire, undefined) });
        }
      }
      await this.writer.commit(caller, changes);
    });
  }

  // --- making them ---------------------------------------------------------------------------------

  private newStory(caller: Caller, input: StoryInput, rundownId: string | undefined): Story {
    const at = this.now().toISOString();
    return {
      id: ulid(),
      channelId: caller.channelId,
      ...(rundownId !== undefined ? { rundownId } : {}),
      ...input,
      status: 'assigned',
      version: 1,
      createdBy: caller.userId,
      createdAt: at,
      updatedAt: at,
    };
  }

  /** The story, and its place at the end of its rundown when it is in one. */
  private async made(caller: Caller, story: Story): Promise<Change[]> {
    const changes: Change[] = [{ kind: 'story', after: story }];
    if (story.rundownId === undefined) return changes;
    // No version is asked for: the end of a rundown is the end, whoever moved the rest.
    const before = await rundownOf(this.store, caller, story.rundownId);
    mustBeOpen(before);
    if (before.orderedStoryIds.length >= MAX_STORIES) {
      throw new ValidationError(`a rundown has at most ${MAX_STORIES} stories`);
    }
    const orderedStoryIds = [...before.orderedStoryIds, story.id];
    changes.push({ kind: 'rundown', before, after: this.writer.next(before, { orderedStoryIds }) });
    return changes;
  }

  // --- reading rows --------------------------------------------------------------------------------

  private async storiesIn(caller: Caller, ids: readonly string[]): Promise<Story[]> {
    return (await this.store.storiesById(ids)).filter((s) => s.channelId === caller.channelId);
  }

  private async storyToChange(caller: Caller, id: string, version: number): Promise<Story> {
    const story = await storyOf(this.store, caller, id);
    if (story.status === 'onair') throw new Conflict(`story ${story.slug} is on air`);
    mustBeAt(story, version, `story ${story.slug}`);
    return story;
  }

  /**
   * A story is given to someone who can work on it. One answer for an id nobody has, for a person of
   * another channel and for one without the grant: which of them it is, is not the caller's to learn.
   */
  private async mayHave(caller: Caller, userId: string): Promise<void> {
    const policy = await this.policyFor(userId);
    const may =
      policy !== undefined &&
      canEnforce(policy, 'news:write', { channelId: caller.channelId }).allowed;
    if (!may) {
      throw new ValidationError(
        `${userId} cannot be given a story: no one here by that id writes news`,
      );
    }
  }

  private async detail(caller: Caller, rundown: Rundown): Promise<RundownDetail> {
    const rows = await this.store.storiesById(rundown.orderedStoryIds);
    return await this.assemble(caller, rundown, new Map(rows.map((s) => [s.id, s])));
  }

  private async assemble(
    caller: Caller,
    rundown: Rundown,
    rows: ReadonlyMap<string, Story>,
  ): Promise<RundownDetail> {
    const lineup = rundown.orderedStoryIds.flatMap((id) => rows.get(id) ?? []);
    const [stories, changed] = await Promise.all([
      this.views(caller, lineup),
      this.handoffs.changed(rundown, lineup),
    ]);
    return { ...rundownView(rundown, changed), stories, timing: timingOf(rundown, stories) };
  }

  private async views(caller: Caller, stories: readonly Story[]): Promise<StoryView[]> {
    const ids = stories.map((s) => s.id);
    const [lengths, issues] = await Promise.all([
      this.scripts.lengthsOf(caller.channelId, ids),
      this.clips.issuesIn(stories),
    ]);
    return stories.map((s) =>
      storyView(s, { scriptSec: lengths.get(s.id), issues: issues.get(s.id) }),
    );
  }

  private async view(caller: Caller, story: Story): Promise<StoryView> {
    const [view] = await this.views(caller, [story]);
    return view ?? storyView(story);
  }

  private placed(story: Story, rundownId: string | undefined): Story {
    return this.writer.next(inRundown(story, rundownId), {});
  }
}

/** `changed` is worked out for one rundown, and not for each of a list. */
function rundownView({ handoff, ...rundown }: Rundown, changed?: boolean): RundownView {
  return {
    ...rundown,
    ...(handoff !== undefined ? { handoff: handoffView(handoff, changed) } : {}),
  };
}

function usedIn(wire: WireItem, storyId: string | undefined): WireItem {
  const { usedInStoryId: _was, ...rest } = wire;
  void _was;
  const used = storyId !== undefined ? { usedInStoryId: storyId } : {};
  return { ...rest, ...used, version: wire.version + 1 };
}

/** A script as its story was made with: every paragraph to be read, and by whoever made the story. */
function scriptOf(story: Story, texts: readonly string[]): Script {
  const paragraphs = texts.map((text): Paragraph => ({
    id: ulid(),
    storyId: story.id,
    channelId: story.channelId,
    kind: 'read',
    text,
    version: 1,
    updatedBy: story.createdBy,
    updatedAt: story.createdAt,
  }));
  return { storyId: story.id, channelId: story.channelId, paragraphs, version: 1 };
}

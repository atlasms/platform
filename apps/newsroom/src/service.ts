// What the Newsroom does (newsroom.md), apart from HTTP and from where it is kept.
//
// Every change is one transaction: the rows, the event that announces each (`rundown.updated`,
// `story.updated`) and its audit record with the field-level delta (AGENTS.md §5.4, §5.6). Every
// row is written over the version it was read at.
//
// Two versions are in play, and they fail differently. The one the CALLER read is theirs to be told
// about: a 409, reload. A row this service read on the side (the rundown a new story goes into, a
// story an order brings in) may also move before the write lands, and that is nobody's mistake: the
// whole operation is read again and repeated (`retrying`).

import {
  buildEnvelope,
  delta,
  subjectFor,
  ulid,
  validatePayload,
  type EventPayloads,
} from '@atlas/contracts';
import type { OutboxRecord } from '@atlas/messaging';
import { canEnforce, type EffectivePolicy } from '@atlas/policy';
import { Conflict, Forbidden, NotFound, ValidationError } from '@atlas/service-kit';
import {
  checkSlot,
  isOpen,
  MAX_STORIES,
  timingOf,
  type Rundown,
  type RundownInput,
  type RundownOrder,
  type RundownPatch,
  type RundownState,
  type Timing,
} from './rundown.ts';
import type { NewsroomStore, StoryQuery } from './store.ts';
import {
  moveOf,
  storyView,
  type Story,
  type StoryInput,
  type StoryMove,
  type StoryPatch,
} from './story.ts';

export interface Caller {
  userId: string;
  channelId: string;
  policy: EffectivePolicy;
  correlationId?: string;
}

export interface NewsroomServiceOptions {
  store: NewsroomStore;
  /** Anyone's compiled policy, from IAM: a story is given only to someone who may write it. */
  policyFor: (userId: string) => Promise<EffectivePolicy | undefined> | EffectivePolicy | undefined;
  now?: () => Date;
  /** Trace context captured into the event where it is created (EP-13.3). */
  traceHeaders?: () => Record<string, string> | undefined;
}

export type StoryView = ReturnType<typeof storyView>;
export type RundownDetail = Rundown & { stories: StoryView[]; timing: Timing };

export interface Page<T> {
  items: T[];
  nextCursor?: string;
}

/** A row before and after one change: no `before` made it, no `after` deleted it. */
type Change =
  | { kind: 'rundown'; before?: Rundown; after?: Rundown }
  | { kind: 'story'; before?: Story; after?: Story };

/** A row moved between its read and its write. Nothing was written; it is all read again. */
class ChangedUnderneath extends Error {}

const ATTEMPTS = 5;
const fieldsOf = (row: object): Record<string, unknown> => row as Record<string, unknown>;
const pageSize = (limit: number | undefined): number => Math.min(Math.max(limit ?? 50, 1), 200);

/** `<slot>_<id>` of a page's last row. The list is by slot, which an id says nothing about. */
const cursorOf = (r: Rundown): string => `${r.slotStart}_${r.id}`;
function parseCursor(cursor: string): { slotStart: string; id: string } {
  const [slotStart, id] = cursor.split('_');
  if (slotStart === undefined || id === undefined || Number.isNaN(Date.parse(slotStart))) {
    throw new ValidationError('after is not the nextCursor of a page');
  }
  return { slotStart, id };
}

export class NewsroomService {
  private readonly store: NewsroomStore;
  private readonly policyFor: NewsroomServiceOptions['policyFor'];
  private readonly now: () => Date;
  private readonly traceHeaders: () => Record<string, string> | undefined;

  constructor(options: NewsroomServiceOptions) {
    this.store = options.store;
    this.policyFor = options.policyFor;
    this.now = options.now ?? (() => new Date());
    this.traceHeaders = options.traceHeaders ?? (() => undefined);
  }

  // --- rundowns ----------------------------------------------------------------------------------

  async listRundowns(
    caller: Caller,
    query: { date?: string; state?: RundownState; after?: string; limit?: number } = {},
  ): Promise<Page<Rundown>> {
    this.authorize(caller, 'news:read');
    const { after, limit: asked, ...filter } = query;
    const limit = pageSize(asked);
    const items = await this.store.rundowns(caller.channelId, {
      ...filter,
      ...(after !== undefined ? { after: parseCursor(after) } : {}),
      limit,
    });
    const last = items[items.length - 1];
    return { items, ...(items.length === limit && last ? { nextCursor: cursorOf(last) } : {}) };
  }

  async getRundown(caller: Caller, id: string): Promise<RundownDetail> {
    this.authorize(caller, 'news:read');
    return await this.detail(await this.rundownIn(caller, id));
  }

  async createRundown(caller: Caller, input: RundownInput): Promise<Rundown> {
    this.authorize(caller, 'news:write');
    const at = this.now().toISOString();
    const rundown: Rundown = {
      id: ulid(),
      channelId: caller.channelId,
      ...input,
      state: 'draft',
      orderedStoryIds: [],
      version: 1,
      createdBy: caller.userId,
      createdAt: at,
      updatedAt: at,
    };
    await this.commit(caller, [{ kind: 'rundown', after: rundown }]);
    return rundown;
  }

  async updateRundown(caller: Caller, id: string, patch: RundownPatch): Promise<Rundown> {
    this.authorize(caller, 'news:write');
    return await this.retrying(async () => {
      const before = await this.rundownToChange(caller, id, patch.version);
      const after = this.next<Rundown>(before, patch.fields);
      checkSlot(after);
      if (!this.differs(before, after)) return before;
      await this.commit(caller, [{ kind: 'rundown', before, after }]);
      return after;
    });
  }

  /** The whole order as it should be: what it adds comes in, what it leaves out goes to no rundown. */
  async orderRundown(caller: Caller, id: string, order: RundownOrder): Promise<RundownDetail> {
    this.authorize(caller, 'news:write');
    return await this.retrying(async () => {
      const before = await this.rundownToChange(caller, id, order.version);
      const after = this.next(before, { orderedStoryIds: order.orderedStoryIds });
      const all = [...new Set([...before.orderedStoryIds, ...after.orderedStoryIds])];
      const stories = new Map((await this.storiesIn(caller, all)).map((s) => [s.id, s]));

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
        changes.push({
          kind: 'story',
          before: story,
          after: this.placed(story, wanted ? id : null),
        });
      }
      if (!this.differs(before, after)) return await this.detail(before);
      await this.commit(caller, [{ kind: 'rundown', before, after }, ...changes]);
      const now = new Map(
        [...stories.values(), ...changes.map((c) => c.after as Story)].map((s) => [s.id, s]),
      );
      return this.assemble(after, now);
    });
  }

  /** A draft only: what was handed over or aired is a record. Its stories stay, in no rundown. */
  async deleteRundown(caller: Caller, id: string, version: number): Promise<void> {
    this.authorize(caller, 'news:write');
    await this.retrying(async () => {
      const before = await this.rundownToChange(caller, id, version);
      if (before.state !== 'draft') {
        throw new Conflict(`rundown ${before.title} was handed over; only a draft can be deleted`);
      }
      const stories = await this.storiesIn(caller, before.orderedStoryIds);
      await this.commit(caller, [
        { kind: 'rundown', before },
        ...stories.map((s): Change => ({ kind: 'story', before: s, after: this.placed(s, null) })),
      ]);
    });
  }

  // --- stories -----------------------------------------------------------------------------------

  async listStories(
    caller: Caller,
    query: Omit<StoryQuery, 'limit'> & { limit?: number } = {},
  ): Promise<Page<StoryView>> {
    this.authorize(caller, 'news:read');
    const limit = pageSize(query.limit);
    const rows = await this.store.stories(caller.channelId, { ...query, limit });
    const last = rows[rows.length - 1];
    return {
      items: rows.map(storyView),
      ...(rows.length === limit && last ? { nextCursor: last.id } : {}),
    };
  }

  async getStory(caller: Caller, id: string): Promise<StoryView> {
    this.authorize(caller, 'news:read');
    return storyView(await this.storyIn(caller, id));
  }

  async createStory(caller: Caller, input: StoryInput, rundownId?: string): Promise<StoryView> {
    this.authorize(caller, 'news:write');
    if (input.assignedRole !== undefined && input.assignee === undefined) {
      throw new ValidationError('assignedRole says what the assignee is: it needs an assignee');
    }
    if (input.assignee !== undefined) await this.mayHave(caller, input.assignee);
    const at = this.now().toISOString();
    const story: Story = {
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
    return await this.retrying(async () => {
      const changes: Change[] = [{ kind: 'story', after: story }];
      if (rundownId !== undefined) {
        // No version is asked for: the end of a rundown is the end, whoever moved the rest.
        const before = await this.rundownIn(caller, rundownId);
        this.mustBeOpen(before);
        if (before.orderedStoryIds.length >= MAX_STORIES) {
          throw new ValidationError(`a rundown has at most ${MAX_STORIES} stories`);
        }
        const orderedStoryIds = [...before.orderedStoryIds, story.id];
        changes.push({ kind: 'rundown', before, after: this.next(before, { orderedStoryIds }) });
      }
      await this.commit(caller, changes);
      return storyView(story);
    });
  }

  async updateStory(caller: Caller, id: string, patch: StoryPatch): Promise<StoryView> {
    this.authorize(caller, 'news:write');
    return await this.retrying(async () => {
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
      const after = this.next(
        // `null` clears: the field is gone, not kept as a null every reader has to know about.
        Object.fromEntries(
          Object.entries(merged).filter(([, v]) => v !== null),
        ) as unknown as Story,
        {},
      );
      if (!this.differs(before, after)) return storyView(before);
      await this.commit(caller, [{ kind: 'story', before, after }]);
      return storyView(after);
    });
  }

  /**
   * One step along (§3.1). Passing a story to Ready is `news:approve`'s, and only that: who
   * approves need not write, and who writes does not approve.
   */
  async moveStory(caller: Caller, id: string, move: StoryMove): Promise<StoryView> {
    this.authorize(caller, move.to === 'ready' ? 'news:approve' : 'news:write');
    return await this.retrying(async () => {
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
      const after = this.next<Story>(
        { ...rest, ...(move.reason !== undefined ? { statusReason: move.reason } : {}) },
        { status: move.to },
      );
      await this.commit(caller, [{ kind: 'story', before, after }]);
      return storyView(after);
    });
  }

  async deleteStory(caller: Caller, id: string, version: number): Promise<void> {
    this.authorize(caller, 'news:write');
    await this.retrying(async () => {
      const before = await this.storyToChange(caller, id, version);
      const changes: Change[] = [{ kind: 'story', before }];
      if (before.rundownId !== undefined) {
        const rundown = await this.rundownIn(caller, before.rundownId);
        this.mustBeOpen(rundown);
        const orderedStoryIds = rundown.orderedStoryIds.filter((s) => s !== id);
        changes.push({
          kind: 'rundown',
          before: rundown,
          after: this.next(rundown, { orderedStoryIds }),
        });
      }
      await this.commit(caller, changes);
    });
  }

  // --- reading rows --------------------------------------------------------------------------------

  private async rundownIn(caller: Caller, id: string): Promise<Rundown> {
    const rundown = await this.store.rundown(id);
    // Another channel's is "not found", not "forbidden": a 403 would confirm it exists.
    if (rundown?.channelId !== caller.channelId) throw new NotFound(`rundown ${id}`);
    return rundown;
  }

  private async storyIn(caller: Caller, id: string): Promise<Story> {
    const story = await this.store.story(id);
    if (story?.channelId !== caller.channelId) throw new NotFound(`story ${id}`);
    return story;
  }

  private async storiesIn(caller: Caller, ids: readonly string[]): Promise<Story[]> {
    return (await this.store.storiesById(ids)).filter((s) => s.channelId === caller.channelId);
  }

  private async rundownToChange(caller: Caller, id: string, version: number): Promise<Rundown> {
    const rundown = await this.rundownIn(caller, id);
    this.mustBeOpen(rundown);
    mustBeAt(rundown, version, `rundown ${rundown.title}`);
    return rundown;
  }

  private async storyToChange(caller: Caller, id: string, version: number): Promise<Story> {
    const story = await this.storyIn(caller, id);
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

  private mustBeOpen(rundown: Rundown): void {
    if (!isOpen(rundown)) {
      throw new Conflict(
        `rundown ${rundown.title} ${rundown.state === 'onair' ? 'is on air' : 'has aired'}`,
      );
    }
  }

  private async detail(rundown: Rundown): Promise<RundownDetail> {
    const stories = await this.store.storiesById(rundown.orderedStoryIds);
    return this.assemble(rundown, new Map(stories.map((s) => [s.id, s])));
  }

  private assemble(rundown: Rundown, rows: ReadonlyMap<string, Story>): RundownDetail {
    const stories = rundown.orderedStoryIds.flatMap((id) => rows.get(id) ?? []);
    return { ...rundown, stories: stories.map(storyView), timing: timingOf(rundown, stories) };
  }

  // --- the unit of work ----------------------------------------------------------------------------

  /** The row after a change: the next version, now. */
  private next<T extends Rundown | Story>(row: T, fields: Partial<T>): T {
    return { ...row, ...fields, version: row.version + 1, updatedAt: this.now().toISOString() };
  }

  private placed(story: Story, rundownId: string | null): Story {
    const { rundownId: _was, ...rest } = story;
    void _was;
    return this.next(rundownId === null ? rest : { ...rest, rundownId }, {});
  }

  /** Whether anything but the version and the time changed: a save of the same is not a change. */
  private differs(before: object, after: object): boolean {
    return Object.keys(delta(fieldsOf(before), fieldsOf(after))).length > 0;
  }

  private async retrying<T>(attempt: () => Promise<T>): Promise<T> {
    for (let n = 1; ; n++) {
      try {
        return await attempt();
      } catch (err) {
        if (!(err instanceof ChangedUnderneath)) throw err;
        if (n === ATTEMPTS) throw new Conflict('others are changing this rundown; try again');
      }
    }
  }

  private async commit(caller: Caller, changes: readonly Change[]): Promise<void> {
    // Rundowns first, then stories by id: every writer takes its rows in one order, so two of them
    // wait for each other and never deadlock.
    const rank = (c: Change) => `${c.kind} ${(c.after ?? c.before)?.id ?? ''}`;
    const ordered = [...changes].sort((a, b) => (rank(a) < rank(b) ? -1 : 1));
    const records = ordered.flatMap((c) => this.recordsOf(caller, c));
    await this.store.transaction(async (tx) => {
      for (const { kind, before, after } of ordered) {
        const written =
          after === undefined
            ? kind === 'rundown'
              ? await tx.deleteRundown(before?.id ?? '', before?.version ?? 0)
              : await tx.deleteStory(before?.id ?? '', before?.version ?? 0)
            : kind === 'rundown'
              ? await tx.putRundown(after, before?.version)
              : await tx.putStory(after, before?.version);
        if (!written) throw new ChangedUnderneath();
      }
      for (const record of records) await tx.enqueue(record);
    });
  }

  /** What one change announces, and its audit record. */
  private recordsOf(caller: Caller, { kind, before, after }: Change): OutboxRecord[] {
    const row = after ?? before;
    if (row === undefined) return [];
    const deleted = after === undefined;
    const version = deleted ? row.version + 1 : row.version;
    const changes = delta(before ? fieldsOf(before) : undefined, after ? fieldsOf(after) : {});
    const said = {
      version,
      ...(deleted ? { deleted } : { changed: Object.keys(changes) }),
      by: caller.userId,
      at: this.now().toISOString(),
    };
    const story = kind === 'story' ? (row as Story) : undefined;
    const event =
      story === undefined
        ? this.record(caller, 'rundown.updated', {
            rundownId: row.id,
            date: (row as Rundown).date,
            state: (row as Rundown).state,
            ...said,
          } satisfies EventPayloads['rundown.updated'])
        : this.record(caller, 'story.updated', {
            storyId: story.id,
            ...(story.rundownId !== undefined ? { rundownId: story.rundownId } : {}),
            slug: story.slug,
            status: story.status,
            ...(story.assignee !== undefined ? { assignee: story.assignee } : {}),
            // Said once, when it happens: later changes of the same story do not send it back again.
            ...('statusReason' in changes && story.statusReason !== undefined
              ? { reason: story.statusReason }
              : {}),
            ...said,
          } satisfies EventPayloads['story.updated']);
    const what = before === undefined ? 'created' : deleted ? 'deleted' : 'updated';
    const audit = this.record(caller, 'audit.recorded', {
      entityType: kind,
      entityId: row.id,
      revision: version,
      action: `${kind}.${what}`,
      origin: { service: 'newsroom' },
      delta: changes,
    } satisfies EventPayloads['audit.recorded']);
    return [event, audit];
  }

  private record(caller: Caller, type: string, payload: object): OutboxRecord {
    const check = validatePayload(type, payload);
    if (!check.valid) {
      throw new Error(
        `${type} does not match its schema: ${check.errors.map((e) => `${e.path} ${e.message}`).join('; ')}`,
      );
    }
    const envelope = buildEnvelope({
      type,
      channelId: caller.channelId,
      payload,
      actor: { kind: 'user', id: caller.userId },
      ...(caller.correlationId !== undefined ? { correlationId: caller.correlationId } : {}),
    });
    const headers = this.traceHeaders();
    return {
      id: envelope.messageId,
      message: {
        id: envelope.messageId,
        subject: subjectFor(caller.channelId, type),
        body: envelope,
        ...(headers !== undefined ? { headers } : {}),
      },
    };
  }

  private authorize(caller: Caller, permission: string): void {
    const decision = canEnforce(caller.policy, permission, { channelId: caller.channelId });
    if (!decision.allowed) throw new Forbidden(decision.reason ?? `missing ${permission}`);
  }
}

/** The caller's compare-and-set. */
function mustBeAt(row: { version: number }, version: number, what: string): void {
  if (row.version !== version) {
    throw new Conflict(`${what} is at version ${row.version}, not ${version}: reload it`, {
      version: row.version,
    });
  }
}

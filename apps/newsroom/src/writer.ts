// The Newsroom's unit of work: rows, the event that announces each (`rundown.updated`,
// `story.updated`, `wire.received`) and its audit record with the field-level delta, in one transaction (AGENTS.md
// §5.4, §5.6). Every row is written over the version it was read at.
//
// Two versions are in play, and they fail differently. The one the CALLER read is theirs to be told
// about: a 409, reload. A row this service read on the side (the rundown a new story goes into, the
// script one paragraph is in) may also move before the write lands, and that is nobody's mistake:
// the whole operation is read again and repeated (`retrying`).

import {
  buildEnvelope,
  delta,
  subjectFor,
  validatePayload,
  type Delta,
  type Envelope,
  type EventPayloads,
} from '@atlas/contracts';
import type { OutboxRecord } from '@atlas/messaging';
import { Conflict } from '@atlas/service-kit';
import type { Author } from './caller.ts';
import type { Rundown } from './rundown.ts';
import { auditedFields, type Script } from './script.ts';
import type { NewsroomStore, NewsroomTx } from './store.ts';
import type { Story } from './story.ts';
import type { RundownTemplate } from './template.ts';
import type { WireItem } from './wire.ts';

/** A row before and after one change: no `before` made it, no `after` deleted it. */
type Revision<T> = { before?: T; after: T } | { before: T; after?: undefined };

export type Change =
  | ({ kind: 'rundown' } & Revision<Rundown>)
  | ({ kind: 'story' } & Revision<Story>)
  /** The script, with every paragraph that differs from `before` by identity. */
  | ({ kind: 'script'; story: Story } & Revision<Script>)
  | { kind: 'wire'; before?: WireItem; after: WireItem }
  | ({ kind: 'template' } & Revision<RundownTemplate>)
  /** Read and not written: what the change was decided on, which must not have moved. */
  | { kind: 'held-story'; story: Story }
  | { kind: 'held-script'; storyId: string; version: number };

/** A row moved between its read and its write. Nothing was written; it is all read again. */
class ChangedUnderneath extends Error {}

const ATTEMPTS = 5;
const fieldsOf = (row: object): Record<string, unknown> => row as Record<string, unknown>;

/** Whether anything but the version and the time changed: a save of the same is not a change. */
export const differs = (before: object, after: object): boolean =>
  Object.keys(delta(fieldsOf(before), fieldsOf(after))).length > 0;

/**
 * Rundowns first, then stories, then scripts, wires and templates, each by id: every writer takes its rows in one order,
 * so two of them wait for each other and never deadlock.
 */
function rank(c: Change): string {
  switch (c.kind) {
    case 'rundown':
      return `0 ${(c.after ?? c.before).id}`;
    case 'story':
      return `1 ${(c.after ?? c.before).id}`;
    case 'held-story':
      return `1 ${c.story.id}`;
    case 'script':
      return `2 ${c.story.id}`;
    case 'held-script':
      return `2 ${c.storyId}`;
    case 'wire':
      return `3 ${c.after.id}`;
    case 'template':
      return `4 ${(c.after ?? c.before).id}`;
  }
}

async function write(tx: NewsroomTx, c: Change): Promise<boolean> {
  switch (c.kind) {
    case 'rundown':
      return c.after !== undefined
        ? await tx.putRundown(c.after, c.before?.version)
        : await tx.deleteRundown(c.before.id, c.before.version);
    case 'story':
      return c.after !== undefined
        ? await tx.putStory(c.after, c.before?.version)
        : await tx.deleteStory(c.before.id, c.before.version);
    case 'held-story':
      return await tx.holdStory(c.story.id, c.story.version);
    case 'held-script':
      return await tx.holdScript(c.storyId, c.version);
    case 'wire':
      return await tx.putWire(c.after, c.before?.version);
    case 'template':
      return c.after !== undefined
        ? await tx.putTemplate(c.after, c.before?.version)
        : await tx.deleteTemplate(c.before.id, c.before.version);
    case 'script': {
      if (c.after === undefined) return await tx.deleteScript(c.before.storyId, c.before.version);
      if (!(await tx.putScript(c.after, c.before?.version))) return false;
      const { put, gone } = paragraphsOf(c);
      for (const [p, ifVersion] of put) if (!(await tx.putParagraph(p, ifVersion))) return false;
      for (const p of gone) if (!(await tx.deleteParagraph(p.id, p.version))) return false;
      return true;
    }
  }
}

/** The paragraphs a change of a script writes, each over its version, and those it removes. */
function paragraphsOf({ before, after }: Revision<Script>) {
  const gone = new Map((before?.paragraphs ?? []).map((p) => [p.id, p]));
  const put = (after?.paragraphs ?? []).flatMap((p): [typeof p, number | undefined][] => {
    const was = gone.get(p.id);
    gone.delete(p.id);
    return was === p ? [] : [[p, was?.version]];
  });
  return { put, gone: [...gone.values()] };
}

export interface WriterOptions {
  store: NewsroomStore;
  now: () => Date;
  traceHeaders: () => Record<string, string> | undefined;
}

export class Writer {
  private readonly store: NewsroomStore;
  private readonly now: () => Date;
  private readonly traceHeaders: () => Record<string, string> | undefined;

  constructor({ store, now, traceHeaders }: WriterOptions) {
    this.store = store;
    this.now = now;
    this.traceHeaders = traceHeaders;
  }

  /** The row after a change: the next version, now. */
  next<T extends { version: number; updatedAt: string }>(row: T, fields: Partial<T>): T {
    return { ...row, ...fields, version: row.version + 1, updatedAt: this.now().toISOString() };
  }

  async retrying<T>(attempt: () => Promise<T>): Promise<T> {
    for (let n = 1; ; n++) {
      try {
        return await attempt();
      } catch (err) {
        if (!(err instanceof ChangedUnderneath)) throw err;
        if (n === ATTEMPTS) throw new Conflict('others are changing this too; try again');
      }
    }
  }

  /**
   * All of it or none. For a change made on a message's account, `seen` is the message: `false` says
   * that it was already done, and nothing was written.
   */
  async commit(
    author: Author,
    changes: readonly Change[],
    { seen, saying = [] }: { seen?: string; saying?: readonly OutboxRecord[] } = {},
  ): Promise<boolean> {
    const ordered = [...changes].sort((a, b) => (rank(a) < rank(b) ? -1 : 1));
    const records = [...ordered.flatMap((c) => this.recordsOf(author, c)), ...saying];
    return await this.store.transaction(async (tx) => {
      if (seen !== undefined && !(await tx.markSeen(seen))) return false;
      for (const change of ordered) if (!(await write(tx, change))) throw new ChangedUnderneath();
      for (const record of records) await tx.enqueue(record);
      return true;
    });
  }

  /** What one change announces, and its audit record. */
  private recordsOf(author: Author, c: Change): OutboxRecord[] {
    const by = {
      ...(author.userId !== undefined ? { by: author.userId } : {}),
      at: this.now().toISOString(),
    };
    switch (c.kind) {
      case 'rundown': {
        const row = c.after ?? c.before;
        const { said, audit } = this.revision(author, 'rundown', row.id, c, withoutDigest);
        const event = {
          rundownId: row.id,
          date: row.date,
          state: row.state,
          ...said,
          ...by,
        } satisfies EventPayloads['rundown.updated'];
        return [this.record(author, 'rundown.updated', event), audit];
      }
      case 'story': {
        const row = c.after ?? c.before;
        const { said, audit, changes } = this.revision(author, 'story', row.id, c, fieldsOf);
        const event = {
          ...aboutStory(row),
          // Said once, when it happens: later changes of the same story do not send it back again.
          ...('statusReason' in changes && row.statusReason !== undefined
            ? { reason: row.statusReason }
            : {}),
          ...said,
          ...by,
        } satisfies EventPayloads['story.updated'];
        return [this.record(author, 'story.updated', event), audit];
      }
      case 'script': {
        const { audit } = this.revision(author, 'script', c.story.id, c, auditedFields);
        // Gone with its story, whose own event says so.
        if (c.after === undefined) return [audit];
        const { put, gone } = paragraphsOf(c);
        const paragraphIds = [...put.map(([p]) => p.id), ...gone.map((p) => p.id)];
        const event = {
          ...aboutStory(c.story),
          version: c.story.version,
          changed: ['script'],
          scriptVersion: c.after.version,
          ...(paragraphIds.length > 0 ? { paragraphIds } : {}),
          ...by,
        } satisfies EventPayloads['story.updated'];
        return [this.record(author, 'story.updated', event), audit];
      }
      case 'wire': {
        const { after: wire, before } = c;
        const { audit } = this.revision(author, 'wire', wire.id, c, withoutText);
        // Used, or free again: the story's own event says it.
        if (before !== undefined) return [audit];
        const event = {
          wireId: wire.id,
          source: wire.source,
          ...(wire.sourceName !== undefined ? { sourceName: wire.sourceName } : {}),
          ...(wire.itemId !== undefined ? { itemId: wire.itemId } : {}),
          headline: wire.headline,
          ...(wire.urgency !== undefined ? { urgency: wire.urgency } : {}),
          ...(wire.embargoUntil !== undefined ? { embargoUntil: wire.embargoUntil } : {}),
          at: wire.receivedAt,
        } satisfies EventPayloads['wire.received'];
        return [this.record(author, 'wire.received', event), audit];
      }
      // No event of its own: whoever shows a list of them reads it again.
      case 'template': {
        const { id } = c.after ?? c.before;
        return [this.revision(author, 'rundown-template', id, c, fieldsOf).audit];
      }
      case 'held-story':
      case 'held-script':
        return [];
    }
  }

  private revision<T extends { version: number }>(
    author: Author,
    entityType: string,
    entityId: string,
    { before, after }: Revision<T>,
    fields: (row: T) => Record<string, unknown>,
  ): {
    changes: Delta;
    said: { version: number; deleted: true } | { version: number; changed: string[] };
    audit: OutboxRecord;
  } {
    const changes = delta(
      before !== undefined ? fields(before) : undefined,
      after !== undefined ? fields(after) : {},
    );
    const version = after !== undefined ? after.version : (before?.version ?? 0) + 1;
    const what = before === undefined ? 'created' : after === undefined ? 'deleted' : 'updated';
    return {
      changes,
      said:
        after === undefined
          ? { version, deleted: true }
          : { version, changed: Object.keys(changes) },
      audit: this.record(author, 'audit.recorded', {
        entityType,
        entityId,
        revision: version,
        action: `${entityType}.${what}`,
        origin: { service: 'newsroom' },
        delta: changes,
      } satisfies EventPayloads['audit.recorded']),
    };
  }

  /** An event of this channel, by this author, held to its schema. */
  envelope(author: Author, type: string, payload: object): Envelope<object> {
    const check = validatePayload(type, payload);
    if (!check.valid) {
      throw new Error(
        `${type} does not match its schema: ${check.errors.map((e) => `${e.path} ${e.message}`).join('; ')}`,
      );
    }
    return buildEnvelope({
      type,
      channelId: author.channelId,
      payload,
      actor:
        author.userId !== undefined
          ? { kind: 'user', id: author.userId }
          : { kind: 'service', id: 'newsroom' },
      ...(author.correlationId !== undefined ? { correlationId: author.correlationId } : {}),
      ...(author.causationId !== undefined ? { causationId: author.causationId } : {}),
    });
  }

  record(author: Author, type: string, payload: object): OutboxRecord {
    const envelope = this.envelope(author, type, payload);
    const headers = this.traceHeaders();
    return {
      id: envelope.messageId,
      message: {
        id: envelope.messageId,
        subject: subjectFor(author.channelId, type),
        body: envelope,
        ...(headers !== undefined ? { headers } : {}),
      },
    };
  }
}

/** What a hand-off is compared by says nothing to whoever reads the history. */
const withoutDigest = ({ handoff, ...rundown }: Rundown): Record<string, unknown> => {
  if (handoff === undefined) return rundown;
  const { digest: _mark, ...rest } = handoff;
  void _mark;
  return { ...rundown, handoff: rest };
};

/** The text is the item's own and never changes: the history says that it came, not all it said. */
const withoutText = ({ body: _text, ...wire }: WireItem): Record<string, unknown> => {
  void _text;
  return wire;
};

const aboutStory = (s: Story) => ({
  storyId: s.id,
  ...(s.wireId !== undefined ? { wireId: s.wireId } : {}),
  ...(s.rundownId !== undefined ? { rundownId: s.rundownId } : {}),
  slug: s.slug,
  status: s.status,
  ...(s.assignee !== undefined ? { assignee: s.assignee } : {}),
});

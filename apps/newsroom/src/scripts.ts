// Writing a script, two at a time (newsroom.md §6.2).
//
// A paragraph is saved over the version its writer read. Two people in two paragraphs both save; two
// in one, and the second is answered with the paragraph as it is now, so that they decide and
// nothing is lost without their knowing. Who else is there is a courtesy beside that, not a lock.

import { liveSubjectFor, ulid, type EventPayloads } from '@atlas/contracts';
import type { Message } from '@atlas/messaging';
import { Conflict, NotFound, ValidationError } from '@atlas/service-kit';
import { authorize, storyOf, type Caller } from './caller.ts';
import type { Clips } from './clips.ts';
import type { ClipIssue } from './media.ts';
import {
  MAX_PARAGRAPHS,
  MAX_SCRIPT_TEXT,
  paragraphView,
  PRESENT_FOR_MS,
  revised,
  secondsOf,
  sizeOf,
  withParagraph,
  type Announcement,
  type Paragraph,
  type ParagraphChange,
  type ParagraphInput,
  type ParagraphView,
  type Presence,
  type Script,
} from './script.ts';
import type { NewsroomSettings } from './settings.ts';
import type { NewsroomStore } from './store.ts';
import type { Story, StoryStatus } from './story.ts';
import { differs, type Writer } from './writer.ts';

export interface ScriptView {
  storyId: string;
  status: StoryStatus;
  /** 0 until it is first written. */
  version: number;
  paragraphs: ParagraphView[];
  readingSpeed: number;
  durationSec?: number;
  /** The clips that cannot air, in order, and why. */
  issues: ClipIssue[];
  present: Presence[];
}

export interface ScriptsOptions {
  store: NewsroomStore;
  writer: Writer;
  settings: NewsroomSettings;
  clips: Clips;
  now: () => Date;
  /** Where presence goes: `live.<channel>.story.presence`, kept by nothing. */
  publishLive?: (msg: Message) => Promise<void>;
}

export class Scripts {
  private readonly store: NewsroomStore;
  private readonly writer: Writer;
  private readonly settings: NewsroomSettings;
  private readonly clips: Clips;
  private readonly now: () => Date;
  private readonly publishLive: ScriptsOptions['publishLive'];

  constructor(options: ScriptsOptions) {
    this.store = options.store;
    this.writer = options.writer;
    this.settings = options.settings;
    this.clips = options.clips;
    this.now = options.now;
    this.publishLive = options.publishLive;
  }

  async get(caller: Caller, storyId: string): Promise<ScriptView> {
    authorize(caller, 'news:read');
    const story = await storyOf(this.store, caller, storyId);
    const [script, readingSpeed, present, issues] = await Promise.all([
      this.store.script(storyId),
      this.settings.readingSpeed(caller.channelId),
      this.store.present(storyId, this.presentSince()),
      this.clips.issuesIn([story]),
    ]);
    const paragraphs = script?.paragraphs ?? [];
    const sizes = paragraphs.map(sizeOf);
    const durationSec = secondsOf(
      {
        words: sizes.reduce((sum, s) => sum + s.words, 0),
        clipSec: sizes.reduce((sum, s) => sum + s.clipSec, 0),
      },
      readingSpeed,
    );
    return {
      storyId,
      status: story.status,
      version: script?.version ?? 0,
      paragraphs: paragraphs.map((p) => paragraphView(p, readingSpeed)),
      readingSpeed,
      ...(durationSec !== undefined ? { durationSec } : {}),
      issues: issues.get(storyId) ?? [],
      present,
    };
  }

  async add(
    caller: Caller,
    storyId: string,
    input: ParagraphInput,
    afterId?: string | null,
  ): Promise<ParagraphView> {
    authorize(caller, 'news:write');
    const paragraph: Paragraph = {
      id: ulid(),
      storyId,
      channelId: caller.channelId,
      ...input,
      version: 1,
      updatedBy: caller.userId,
      updatedAt: this.now().toISOString(),
    };
    await this.writer.retrying(async () => {
      const { story, script } = await this.open(caller, storyId);
      const paragraphs = withParagraph(script?.paragraphs ?? [], paragraph, afterId);
      await this.save(caller, story, script, paragraphs);
    });
    return await this.view(paragraph);
  }

  async update(
    caller: Caller,
    storyId: string,
    id: string,
    { version, patch, afterId }: ParagraphChange,
  ): Promise<ParagraphView> {
    authorize(caller, 'news:write');
    return await this.writer.retrying(async () => {
      const { story, script } = await this.open(caller, storyId);
      const was = await this.at(script, id, version);
      const is = revised(was, patch);
      // Moved and otherwise the same, it keeps its version: whoever is writing in it loses nothing.
      const one = differs(was, is) ? this.writer.next(is, { updatedBy: caller.userId }) : was;
      const before = script?.paragraphs ?? [];
      const paragraphs = withParagraph(before, one, afterId);
      if (paragraphs.some((p, i) => p !== before[i])) {
        await this.save(caller, story, script, paragraphs);
      }
      return await this.view(one);
    });
  }

  async remove(caller: Caller, storyId: string, id: string, version: number): Promise<void> {
    authorize(caller, 'news:write');
    await this.writer.retrying(async () => {
      const { story, script } = await this.open(caller, storyId);
      const was = await this.at(script, id, version);
      const paragraphs = (script?.paragraphs ?? []).filter((p) => p !== was);
      await this.save(caller, story, script, paragraphs);
    });
  }

  /** "I am here": everyone who is, after it. */
  async announce(
    caller: Caller,
    storyId: string,
    { sessionId, paragraphId, leaving }: Announcement,
  ): Promise<Presence[]> {
    authorize(caller, 'news:read');
    await storyOf(this.store, caller, storyId);
    const since = this.presentSince();
    const before = await this.store.present(storyId, since);
    if (leaving) await this.store.leave(storyId, caller.userId, sessionId);
    else {
      const here: Presence = {
        userId: caller.userId,
        sessionId,
        ...(paragraphId !== undefined ? { paragraphId } : {}),
        at: this.now().toISOString(),
      };
      await this.store.announce(caller.channelId, storyId, here, since);
    }
    const present = await this.store.present(storyId, since);
    // Each open script asks every 15 seconds anyway; what is told live is a change.
    if (places(before) !== places(present)) this.tell(caller, storyId, present);
    return present;
  }

  /** How long each of these stories' scripts is, in seconds; one with nothing to say is not there. */
  async lengthsOf(channelId: string, storyIds: readonly string[]): Promise<Map<string, number>> {
    const sizes = storyIds.length === 0 ? new Map() : await this.store.scriptSizes(storyIds);
    if (sizes.size === 0) return new Map();
    const readingSpeed = await this.settings.readingSpeed(channelId);
    return new Map(
      [...sizes].flatMap(([id, size]) => {
        const seconds = secondsOf(size, readingSpeed);
        return seconds === undefined ? [] : [[id, seconds] as const];
      }),
    );
  }

  // --- -------------------------------------------------------------------------------------------

  /** The script as it is, if it can be written. A Ready story's is closed: it is what was approved (§3.1). */
  private async open(
    caller: Caller,
    storyId: string,
  ): Promise<{ story: Story; script: Script | undefined }> {
    const story = await storyOf(this.store, caller, storyId);
    if (story.status === 'onair') throw new Conflict(`story ${story.slug} is on air`);
    if (story.status === 'ready') {
      throw new Conflict(`story ${story.slug} is Ready and its script closed; reopen it first`);
    }
    return { story, script: await this.store.script(storyId) };
  }

  /** The paragraph, at the version its writer read; otherwise the answer carries the one there is. */
  private async at(script: Script | undefined, id: string, version: number): Promise<Paragraph> {
    const paragraph = script?.paragraphs.find((p) => p.id === id);
    if (paragraph === undefined) throw new NotFound(`paragraph ${id}`);
    if (paragraph.version !== version) {
      throw new Conflict(`this paragraph was changed meanwhile, by ${paragraph.updatedBy}`, {
        current: await this.view(paragraph),
      });
    }
    return paragraph;
  }

  private async save(
    caller: Caller,
    story: Story,
    before: Script | undefined,
    paragraphs: Paragraph[],
  ): Promise<void> {
    if (paragraphs.length > MAX_PARAGRAPHS) {
      throw new ValidationError(`a script has at most ${MAX_PARAGRAPHS} paragraphs`);
    }
    if (paragraphs.reduce((sum, p) => sum + p.text.length, 0) > MAX_SCRIPT_TEXT) {
      throw new ValidationError(`a script has at most ${MAX_SCRIPT_TEXT} characters`);
    }
    const after: Script = {
      storyId: story.id,
      channelId: story.channelId,
      paragraphs,
      version: (before?.version ?? 0) + 1,
    };
    await this.writer.commit(caller, [
      // So that an approval and a save never both land: one of them is read again.
      { kind: 'held-story', story },
      { kind: 'script', story, ...(before !== undefined ? { before } : {}), after },
    ]);
  }

  private async view(p: Paragraph): Promise<ParagraphView> {
    return paragraphView(p, await this.settings.readingSpeed(p.channelId));
  }

  private presentSince(): string {
    return new Date(this.now().getTime() - PRESENT_FOR_MS).toISOString();
  }

  private tell(caller: Caller, storyId: string, present: Presence[]): void {
    if (this.publishLive === undefined) return;
    const payload = { storyId, present } satisfies EventPayloads['story.presence'];
    const envelope = this.writer.envelope(caller, 'story.presence', payload);
    // Best effort: a lost one is made good by the next "I am here".
    void this.publishLive({
      id: envelope.messageId,
      subject: liveSubjectFor(caller.channelId, 'story.presence'),
      body: envelope,
    }).catch(() => undefined);
  }
}

/** Who is where, without when. */
const places = (present: readonly Presence[]): string =>
  JSON.stringify(present.map((p) => [p.userId, p.sessionId, p.paragraphId]));

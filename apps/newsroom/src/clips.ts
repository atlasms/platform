// MAM's word on the media in scripts: taking it off the bus, and judging clips by it.

import { envelopeShapeErrors, validatePayload, type Envelope } from '@atlas/contracts';
import type { Broker, Message, Subscription } from '@atlas/messaging';
import { Conflict, ValidationError } from '@atlas/service-kit';
import { afterEvent, issueOf, MEDIA_EVENTS, type ClipIssue } from './media.ts';
import { slotEnd } from './rundown.ts';
import type { NewsroomStore } from './store.ts';
import type { Story } from './story.ts';

export type MediaOutcome = 'applied' | 'unchanged' | 'duplicate' | 'ignored';

export class Clips {
  private readonly store: NewsroomStore;
  private readonly now: () => Date;

  constructor({ store, now }: { store: NewsroomStore; now: () => Date }) {
    this.store = store;
    this.now = now;
  }

  /**
   * One event of an asset into the record of it. The mark that it was seen and the record commit
   * together, and the record is read locked, so that two replicas with two events of one asset do
   * not each apply theirs over the same old record. What is not an envelope is thrown, and
   * dead-lettered in the end, never skipped.
   */
  async apply(msg: Message): Promise<MediaOutcome> {
    const refuse = (errors: readonly { path: string; message: string }[]) => {
      const why = errors.map((e) => `${e.path} ${e.message}`).join('; ');
      return new ValidationError(`message ${msg.id} on ${msg.subject}: ${why}`);
    };
    const shape = envelopeShapeErrors(msg.body);
    if (!shape.valid) throw refuse(shape.errors);
    const envelope = msg.body as Envelope<{ assetId: string }>;
    if (!MEDIA_EVENTS.includes(envelope.type)) return 'ignored';
    const check = validatePayload(envelope.type, envelope.payload);
    if (!check.valid) throw refuse(check.errors);

    const { assetId } = envelope.payload;
    return await this.store.transaction(async (tx) => {
      if (!(await tx.markSeen(msg.id))) return 'duplicate';
      const current = await tx.mediaForUpdate(assetId);
      if (current !== undefined && current.channelId !== envelope.channelId) {
        throw new Conflict(
          `asset ${assetId} is ${current.channelId}'s, and ${envelope.channelId} spoke of it`,
        );
      }
      const next = afterEvent(current, envelope);
      if (next === undefined) return 'unchanged';
      if (!(await tx.putMedia(next, current !== undefined))) {
        // Made by another replica since it was looked for: redelivered, this one is read over it.
        throw new Conflict(`the record of ${assetId} was made meanwhile; again`);
      }
      return 'applied';
    });
  }

  /**
   * What cannot air in each of these stories, in script order; a story where everything can is not
   * there. A story in a rundown is judged by the end of its slot, and one in none by now.
   */
  async issuesIn(stories: readonly Story[]): Promise<Map<string, ClipIssue[]>> {
    const clips = stories.length === 0 ? [] : await this.store.clips(stories.map((s) => s.id));
    if (clips.length === 0) return new Map();
    const withClips = new Set(clips.map((c) => c.storyId));
    const rundownIds = stories.flatMap((s) =>
      s.rundownId !== undefined && withClips.has(s.id) ? [s.rundownId] : [],
    );
    const [media, rundowns] = await Promise.all([
      this.store.media([...new Set(clips.flatMap((c) => c.mediaRef?.assetId ?? []))]),
      this.store.rundownsById([...new Set(rundownIds)]),
    ]);
    const states = new Map(media.map((m) => [m.assetId, m]));
    const ends = new Map(rundowns.map((r) => [r.id, slotEnd(r)]));
    const now = this.now();
    const until = new Map(stories.map((s) => [s.id, ends.get(s.rundownId ?? '') ?? now]));

    const issues = new Map<string, ClipIssue[]>();
    for (const clip of clips) {
      const state = states.get(clip.mediaRef?.assetId ?? '');
      const issue = issueOf(clip, state, { now, until: until.get(clip.storyId) ?? now });
      if (issue === undefined) continue;
      issues.set(clip.storyId, [...(issues.get(clip.storyId) ?? []), issue]);
    }
    return issues;
  }
}

/**
 * Every asset event on one subscription, not one for each type: each subscription is a cursor of its
 * own, and an approval and the edit after it on two would be applied in whatever order they ran.
 */
export const MEDIA_EVENTS_PATTERN = 'atlas.*.asset.*';

export function startMediaConsumer(options: {
  broker: Broker;
  clips: Clips;
  maxAttempts?: number;
  onHandled?: (subject: string, outcome: MediaOutcome) => void;
  onError?: (err: unknown, msg: Message) => void;
}): Subscription {
  return options.broker.subscribe(
    MEDIA_EVENTS_PATTERN,
    async (msg) => {
      try {
        options.onHandled?.(msg.subject, await options.clips.apply(msg));
      } catch (err) {
        options.onError?.(err, msg);
        throw err;
      }
    },
    { maxAttempts: options.maxAttempts ?? 5 },
  );
}

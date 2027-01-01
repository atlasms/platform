// The wires (newsroom.md §6.3): keeping what the feeds bring, and finding it.

import type { EventPayloads } from '@atlas/contracts';
import type { Message } from '@atlas/messaging';
import { NotFound, ValidationError } from '@atlas/service-kit';
import { authorize, type Caller } from './caller.ts';
import { eventIn } from './events.ts';
import { cursorOf, pageSize, parseCursor, type Page } from './page.ts';
import type { FoundWire, NewsroomStore, WireQuery } from './store.ts';
import { sortedAt, wireFrom, type WireView } from './wire.ts';
import type { Writer } from './writer.ts';

/** `refused`: told to Integration, whose delivery log says why. `ignored`: it was not for us. */
export type WireOutcome = 'kept' | 'refused' | 'duplicate' | 'ignored';

/** Every channel's. Most are assets, MAM's to make. */
export const FEED_ITEMS_PATTERN = 'atlas.*.feed.item.received';

const viewOf = ({ wire, newerId }: FoundWire): WireView => ({
  ...wire,
  ...(newerId !== undefined ? { newerId } : {}),
});

export class Wires {
  private readonly store: NewsroomStore;
  private readonly writer: Writer;

  constructor({ store, writer }: { store: NewsroomStore; writer: Writer }) {
    this.store = store;
    this.writer = writer;
  }

  /**
   * An item whose feed targets a wire, kept under the id Integration minted for it. The mark that the
   * message was seen commits with the item, or with the refusal: one that cannot be kept would not be
   * the next time either, so it is answered and not retried.
   */
  async take(msg: Message): Promise<WireOutcome> {
    const event = eventIn<EventPayloads['feed.item.received']>(msg, ['feed.item.received']);
    if (event?.payload.targetType !== 'wire') return 'ignored';
    const { channelId, payload: item } = event;
    const wireId = item.mappedWireId;
    if (wireId === undefined) {
      throw new ValidationError(`message ${msg.id} is for a wire and says no mappedWireId`);
    }
    const author = {
      channelId,
      correlationId: event.correlationId ?? event.messageId,
      causationId: event.messageId,
    };
    const made = wireFrom(channelId, wireId, item);
    return await this.writer.retrying(async () => {
      if ('problems' in made) {
        const { feedId, runId, itemId } = item;
        const refusal = {
          feedId,
          ...(runId !== undefined ? { runId } : {}),
          itemId,
          problems: made.problems,
        } satisfies EventPayloads['feed.item.rejected'];
        const said = this.writer.record(author, 'feed.item.rejected', refusal);
        return (await this.writer.commit(author, [], { seen: msg.id, saying: [said] }))
          ? 'refused'
          : 'duplicate';
      }
      // Announced once: under this id there is only what an earlier delivery of it left.
      if ((await this.store.wire(wireId)) !== undefined) return 'duplicate';
      return (await this.writer.commit(author, [{ kind: 'wire', after: made.wire }], {
        seen: msg.id,
      }))
        ? 'kept'
        : 'duplicate';
    });
  }

  async list(
    caller: Caller,
    query: Omit<WireQuery, 'limit' | 'after'> & { after?: string; limit?: number } = {},
  ): Promise<Page<WireView>> {
    authorize(caller, 'news:read');
    const { after, limit: asked, ...filter } = query;
    const limit = pageSize(asked);
    const found = await this.store.wires(caller.channelId, {
      ...filter,
      ...(after !== undefined ? { after: parseCursor(after) } : {}),
      limit,
    });
    const last = found.at(-1)?.wire;
    return {
      items: found.map(viewOf),
      ...(found.length === limit && last
        ? { nextCursor: cursorOf({ at: sortedAt(last), id: last.id }) }
        : {}),
    };
  }

  async get(caller: Caller, id: string): Promise<WireView> {
    authorize(caller, 'news:read');
    return viewOf(await this.found(caller, id));
  }

  /** Another channel's is "not found", as everywhere. */
  async found(caller: Caller, id: string): Promise<FoundWire> {
    const found = await this.store.wire(id);
    if (found?.wire.channelId !== caller.channelId) throw new NotFound(`wire item ${id}`);
    return found;
  }
}

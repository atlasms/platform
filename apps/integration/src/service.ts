// What Integration does (EP-32.1: the inbound feed registry; integration-feeds.md §13.1).
//
// Every write follows the platform's three rules in ONE transaction: the row, compare-and-set on
// `version` for a replace, and `audit.recorded` with the field-level delta (AGENTS.md §5.4, §5.6).
// Authorization is `canEnforce` — never lenient `can()` — with the channel in the context: a
// predicate the context cannot answer must refuse, not widen the grant.

import {
  buildEnvelope,
  delta,
  subjectFor,
  ulid,
  validatePayload,
  type Envelope,
  type EventPayloads,
} from '@atlas/contracts';
import type { OutboxRecord } from '@atlas/messaging';
import { canEnforce, type EffectivePolicy } from '@atlas/policy';
import { Conflict, Forbidden, NotFound, ValidationError } from '@atlas/service-kit';
import type { FeedFormat, InboundFeed, InboundFeedInput } from './feed.ts';
import {
  DocumentError,
  parseDocument,
  runMapping,
  type FeedMapping,
  type MappingRun,
} from './mapping.ts';
import type { IntegrationStore } from './store.ts';

export interface ServiceCaller {
  userId: string;
  channelId: string;
  policy: EffectivePolicy;
  correlationId?: string;
}

export interface IntegrationServiceOptions {
  store: IntegrationStore;
  now?: () => Date;
  /** Trace context captured into the event where it is created (EP-13.3). */
  traceHeaders?: () => Record<string, string> | undefined;
}

/** The catalogue's `feed` resource (authorization-model §3). `run` is EP-32.4's. */
export type FeedPermission = 'feed:read' | 'feed:admin';

export class IntegrationService {
  private readonly store: IntegrationStore;
  private readonly now: () => Date;
  private readonly traceHeaders: () => Record<string, string> | undefined;

  constructor(options: IntegrationServiceOptions) {
    this.store = options.store;
    this.now = options.now ?? (() => new Date());
    this.traceHeaders = options.traceHeaders ?? (() => undefined);
  }

  // --- inbound feeds -----------------------------------------------------------------------------

  async listInboundFeeds(caller: ServiceCaller): Promise<InboundFeed[]> {
    this.authorize(caller, 'feed:read');
    return this.store.inboundFeeds(caller.channelId);
  }

  async getInboundFeed(caller: ServiceCaller, id: string): Promise<InboundFeed> {
    this.authorize(caller, 'feed:read');
    return this.feedIn(caller, id);
  }

  async createInboundFeed(caller: ServiceCaller, input: InboundFeedInput): Promise<InboundFeed> {
    this.authorize(caller, 'feed:admin');
    const at = this.now().toISOString();
    const feed = record(input, {
      id: ulid(),
      channelId: caller.channelId,
      version: 1,
      createdBy: caller.userId,
      createdAt: at,
      updatedAt: at,
    });
    await this.store.transaction(async (tx) => {
      // A fresh ULID cannot collide; a `false` here is a broken store, not a user error.
      if (!(await tx.putInboundFeed(feed))) throw new Error(`feed id ${feed.id} already exists`);
      await tx.enqueue(this.audit(caller, 'feed.created', undefined, feed));
    });
    return feed;
  }

  /**
   * Replace the whole definition over the version the caller read. A stale write is a 409 naming
   * the version it is at — never a silent overwrite of another administrator's change.
   */
  async replaceInboundFeed(
    caller: ServiceCaller,
    id: string,
    input: InboundFeedInput & { version: number },
  ): Promise<InboundFeed> {
    this.authorize(caller, 'feed:admin');
    const before = await this.feedIn(caller, id);
    const { version, ...fields } = input;
    const after = record(fields, {
      id,
      channelId: before.channelId,
      version: version + 1,
      createdBy: before.createdBy,
      createdAt: before.createdAt,
      updatedAt: this.now().toISOString(),
    });
    const replaced = await this.store.transaction(async (tx) => {
      if (!(await tx.putInboundFeed(after, version))) return false;
      await tx.enqueue(this.audit(caller, 'feed.replaced', before, after));
      return true;
    });
    if (!replaced) {
      // Re-read OUTSIDE the transaction (never read back inside one — AGENTS.md §6) to say where
      // it is now; the write was refused either way.
      const current = await this.store.inboundFeed(id);
      throw new Conflict(
        `feed ${id} is at version ${current?.version ?? before.version}, not ${version} — re-read it and apply the change again`,
      );
    }
    return after;
  }

  /**
   * Run a mapping over a pasted sample and answer the first items as they would be mapped, each
   * with its problems (integration-feeds.md §6.2). Writes nothing; `feed:admin`, because it is
   * authoring. A sample that does not parse is a 422 — the whole document, not an item.
   */
  async previewMapping(
    caller: ServiceCaller,
    request: { format: FeedFormat; mapping: FeedMapping; sample: string },
    limit: number,
  ): Promise<MappingRun & { shown: number }> {
    this.authorize(caller, 'feed:admin');
    let document: unknown;
    try {
      document = parseDocument(request.sample, request.format);
    } catch (err) {
      if (err instanceof DocumentError) throw new ValidationError(`sample: ${err.message}`);
      throw err;
    }
    const run = runMapping(document, request.format, request.mapping, limit);
    return { ...run, shown: run.items.length };
  }

  // --- helpers -------------------------------------------------------------------------------------

  /** Another channel's feed is "not found", not "forbidden": a 403 would confirm it exists. */
  private async feedIn(caller: ServiceCaller, id: string): Promise<InboundFeed> {
    const feed = await this.store.inboundFeed(id);
    if (!feed || feed.channelId !== caller.channelId) throw new NotFound(`feed ${id}`);
    return feed;
  }

  /**
   * `feed:admin` implies reading (configuration §8: read is implied by the admin grant), so an
   * administrator is never shown a registry they can write but not list.
   */
  private authorize(caller: ServiceCaller, need: FeedPermission): void {
    const context = { type: 'feed', channelId: caller.channelId };
    const permissions: FeedPermission[] =
      need === 'feed:read' ? ['feed:read', 'feed:admin'] : ['feed:admin'];
    const allowed = permissions.some((p) => canEnforce(caller.policy, p, context).allowed);
    if (!allowed) throw new Forbidden(`${need} required in channel ${caller.channelId}`);
  }

  private audit(
    caller: ServiceCaller,
    action: string,
    before: InboundFeed | undefined,
    after: InboundFeed,
  ): OutboxRecord {
    return this.event(caller, after.channelId, 'audit.recorded', {
      entityType: 'feed',
      entityId: after.id,
      revision: after.version,
      action,
      origin: { service: 'integration' },
      delta: delta(
        before as unknown as Record<string, unknown> | undefined,
        after as unknown as Record<string, unknown>,
      ),
    } satisfies EventPayloads['audit.recorded']);
  }

  private event(
    caller: ServiceCaller,
    channelId: string,
    type: string,
    payload: object,
  ): OutboxRecord {
    const check = validatePayload(type, payload);
    if (!check.valid) {
      throw new ValidationError(
        `${type} payload does not match its schema: ${check.errors.map((e) => `${e.path} ${e.message}`).join('; ')}`,
      );
    }
    const envelope: Envelope = buildEnvelope({
      type,
      channelId,
      payload: payload as Record<string, unknown>,
      actor: { kind: 'user', id: caller.userId },
      ...(caller.correlationId !== undefined ? { correlationId: caller.correlationId } : {}),
    });
    const headers = this.traceHeaders();
    return {
      id: envelope.messageId,
      message: {
        id: envelope.messageId,
        subject: subjectFor(channelId, type),
        body: envelope,
        ...(headers !== undefined ? { headers } : {}),
      },
    };
  }
}

/** A parsed mapping, copied row by row — the stored record shares nothing with the request. */
function cloneMapping(mapping: FeedMapping): FeedMapping {
  return {
    items: mapping.items,
    fields: mapping.fields.map((row) => ({
      source: row.source,
      target: row.target,
      ...(row.transform !== undefined ? { transform: { ...row.transform } } : {}),
    })),
  };
}

/** The stored record, field by field from the parsed input — never a spread of a request body. */
function record(
  input: InboundFeedInput,
  meta: Pick<InboundFeed, 'id' | 'channelId' | 'version' | 'createdBy' | 'createdAt' | 'updatedAt'>,
): InboundFeed {
  return {
    id: meta.id,
    channelId: meta.channelId,
    name: input.name,
    ...(input.description !== undefined ? { description: input.description } : {}),
    format: input.format,
    source: { url: input.source.url },
    ...(input.mapping !== undefined ? { mapping: cloneMapping(input.mapping) } : {}),
    enabled: input.enabled,
    version: meta.version,
    createdBy: meta.createdBy,
    createdAt: meta.createdAt,
    updatedAt: meta.updatedAt,
  };
}

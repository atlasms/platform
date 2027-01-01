// What Integration does (EP-32.1: the inbound feed registry; integration-feeds.md §13.1).
//
// Every write follows the platform's three rules in ONE transaction: the row, compare-and-set on
// `version` for a replace, and `audit.recorded` with the field-level delta (AGENTS.md §5.4, §5.6).
// Authorization is `canEnforce` — never lenient `can()` — with the channel in the context: a
// predicate the context cannot answer must refuse, not widen the grant.

import {
  airingOf,
  notPublishing,
  webRecord,
  withdrawAtOf,
  type PublicationSource,
  type PublicationState,
  type WebPublication,
} from './web.ts';
import { resolveWeb, type EpgCategory, type WebFields } from './epg.ts';
import { randomBytes } from 'node:crypto';
import {
  WEB_SECRET_PREFIX,
  webTargetView,
  type WebTarget,
  type WebTargetInput,
  type WebTargetView,
} from './web-target.ts';
import {
  destinationOf,
  documentHash,
  newPushSecret,
  pushView,
  PUSH_CHECK_MS,
  PUSH_LEASE_MS,
  PUSH_MAX_ATTEMPTS,
  retryDelayMs,
  signPush,
  type PushState,
  type PushStateView,
} from './push.ts';
import {
  AssetSourceError,
  CUSTOM_ASSETS_MAX,
  renderCustom,
  scheduleRecords,
  type AssetSource,
  type CustomFeed,
} from './custom.ts';
import {
  buildEnvelope,
  delta,
  envelopeShapeErrors,
  subjectFor,
  ulid,
  validatePayload,
  type Envelope,
  type EventPayloads,
} from '@atlas/contracts';
import type { Message, OutboxRecord } from '@atlas/messaging';
import { canEnforce, type EffectivePolicy } from '@atlas/policy';
import { StaleSetting } from '@atlas/data';
import { addDuration, type SettingValue } from '@atlas/reference';
import {
  AppError,
  Conflict,
  Forbidden,
  NotFound,
  Unauthorized,
  Unavailable,
  ValidationError,
} from '@atlas/service-kit';
import type { SettingView, SettingsView, SettingWrite } from '@atlas/settings';
import {
  allowlistOf,
  FetchFailure,
  guardedFetch,
  guardedPost,
  type EgressOptions,
  type Fetched,
} from './egress.ts';
import {
  LEASE_MS,
  MAX_ATTEMPTS,
  NEW_ITEMS_PER_RUN,
  RETRY_DELAYS_MS,
  deliveryOf,
  type DeliveryCounts,
  type DeliveryQuery,
  type FeedDelivery,
  type FeedItem,
  type FeedRun,
} from './run.ts';
import { integrationSettingsAdmin } from './settings.ts';
import {
  decodeReceiptCursor,
  encodeReceiptCursor,
  RECEIPT_PRUNE_EVERY_MS,
  RECEIPT_RETENTION_DEFAULT,
  type DeliveryReceipt,
  type ReceiptPage,
  type ReceiptQuery,
} from './receipt.ts';
import type { FeedFormat, InboundFeed, InboundFeedInput } from './feed.ts';
import {
  DocumentError,
  parseDocument,
  runMapping,
  type FeedMapping,
  type MappedItem,
  type MappingRun,
  type TargetType,
} from './mapping.ts';
import { FEED_TEMPLATES, type FeedTemplate } from './templates.ts';
import type { IntegrationStore, IntegrationTx } from './store.ts';
import { buildEpg, toXmltv } from './epg-build.ts';
import { toHbbtvLauncher } from './hbbtv.ts';
import { toTvAnytime } from './tv-anytime.ts';
import {
  hashSecret,
  MAX_LIVE_KEYS,
  newSecret,
  prefixOf,
  secretMatches,
  SLUG,
  viewOf,
  type FeedKey,
  type FeedKeyView,
  type IssuedFeedKey,
  type OutboundFeed,
  type OutboundFeedInput,
} from './outbound.ts';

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
  /**
   * How a run fetches its source — `guardedFetch` with the deployment's allowlist. A TEST replaces
   * the resolver or the address check to reach a local server; `main.ts` passes nothing.
   */
  egress?: Omit<EgressOptions, 'allowlist'>;
  /** A run's outcome, for the log and the metrics (main.ts). */
  onRunFinished?: (run: FeedRun) => void;
  /**
   * Where an asset feed's assets come from (§13.17): MAM, read as Integration's service principal
   * (ADR-0013). Absent: every asset feed is a 409, not configured. A schedule feed needs none.
   */
  assets?: AssetSource;
}

/** A page of a feed's delivery log (EP-32.6). */
export interface DeliveryPage {
  items: FeedDelivery[];
  /** The feed's items (of the run, when one is asked for) in each status — the page's filter aside. */
  counts: DeliveryCounts;
  /** Pass as `cursor` for the next page; absent on the last. */
  next?: string;
}

/** How long a built asset document is reused (§13.17): a partner's copy may be kept that long anyway. */
export const CUSTOM_CACHE_MS = 60_000;

/** What a pull serves: the body and how it may be cached, and the broadcast days it read. */
interface Served {
  contentType: string;
  cacheControl: string;
  body: string;
  /**
   * The body without what changes on every build (a custom document's `generatedAt`): what a push
   * compares to decide whether the document CHANGED (§13.18). Absent: the body is already stable.
   */
  stableBody?: string;
  /** The broadcast days read, for a feed that reads days. */
  from?: string;
  to?: string;
}

/** What recording one of MAM's answers did — `skipped`: not an item a feed announced. */
export type DeliveryOutcome = 'settled' | 'duplicate' | 'skipped';

/** The delivery log's cursor: the last item's `(firstSeenAt, itemKey)`, opaque to the client. */
export const encodeCursor = (item: FeedItem): string =>
  Buffer.from(JSON.stringify([item.firstSeenAt, item.itemKey])).toString('base64url');

export function decodeCursor(cursor: string): NonNullable<DeliveryQuery['before']> {
  try {
    const value: unknown = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8'));
    if (
      Array.isArray(value) &&
      value.length === 2 &&
      typeof value[0] === 'string' &&
      typeof value[1] === 'string'
    ) {
      return { firstSeenAt: value[0], itemKey: value[1] };
    }
  } catch {
    // answered below
  }
  throw new ValidationError('cursor is not one this service gave');
}

/** What one worker tick did. */
export type WorkOutcome = 'idle' | 'lost' | FeedRun['state'];

/** The catalogue's `feed` resource (authorization-model §3). */
export type FeedPermission = 'feed:read' | 'feed:run' | 'feed:admin';

export class IntegrationService {
  private readonly store: IntegrationStore;
  private readonly now: () => Date;
  private readonly assetSource: AssetSource | undefined;
  private readonly traceHeaders: () => Record<string, string> | undefined;
  private readonly egress: Omit<EgressOptions, 'allowlist'>;
  private readonly onRunFinished: (run: FeedRun) => void;

  constructor(options: IntegrationServiceOptions) {
    this.store = options.store;
    this.now = options.now ?? (() => new Date());
    this.traceHeaders = options.traceHeaders ?? (() => undefined);
    this.egress = options.egress ?? {};
    this.onRunFinished = options.onRunFinished ?? (() => undefined);
    this.assetSource = options.assets;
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

  // --- outbound feeds and their keys (EP-37.4; integration-feeds.md §13.8) ----------------------

  async listOutboundFeeds(caller: ServiceCaller): Promise<OutboundFeed[]> {
    this.authorize(caller, 'feed:read');
    return this.store.outboundFeeds(caller.channelId);
  }

  async getOutboundFeed(caller: ServiceCaller, id: string): Promise<OutboundFeed> {
    this.authorize(caller, 'feed:read');
    return this.feedOut(caller, id);
  }

  /**
   * Define an outbound feed. Its slug is unique across the deployment — `/pub/{slug}` names no
   * channel — so a taken slug is a 409 whichever channel holds it. That says a slug is in use
   * somewhere, and nothing else: not whose, not what it serves.
   */
  async createOutboundFeed(caller: ServiceCaller, input: OutboundFeedInput): Promise<OutboundFeed> {
    this.authorize(caller, 'feed:admin');
    const at = this.now().toISOString();
    const feed = outboundRecord(input, {
      id: ulid(),
      channelId: caller.channelId,
      version: 1,
      createdBy: caller.userId,
      createdAt: at,
      updatedAt: at,
    });
    const created = await this.store.transaction(async (tx) => {
      if (!(await tx.putOutboundFeed(feed))) return false;
      await tx.enqueue(this.audit(caller, 'feed.created', undefined, feed));
      return true;
    });
    if (!created) throw new Conflict(`slug ${feed.slug} is taken — choose another`);
    return feed;
  }

  /** Replace over the version read, as inbound. The slug is fixed: partners hold URLs with it. */
  async replaceOutboundFeed(
    caller: ServiceCaller,
    id: string,
    input: OutboundFeedInput & { version: number },
  ): Promise<OutboundFeed> {
    this.authorize(caller, 'feed:admin');
    const before = await this.feedOut(caller, id);
    const { version, ...fields } = input;
    if (fields.slug !== before.slug) {
      throw new ValidationError(
        `slug: is fixed at creation (${before.slug}) — partners hold URLs with it; define a new feed for a new URL`,
        { problems: [`slug: is fixed at creation (${before.slug})`] },
      );
    }
    const after = outboundRecord(fields, {
      id,
      channelId: before.channelId,
      version: version + 1,
      createdBy: before.createdBy,
      createdAt: before.createdAt,
      updatedAt: this.now().toISOString(),
    });
    const replaced = await this.store.transaction(async (tx) => {
      if (!(await tx.putOutboundFeed(after, version))) return false;
      await tx.enqueue(this.audit(caller, 'feed.replaced', before, after));
      return true;
    });
    if (!replaced) {
      const current = await this.store.outboundFeed(id);
      throw new Conflict(
        `feed ${id} is at version ${current?.version ?? before.version}, not ${version} — re-read it and apply the change again`,
      );
    }
    return after;
  }

  /** A feed's keys, revoked ones too, newest first — never a secret, never a hash. */
  async listFeedKeys(caller: ServiceCaller, feedId: string): Promise<FeedKeyView[]> {
    this.authorize(caller, 'feed:admin');
    await this.feedOut(caller, feedId);
    return (await this.store.feedKeys(feedId)).map(viewOf);
  }

  /**
   * Issue a key. The secret is in THIS answer and nowhere else: what is stored is its hash, and the
   * audit names the key by id and prefix. A feed holds at most MAX_LIVE_KEYS live keys.
   */
  async issueFeedKey(
    caller: ServiceCaller,
    feedId: string,
    request: { label?: string },
  ): Promise<IssuedFeedKey> {
    this.authorize(caller, 'feed:admin');
    const feed = await this.feedOut(caller, feedId);
    const live = (await this.store.feedKeys(feedId)).filter((k) => k.revokedAt === undefined);
    if (live.length >= MAX_LIVE_KEYS) {
      throw new Conflict(
        `feed ${feedId} holds ${live.length} live keys, the most it may — revoke one first`,
      );
    }
    const secret = newSecret();
    const key: FeedKey = {
      id: ulid(),
      feedId,
      channelId: feed.channelId,
      prefix: prefixOf(secret),
      hash: hashSecret(secret),
      ...(request.label !== undefined ? { label: request.label } : {}),
      createdBy: caller.userId,
      createdAt: this.now().toISOString(),
    };
    await this.store.transaction(async (tx) => {
      await tx.insertFeedKey(key);
      await tx.enqueue(this.keyAudit(caller, 'feed-key.issued', 1, undefined, viewOf(key)));
    });
    return { key: viewOf(key), secret };
  }

  /** Revoke a key at once: the next pull with it is refused. Revoking twice is a 409. */
  async revokeFeedKey(caller: ServiceCaller, feedId: string, keyId: string): Promise<FeedKeyView> {
    this.authorize(caller, 'feed:admin');
    await this.feedOut(caller, feedId);
    const key = await this.store.feedKey(keyId);
    if (!key || key.feedId !== feedId) throw new NotFound(`key ${keyId}`);
    const at = this.now().toISOString();
    const after: FeedKey = { ...key, revokedBy: caller.userId, revokedAt: at };
    const revoked = await this.store.transaction(async (tx) => {
      if (!(await tx.revokeFeedKey(keyId, at, caller.userId))) return false;
      await tx.enqueue(this.keyAudit(caller, 'feed-key.revoked', 2, viewOf(key), viewOf(after)));
      return true;
    });
    if (!revoked) throw new Conflict(`key ${keyId} is already revoked`);
    return viewOf(after);
  }

  /**
   * The feed a pull may read: the slug names an ENABLED feed and the secret is one of its LIVE keys.
   * `undefined` for every way it is not — unknown slug, disabled feed, wrong or revoked key — so the
   * public endpoint (EP-37.5) answers them all alike and tells a prober nothing. Every live key's
   * hash is compared, in constant time each, whichever matches.
   */
  async authenticateFeedKey(
    slug: string,
    secret: string,
  ): Promise<{ feed: OutboundFeed; keyId: string } | undefined> {
    if (!SLUG.test(slug)) return undefined;
    const feed = await this.store.outboundFeedBySlug(slug);
    if (!feed || !feed.enabled) return undefined;
    let match: string | undefined;
    for (const key of await this.store.feedKeys(feed.id)) {
      if (key.revokedAt === undefined && secretMatches(secret, key.hash)) match = key.id;
    }
    return match === undefined ? undefined : { feed, keyId: match };
  }

  /**
   * A partner's PULL (EP-37.5; integration-feeds §13.11): `/pub/{slug}` with the feed's API key —
   * the only credential; there is no user. Every way the key does not open the feed (no key, a wrong
   * or revoked one, an unknown slug, a disabled feed) is the SAME 401, so a prober learns nothing.
   * What it serves is the feed's kind: the EPG as XMLTV (37.8) or TV-Anytime (37.9) over broadcast
   * days `[from, to]` (default: today and six days on, UTC; at most PULL_MAX_DAYS), or the HbbTV
   * launcher at this moment (37.11). Custom shapes answer 404 until they are built.
   */
  async pull(
    slug: string,
    secret: string | undefined,
    range: { from?: string; to?: string },
    request: { method?: 'GET' | 'HEAD'; correlationId?: string } = {},
  ): Promise<{ contentType: string; body: string; cacheControl: string }> {
    const opened = secret === undefined ? undefined : await this.authenticateFeedKey(slug, secret);
    if (!opened) throw new Unauthorized('a valid key for this feed is required');
    const { feed, keyId } = opened;
    // Every pull the key OPENED is a receipt (EP-37.7; §13.15), whatever it answered.
    const receipt = (fields: Pick<DeliveryReceipt, 'status'> & Partial<DeliveryReceipt>) =>
      this.store.transaction((tx) =>
        tx.insertReceipt({
          id: ulid(),
          feedId: feed.id,
          channelId: feed.channelId,
          kind: 'pull',
          at: this.now().toISOString(),
          keyId,
          method: request.method ?? 'GET',
          ...(request.correlationId !== undefined ? { correlationId: request.correlationId } : {}),
          ...fields,
        }),
      );

    let served: Served;
    try {
      served = await this.serve(feed, range);
    } catch (err) {
      const status = err instanceof AppError ? err.status : 500;
      // Best-effort HERE only: the partner is answered with an error whatever happens, and a
      // receipt that cannot be written must not replace the reason they are given with its own.
      await receipt({ status, detail: (err as Error).message }).catch(() => undefined);
      throw err;
    }
    // Written before the answer is sent, or there is no answer: a document with no receipt would
    // make "every pull is a receipt" false the first time the database refused the write.
    await receipt({
      status: 200,
      ...(served.from !== undefined ? { from: served.from } : {}),
      ...(served.to !== undefined ? { to: served.to } : {}),
      ...(request.method === 'HEAD' ? {} : { bytes: Buffer.byteLength(served.body, 'utf8') }),
    });
    return {
      contentType: served.contentType,
      body: served.body,
      cacheControl: served.cacheControl,
    };
  }

  /**
   * What a feed's kind serves (§13.11, §13.16, §13.17): XMLTV and TV-Anytime over broadcast days,
   * the launcher at this moment, a custom feed's picked fields from MAM or the schedule.
   */
  private async serve(feed: OutboundFeed, range: { from?: string; to?: string }): Promise<Served> {
    const now = this.now();
    if (feed.kind === 'epg-xmltv' || feed.kind === 'epg-tv-anytime') {
      // The authority first: a feed that cannot be served is refused before anything is read.
      const authority = feed.kind === 'epg-tv-anytime' ? await this.tvaAuthority() : undefined;
      const { from, to } = pullRange(range, now);
      const programmes = await this.programmes(feed.channelId, from, to);
      const channel = { id: feed.channelId, name: feed.channelId };
      return {
        contentType: 'application/xml; charset=utf-8',
        cacheControl: 'private, max-age=60',
        body:
          authority === undefined
            ? toXmltv([{ id: channel.id, displayName: channel.name }], programmes)
            : toTvAnytime([channel], programmes, { authority }),
        from,
        to,
      };
    }
    if (feed.kind === 'hbbtv-launcher') {
      // Yesterday to tomorrow: a programme that began before midnight is still "now", and the first
      // after midnight can be "next". No range is taken — a launcher asks for this moment.
      const day = (offset: number) =>
        new Date(now.getTime() + offset * 86_400_000).toISOString().slice(0, 10);
      const [from, to] = [day(-1), day(1)];
      const [programmes, categories] = await Promise.all([
        this.programmes(feed.channelId, from, to),
        this.store.epgCategories(feed.channelId),
      ]);
      const document = toHbbtvLauncher({
        channelId: feed.channelId,
        at: now,
        programmes,
        apps: feed.launcher?.apps ?? [],
        categories,
      });
      return {
        contentType: 'application/json; charset=utf-8',
        // A launcher polls, and now/next changes at every junction.
        cacheControl: 'private, max-age=15',
        body: JSON.stringify(document),
        from,
        to,
      };
    }
    if (feed.kind === 'custom' && feed.custom !== undefined)
      return this.serveCustom(feed, feed.custom, range);
    throw new NotFound(`feed ${feed.slug} serves ${feed.kind}, which is not served yet`);
  }

  /** Built asset documents, per feed and version, for CUSTOM_CACHE_MS (§13.17). */
  private readonly customCache = new Map<
    string,
    { at: number; contentType: string; body: string; stableBody: string }
  >();

  /**
   * A custom feed (§13.17). A schedule source is built from the programmes Integration holds. An
   * asset source is read from MAM as the service principal — a 409 when that is not configured, a
   * 503 when IAM or MAM refuses or fails — and the built document is kept for a minute, so however
   * often partners poll, MAM sees one read of a feed a minute per replica.
   */
  private async serveCustom(
    feed: OutboundFeed,
    custom: CustomFeed,
    range: { from?: string; to?: string },
  ): Promise<Served> {
    const now = this.now();
    const cacheControl = 'private, max-age=60';
    if (custom.source.type === 'schedule') {
      const { from, to } = pullRange(range, now);
      const programmes = await this.programmes(feed.channelId, from, to);
      const records = scheduleRecords(programmes);
      const out = renderCustom({ slug: feed.slug, custom }, records, now.toISOString());
      const stableBody = renderCustom({ slug: feed.slug, custom }, records, '').body;
      return { ...out, stableBody, cacheControl, from, to };
    }

    const key = `${feed.id}@${feed.version}`;
    const held = this.customCache.get(key);
    if (held && now.getTime() - held.at < CUSTOM_CACHE_MS) {
      return {
        contentType: held.contentType,
        body: held.body,
        stableBody: held.stableBody,
        cacheControl,
      };
    }
    if (!this.assetSource) {
      throw new Conflict(
        'asset feeds need Integration’s service principal (ADR-0013), which this deployment has not configured',
      );
    }
    let assets: Array<Record<string, unknown>>;
    try {
      assets = await this.assetSource.approvedAssets(
        feed.channelId,
        custom.source.categoryId,
        CUSTOM_ASSETS_MAX,
      );
    } catch (err) {
      if (err instanceof AssetSourceError && err.reason === 'unconfigured') {
        throw new Conflict(err.message);
      }
      throw new Unavailable(
        `the feed's assets could not be read from MAM: ${(err as Error).message}`,
      );
    }
    const out = renderCustom({ slug: feed.slug, custom }, assets, now.toISOString());
    const stableBody = renderCustom({ slug: feed.slug, custom }, assets, '').body;
    this.customCache.set(key, { at: now.getTime(), ...out, stableBody });
    // Bounded: one entry per feed version, and old versions are dropped as they are replaced.
    for (const k of this.customCache.keys()) {
      if (k.startsWith(`${feed.id}@`) && k !== key) this.customCache.delete(k);
    }
    return { ...out, stableBody, cacheControl };
  }

  // --- the web connector's sites (EP-37.10 part 2; §13.19) ------------------------------------------

  /** A channel's sites, by name — never a secret (`feed:read`). */
  async listWebTargets(caller: ServiceCaller): Promise<WebTargetView[]> {
    this.authorize(caller, 'feed:read');
    return (await this.store.webTargets(caller.channelId)).map(webTargetView);
  }

  async getWebTarget(caller: ServiceCaller, id: string): Promise<WebTargetView> {
    this.authorize(caller, 'feed:read');
    return webTargetView(await this.webTargetIn(caller, id));
  }

  /** A new site (`feed:admin`, audited). A key the channel already uses is a 409. */
  async createWebTarget(caller: ServiceCaller, input: WebTargetInput): Promise<WebTargetView> {
    this.authorize(caller, 'feed:admin');
    const at = this.now().toISOString();
    const target: WebTarget = {
      id: ulid(),
      channelId: caller.channelId,
      ...input,
      version: 1,
      createdBy: caller.userId,
      createdAt: at,
      updatedAt: at,
    };
    const created = await this.store.transaction(async (tx) => {
      if (!(await tx.putWebTarget(target))) return false;
      await tx.enqueue(this.webTargetAudit(caller, 'web-target.created', undefined, target));
      return true;
    });
    if (!created) throw new Conflict(`key ${target.key} is taken in channel ${caller.channelId}`);
    return webTargetView(target);
  }

  /** Replace over the version read. The key is fixed: categories name the site by it. */
  async replaceWebTarget(
    caller: ServiceCaller,
    id: string,
    input: WebTargetInput & { version: number },
  ): Promise<WebTargetView> {
    this.authorize(caller, 'feed:admin');
    const before = await this.webTargetIn(caller, id);
    const { version, ...fields } = input;
    if (fields.key !== before.key) {
      throw new ValidationError(
        `key: is fixed at creation (${before.key}) — categories name the site by it`,
        { problems: [`key: is fixed at creation (${before.key})`] },
      );
    }
    const after: WebTarget = {
      ...before,
      ...fields,
      version: version + 1,
      updatedAt: this.now().toISOString(),
    };
    const replaced = await this.store.transaction(async (tx) => {
      if (!(await tx.putWebTarget(after, version))) return false;
      await tx.enqueue(this.webTargetAudit(caller, 'web-target.replaced', before, after));
      return true;
    });
    if (!replaced) {
      throw new Conflict(
        `web target ${id} is at version ${(await this.store.webTarget(id))?.version ?? before.version}, not ${version} — re-read it`,
      );
    }
    return webTargetView(after);
  }

  /**
   * Issue the site's signing secret — in THIS answer only, kept because it signs, replacing the last
   * at once; a version of the site, audited without the secret (`feed:admin`).
   */
  async issueWebTargetSecret(caller: ServiceCaller, id: string): Promise<{ secret: string }> {
    this.authorize(caller, 'feed:admin');
    const before = await this.webTargetIn(caller, id);
    const secret = WEB_SECRET_PREFIX + randomBytes(32).toString('base64url');
    const after: WebTarget = {
      ...before,
      secret,
      version: before.version + 1,
      updatedAt: this.now().toISOString(),
    };
    await this.store.transaction(async (tx) => {
      if (!(await tx.putWebTarget(after, before.version))) {
        throw new Conflict(`web target ${id} changed meanwhile — try again`);
      }
      await tx.enqueue(
        this.webTargetAudit(caller, 'web-target.secret-issued', before, after, {
          secret: { after: '[issued]' },
        }),
      );
    });
    return { secret };
  }

  /** A site the caller's channel holds; another channel's is not found. */
  private async webTargetIn(caller: ServiceCaller, id: string): Promise<WebTarget> {
    const target = await this.store.webTarget(id);
    if (!target || target.channelId !== caller.channelId) throw new NotFound(`web target ${id}`);
    return target;
  }

  /** A site's audit record: entity `web-target`, revision its version; the secret never in it. */
  private webTargetAudit(
    caller: ServiceCaller,
    action: string,
    before: WebTarget | undefined,
    after: WebTarget,
    extra: Record<string, { before?: unknown; after?: unknown }> = {},
  ): OutboxRecord {
    const plain = (t: WebTarget | undefined) =>
      t === undefined ? undefined : (webTargetView(t) as unknown as Record<string, unknown>);
    return this.event(caller, after.channelId, 'audit.recorded', {
      entityType: 'web-target',
      entityId: after.id,
      revision: after.version,
      action,
      origin: { service: 'integration' },
      delta: { ...delta(plain(before), plain(after)!), ...extra },
    } satisfies EventPayloads['audit.recorded']);
  }

  // --- the web connector (EP-37.10 part 3; §13.19) ---------------------------------------------------

  /**
   * An event the connector acts on, from its durable consumer — idempotent: the seen-mark commits
   * with the publications it queued. `asset.approved` queues an on-approval category's asset;
   * `schedule.sent-to-air` queues each airing of an on-broadcast category at its scheduled start.
   * Answers how many publications were queued.
   */
  async applyWebEvent(msg: Message): Promise<number> {
    const shape = envelopeShapeErrors(msg.body);
    if (!shape.valid) throw new ValidationError(`message ${msg.id} is not an envelope`);
    const envelope = msg.body as Envelope;
    const { type, channelId } = envelope;
    if (type !== 'asset.approved' && type !== 'schedule.sent-to-air') return 0;
    const check = validatePayload(type, envelope.payload);
    if (!check.valid) {
      throw new ValidationError(
        `${type} ${msg.id} does not match its schema: ${check.errors.map((e) => `${e.path} ${e.message}`).join('; ')}`,
      );
    }
    const now = this.now();
    const categories = await this.store.epgCategories(channelId);
    const queued: WebPublication[] = [];
    if (type === 'asset.approved') {
      const p = envelope.payload as unknown as EventPayloads['asset.approved'];
      if (p.categoryPath !== undefined) {
        const profile = resolveWeb(categories, p.categoryPath);
        if (notPublishing(profile, 'approval') === undefined) {
          queued.push(this.newPublication(channelId, profile, p.assetId, 'approval', now));
        }
      }
    } else {
      const p = envelope.payload as unknown as EventPayloads['schedule.sent-to-air'];
      const schedule = await this.store.epgSchedule(p.scheduleId);
      if (schedule && schedule.channelId === channelId) {
        for (const programme of schedule.programmes) {
          if (programme.mediaId === undefined || programme.categoryId === undefined) continue;
          const path = pathOfCategory(categories, programme.categoryId);
          if (path === undefined) continue;
          const profile = resolveWeb(categories, path);
          if (notPublishing(profile, 'broadcast') !== undefined) continue;
          queued.push(
            this.newPublication(
              channelId,
              profile,
              programme.mediaId,
              'broadcast',
              new Date(programme.start),
              airingOf(p.scheduleId, programme),
            ),
          );
        }
      }
    }
    return this.store.transaction(async (tx) => {
      if (!(await tx.markSeen(`web:${msg.id}`))) return 0;
      let n = 0;
      // A slot already filled (a site, an asset, an airing) is left as it is: a redelivery, or a
      // schedule sent to air again, does not publish twice.
      for (const publication of queued) if (await tx.putWebPublication(publication)) n++;
      return n;
    });
  }

  /**
   * Publish an asset by hand (`feed:admin`): its category's site, now or when its window opens. A
   * slot published before, then withdrawn, failed or skipped, is queued again. 202.
   */
  async publishToWeb(caller: ServiceCaller, assetId: string): Promise<WebPublication> {
    this.authorize(caller, 'feed:admin');
    if (!this.assetSource?.asset) {
      throw new Conflict('web publishing needs Integration’s service principal (ADR-0013)');
    }
    let asset: Record<string, unknown> | undefined;
    try {
      asset = await this.assetSource.asset(caller.channelId, assetId);
    } catch (err) {
      if (err instanceof AssetSourceError && err.reason === 'unconfigured') {
        throw new Conflict(err.message);
      }
      throw new Unavailable(`the asset could not be read from MAM: ${(err as Error).message}`);
    }
    if (!asset) throw new NotFound(`asset ${assetId} is not an approved asset of this channel`);
    const categories = await this.store.epgCategories(caller.channelId);
    const categoryId = typeof asset['categoryId'] === 'string' ? asset['categoryId'] : undefined;
    const path = categoryId === undefined ? undefined : pathOfCategory(categories, categoryId);
    const profile = path === undefined ? {} : resolveWeb(categories, path);
    const why = notPublishing(profile, 'manual');
    if (why !== undefined) throw new Conflict(`asset ${assetId} cannot be published: ${why}`);
    const fresh = this.newPublication(caller.channelId, profile, assetId, 'manual', this.now());
    const held = await this.store.webPublicationFor(caller.channelId, fresh.targetKey, assetId, '');
    if (held && (held.state === 'queued' || held.state === 'published')) return held;
    const next: WebPublication = held
      ? { ...fresh, id: held.id, createdAt: held.createdAt, revision: held.revision + 1 }
      : fresh;
    const written = await this.store.transaction(async (tx) => {
      if (!(await tx.putWebPublication(next, held?.revision))) return false;
      await tx.enqueue(this.publicationAudit(caller, next, 'web-publication.requested'));
      return true;
    });
    if (!written)
      throw new Conflict(`asset ${assetId}'s publication changed meanwhile — try again`);
    return next;
  }

  /** Withdraw a published record now (`feed:admin`): the worker sends the withdrawal at once. */
  async withdrawFromWeb(caller: ServiceCaller, id: string): Promise<WebPublication> {
    this.authorize(caller, 'feed:admin');
    const held = await this.store.webPublication(id);
    if (!held || held.channelId !== caller.channelId) throw new NotFound(`publication ${id}`);
    if (held.state !== 'published') {
      throw new Conflict(
        `publication ${id} is ${held.state}: only a published record is withdrawn`,
      );
    }
    const next: WebPublication = {
      ...held,
      withdrawRequested: true,
      dueAt: this.now().toISOString(),
      revision: held.revision + 1,
    };
    const written = await this.store.transaction(async (tx) => {
      if (!(await tx.putWebPublication(next, held.revision))) return false;
      await tx.enqueue(this.publicationAudit(caller, next, 'web-publication.withdraw-requested'));
      return true;
    });
    if (!written) throw new Conflict(`publication ${id} changed meanwhile — try again`);
    return next;
  }

  /** A channel's publications, newest first (`feed:read`). */
  async listWebPublications(
    caller: ServiceCaller,
    query: { state?: PublicationState; limit?: number },
  ): Promise<WebPublication[]> {
    this.authorize(caller, 'feed:read');
    return (
      await this.store.webPublications(caller.channelId, {
        ...(query.state !== undefined ? { state: query.state } : {}),
        limit: Math.min(Math.max(query.limit ?? 50, 1), 200),
      })
    ).map(({ leaseUntil: _lease, ...rest }) => rest);
  }

  /**
   * One tick of the connector, on every replica: each due publication CLAIMED (compare-and-set, a
   * lease), then published or withdrawn. Answers how many records were sent.
   */
  async webDue(limit = 20): Promise<number> {
    const now = this.now();
    let sent = 0;
    for (const due of await this.store.dueWebPublications(now.toISOString(), limit)) {
      const claimed: WebPublication = {
        ...due,
        leaseUntil: new Date(now.getTime() + PUSH_LEASE_MS).toISOString(),
        revision: due.revision + 1,
      };
      if (!(await this.store.transaction((tx) => tx.putWebPublication(claimed, due.revision)))) {
        continue;
      }
      if (await this.sendPublication(claimed)) sent++;
    }
    return sent;
  }

  private newPublication(
    channelId: string,
    profile: WebFields,
    assetId: string,
    source: PublicationSource,
    at: Date,
    airing?: WebPublication['airing'],
  ): WebPublication {
    // Never before the window opens.
    const opens = profile.publishStart !== undefined ? Date.parse(profile.publishStart) : 0;
    return {
      id: ulid(),
      channelId,
      targetKey: profile.webTarget!,
      assetId,
      ...(airing !== undefined ? { airing } : {}),
      source,
      state: 'queued',
      dueAt: new Date(Math.max(at.getTime(), opens)).toISOString(),
      attempt: 0,
      createdAt: this.now().toISOString(),
      revision: 1,
    };
  }

  /** Publish or withdraw one claimed publication. True when a record was delivered. */
  private async sendPublication(claimed: WebPublication): Promise<boolean> {
    const now = this.now();
    const iso = now.toISOString();
    const { leaseUntil: _held, ...base } = claimed;
    const withdrawing = claimed.state === 'published';
    const settle = (
      patch: { [K in keyof WebPublication]?: WebPublication[K] | undefined },
      extra?: OutboxRecord,
    ) =>
      this.store.transaction(async (tx) => {
        const next = { ...base, ...patch, revision: claimed.revision + 1 } as WebPublication;
        for (const k of Object.keys(patch) as Array<keyof WebPublication>) {
          if (patch[k] === undefined) delete next[k];
        }
        await tx.putWebPublication(next, claimed.revision);
        if (extra) await tx.enqueue(extra);
      });

    const target = await this.store.webTargetByKey(claimed.channelId, claimed.targetKey);
    const categories = await this.store.epgCategories(claimed.channelId);
    let body: string | undefined;
    let profile: WebFields = {};
    let failure: string | undefined;

    if (!target) failure = `no web target ${claimed.targetKey} in channel ${claimed.channelId}`;
    else if (!target.enabled) failure = `web target ${claimed.targetKey} is disabled`;
    else if (target.secret === undefined) failure = `web target ${claimed.targetKey} has no secret`;

    if (!failure && !withdrawing) {
      let asset: Record<string, unknown> | undefined;
      try {
        if (!this.assetSource?.asset) throw new AssetSourceError('unconfigured', 'no asset source');
        asset = await this.assetSource.asset(claimed.channelId, claimed.assetId);
      } catch (err) {
        failure = `the asset could not be read from MAM: ${(err as Error).message}`;
      }
      if (!failure && !asset) {
        await settle({
          state: 'skipped',
          dueAt: undefined,
          lastError: 'the asset is no longer approved',
        });
        return false;
      }
      if (!failure && asset) {
        const categoryId =
          typeof asset['categoryId'] === 'string' ? asset['categoryId'] : undefined;
        const path = categoryId === undefined ? undefined : pathOfCategory(categories, categoryId);
        profile = path === undefined ? {} : resolveWeb(categories, path);
        if (profile.publishEnd !== undefined && Date.parse(profile.publishEnd) <= now.getTime()) {
          await settle({
            state: 'skipped',
            dueAt: undefined,
            lastError: 'its publish window has closed',
          });
          return false;
        }
        body = JSON.stringify(webRecord(claimed, profile, asset, iso));
      }
    }
    if (!failure && withdrawing) {
      body = JSON.stringify({
        action: 'withdraw',
        publication: claimed.id,
        site: claimed.targetKey,
        asset: { id: claimed.assetId },
        withdrawnAt: iso,
      });
    }

    if (!failure && target && body !== undefined) {
      try {
        const posted = await guardedPost(
          target.url,
          {
            body,
            headers: {
              'content-type': 'application/json; charset=utf-8',
              'x-atlas-site': target.key,
              'x-atlas-publication': claimed.id,
              'x-atlas-signature': signPush(target.secret!, body, now),
            },
          },
          { ...this.egress, allowlist: await this.allowlist() },
        );
        if (posted.status < 200 || posted.status >= 300) {
          failure = `the site answered HTTP ${posted.status}${posted.excerpt ? `: ${posted.excerpt}` : ''}`;
        }
      } catch (err) {
        failure = (err as Error).message;
      }
    }

    const correlationId = ulid();
    const subjectRef = { entityType: 'asset', entityId: claimed.assetId };
    const destination = target ? destinationOf(target.url) : claimed.targetKey;
    const connectorId = target?.id ?? claimed.id;

    if (!failure) {
      if (withdrawing) {
        await settle({
          state: 'withdrawn',
          withdrawnAt: iso,
          dueAt: undefined,
          withdrawRequested: undefined,
          attempt: 0,
          lastError: undefined,
        });
        return true;
      }
      const withdrawAt = withdrawAtOf(profile, now, addDuration);
      await settle(
        {
          state: 'published',
          publishedAt: iso,
          dueAt: withdrawAt,
          attempt: 0,
          lastError: undefined,
        },
        this.serviceEvent(claimed.channelId, correlationId, 'publish.completed', {
          connectorId,
          kind: 'web',
          subjectRef,
          destination,
          receipt: claimed.id,
          publishedAt: iso,
        } satisfies EventPayloads['publish.completed']),
      );
      return true;
    }

    // A failed attempt: retried 1, 2, 4, 8 minutes on; the fifth gives up.
    const attempt = claimed.attempt + 1;
    if (attempt < PUSH_MAX_ATTEMPTS) {
      await settle({
        attempt,
        lastError: failure,
        dueAt: new Date(now.getTime() + retryDelayMs(attempt)).toISOString(),
      });
      return false;
    }
    await settle(
      { state: 'failed', attempt, lastError: failure, dueAt: undefined },
      this.serviceEvent(claimed.channelId, correlationId, 'publish.failed', {
        connectorId,
        kind: 'web',
        subjectRef,
        destination,
        error: {
          code: withdrawing ? 'WITHDRAW_FAILED' : 'PUBLISH_FAILED',
          message: `${PUSH_MAX_ATTEMPTS} attempts failed; the last: ${failure}`,
          retryable: false,
        },
        at: iso,
      } satisfies EventPayloads['publish.failed']),
    );
    return false;
  }

  /** A publication's audit record: entity `web-publication`, revision its own. */
  private publicationAudit(
    caller: ServiceCaller,
    publication: WebPublication,
    action: string,
  ): OutboxRecord {
    return this.event(caller, publication.channelId, 'audit.recorded', {
      entityType: 'web-publication',
      entityId: publication.id,
      revision: publication.revision,
      action,
      origin: { service: 'integration' },
      delta: {
        state: { after: publication.state },
        assetId: { after: publication.assetId },
        targetKey: { after: publication.targetKey },
        ...(publication.withdrawRequested ? { withdrawRequested: { after: true } } : {}),
      },
    } satisfies EventPayloads['audit.recorded']);
  }

  // --- push delivery (EP-37.6; §13.18) ----------------------------------------------------------------

  /** A feed's push state — never its secret (`feed:read`). */
  async getPushState(caller: ServiceCaller, feedId: string): Promise<PushStateView> {
    this.authorize(caller, 'feed:read');
    const feed = await this.feedOut(caller, feedId);
    return pushView(feedId, feed.push?.url, await this.store.pushState(feedId));
  }

  /**
   * Issue the feed's push signing secret: in THIS answer only, kept because it signs (a hash cannot),
   * replacing the last at once. Audited without the secret (`feed:admin`).
   */
  async issuePushSecret(caller: ServiceCaller, feedId: string): Promise<{ secret: string }> {
    this.authorize(caller, 'feed:admin');
    const feed = await this.feedOut(caller, feedId);
    const secret = newPushSecret();
    const before = await this.store.pushState(feedId);
    const after: PushState = {
      ...(before ?? {
        feedId,
        channelId: feed.channelId,
        nextCheckAt: this.now().toISOString(),
        attempt: 0,
        forced: false,
        revision: 0,
      }),
      secret,
      revision: (before?.revision ?? 0) + 1,
    };
    await this.store.transaction(async (tx) => {
      const written = await tx.putPushState(after, before?.revision);
      if (!written) throw new Conflict(`feed ${feedId}'s push changed meanwhile — try again`);
      await tx.enqueue(
        this.pushAudit(caller, feed, after.revision, 'feed-push.secret-issued', {
          secret: { after: '[issued]' },
        }),
      );
    });
    return { secret };
  }

  /**
   * Push at the next tick, even if the document has not changed (`feed:admin`, audited). The feed
   * needs a push URL and a secret first: 409 otherwise.
   */
  async requestPush(caller: ServiceCaller, feedId: string): Promise<PushStateView> {
    this.authorize(caller, 'feed:admin');
    const feed = await this.feedOut(caller, feedId);
    if (feed.push === undefined) throw new Conflict(`feed ${feedId} has no push url`);
    const before = await this.store.pushState(feedId);
    if (before?.secret === undefined) {
      throw new Conflict(`feed ${feedId} has no push secret: issue one first`);
    }
    const after: PushState = {
      ...before,
      forced: true,
      nextCheckAt: this.now().toISOString(),
      revision: before.revision + 1,
    };
    await this.store.transaction(async (tx) => {
      if (!(await tx.putPushState(after, before.revision))) {
        throw new Conflict(`feed ${feedId}'s push changed meanwhile — try again`);
      }
      await tx.enqueue(
        this.pushAudit(caller, feed, after.revision, 'feed-push.requested', {
          forced: { before: before.forced, after: true },
        }),
      );
    });
    return pushView(feedId, feed.push.url, after);
  }

  /**
   * One tick of push delivery (§13.18), on every replica: each due push is CLAIMED (compare-and-set
   * with a lease), its document built as a pull would answer it, compared with the last delivered,
   * and POSTed only when it changed (or a push-now asked). Answers how many were sent.
   */
  async pushDue(limit = 20): Promise<number> {
    const now = this.now();
    let sent = 0;
    for (const due of await this.store.duePushes(now.toISOString(), limit)) {
      const claimed: PushState = {
        ...due,
        leaseUntil: new Date(now.getTime() + PUSH_LEASE_MS).toISOString(),
        revision: due.revision + 1,
      };
      if (!(await this.store.transaction((tx) => tx.putPushState(claimed, due.revision)))) continue;
      if (await this.pushOne(claimed)) sent++;
    }
    return sent;
  }

  /** One claimed push. True when a document was delivered. */
  private async pushOne(claimed: PushState): Promise<boolean> {
    const now = this.now();
    const iso = now.toISOString();
    const release = (patch: Partial<PushState>): Promise<boolean> => {
      const { leaseUntil: _held, ...rest } = claimed;
      const next: PushState = {
        ...rest,
        lastCheckedAt: iso,
        nextCheckAt: new Date(now.getTime() + PUSH_CHECK_MS).toISOString(),
        ...patch,
        revision: claimed.revision + 1,
      };
      return this.store.transaction((tx) => tx.putPushState(next, claimed.revision));
    };

    const feed = await this.store.outboundFeed(claimed.feedId);
    if (!feed || !feed.enabled || feed.push === undefined || claimed.secret === undefined) {
      await release(
        feed?.push !== undefined && claimed.secret === undefined
          ? { lastError: 'no push secret has been issued' }
          : {},
      );
      return false;
    }
    const url = feed.push.url;
    const secret = claimed.secret;

    let served: Served | undefined;
    let failure: { status: number; detail: string } | undefined;
    try {
      served = await this.serve(feed, {});
    } catch (err) {
      failure = { status: 0, detail: `the document could not be built: ${(err as Error).message}` };
    }
    const hash = served ? documentHash(served.stableBody ?? served.body) : undefined;
    if (served && !claimed.forced && (hash === claimed.lastHash || hash === claimed.failedHash)) {
      await release({});
      return false;
    }

    const receiptId = ulid();
    if (served) {
      try {
        const posted = await guardedPost(
          url,
          {
            body: served.body,
            headers: {
              'content-type': served.contentType,
              'x-atlas-feed': feed.slug,
              'x-atlas-delivery': receiptId,
              'x-atlas-signature': signPush(secret, served.body, now),
            },
          },
          { ...this.egress, allowlist: await this.allowlist() },
        );
        if (posted.status < 200 || posted.status >= 300) {
          failure = {
            status: posted.status,
            detail: `the receiver answered HTTP ${posted.status}${posted.excerpt ? `: ${posted.excerpt}` : ''}`,
          };
        }
      } catch (err) {
        failure = { status: 0, detail: (err as Error).message };
      }
    }

    const kind = feed.kind === 'custom' ? 'feed' : 'epg';
    const subjectRef = { entityType: 'feed', entityId: feed.id };
    const destination = destinationOf(url);
    const correlationId = ulid();
    const { leaseUntil: _held, ...rest } = claimed;

    if (!failure && served) {
      const next: PushState = {
        ...rest,
        lastHash: hash!,
        lastPushedAt: iso,
        lastCheckedAt: iso,
        nextCheckAt: new Date(now.getTime() + PUSH_CHECK_MS).toISOString(),
        attempt: 0,
        forced: false,
        revision: claimed.revision + 1,
      };
      delete next.lastError;
      delete next.failedHash;
      await this.store.transaction(async (tx) => {
        await tx.insertReceipt({
          id: receiptId,
          feedId: feed.id,
          channelId: feed.channelId,
          kind: 'push',
          at: iso,
          status: 200,
          bytes: Buffer.byteLength(served.body, 'utf8'),
          correlationId,
        });
        await tx.putPushState(next, claimed.revision);
        await tx.enqueue(
          this.serviceEvent(feed.channelId, correlationId, 'publish.completed', {
            connectorId: feed.id,
            kind,
            subjectRef,
            destination,
            receipt: receiptId,
            publishedAt: iso,
          } satisfies EventPayloads['publish.completed']),
        );
      });
      return true;
    }

    // A failed attempt: retried 1, 2, 4, 8 minutes on; the fifth gives up on THIS document.
    const attempt = claimed.attempt + 1;
    const final = attempt >= PUSH_MAX_ATTEMPTS;
    const fail = failure!;
    const next: PushState = {
      ...rest,
      lastCheckedAt: iso,
      attempt: final ? 0 : attempt,
      forced: false,
      lastError: fail.detail,
      nextCheckAt: new Date(
        now.getTime() + (final ? PUSH_CHECK_MS : retryDelayMs(attempt)),
      ).toISOString(),
      ...(final && hash !== undefined ? { failedHash: hash } : {}),
      revision: claimed.revision + 1,
    };
    await this.store.transaction(async (tx) => {
      await tx.insertReceipt({
        id: receiptId,
        feedId: feed.id,
        channelId: feed.channelId,
        kind: 'push',
        at: iso,
        status: fail.status,
        detail: fail.detail,
        correlationId,
      });
      await tx.putPushState(next, claimed.revision);
      if (final) {
        await tx.enqueue(
          this.serviceEvent(feed.channelId, correlationId, 'publish.failed', {
            connectorId: feed.id,
            kind,
            subjectRef,
            destination,
            error: {
              code: 'PUSH_FAILED',
              message: `${PUSH_MAX_ATTEMPTS} attempts failed; the last: ${fail.detail}`,
              retryable: false,
            },
            at: iso,
          } satisfies EventPayloads['publish.failed']),
        );
      }
    });
    return false;
  }

  /** The audit record of a push secret or a push-now: entity `feed-push`, by the push revision. */
  private pushAudit(
    caller: ServiceCaller,
    feed: OutboundFeed,
    revision: number,
    action: string,
    change: Record<string, { before?: unknown; after?: unknown }>,
  ): OutboxRecord {
    return this.event(caller, feed.channelId, 'audit.recorded', {
      entityType: 'feed-push',
      entityId: feed.id,
      revision,
      action,
      origin: { service: 'integration' },
      delta: change,
    } satisfies EventPayloads['audit.recorded']);
  }

  /** The ONE builder's programmes for a channel's broadcast days `[from, to]` (§13.10). */
  private async programmes(channelId: string, from: string, to: string) {
    const [schedules, categories] = await Promise.all([
      this.store.epgSchedules(channelId, from, to),
      this.store.epgCategories(channelId),
    ]);
    return buildEpg(schedules, categories);
  }

  /** `feeds.tvaAuthority`, read fresh for every pull; a 409 while it is unset (§13.16). */
  private async tvaAuthority(): Promise<string> {
    // Deployment rows are every channel's; any channel id reads them.
    const rows = await this.store.settings({ channelId: '' });
    const value = integrationSettingsAdmin.resolve('feeds.tvaAuthority', rows, {}).value;
    if (typeof value !== 'string' || value === '') {
      throw new Conflict(
        'this TV-Anytime feed cannot be served until the deployment sets feeds.tvaAuthority',
      );
    }
    return value;
  }

  /**
   * A feed's delivery receipts (EP-37.7; §13.15), newest first. `feed:admin`, as its keys are: a
   * receipt names the key that opened the feed, and who holds a key is the administrator's business.
   */
  async listReceipts(
    caller: ServiceCaller,
    feedId: string,
    query: Omit<ReceiptQuery, 'before'> & { cursor?: string },
  ): Promise<ReceiptPage> {
    this.authorize(caller, 'feed:admin');
    await this.feedOut(caller, feedId);
    const limit = Math.min(Math.max(query.limit, 1), 200);
    const { cursor, ...filter } = query;
    const items = await this.store.receipts(feedId, {
      ...filter,
      limit: limit + 1,
      ...(cursor !== undefined ? { before: decodeReceiptCursor(cursor) } : {}),
    });
    const page = items.slice(0, limit);
    const last = page.at(-1);
    return {
      items: page,
      ...(items.length > limit && last ? { next: encodeReceiptCursor(last) } : {}),
    };
  }

  /** When this replica last pruned receipts — at most once per RECEIPT_PRUNE_EVERY_MS. */
  private receiptsPrunedAt = Number.NEGATIVE_INFINITY;

  /**
   * Delete the receipts older than `feeds.receiptRetention` (§13.15). Called from every replica's
   * schedule tick; does nothing until an hour has passed since it last ran here. The cut-off is now
   * minus the duration measured FROM now — a calendar month's hour or so of skew does not matter to
   * a record kept for months. Answers how many went, or `undefined` when it did not run.
   */
  async pruneReceipts(): Promise<number | undefined> {
    const now = this.now();
    if (now.getTime() - this.receiptsPrunedAt < RECEIPT_PRUNE_EVERY_MS) return undefined;
    this.receiptsPrunedAt = now.getTime();
    // Deployment rows are every channel's; any channel id reads them.
    const rows = await this.store.settings({ channelId: '' });
    const value = integrationSettingsAdmin.resolve('feeds.receiptRetention', rows, {}).value;
    const retention = typeof value === 'string' ? value : RECEIPT_RETENTION_DEFAULT;
    const span = addDuration(now, retention).getTime() - now.getTime();
    const before = new Date(now.getTime() - span).toISOString();
    return this.store.transaction((tx) => tx.pruneReceipts(before));
  }

  /**
   * Run a mapping over a pasted sample and answer the first items as they would be mapped, each
   * with its problems (integration-feeds.md §6.2). Writes nothing; `feed:admin`, because it is
   * authoring. A sample that does not parse is a 422 — the whole document, not an item.
   */
  async previewMapping(
    caller: ServiceCaller,
    request: {
      format: FeedFormat;
      targetType?: TargetType;
      mapping: FeedMapping;
      sample: string;
    },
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
    const { format, mapping, targetType = 'asset' } = request;
    const run = runMapping(document, format, mapping, { targetType, limit });
    return { ...run, shown: run.items.length };
  }

  /** The ready-made mappings (EP-38.5), for whoever writes one: `feed:admin`, as the preview. */
  feedTemplates(caller: ServiceCaller): readonly FeedTemplate[] {
    this.authorize(caller, 'feed:admin');
    return FEED_TEMPLATES;
  }

  // --- runs (EP-32.4; integration-feeds.md §13.3) ---------------------------------------------------

  /** A feed's runs, newest first (`feed:read`). */
  async listRuns(caller: ServiceCaller, feedId: string, limit = 20): Promise<FeedRun[]> {
    this.authorize(caller, 'feed:read');
    await this.feedIn(caller, feedId);
    return this.store.runs(feedId, Math.min(Math.max(limit, 1), 100));
  }

  /**
   * A feed's delivery log (EP-32.6; §13.5), `feed:read`: what each item it announced became —
   * `announced` (not answered yet), `created`, or `rejected` with its problems. Newest first.
   */
  async listDeliveries(
    caller: ServiceCaller,
    feedId: string,
    query: Omit<DeliveryQuery, 'before'> & { cursor?: string },
  ): Promise<DeliveryPage> {
    this.authorize(caller, 'feed:read');
    await this.feedIn(caller, feedId);
    const limit = Math.min(Math.max(query.limit, 1), 200);
    const { cursor, ...filter } = query;
    const items = await this.store.deliveries(feedId, {
      ...filter,
      limit: limit + 1,
      ...(cursor !== undefined ? { before: decodeCursor(cursor) } : {}),
    });
    const page = items.slice(0, limit);
    const last = page.at(-1);
    return {
      items: page.map(deliveryOf),
      counts: await this.store.deliveryCounts(feedId, query.runId),
      ...(items.length > limit && last ? { next: encodeCursor(last) } : {}),
    };
  }

  /**
   * Record the answer for an item a feed announced (EP-32.6; §13.5): MAM's `asset.created` or the
   * Newsroom's `wire.received` — matched by the id Integration minted — or a `feed.item.rejected`.
   * Every other asset's `asset.created` is skipped before anything is written. A settle and the consumer's seen-mark
   * commit together; an item is settled once, from `announced`, in the channel it was announced in.
   */
  async recordDelivery(msg: Message): Promise<DeliveryOutcome> {
    const shape = envelopeShapeErrors(msg.body);
    if (!shape.valid) {
      throw new ValidationError(
        `message ${msg.id} on ${msg.subject} is not an envelope: ${shape.errors.map((e) => `${e.path} ${e.message}`).join('; ')}`,
      );
    }
    const envelope = msg.body as Envelope;
    if (!['asset.created', 'wire.received', 'feed.item.rejected'].includes(envelope.type)) {
      throw new ValidationError(
        `message ${msg.id} is a ${envelope.type}, not an answer to a feed item`,
      );
    }
    const check = validatePayload(envelope.type, envelope.payload);
    if (!check.valid) {
      throw new ValidationError(
        `${envelope.type} ${msg.id} does not match its schema: ${check.errors.map((e) => `${e.path} ${e.message}`).join('; ')}`,
      );
    }
    const at = this.now().toISOString();
    let item: FeedItem | undefined;
    let outcome: { status: 'created' | 'rejected'; at: string; problems?: string[] };
    if (envelope.type === 'asset.created') {
      const { assetId } = envelope.payload as unknown as EventPayloads['asset.created'];
      item = await this.store.feedItemByTarget('asset', assetId);
      outcome = { status: 'created', at };
    } else if (envelope.type === 'wire.received') {
      const { wireId } = envelope.payload as unknown as EventPayloads['wire.received'];
      item = await this.store.feedItemByTarget('wire', wireId);
      outcome = { status: 'created', at };
    } else {
      const rejected = envelope.payload as unknown as EventPayloads['feed.item.rejected'];
      item = await this.store.feedItem(rejected.feedId, rejected.itemId);
      outcome = { status: 'rejected', at, problems: rejected.problems };
    }
    // Most assets are not a feed's; an item of another channel is not this message's to settle.
    if (!item || item.channelId !== envelope.channelId) return 'skipped';
    const where = { channelId: item.channelId, feedId: item.feedId, itemKey: item.itemKey };
    return this.store.transaction(async (tx) => {
      if (!(await tx.markSeen(msg.id))) return 'duplicate';
      return (await tx.settleItem(where, outcome)) ? 'settled' : 'duplicate';
    });
  }

  /**
   * "Run now" (`feed:run`, or `feed:admin`): a manual run, queued to start at once, and the request
   * audited. A disabled feed, one without a mapping, or one with a run already active is a 409.
   */
  async requestRun(caller: ServiceCaller, feedId: string): Promise<FeedRun> {
    this.authorize(caller, 'feed:run');
    const feed = await this.feedIn(caller, feedId);
    if (!feed.enabled) throw new Conflict(`feed ${feedId} is disabled — enable it to run it`);
    if (!feed.mapping)
      throw new Conflict(`feed ${feedId} has no mapping — a run would map nothing`);
    const at = this.now().toISOString();
    const run: FeedRun = {
      id: ulid(),
      channelId: feed.channelId,
      feedId,
      feedVersion: feed.version,
      trigger: 'manual',
      requestedBy: caller.userId,
      state: 'queued',
      attempt: 1,
      notBefore: at,
      createdAt: at,
      revision: 1,
    };
    const inserted = await this.store.transaction(async (tx) => {
      if (!(await tx.insertRun(run))) return false;
      await tx.enqueue(this.runAudit(caller, run));
      return true;
    });
    if (!inserted) {
      const active = await this.store.activeRun(feedId);
      throw new Conflict(
        `feed ${feedId} already has a run ${active?.state ?? 'active'} — one at a time`,
        active ? { runId: active.id } : undefined,
      );
    }
    return run;
  }

  /**
   * The scheduler's tick: queue a run for every enabled feed with a mapping and a schedule whose
   * last run began `everyMinutes` ago or more. A feed with a run active is skipped, and the partial
   * unique index stops two replicas queueing one feed twice. Returns how many were queued.
   */
  async scheduleDue(): Promise<number> {
    const now = this.now();
    let queued = 0;
    for (const feed of await this.store.enabledInboundFeeds()) {
      if (!feed.schedule || !feed.mapping) continue;
      const last = await this.store.lastRun(feed.id);
      if (last && (last.state === 'queued' || last.state === 'running')) continue;
      const dueAt = last ? Date.parse(last.createdAt) + feed.schedule.everyMinutes * 60_000 : 0;
      if (dueAt > now.getTime()) continue;
      const at = now.toISOString();
      const run: FeedRun = {
        id: ulid(),
        channelId: feed.channelId,
        feedId: feed.id,
        feedVersion: feed.version,
        trigger: 'schedule',
        state: 'queued',
        attempt: 1,
        notBefore: at,
        createdAt: at,
        revision: 1,
      };
      if (await this.store.transaction((tx) => tx.insertRun(run))) queued += 1;
    }
    return queued;
  }

  /**
   * The worker's tick: claim the next due run with a lease, fetch it through the egress guard,
   * map it, and commit the outcome — guarded by the claim, so a replica whose lease lapsed cannot
   * overwrite the replica that took the run over. `idle`: nothing was due; `lost`: another
   * replica claimed it first.
   */
  async workOnce(holder: string): Promise<WorkOutcome> {
    const now = this.now();
    const [due] = await this.store.dueRuns(now.toISOString(), 1);
    if (!due) return 'idle';
    const claimed: FeedRun = {
      ...due,
      state: 'running',
      leaseHolder: holder,
      leaseUntil: new Date(now.getTime() + LEASE_MS).toISOString(),
      startedAt: now.toISOString(),
      revision: due.revision + 1,
    };
    if (!(await this.store.transaction((tx) => tx.putRun(claimed, due.revision)))) return 'lost';

    const feed = await this.store.inboundFeed(claimed.feedId);
    let outcome: FeedRun;
    let items: MappedItem[] = [];
    if (!feed || !feed.enabled || !feed.mapping) {
      outcome = this.ended(claimed, 'failed', {
        error: !feed
          ? 'the feed no longer exists'
          : !feed.enabled
            ? 'the feed was disabled'
            : 'the feed has no mapping',
      });
    } else {
      ({ run: outcome, items } = await this.execute(
        { ...claimed, feedVersion: feed.version },
        feed,
      ));
    }
    const lost = new Error('lost');
    try {
      await this.store.transaction(async (tx) => {
        // EP-32.5 (§13.4): a run that succeeded announces its NEW items — recorded by key, so each
        // is announced once per feed — in the same transaction as its outcome. If the outcome
        // cannot be written (another replica holds the run now), the throw rolls the items back.
        if (outcome.state === 'succeeded' && feed) {
          const counts = await this.announceItems(tx, outcome, feed, items);
          outcome = { ...outcome, ...counts };
        }
        if (!(await tx.putRun(outcome, claimed.revision))) throw lost;
      });
    } catch (err) {
      if (err === lost) return 'lost';
      throw err;
    }
    if (outcome.state !== 'queued') this.onRunFinished(outcome);
    return outcome.state;
  }

  /**
   * Record and announce a successful run's items: each item without problems whose key its feed has
   * not seen gets an id, as the asset or the wire it becomes, and a `feed.item.received`; a key already recorded is a duplicate. At
   * most NEW_ITEMS_PER_RUN are announced — the rest stay unrecorded for the next run.
   */
  private async announceItems(
    tx: IntegrationTx,
    run: FeedRun,
    feed: InboundFeed,
    items: readonly MappedItem[],
  ): Promise<{ itemsNew: number; itemsDuplicate: number }> {
    let itemsNew = 0;
    let itemsDuplicate = 0;
    const at = this.now().toISOString();
    const targetType = feed.targetType ?? 'asset';
    for (const item of items) {
      if (item.problems.length > 0 || item.key === undefined) continue;
      if (itemsNew >= NEW_ITEMS_PER_RUN) break;
      const targetId = ulid();
      const recorded = await tx.recordItem({
        feedId: feed.id,
        itemKey: item.key,
        channelId: feed.channelId,
        targetType,
        targetId,
        runId: run.id,
        firstSeenAt: at,
      });
      if (!recorded) {
        itemsDuplicate += 1;
        continue;
      }
      itemsNew += 1;
      await tx.enqueue(
        this.serviceEvent(feed.channelId, run.id, 'feed.item.received', {
          feedId: feed.id,
          feedName: feed.name,
          runId: run.id,
          itemId: item.key,
          targetType,
          ...(targetType === 'wire' ? { mappedWireId: targetId } : { mappedAssetId: targetId }),
          fields: item.fields,
          receivedAt: at,
        } satisfies EventPayloads['feed.item.received']),
      );
    }
    return { itemsNew, itemsDuplicate };
  }

  /** Fetch, parse and map: the run as it ends — or as it is queued again for a retry. */
  private async execute(
    run: FeedRun,
    feed: InboundFeed,
  ): Promise<{ run: FeedRun; items: MappedItem[] }> {
    const allowlist = await this.allowlist();
    let fetched: Fetched;
    try {
      fetched = await guardedFetch(feed.source.url, { ...this.egress, allowlist });
    } catch (err) {
      if (!(err instanceof FetchFailure)) throw err;
      if (err.transient && run.attempt < MAX_ATTEMPTS) {
        const delay = RETRY_DELAYS_MS[run.attempt - 1]!;
        const { leaseHolder: _h, leaseUntil: _u, startedAt: _s, ...rest } = run;
        return {
          items: [],
          run: {
            ...rest,
            state: 'queued',
            attempt: run.attempt + 1,
            notBefore: new Date(this.now().getTime() + delay).toISOString(),
            error: err.message,
            revision: run.revision + 1,
          },
        };
      }
      return {
        items: [],
        run: this.ended(run, 'failed', {
          error: err.transient ? `${err.message} (after ${run.attempt} attempts)` : err.message,
        }),
      };
    }
    const summary = { url: fetched.url, status: fetched.status, bytes: fetched.bytes };
    let mapped: MappingRun;
    try {
      mapped = runMapping(parseDocument(fetched.body, feed.format), feed.format, feed.mapping!, {
        targetType: feed.targetType ?? 'asset',
      });
    } catch (err) {
      if (!(err instanceof DocumentError)) throw err;
      return {
        items: [],
        run: this.ended(run, 'failed', { fetched: summary, error: err.message }),
      };
    }
    return {
      items: mapped.items,
      run: this.ended(run, 'succeeded', {
        fetched: summary,
        itemCount: mapped.itemCount,
        itemsWithProblems: mapped.items.filter((i) => i.problems.length > 0).length,
      }),
    };
  }

  private ended(run: FeedRun, state: 'succeeded' | 'failed', what: Partial<FeedRun>): FeedRun {
    const { leaseHolder: _h, leaseUntil: _u, error: _e, ...rest } = run;
    return {
      ...rest,
      ...what,
      state,
      finishedAt: this.now().toISOString(),
      revision: run.revision + 1,
    };
  }

  /** The deployment's allowlist, read fresh for every fetch: a change applies at the next run. */
  private async allowlist(): Promise<string[]> {
    // Deployment rows are every channel's; any channel id reads them.
    const rows = await this.store.settings({ channelId: '' });
    const value = integrationSettingsAdmin.resolve('feeds.egressAllowlist', rows, {}).value;
    return allowlistOf(typeof value === 'string' ? value : undefined);
  }

  // --- settings (EP-33.2's machinery; §13.3) --------------------------------------------------------

  /** `GET /settings/integration`: every setting, resolved, with the rows behind it. */
  async settingsView(caller: ServiceCaller): Promise<SettingsView> {
    integrationSettingsAdmin.authorizeRead(caller);
    const [rows, configVersion] = await Promise.all([
      this.store.settings({ channelId: caller.channelId, userId: caller.userId }),
      this.store.configVersion(),
    ]);
    return integrationSettingsAdmin.view(caller, rows, configVersion);
  }

  /** `PUT /settings/integration/{key}`: set one level, compare-and-set on `version`. */
  async putSetting(
    caller: ServiceCaller,
    key: string,
    input: { level?: unknown; scopeId?: unknown; value?: unknown },
    version: number | undefined,
  ): Promise<SettingView> {
    if (typeof input.level !== 'string') throw new ValidationError('level is required');
    if (input.scopeId !== undefined && typeof input.scopeId !== 'string') {
      throw new ValidationError('scopeId must be a string');
    }
    if (!('value' in input)) throw new ValidationError('value is required');
    const scope = integrationSettingsAdmin.scopeOf(caller, input.level, input.scopeId);
    // Read BEFORE the transaction (AGENTS.md §6) — the compare-and-set catches a write in between.
    const existing = await this.store.setting(key, scope.level, scope.scopeId);
    const write = integrationSettingsAdmin.planSet(
      caller,
      key,
      scope,
      input.value as SettingValue,
      existing,
      version,
      this.now(),
    );
    await this.commitSetting(caller, write);
    return this.settingOf(caller, key);
  }

  /** `DELETE /settings/integration/{key}?level=`: reset one level to inherited. */
  async resetSetting(
    caller: ServiceCaller,
    key: string,
    level: string,
    version: number | undefined,
  ): Promise<SettingView> {
    const scope = integrationSettingsAdmin.scopeOf(caller, level);
    const existing = await this.store.setting(key, scope.level, scope.scopeId);
    const write = integrationSettingsAdmin.planReset(
      caller,
      key,
      scope,
      existing,
      version,
      this.now(),
    );
    if (write) await this.commitSetting(caller, write);
    return this.settingOf(caller, key);
  }

  private async commitSetting(caller: ServiceCaller, write: SettingWrite): Promise<void> {
    try {
      await this.store.transaction(async (tx) => {
        const configVersion = await tx.putSetting(write.row, write.ifVersion);
        await tx.enqueue(this.event(caller, caller.channelId, 'audit.recorded', write.audit));
        await tx.enqueue(
          this.event(caller, caller.channelId, 'config.changed', write.changed(configVersion)),
        );
      });
    } catch (err) {
      // Another write reached this level between the read and the commit.
      if (err instanceof StaleSetting) throw new Conflict(err.message);
      throw err;
    }
  }

  private async settingOf(caller: ServiceCaller, key: string): Promise<SettingView> {
    const view = await this.settingsView(caller);
    const one = view.settings.find((v) => v.key === key);
    if (!one) throw new NotFound(`no setting "${key}" in integration`);
    return one;
  }

  // --- helpers -------------------------------------------------------------------------------------

  /** Another channel's feed is "not found", not "forbidden": a 403 would confirm it exists. */
  private async feedIn(caller: ServiceCaller, id: string): Promise<InboundFeed> {
    const feed = await this.store.inboundFeed(id);
    if (!feed || feed.channelId !== caller.channelId) throw new NotFound(`feed ${id}`);
    return feed;
  }

  /** As `feedIn`, for an outbound feed: another channel's is a 404. */
  private async feedOut(caller: ServiceCaller, id: string): Promise<OutboundFeed> {
    const feed = await this.store.outboundFeed(id);
    if (!feed || feed.channelId !== caller.channelId) throw new NotFound(`feed ${id}`);
    return feed;
  }

  /**
   * A key's audit — entity `feed-key`, revision 1 issued, 2 revoked. The delta is the key's VIEW:
   * the hash is not in it, let alone the secret.
   */
  private keyAudit(
    caller: ServiceCaller,
    action: string,
    revision: number,
    before: FeedKeyView | undefined,
    after: FeedKeyView,
  ): OutboxRecord {
    return this.event(caller, after.channelId, 'audit.recorded', {
      entityType: 'feed-key',
      entityId: after.id,
      revision,
      action,
      origin: { service: 'integration' },
      delta: delta(
        before as unknown as Record<string, unknown> | undefined,
        after as unknown as Record<string, unknown>,
      ),
    } satisfies EventPayloads['audit.recorded']);
  }

  /**
   * `feed:admin` implies reading (configuration §8: read is implied by the admin grant), so an
   * administrator is never shown a registry they can write but not list.
   */
  private authorize(caller: ServiceCaller, need: FeedPermission): void {
    const context = { type: 'feed', channelId: caller.channelId };
    // `feed:admin` implies the others: an administrator may read and run what they define.
    const permissions: FeedPermission[] =
      need === 'feed:admin' ? ['feed:admin'] : [need, 'feed:admin'];
    const allowed = permissions.some((p) => canEnforce(caller.policy, p, context).allowed);
    if (!allowed) throw new Forbidden(`${need} required in channel ${caller.channelId}`);
  }

  /** A person asking for a run is an action on the record: audited, as the run's first revision. */
  private runAudit(caller: ServiceCaller, run: FeedRun): OutboxRecord {
    return this.event(caller, run.channelId, 'audit.recorded', {
      entityType: 'feed-run',
      entityId: run.id,
      revision: run.revision,
      action: 'feed-run.requested',
      origin: { service: 'integration' },
      delta: delta(undefined, {
        feedId: run.feedId,
        feedVersion: run.feedVersion,
        trigger: run.trigger,
        state: run.state,
      }),
    } satisfies EventPayloads['audit.recorded']);
  }

  private audit(
    caller: ServiceCaller,
    action: string,
    before: InboundFeed | OutboundFeed | undefined,
    after: InboundFeed | OutboundFeed,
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

  /** An event Integration emits as itself (a run's), continuing the run's correlation. */
  private serviceEvent(
    channelId: string,
    correlationId: string,
    type: string,
    payload: object,
  ): OutboxRecord {
    return this.event(
      { userId: 'integration', correlationId },
      channelId,
      type,
      payload,
      'service',
    );
  }

  private event(
    caller: Pick<ServiceCaller, 'userId' | 'correlationId'>,
    channelId: string,
    type: string,
    payload: object,
    actorKind: 'user' | 'service' = 'user',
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
      actor: { kind: actorKind, id: caller.userId },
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
    ...(mapping.key !== undefined ? { key: mapping.key } : {}),
    fields: mapping.fields.map((row) => ({
      ...(row.source !== undefined ? { source: row.source } : {}),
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
    ...(input.targetType !== undefined ? { targetType: input.targetType } : {}),
    ...(input.mapping !== undefined ? { mapping: cloneMapping(input.mapping) } : {}),
    ...(input.schedule !== undefined
      ? { schedule: { everyMinutes: input.schedule.everyMinutes } }
      : {}),
    enabled: input.enabled,
    version: meta.version,
    createdBy: meta.createdBy,
    createdAt: meta.createdAt,
    updatedAt: meta.updatedAt,
  };
}

/** The stored outbound record, field by field from the parsed input. */
function outboundRecord(
  input: OutboundFeedInput,
  meta: Pick<
    OutboundFeed,
    'id' | 'channelId' | 'version' | 'createdBy' | 'createdAt' | 'updatedAt'
  >,
): OutboundFeed {
  return {
    id: meta.id,
    channelId: meta.channelId,
    name: input.name,
    ...(input.description !== undefined ? { description: input.description } : {}),
    slug: input.slug,
    kind: input.kind,
    enabled: input.enabled,
    ...(input.launcher !== undefined
      ? { launcher: { apps: input.launcher.apps.map((a) => ({ ...a })) } }
      : {}),
    ...(input.push !== undefined ? { push: { url: input.push.url } } : {}),
    ...(input.custom !== undefined
      ? {
          custom: {
            source: { ...input.custom.source },
            format: input.custom.format,
            fields: input.custom.fields.map((f) => ({ ...f })),
          },
        }
      : {}),
    version: meta.version,
    createdBy: meta.createdBy,
    createdAt: meta.createdAt,
    updatedAt: meta.updatedAt,
  };
}

/** The most broadcast days one pull spans. */
export const PULL_MAX_DAYS = 14;
const DAY = /^\d{4}-\d{2}-\d{2}$/;

/** A pull's broadcast days: given, or today and six days on (UTC). Refused when it cannot be read. */
export function pullRange(
  range: { from?: string; to?: string },
  now: Date,
): { from: string; to: string } {
  const dayOf = (d: Date) => d.toISOString().slice(0, 10);
  const valid = (v: string) => DAY.test(v) && !Number.isNaN(Date.parse(`${v}T00:00:00Z`));
  for (const [name, v] of Object.entries(range)) {
    if (v !== undefined && !valid(v))
      throw new ValidationError(`${name} must be a date, YYYY-MM-DD`);
  }
  const from = range.from ?? dayOf(now);
  const to = range.to ?? dayOf(new Date(Date.parse(`${from}T00:00:00Z`) + 6 * 86_400_000));
  const days = (Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / 86_400_000 + 1;
  if (days < 1) throw new ValidationError('to must not be before from');
  if (days > PULL_MAX_DAYS) {
    throw new ValidationError(`a pull spans at most ${PULL_MAX_DAYS} broadcast days`);
  }
  return { from, to };
}

/** A held category's path, by id — what a profile is resolved over. */
function pathOfCategory(categories: readonly EpgCategory[], id: string): string | undefined {
  return categories.find((c) => c.categoryId === id)?.path;
}

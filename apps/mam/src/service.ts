// MAM's domain service (EP-17.1, EP-17.5, EP-17.6).
//
// Every mutation does four things, in this order and in one transaction:
//   1. scope to the caller's channel,
//   2. authorize with canEnforce and the FULL resource context,
//   3. write the record,
//   4. enqueue the event on the outbox — atomically with (3).
//
// Steps 3 and 4 sharing a transaction is the whole reason the outbox exists: the state change and
// the announcement commit together, or neither does.

import {
  buildEnvelope,
  envelopeShapeErrors,
  isUlid,
  subjectFor,
  ulid,
  validatePayload,
  delta,
  type Delta,
  type Envelope,
  type EventPayloads,
} from '@atlas/contracts';
import { durationMsOf, parseShotList, sameShotList, type ShotListItem } from './shotlist.ts';
import {
  editableMediaKind,
  effectsProblems,
  newEditProject,
  parseEditProjectPatch,
  parseRenderInput,
  parseRenditionRef,
  renderProblem,
  sameTimeline,
  type EditProject,
  type EditProjectProblem,
} from './edit-project.ts';
import { deriveInto, dismissDerived, stampedBy, userWrote } from './provenance.ts';
import { cloneOnto, mergeExtended, mergeTagLabels, versionProblem } from './versions.ts';
import type { Message } from '@atlas/messaging';
import { StaleSetting } from '@atlas/data';
import { addDuration, type RegistryEntry, type SettingValue } from '@atlas/reference';
import {
  SettingsCache,
  type SettingView,
  type SettingWrite,
  type SettingsView,
} from '@atlas/settings';
import { mamSettingsAdmin } from './settings.ts';
import { can, canEnforce, compile, type EffectivePolicy } from '@atlas/policy';
import {
  Conflict,
  currentTraceparent,
  Forbidden,
  NotFound,
  signMediaUrl,
  Unavailable,
  ValidationError,
} from '@atlas/service-kit';
import {
  fieldSchemaProblems,
  orphanedFields,
  requiredFieldNames,
  resolveFields,
  validateExtended,
  type FieldDefinition,
  type FieldSchema,
} from './field-schema.ts';
import {
  fileFromMove,
  fileFromPlacement,
  fileFromRendition,
  fileKey,
  type FileRef,
} from './file.ts';
import type { Verdict, VerdictKind } from './verdict.ts';
import type { AssetCache, CacheFamilies, CacheFamily } from './cache.ts';
import {
  StaleSchema,
  StaleWrite,
  type AssetStore,
  type AssetTx,
  type ExtendedValues,
} from './store.ts';
import {
  childPath,
  createProblems,
  labelOf,
  MAX_CATEGORY_DEPTH,
  moved,
  refuse,
  updateProblems,
  within,
  type Category,
  type CreateCategoryInput,
  type UpdateCategoryInput,
} from './category.ts';
import { StaleCategory, StalePerson, StaleTerm, type FacetFilter } from './store.ts';
import {
  castProblems,
  personProblems,
  refusePerson,
  type CastEntry,
  type CreatePersonInput,
  type Person,
  type UpdatePersonInput,
} from './person.ts';
import {
  createTermProblems,
  isVocabulary,
  refuseTerm,
  resolveTerm,
  TERM_FIELDS,
  TERM_LIST_FIELDS,
  termLabel,
  updateTermProblems,
  VOCABULARIES,
  type CreateTermInput,
  type TermField,
  type UpdateTermInput,
  type Vocabulary,
  type VocabularyTerm,
} from './vocabulary.ts';
import {
  effectiveMediaTypes,
  handlerOf,
  isMediaHandler,
  MEDIA_HANDLERS,
  MEDIA_TYPE_REGISTRY,
  mediaTypeProblem,
  parseMediaTypeInput,
  parseMediaTypeReplace,
  type MediaHandler,
  type MediaTypeEntry,
  type MediaTypeRow,
} from './media-types.ts';
import { ASSET_FIELD_GROUPS, groupsForCoreFields, groupsForExtended } from './field-groups.ts';
import {
  chainOf,
  defaultsProblems,
  effectiveAsset,
  expiryFrom,
  inheritedByAsset,
  inheritedByCategory,
  ASSET_INHERITABLE,
  inheritProblems,
  LIST_DEFAULT_FIELDS,
  MEDIA_DEFAULT_FIELDS,
  POLICY_FIELDS,
  policiesOf,
  windowProblem,
  type Inheritance,
  type MediaDefaultField,
  type MediaDefaults,
} from './inheritance.ts';
import { indexTerms, parseQuery } from './search.ts';
import { sortItemFields, termForLabel } from './feed-items.ts';
import { parseTagLabels, sameTags, type Tag } from './tag.ts';
import {
  BASE_MANDATORY_FIELDS,
  presentFieldsOf,
  type Asset,
  type CreateAssetInput,
  type UpdateAssetInput,
} from './asset.ts';
import {
  canTransition,
  eventFor,
  hasLapsed,
  isPurgeable,
  ASSET_STATES,
  type AssetState,
  type LifecycleAction,
  type LifecycleContext,
} from './lifecycle.ts';

export interface MamOptions {
  store: AssetStore;
  /** Extra mandatory fields for a category, beyond the platform's base set. */
  mandatoryFieldsFor?: (asset: Asset) => readonly string[];
  /**
   * Terms per controlled vocabulary, for validating `type: 'vocabulary'` fields.
   *
   * The cached snapshot in a deployment (`@atlas/reference`). A vocabulary that is absent makes
   * its fields unwritable rather than unchecked — see `field-schema.ts`.
   */
  vocabularies?: () => ReadonlyMap<string, ReadonlySet<string>>;
  /**
   * The read cache for hot assets (EP-17.7). Absent, every read goes to the store. See
   * `cache.ts` for what is cached and, more importantly, how it is invalidated.
   */
  cache?: AssetCache;
  /** One call per cached read, for the hit-rate counter. `family`, never an id, is the label. */
  onCacheRead?: (family: CacheFamily, outcome: CacheOutcome) => void;
  /**
   * Signing media URLs (ADR-0012): the first of `media-url-keys`, and how long a URL lives. Absent,
   * a media URL is a 503 — the platform is not configured to serve media to browsers.
   */
  mediaUrls?: { key: string; ttlSeconds: number };
  now?: () => Date;
  /**
   * MAM's settings rows held per channel (EP-33.2) — cleared after a write here and on every
   * `config.changed` for area `mam` (main.ts subscribes in broadcast mode). Omit for a fresh one.
   */
  settingsCache?: SettingsCache;
  /**
   * EP-34.2: an ingest named a category that no longer takes media by the time its asset is
   * created — the asset goes in uncategorized; why is the log's.
   */
  onIngestCategoryDropped?: (
    reason: string,
    context: { assetId: string; categoryId: string },
  ) => void;
}

export type CacheOutcome = 'hit' | 'miss' | 'bypass';

/**
 * How a read may be answered.
 *
 * `fresh` reads through the cache — what `Cache-Control: no-cache` on the request means, and what
 * a client refetching on a live event asks for, since the event and this replica's eviction are
 * two consumers of one stream with no order between them.
 */
export interface ReadOptions {
  fresh?: boolean;
}

/**
 * Extended field names are namespaced in the lifecycle context.
 *
 * An operator is free to define an extended field called `title`, and the core asset already has
 * one. Without a prefix the mandatory-metadata gate would see a single flat `title` and let the
 * core value satisfy a requirement on the extended field — passing a check nobody actually met.
 */
const EXTENDED_PREFIX = 'extended.';

/**
 * The field group a tag write belongs to.
 *
 * The starter roles scope `asset:write` by field group — an Editor gets `core`, `taxonomy`, `cast`
 * and `shotlist`; a Librarian gets `files` and `rights`
 * ([authorization-model.md §9](../../../docs/architecture/authorization-model.md)). Asking without
 * a group means *any* group satisfies the check, so naming it here is a genuine narrowing: a
 * Librarian's file-and-rights grant no longer reaches an asset's keywords.
 */
const TAXONOMY_GROUP = 'taxonomy';
/** The shot list's field group (authorization-model §3.1): the Editor's. */
const SHOTLIST_GROUP = 'shotlist';

/** Page size when a caller does not ask. Large enough to be useful, small enough to render. */
const DEFAULT_SEARCH_LIMIT = 50;
const MAX_SEARCH_LIMIT = 200;

/**
 * How many candidates to pull per requested result.
 *
 * Search authorizes each hit individually, so the store's rows are a superset of what the caller
 * may see. Four is a guess, and an honest one: a caller whose grant covers most of the channel
 * never notices, and one whose grant covers a narrow slice may get a short page even though more
 * matches exist. Fixing that properly means pushing the policy predicate into the query, which is
 * the point at which the search engine has to understand the authorization model.
 */
const SEARCH_OVERFETCH = 4;

/** Listing page size, and the same over-fetch reasoning as search. */
const DEFAULT_PAGE_LIMIT = 50;
const MAX_PAGE_LIMIT = 200;
const PAGE_OVERFETCH = 4;

/**
 * How many store round trips one listing request may make while trying to fill its page.
 *
 * Without a bound, a caller whose read grant matches almost nothing walks the whole channel to
 * discover that — turning a listing into a denial of service against its own database. With it,
 * they get a short page and a cursor, which is the honest answer: "nothing here, continue from
 * this point".
 */
const MAX_PAGE_SCANS = 5;

/** How many versions either side of an asset its chain read walks (EP-27.6) — a bound, not a rule. */
const MAX_CHAIN = 100;

/** Where to resume. `cursor` is the last id the caller has already been shown a decision for. */
export interface ListPage {
  limit?: number;
  cursor?: string;
  /** `desc` reads newest-first — what a "Recent" listing means (EP-20.1). Default `asc`. */
  order?: 'asc' | 'desc';
  /** Only assets in this category (#260) — the Media panel's browse tree. */
  categoryId?: string;
  /** With `categoryId`: that category AND everything below it. */
  subtree?: boolean;
  /** Only assets in these lifecycle states (EP-24.9) — `ready,expired` is the review queue. */
  states?: readonly AssetState[];
}

/** What an authorization check knows about the asset it is asked about. */
interface AssetScope {
  categoryPath?: string;
  ownerId?: string;
  /**
   * The asset's lifecycle state, for a grant narrowed by `states` (authorization-model §5). Before
   * ADR-0013 nothing here carried it, so such a grant — strict mode, a predicate with no value —
   * matched no asset at all; the first one written (svc-integration's `states: ["approved"]`) found
   * it on the cluster.
   */
  state?: string;
}

/**
 * A page of results.
 *
 * `nextCursor` absent means the channel is exhausted. Present with a SHORT `items` is normal, not a
 * bug: the permission filter runs after the read, so a page can legitimately come back thin while
 * more matches lie beyond it.
 */
export interface Page<T> {
  items: T[];
  nextCursor?: string;
}

/** The text an asset is findable by, gathered from every part of it that carries words. */
export interface SearchSources {
  tagLabels: readonly string[];
  extended: ExtendedValues;
}

/**
 * Flatten an asset into search terms.
 *
 * Only string-ish extended values are indexed. A number, a boolean or a date renders as a token
 * nobody searches for — `true`, `4.5` — while filling the index with noise; those belong in the
 * structured filters that arrive with faceted search, not in free text.
 */
function termsFor(asset: Asset, sources: SearchSources): string[] {
  const extendedText = Object.values(sources.extended).filter(
    (v): v is string => typeof v === 'string',
  );
  return indexTerms([
    asset.title,
    asset.description,
    // The MEDIA TYPE and structure are words an editor genuinely searches by ("video", "drama").
    // Ids are not: a ULID is not a term, and `categoryId` is one until categories exist.
    asset.mediaType,
    ...sources.tagLabels,
    ...extendedText,
  ]);
}

/** Who is asking, and in which tenant. Established by the gateway, never parsed from a JWT here. */
export interface Caller {
  userId: string;
  channelId: string;
  policy: EffectivePolicy;
  correlationId?: string;
  /** The message this write answers (EP-03.5) — set by the mirror, never by a request. */
  causationId?: string;
  /** Who the envelope names as actor. A person by default; this service for what it does itself. */
  actorKind?: 'user' | 'service';
}

/**
 * The platform's own hands (EP-17.8): the caller for a mutation no person requested — a mirror
 * of another service's event. Its policy is empty and never consulted; a system path does not go
 * through `authorize`, which is exactly why it is a separate constructor rather than a grant.
 */
const SYSTEM_POLICY = compile({ subjectId: 'mam', permVersion: 0, rules: [] });
export const systemCaller = (
  channelId: string,
  cause?: Pick<Envelope, 'messageId' | 'correlationId'>,
): Caller => ({
  userId: 'mam',
  channelId,
  policy: SYSTEM_POLICY,
  actorKind: 'service',
  // follow()'s rule (@atlas/contracts, EP-03.5): the cause's chain continues — or starts at the
  // cause when it carried none — and every record this write emits names the message it answers.
  ...(cause
    ? { correlationId: cause.correlationId ?? cause.messageId, causationId: cause.messageId }
    : {}),
});

export type MirrorOutcome = 'applied' | 'duplicate';
/** What MAM did with a `feed.item.received` (EP-32.5). */
export type FeedItemOutcome = MirrorOutcome | 'rejected' | 'skipped';

/**
 * What `GET /reference` returns for MAM — the shape mam.yaml's `ReferenceSnapshot` describes.
 *
 * `key` is the NORMALIZED label and `label` the display spelling, because a snapshot is used for
 * validation ("is this a known tag?") as well as for rendering, and those want different strings.
 */
export interface MamReferenceSnapshot {
  configVersion: number;
  /**
   * Tier-1 registries by name (EP-33.4): `media-type` — the channel's ENABLED media types, what
   * a picker offers and a write is validated against.
   */
  registries: Record<string, RegistryEntry[]>;
  /** MAM's settings resolved for the channel, by qualified key (EP-33.2); `null` = unset. */
  settings: Record<string, SettingValue>;
  vocabularies: {
    tag: Array<{ id: string; key: string; label: string }>;
    /** The live tree (#260): what a client validates a `categoryId` against. */
    category: Array<{
      id: string;
      key: string;
      label: string;
      labels: Record<string, string>;
      parentId?: string;
      path: string;
      mediaAddable: boolean;
    }>;
  } & Record<Vocabulary, VocabularyTermRef[]>;
}

/** A live term as the reference snapshot carries it (EP-28.3). */
export interface VocabularyTermRef {
  id: string;
  key: string;
  label: string;
  labels: Record<string, string>;
}

/** What a list shows when no state is asked for: everything but the purged tombstones. */
const LISTED_BY_DEFAULT: AssetState[] = ASSET_STATES.filter((s) => s !== 'purged');

export class MamService {
  private readonly options: MamOptions;
  private readonly now: () => Date;

  constructor(options: MamOptions) {
    this.options = options;
    this.now = options.now ?? (() => new Date());
    this.settingsCache = options.settingsCache ?? new SettingsCache();
  }

  private readonly settingsCache: SettingsCache;

  // --- reads -----------------------------------------------------------------

  /**
   * Fetch one asset.
   *
   * A cross-tenant id is reported as NOT FOUND, not FORBIDDEN. "You may not see this" confirms the
   * asset exists, which is itself a leak across a tenant boundary.
   */
  async get(caller: Caller, id: string, options: ReadOptions = {}): Promise<Asset> {
    const asset = await this.cachedAsset(id, options.fresh ?? false);
    if (!asset || asset.channelId !== caller.channelId) throw new NotFound(`no asset ${id}`);
    this.authorize(caller, 'asset:read', await this.scopeOf(asset));
    return asset;
  }

  /**
   * The base of a mutation: the same scoping and permission as {@link get}, from the STORE.
   *
   * A write computes `version + 1` from what it read. Read from another replica's stale cache
   * entry, that is a lost update wearing a valid version number — so a mutation's base never comes
   * from the cache, whatever the cache's invalidation promises.
   */
  /**
   * The asset as a WRITE reads it. A purged asset is a tombstone (EP-24.6): read as ever, written
   * never — its files are gone and its record is what the retention left behind.
   */
  private async fresh(caller: Caller, id: string): Promise<Asset> {
    const asset = await this.get(caller, id, { fresh: true });
    if (asset.state === 'purged') {
      throw new Conflict(`asset ${id} was purged — its record is kept, and it cannot change`);
    }
    return asset;
  }

  // --- the read cache (EP-17.7) ---------------------------------------------

  private async cachedAsset(id: string, fresh: boolean): Promise<Asset | undefined> {
    return this.cached('asset', id, fresh, () => this.options.store.get(id));
  }

  private async cachedExtended(id: string, fresh: boolean): Promise<ExtendedValues | undefined> {
    const value = await this.cached(
      'extended',
      id,
      fresh,
      async () => (await this.options.store.extended(id)) ?? null,
    );
    return value ?? undefined;
  }

  private async cachedTags(id: string, fresh: boolean): Promise<Tag[]> {
    return (await this.cached('tags', id, fresh, () => this.options.store.tagsOf(id))) ?? [];
  }

  /**
   * Cache-aside for one family. A miss is NOT cached: a probe for an id that does not exist is an
   * index lookup anyway, and an unbounded key space of misses is how a cache is filled with
   * nothing.
   */
  private async cached<F extends CacheFamily>(
    family: F,
    id: string,
    fresh: boolean,
    load: () => Promise<CacheFamilies[F] | undefined>,
  ): Promise<CacheFamilies[F] | undefined> {
    const cache = this.options.cache;
    if (!cache || fresh) {
      if (cache) this.options.onCacheRead?.(family, 'bypass');
      return load();
    }
    const hit = await cache.get(id, family);
    if (hit !== undefined) {
      this.options.onCacheRead?.(family, 'hit');
      return hit;
    }
    this.options.onCacheRead?.(family, 'miss');
    const loaded = await load();
    if (loaded !== undefined) await cache.set(id, family, loaded);
    return loaded;
  }

  /**
   * Forget what is cached about one asset — called after every committed mutation here, and by
   * the broadcast subscription for the mutations OTHER replicas commit (`cache-invalidation.ts`).
   */
  async evictCached(assetId: string): Promise<void> {
    await this.options.cache?.evict(assetId);
  }

  /**
   * One page of the caller's channel, filtered to what they may actually read.
   *
   * This used to ask `canEnforce('asset:read')` once with no category and then return the channel
   * unfiltered — wrong in **both** directions at once, which is why neither half had surfaced. A
   * read grant scoped to `categoryPaths` cannot satisfy a check that names no category, so a
   * category-scoped reader was refused outright; and anyone who *did* pass saw every asset in the
   * channel, including the ones their scope excluded. Each bug hid the other.
   *
   * So: lenient once as an early-out (see {@link search} for why strict is wrong there), then the
   * strict evaluator per asset with the full resource context — which is the only place the
   * question "may you read THIS" can honestly be answered.
   */
  /**
   * How many assets are in each lifecycle state, across the WHOLE channel.
   *
   * Only for callers whose read grant is unconditioned, and the check is what makes that safe:
   * `canEnforce` with a context carrying ONLY `channelId` passes exactly when no matching rule
   * narrows by category, state or ownership — because in strict mode a declared predicate with no
   * supplied value cannot be satisfied. That is not a clever reuse of the flag, it is the property
   * it exists for, and it is the precondition for this aggregate to be a true statement.
   *
   * WHY A CATEGORY-SCOPED READER IS REFUSED RATHER THAN SERVED A FILTERED NUMBER. The store counts
   * with a `GROUP BY` over an index; it cannot apply the per-asset check {@link list} runs, and
   * making it do so means scanning the channel — which is the cost this endpoint exists to avoid.
   * The two honest options are a refusal or a scan, and #236 is the reminder of what the third
   * option costs: `list()` once answered a category-scoped reader with the whole channel.
   *
   * A refusal is not a regression for those callers. Studio falls back to counting through
   * `list()`, which is per-asset filtered and therefore right for them — just bounded.
   */
  /**
   * What the asset inherits (EP-28.2): each media default it does not set, and the policies of its
   * category's chain, each with the category it comes from. Live — read, never stored.
   */
  async inherited(caller: Caller, id: string): Promise<Inheritance & { assetId: string }> {
    const asset = await this.get(caller, id, { fresh: true });
    return { assetId: asset.id, ...(await this.inheritanceOf(asset)) };
  }

  /** The asset's inheritance from its category chain; nothing when it has no category. */
  private async inheritanceOf(asset: Asset): Promise<Inheritance> {
    if (asset.categoryId === undefined) return { defaults: {}, policies: {} };
    const tree = await this.options.store.categories(asset.channelId);
    const node = tree.find((c) => c.id === asset.categoryId);
    if (!node) return { defaults: {}, policies: {} };
    // Tags are the asset's own resource: "none of its own" is "no tags" (EP-28.4).
    const hasOwnTags = (await this.options.store.tagsOf(asset.id)).length > 0;
    return inheritedByAsset(asset, chainOf(tree, node), hasOwnTags);
  }

  async counts(caller: Caller): Promise<Record<string, number>> {
    if (!canEnforce(caller.policy, 'asset:read', { channelId: caller.channelId }).allowed) {
      throw new Forbidden(
        'state counts are available only to callers who may read the whole channel; ' +
          'a grant narrowed by category, state or ownership must count through /assets',
      );
    }
    return this.options.store.countByState(caller.channelId);
  }

  async list(caller: Caller, options: ListPage = {}): Promise<Page<Asset>> {
    if (!can(caller.policy, 'asset:read', { channelId: caller.channelId }).allowed) {
      throw new Forbidden('no rule grants "asset:read"');
    }

    const limit = Math.min(Math.max(options.limit ?? DEFAULT_PAGE_LIMIT, 1), MAX_PAGE_LIMIT);
    const categoryIds =
      options.categoryId === undefined
        ? undefined
        : await this.categoryFilter(caller.channelId, options.categoryId, options.subtree ?? false);
    const items: Asset[] = [];
    let cursor = options.cursor;
    let more = true;
    let scans = 0;

    // Filtering happens after the read, so a page from the store is a superset of the page the
    // caller gets. Looping fills the page instead of returning a short one — but bounded, because
    // a caller who may read almost nothing would otherwise walk the entire channel in one request
    // and turn a listing into a denial of service against its own database.
    while (items.length < limit && more && scans < MAX_PAGE_SCANS) {
      scans++;
      const fetch = limit * PAGE_OVERFETCH;
      const page = await this.options.store.listByChannel(caller.channelId, {
        limit: fetch,
        ...defined({
          after: cursor,
          order: options.order,
          categoryIds,
          // EP-24.6: a tombstone is listed only when asked for (`?state=purged`).
          states: options.states ?? LISTED_BY_DEFAULT,
        }),
      });
      // A short page from the store means the channel is exhausted; a full one means there is more.
      more = page.length === fetch;
      // One query for the page's category paths, not one per asset.
      const paths = await this.pathsOf(page);

      for (const asset of page) {
        if (items.length >= limit) {
          // Stopped mid-page: everything after this point is undecided, so there IS more.
          more = true;
          break;
        }
        // The cursor advances per asset CONSIDERED, not per asset returned. Advancing it to the
        // end of the store's page would skip every row this loop never reached; advancing it only
        // on a match would re-scan the filtered ones forever.
        cursor = asset.id;
        if (this.mayRead(caller, asset, paths)) items.push(asset);
      }
    }

    return { items, ...defined({ nextCursor: more && cursor !== undefined ? cursor : undefined }) };
  }

  // --- ingest into a category (EP-34.2) ---------------------------------------

  /**
   * May `userId` file what they ingest in `categoryId`? RIM asks before any bytes (an upload's
   * start, a watch folder or recorder saved), signed with a READ key (`/internal/v1/ingest-category`).
   * The same question `POST /assets` asks of a person creating an asset in a category (#260): a
   * live category of the channel that takes media (422 otherwise), and `asset:write` on its path
   * from the person's OWN policy (403 otherwise; no policy is no). A media file arrives with a
   * title, a media type and a file type, so those are the field groups asked for, as for a create.
   * Read-only: nothing is written.
   */
  async checkIngestCategory(
    input: { channelId: string; categoryId: string; userId: string },
    policy: EffectivePolicy | undefined,
  ): Promise<void> {
    const category = await this.requireCategory(input.channelId, input.categoryId);
    if (!policy) throw new Forbidden(`${input.userId} holds no policy in this platform`);
    this.authorizeGroups(
      { userId: input.userId, channelId: input.channelId, policy },
      'asset:write',
      { categoryPath: category.path },
      groupsForCoreFields(['title', 'mediaType', 'fileType', 'categoryId']),
    );
  }

  // --- writes ----------------------------------------------------------------

  async create(caller: Caller, input: CreateAssetInput): Promise<Asset> {
    // No resource yet, so the check asks the broad question — but still inside the caller's
    // channel, which is the part that must never be omitted, and narrowed to the field groups the
    // input actually touches. Creating an asset WITH an expiry is a rights write; creating one
    // without is not, and an Editor should not need a Librarian's grant for the ordinary case.
    // With a category, the check is against ITS path (#260): a writer scoped to /news/ creates in
    // /news/, and nowhere else. Without one, the broad question, as before.
    const category =
      input.categoryId === undefined
        ? undefined
        : await this.requireCategory(caller.channelId, input.categoryId);
    this.authorizeGroups(
      caller,
      'asset:write',
      { ...defined({ categoryPath: category?.path }) },
      groupsForCoreFields(Object.keys(input)),
    );

    if (!input.title?.trim()) throw new ValidationError('title is required');
    if (!input.mediaType?.trim()) throw new ValidationError('mediaType is required');
    if (!input.fileType?.trim()) throw new ValidationError('fileType is required');
    // EP-33.4: an enabled entry of the channel's media-type registry (configuration §12).
    const mediaTypeRefused = mediaTypeProblem(
      await this.mediaTypesOf(caller.channelId),
      input.mediaType,
    );
    if (mediaTypeRefused) throw new ValidationError(mediaTypeRefused);
    refuse([
      ...defaultsProblems(input as unknown as Record<string, unknown>),
      ...castProblems(input.cast),
    ]);
    await this.requireTerms(caller.channelId, input as unknown as Record<string, unknown>);
    await this.requireCast(caller.channelId, input.cast);

    const at = this.now().toISOString();
    const base: Asset = {
      id: ulid(),
      channelId: caller.channelId,
      title: input.title,
      mediaType: input.mediaType,
      fileType: input.fileType,
      state: 'created',
      version: 1,
      hasRenditions: false,
      createdBy: caller.userId,
      createdAt: at,
      updatedAt: at,
      ...defined({
        description: input.description,
        categoryId: input.categoryId,
        structureId: input.structureId,
        genre: input.genre,
        supplyType: input.supplyType,
        productionGroup: input.productionGroup,
        productionDate: input.productionDate,
        textLanguage: input.textLanguage,
        subjectIds: input.subjectIds,
        classificationIds: input.classificationIds,
        cast: input.cast,
        episodeNo: input.episodeNo,
        durationSec: input.durationSec,
        allowedBroadcastCount: input.allowedBroadcastCount,
        expiresAt: input.expiresAt,
      }),
    };
    // EP-27.5: everything a person sends on create is theirs.
    const asset = userWrote(base, personalFields(base), caller.userId, at);

    await this.commit(
      caller,
      asset,
      undefined,
      'asset.created',
      {
        assetId: asset.id,
        core: {
          title: asset.title,
          fileType: asset.fileType,
          ...defined({ description: asset.description, durationSec: asset.durationSec }),
        },
      },
      // A new asset has neither tags nor a document yet, so the sources are known without a read.
      { tagLabels: [], extended: {} },
    );

    return asset;
  }

  /**
   * Change an asset's core metadata. `inherit` names media defaults the asset stops setting, so its
   * category's value shows through again (EP-28.2) — the "reset to inherited" of data-model §2.2.
   */
  async update(
    caller: Caller,
    id: string,
    patch: UpdateAssetInput & { inherit?: unknown },
  ): Promise<Asset> {
    return this.onCurrent(() => this.updateOnce(caller, id, patch));
  }

  private async updateOnce(
    caller: Caller,
    id: string,
    patch: UpdateAssetInput & { inherit?: unknown },
  ): Promise<Asset> {
    refuse([
      ...defaultsProblems(patch as unknown as Record<string, unknown>),
      ...inheritProblems(patch.inherit, ASSET_INHERITABLE),
      ...castProblems(patch.cast),
    ]);
    const inherit = (patch.inherit ?? []) as (
      MediaDefaultField | 'subjectIds' | 'classificationIds' | 'cast'
    )[];
    const clash = inherit.filter((f) => patch[f] !== undefined);
    if (clash.length > 0) {
      throw new ValidationError(`${clash.join(', ')}: set and inherited at once — choose one`);
    }
    const existing = await this.fresh(caller, id);

    // ALLOWLIST, not the caller's object. `UpdateAssetInput` omits `state`, but a type is erased
    // at runtime and this patch arrives as JSON — spreading it would let `{"state":"approved"}`
    // route straight around review. Same for id, channelId, version and the audit fields.
    const safe = pickUpdatable(patch);
    // A term field CHANGED must name a live term; one re-sent unchanged is left as it is, so a
    // value written before the vocabulary existed does not block an unrelated edit.
    await this.requireTerms(
      existing.channelId,
      Object.fromEntries(
        Object.entries(safe).filter(([f, v]) => !same(v, existing[f as keyof UpdateAssetInput])),
      ),
    );
    if (!same(safe.cast, existing.cast)) await this.requireCast(existing.channelId, safe.cast);

    const changedFields = [
      ...(Object.keys(safe) as (keyof UpdateAssetInput)[]).filter(
        // By value: a list re-sent with the same ids is no change.
        (key) => safe[key] !== undefined && !same(safe[key], existing[key]),
      ),
      // Inheriting a field the asset set is a change; inheriting one it never set is not.
      ...inherit.filter((f) => existing[f] !== undefined),
    ];
    // No-op PATCHes are common from UIs that submit whole forms. Emitting `asset.updated` with an
    // empty changedFields would both violate the contract (minItems: 1) and wake every consumer
    // for nothing.
    if (changedFields.length === 0) return existing;

    // Authorized on the groups the CHANGED fields belong to, after the no-op check — so a form
    // resubmitting an untouched `expiresAt` does not demand a rights grant to change a title.
    // A patch spanning several groups needs all of them; holding one is not holding the others.
    this.authorizeGroups(
      caller,
      'asset:write',
      await this.scopeOf(existing),
      groupsForCoreFields(changedFields),
    );
    // Moving an asset INTO a category is a write there too: a writer scoped to /news/ cannot
    // file an asset under /sports/ (#260). The target must also be a live, addable category.
    if (changedFields.includes('categoryId') && safe.categoryId !== undefined) {
      const target = await this.requireCategory(caller.channelId, safe.categoryId);
      this.authorizeGroups(
        caller,
        'asset:write',
        {
          categoryPath: target.path,
          ...defined({ ownerId: existing.createdBy, state: existing.state }),
        },
        groupsForCoreFields(['categoryId']),
      );
    }

    const updated: Asset = {
      ...existing,
      ...defined(safe),
      version: existing.version + 1,
      updatedAt: this.now().toISOString(),
    };
    for (const field of inherit) delete updated[field];
    // An expiry set by hand is the asset's own, whatever a category default once put there.
    if (changedFields.includes('expiresAt')) delete updated.expirySource;
    // EP-27.5: what the person wrote is theirs — and anything held beside it is settled by it.
    const owned = userWrote(
      updated,
      changedFields.filter((f) => !(inherit as string[]).includes(f)),
      caller.userId,
      updated.updatedAt,
      inherit,
    );

    await this.commit(
      caller,
      owned,
      existing,
      'asset.updated',
      {
        assetId: updated.id,
        changedFields,
        source: 'user',
        // The one lifecycle value an edit changes, carried with its name: Scheduling keeps each
        // approval's expiry to validate against (EP-31) and must not have to read it back.
        ...(changedFields.includes('expiresAt') ? { expiresAt: updated.expiresAt ?? null } : {}),
        // Likewise for HSM, which keeps it to know when media is used up (EP-36.3).
        ...(changedFields.includes('allowedBroadcastCount')
          ? { allowedBroadcastCount: updated.allowedBroadcastCount ?? null }
          : {}),
        // And for Newsroom, whose clips play a part of it (EP-38.4).
        ...(changedFields.includes('durationSec')
          ? { durationSec: updated.durationSec ?? null }
          : {}),
      },
      // `title` and `description` are indexed, so this path must reindex. Tags and the extended
      // document are untouched here, and are read rather than assumed empty — assuming would
      // silently strip every tag term from the index on an ordinary rename.
      await this.sourcesFor(existing),
    );

    return owned;
  }

  /**
   * EP-27.5: drop a value held beside a field a person set, unused (taking it is a PATCH of the
   * field). Authorized as a write of that field — the held value is part of how the field reads.
   */
  async dismissDerived(caller: Caller, id: string, field: string): Promise<Asset> {
    return this.onCurrent(() => this.dismissDerivedOnce(caller, id, field));
  }

  private async dismissDerivedOnce(caller: Caller, id: string, field: string): Promise<Asset> {
    const existing = await this.fresh(caller, id);
    const groups = groupsForCoreFields([field]);
    if (groups.length === 0) throw new NotFound(`${field} is not a core field`);
    this.authorizeGroups(caller, 'asset:write', await this.scopeOf(existing), groups);
    const without = dismissDerived(existing, field);
    if (!without) throw new NotFound(`nothing is held for ${field}`);
    const updated: Asset = {
      ...without,
      version: existing.version + 1,
      updatedAt: this.now().toISOString(),
    };
    await this.commit(caller, updated, existing, 'asset.updated', {
      assetId: updated.id,
      changedFields: [`derived.${field}`],
      source: 'user',
    });
    return updated;
  }

  // --- the version chain (EP-27.6; versions.ts) ------------------------------

  /**
   * Make `newId` — an asset carrying new media — the next version of `id` (FR-MAM-6, FR-APP-3):
   * the old asset's metadata copied onto it by versions.ts's rule, the two linked (`replacesId` /
   * `replacedById`), `asset.replaced` announced. ONE transaction: both records, the copied tags and
   * document, both audit deltas and both events, or none of it.
   *
   * Authorized, decided with the product owner: `asset:write` on the OLD asset's `core` group —
   * superseding it is an editorial act — and `asset:write` on the new asset for every group the
   * copy writes, where the new asset is now AND where the copy puts it (its category may change).
   */
  async createVersion(caller: Caller, id: string, body: unknown): Promise<Asset> {
    const newId = parseVersionInput(body);
    return this.onCurrent(() => this.createVersionOnce(caller, id, newId));
  }

  private async createVersionOnce(caller: Caller, id: string, newId: string): Promise<Asset> {
    const previous = await this.fresh(caller, id);
    const next = await this.fresh(caller, newId);
    const problem = versionProblem(previous, next);
    if (problem) {
      throw problem.status === 409
        ? new Conflict(problem.message)
        : new ValidationError(problem.message);
    }
    this.authorize(caller, 'asset:write', await this.scopeOf(previous), 'core');

    const { asset: copied, cloned } = cloneOnto(previous, next);
    const [previousTags, nextTags, previousDoc, nextDoc] = await Promise.all([
      this.options.store.tagsOf(previous.id),
      this.options.store.tagsOf(next.id),
      this.options.store.extended(previous.id),
      this.options.store.extended(next.id),
    ]);
    const tags = mergeTagLabels(previousTags, nextTags);
    const doc = mergeExtended(previousDoc ?? {}, nextDoc ?? {});
    const fields = await this.fieldsFor(copied);
    const groups = [
      ...new Set([
        'core', // `replacesId` — the link itself
        ...groupsForCoreFields(cloned),
        ...(tags.added ? [TAXONOMY_GROUP] : []),
        ...groupsForExtended(fields, doc.cloned),
      ]),
    ].sort();
    this.authorizeGroups(caller, 'asset:write', await this.scopeOf(next), groups);
    this.authorizeGroups(caller, 'asset:write', await this.scopeOf(copied), groups);

    const at = this.now().toISOString();
    const version: Asset = { ...copied, version: next.version + 1, updatedAt: at };
    const superseded: Asset = {
      ...previous,
      replacedById: next.id,
      version: previous.version + 1,
      updatedAt: at,
    };
    const changedFields = [
      ...cloned,
      ...(tags.added ? ['tags'] : []),
      ...doc.cloned.map((name) => `${EXTENDED_PREFIX}${name}`),
      'replacesId',
    ];
    const sideTables: Delta = {
      ...(tags.added
        ? {
            tags: {
              before: nextTags.map((t) => t.label),
              after: tags.labels.map((t) => t.label),
            },
          }
        : {}),
      ...(doc.cloned.length > 0 ? { extended: { before: nextDoc ?? {}, after: doc.merged } } : {}),
    };
    const replaced = this.eventRecord(caller, previous.channelId, 'asset.replaced', {
      oldId: previous.id,
      newId: next.id,
    } satisfies EventPayloads['asset.replaced']);
    const supersededAudit = this.auditRecord(caller, superseded, previous, 'asset.replaced');

    await this.commitWith(
      caller,
      version,
      next,
      {
        type: 'asset.updated',
        payload: {
          assetId: version.id,
          changedFields,
          source: 'user',
          ...(changedFields.includes('allowedBroadcastCount')
            ? { allowedBroadcastCount: version.allowedBroadcastCount ?? null }
            : {}),
        },
        delta: sideTables,
      },
      async (tx) => {
        await tx.put(superseded, previous.version);
        if (tags.added) {
          await tx.setTags(
            version.id,
            version.channelId,
            tags.labels.map((t) => ({ id: ulid(), ...t })),
          );
        }
        if (doc.cloned.length > 0) await tx.putExtended(version.id, version.channelId, doc.merged);
        await tx.enqueue(replaced);
        await tx.enqueue(supersededAudit);
      },
      { tagLabels: tags.labels.map((t) => t.label), extended: doc.merged },
    );
    await this.evictCached(previous.id);
    return version;
  }

  /**
   * The asset's version chain, oldest first (EP-27.6) — what Studio's Versions section shows.
   * Each version is listed only where the caller may read it: versions can sit in different
   * categories, and the chain is no way round a narrower grant.
   */
  async versions(caller: Caller, id: string): Promise<Asset[]> {
    const asset = await this.get(caller, id);
    const back: Asset[] = [];
    const forward: Asset[] = [];
    const seen = new Set([asset.id]);
    const walk = async (start: string | undefined, step: (a: Asset) => string | undefined) => {
      const out: Asset[] = [];
      for (let at = start; at !== undefined && out.length < MAX_CHAIN && !seen.has(at);) {
        seen.add(at);
        const found = await this.options.store.get(at);
        if (!found || found.channelId !== caller.channelId) break;
        out.push(found);
        at = step(found);
      }
      return out;
    };
    back.push(...(await walk(asset.replacesId, (a) => a.replacesId)));
    forward.push(...(await walk(asset.replacedById, (a) => a.replacedById)));
    const chain = [...back.reverse(), asset, ...forward];
    const paths = await this.pathsOf(chain);
    return chain.filter((a) => a.id === asset.id || this.mayRead(caller, a, paths));
  }

  /**
   * Move an asset through its lifecycle.
   *
   * The single entry point for state change — `update()` cannot touch `state`, so review cannot be
   * routed around by a metadata PATCH.
   */
  async transition(
    caller: Caller,
    id: string,
    action: LifecycleAction,
    options: TransitionOptions = {},
  ): Promise<Asset> {
    const asset = await this.onCurrent(() => this.transitionOnce(caller, id, action, options));
    return action === 'markReady' ? this.autoApprove(caller, asset) : asset;
  }

  /**
   * EP-28.7, decided with the product owner: media whose category chain says `reviewNeeded: false`
   * is APPROVED as it becomes ready — by MAM itself (actor `service`, approver `mam`,
   * `automatic: true`), audited like any approval and with the category's default expiry
   * snapshotted. Only an explicit `false` does it: a chain that says nothing still needs a person.
   * A second commit after `ready`, not part of it: the asset WAS ready, and the log says both.
   */
  private async autoApprove(caller: Caller, ready: Asset): Promise<Asset> {
    if (ready.state !== 'ready') return ready;
    if ((await this.inheritanceOf(ready)).policies.reviewNeeded?.value !== false) return ready;
    const system: Caller = { ...caller, userId: 'mam', actorKind: 'service' };
    return this.onCurrent(async () => {
      const existing = await this.cachedAsset(ready.id, true);
      if (!existing || existing.state !== 'ready') return existing ?? ready;
      if (!canTransition(await this.contextFor(existing), 'approve').allowed) return existing;
      const updated: Asset = {
        ...existing,
        state: 'approved',
        version: existing.version + 1,
        updatedAt: this.now().toISOString(),
        approvedBy: 'mam',
      };
      await this.snapshotExpiry(existing, updated);
      const verdict = verdictOf(updated, 'approved', 'mam', { automatic: true });
      await this.commitWith(
        system,
        updated,
        existing,
        {
          type: 'asset.approved',
          payload: {
            assetId: updated.id,
            approver: 'mam',
            approvedAt: updated.updatedAt,
            automatic: true,
            ...defined({
              expiresAt: updated.expiresAt,
              keepDuration: (await this.inheritanceOf(updated)).policies.keepDuration?.value,
              // A cleared count is stored as null, which the payload does not carry.
              allowedBroadcastCount: updated.allowedBroadcastCount ?? undefined,
            }),
            createdBy: updated.createdBy,
            ...defined({ categoryPath: (await this.scopeOf(updated)).categoryPath }),
          } satisfies EventPayloads['asset.approved'],
        },
        (tx) => tx.appendVerdict(verdict),
      );
      return updated;
    });
  }

  /**
   * EP-24.5, the expiry sweep (review plan WS-D1): every approved asset whose `expiresAt` has
   * passed becomes `expired`, needing re-review — in every channel, the longest-lapsed first, a
   * batch at a time. MAM itself is the actor; each asset is its own unit of work through the same
   * commit as any transition (`asset.expired` and its `audit.recorded` in the transaction), and a
   * compare-and-set on its version: a second sweep — another replica's, the next tick's — finds
   * it no longer approved and writes nothing, so the sweep needs no leader. Catch-up after an
   * outage is the first tick: the state lives in the row, not in a timer. Returns how many it
   * expired.
   */
  async expireLapsed(limit = 100): Promise<number> {
    const now = this.now();
    let expired = 0;
    for (const due of await this.options.store.lapsed(now.toISOString(), limit)) {
      const done = await this.onCurrent(async () => {
        const existing = await this.cachedAsset(due.id, true);
        if (!existing || !hasLapsed(await this.contextFor(existing), now)) return false;
        const updated: Asset = {
          ...existing,
          state: 'expired',
          version: existing.version + 1,
          updatedAt: this.now().toISOString(),
        };
        await this.commit(systemCaller(existing.channelId), updated, existing, 'asset.expired', {
          assetId: existing.id,
          expiredAt: existing.expiresAt ?? updated.updatedAt,
          expirySource: existing.expirySource ?? 'asset',
          createdBy: existing.createdBy,
          ...defined({ categoryPath: (await this.scopeOf(existing)).categoryPath }),
          // Whose approval lapsed — the person told it needs a fresh review; nobody for MAM's own.
          ...(existing.approvedBy !== undefined && existing.approvedBy !== 'mam'
            ? { priorApprover: existing.approvedBy }
            : {}),
        } satisfies EventPayloads['asset.expired']);
        return true;
      });
      if (done) expired++;
    }
    return expired;
  }

  /**
   * EP-24.6, the purge sweep ◆ (FR-APP-8; decided with the product owner 2026-12-10): every
   * rejected asset whose `retainUntil` has passed is PURGED — `asset.deleted` (`rejected-retention`)
   * and its audit record in the transaction, MAM itself the actor — and HSM, consuming that event,
   * deletes every live file of the asset (hsm.md §13c). In every channel, the longest-overdue first,
   * a batch at a time; each asset a compare-and-set that re-checks `isPurgeable` on the fresh row,
   * so a second sweep writes nothing and the sweep needs no leader (as the expiry sweep, §13z). The
   * row stays, `purged`, and so does its verdict history: the record outlives the media. Returns how
   * many it purged.
   */
  async purgeRetained(limit = 100): Promise<number> {
    const now = this.now();
    let purged = 0;
    for (const due of await this.options.store.retentionLapsed(now.toISOString(), limit)) {
      const done = await this.onCurrent(async () => {
        const existing = await this.cachedAsset(due.id, true);
        if (!existing || !isPurgeable(await this.contextFor(existing), now)) return false;
        const updated: Asset = {
          ...existing,
          state: 'purged',
          version: existing.version + 1,
          updatedAt: this.now().toISOString(),
        };
        await this.commit(systemCaller(existing.channelId), updated, existing, 'asset.deleted', {
          assetId: existing.id,
          reason: 'rejected-retention',
          deletedAt: updated.updatedAt,
        } satisfies EventPayloads['asset.deleted']);
        return true;
      });
      if (done) purged++;
    }
    return purged;
  }

  /**
   * FR-APP-7 / FR-TAX-7: approved with no expiry of its own and none given, the media takes its
   * category's `defaultExpiry` — SNAPSHOTTED (data-model §2.2's one exception to live
   * inheritance), so a later category edit never re-expires media already approved.
   */
  private async snapshotExpiry(existing: Asset, updated: Asset): Promise<void> {
    if (updated.expiresAt !== undefined) return;
    const spec = (await this.inheritanceOf(existing)).policies.defaultExpiry;
    const expiresAt = spec ? expiryFrom(spec.value, updated.updatedAt) : undefined;
    if (expiresAt !== undefined) {
      updated.expiresAt = expiresAt;
      updated.expirySource = 'category';
    }
  }

  /**
   * The expiry an approval leaves (mam.yaml `approveAsset`, review plan WS-B):
   *
   * - a date-time is the asset's OWN expiry (no `expirySource`) — and must be in the future: an
   *   approval that has already lapsed is a mistake, refused rather than swept away a minute later;
   * - `null` is PERMANENT — no expiry, no source, whatever the category says;
   * - omitted INHERITS. A category snapshot is re-taken at every approval ("re-approval re-arms the
   *   clock"), and an expiry that has already lapsed is void — before EP-24.9 both survived, so
   *   re-approving an expired asset kept its lapsed date and the next sweep expired it again. An
   *   own expiry still in the future is kept, as before.
   */
  private async expiryOnApproval(
    existing: Asset,
    updated: Asset,
    given: string | null | undefined,
  ): Promise<void> {
    if (given === null) {
      delete updated.expiresAt;
      delete updated.expirySource;
      return;
    }
    if (given !== undefined) {
      if (typeof given !== 'string' || Number.isNaN(Date.parse(given)))
        throw new ValidationError('expiresAt must be a date-time, or null for permanent');
      if (Date.parse(given) <= Date.parse(updated.updatedAt))
        throw new ValidationError('expiresAt must be in the future');
      updated.expiresAt = given;
      delete updated.expirySource;
      return;
    }
    const lapsed =
      updated.expiresAt !== undefined &&
      Date.parse(updated.expiresAt) <= Date.parse(updated.updatedAt);
    if (updated.expirySource === 'category' || lapsed) {
      delete updated.expiresAt;
      delete updated.expirySource;
    }
    await this.snapshotExpiry(existing, updated);
  }

  private async transitionOnce(
    caller: Caller,
    id: string,
    action: LifecycleAction,
    options: TransitionOptions,
  ): Promise<Asset> {
    const existing = await this.fresh(caller, id);

    // Approving is its own permission: someone who may edit metadata is not thereby entitled to
    // sign an asset off for air.
    const permission =
      action === 'approve' || action === 'reject' ? 'asset:approve' : 'asset:write';
    const scope = await this.scopeOf(existing);
    this.authorize(caller, permission, scope);

    // The contract makes `reason` required on asset.rejected, and it is right to. A rejection with
    // no stated cause leaves whoever has to fix the asset with nothing to act on — and it would be
    // caught by schema validation anyway, but as an opaque 500 instead of a clear 422.
    if (action === 'reject' && !options.reason?.trim()) {
      throw new ValidationError('a rejection must state a reason');
    }
    // The workflow review step the verdict is given at (EP-22.6) — carried on the event, where BMS
    // finds the step waiting for it. A verdict that names none is still a verdict.
    const point = options.reviewPointId;
    if (point !== undefined) {
      if (action !== 'approve' && action !== 'reject')
        throw new ValidationError('only a verdict names a review point');
      if (typeof point !== 'string' || point.trim() === '' || point.length > 200)
        throw new ValidationError('reviewPointId must be a non-empty string of at most 200');
    }

    // A superseded version takes no further verdict (EP-27.6): the new version is the one reviewed.
    if ((action === 'approve' || action === 'reject') && existing.replacedById !== undefined) {
      throw new Conflict(
        `asset ${existing.id} is replaced by ${existing.replacedById}; review the new version`,
      );
    }
    if (options.final !== undefined && typeof options.final !== 'boolean')
      throw new ValidationError('final must be a boolean');
    const intermediate = options.final === false;
    if (intermediate) {
      if (action !== 'approve')
        throw new ValidationError('only an approval may be intermediate — a rejection rejects');
      if (point === undefined)
        throw new ValidationError(
          'an intermediate approval names its review point (reviewPointId)',
        );
    }
    const context = await this.contextFor(existing);
    const result = canTransition(context, action);
    if (!result.allowed) {
      throw new Conflict(result.reason ?? `cannot ${action} this asset`);
    }

    if (intermediate) {
      // EP-24.7 (decided 2026-11-06): an approval at a point that does not approve the asset. Only
      // where the asset COULD be approved (the transition just checked), so a point never passes an
      // asset that is still processing; but it moves nothing — no state, no approver, no expiry.
      // The verdict is retained like any other, and the revision is audited with it.
      const reviewed: Asset = {
        ...existing,
        version: existing.version + 1,
        updatedAt: this.now().toISOString(),
      };
      const verdict: Verdict = {
        id: ulid(),
        assetId: reviewed.id,
        channelId: reviewed.channelId,
        verdict: 'approved',
        decidedBy: caller.userId,
        decidedAt: reviewed.updatedAt,
        reviewPointId: point!,
        final: false,
      };
      await this.commitWith(
        caller,
        reviewed,
        existing,
        {
          type: 'asset.reviewed',
          payload: this.payloadFor(caller, 'asset.reviewed', reviewed, { ...options, scope }),
          // Nothing on the record changes, so the diff would be empty: the revision carries the
          // verdict itself, which is what it records.
          delta: {
            review: { after: { verdict: 'approved', reviewPointId: point!, final: false } },
          },
        },
        (tx) => tx.appendVerdict(verdict),
      );
      return reviewed;
    }

    const updated: Asset = {
      ...existing,
      state: result.next ?? existing.state,
      version: existing.version + 1,
      updatedAt: this.now().toISOString(),
      ...defined({
        retainUntil:
          action === 'reject'
            ? (options.retainUntil ?? (await this.defaultRetention(existing.channelId)))
            : options.retainUntil,
      }),
    };
    if (action === 'approve') {
      await this.expiryOnApproval(existing, updated, options.expiresAt);
      updated.approvedBy = caller.userId;
    }

    const eventType = eventFor(action);
    if (eventType === undefined) {
      // An internal step with no contract event still commits — and is still audited. It used to
      // commit with a bare `tx.put`, which is a mutation nothing could ever account for.
      await this.commitWith(caller, updated, existing, { action: `asset.${action}` });
      return updated;
    }

    // A verdict is RETAINED (EP-24.4): its row commits with the transition, its event and its
    // audit record, or none of them does.
    const verdict =
      action === 'approve' || action === 'reject'
        ? verdictOf(updated, action === 'approve' ? 'approved' : 'rejected', caller.userId, {
            ...defined({ reason: options.reason?.trim(), reviewPointId: point }),
          })
        : undefined;
    await this.commitWith(
      caller,
      updated,
      existing,
      {
        type: eventType,
        payload: this.payloadFor(caller, eventType, updated, {
          ...options,
          scope,
          // EP-28.7: the resolved keepDuration, handed to HSM with the approval.
          ...(eventType === 'asset.approved'
            ? defined({
                keepDuration: (await this.inheritanceOf(updated)).policies.keepDuration?.value,
              })
            : {}),
        }),
      },
      verdict ? (tx) => tx.appendVerdict(verdict) : undefined,
    );
    return updated;
  }

  /**
   * An asset's verdicts, newest first (EP-24.4; FR-APP-5) — every approval and rejection it was
   * given, by whom, when, at which review point and why, kept after the asset has moved on (and
   * after it is purged, EP-24.6). Read under the same rule as the asset: the history is about it.
   */
  async verdicts(caller: Caller, assetId: string): Promise<Verdict[]> {
    await this.get(caller, assetId); // authorizes `asset:read`; another channel's asset is not found
    return this.options.store.verdictsOf(assetId);
  }

  /** Attach renditions — normally driven by `transcode.completed` from MTS. */
  async attachRenditions(caller: Caller, id: string): Promise<Asset> {
    return this.onCurrent(() => this.attachRenditionsOnce(caller, id));
  }

  private async attachRenditionsOnce(caller: Caller, id: string): Promise<Asset> {
    const existing = await this.fresh(caller, id);
    // `files` — renditions are the file set, which §3.1 puts in the Librarian's half, not the
    // Editor's. Normally driven by MTS rather than by a person, but the grant is what it is.
    this.authorize(caller, 'asset:write', await this.scopeOf(existing), 'files');
    const updated: Asset = {
      ...existing,
      hasRenditions: true,
      // A mutation, so a revision — every other write bumps it, and the audit record is keyed on it.
      version: existing.version + 1,
      updatedAt: this.now().toISOString(),
    };
    await this.commitWith(caller, updated, existing, { action: 'asset.attachRenditions' });
    return updated;
  }

  // --- the FileRef mirror (EP-17.8) ---------------------------------------------------------------
  //
  // HSM is the system of record for where a file is and whether it is intact; MTS produces the
  // renditions. MAM keeps a COPY of what they announce, so the asset's files can be read here.
  // Each consumer is one unit of work — the seen-mark, the rows, the audit — committed together,
  // so a redelivery is a duplicate and a crash mid-way is a retry (EP-03.3). An event for an
  // asset this channel does not have is thrown: ordering may deliver it again after the asset
  // exists, and if not the broker's dead-letter queue shows it to a person.

  /** The asset's files as last mirrored. `files` is the Librarian's group (§3.1), read here. */
  /**
   * A short-lived URL a BROWSER reads one file of the asset through (ADR-0012) — a `<video src>`
   * cannot carry a bearer, so the authorization is answered HERE and signed into the URL, and HSM
   * serves it. The same grant `files` asks: `asset:read` on the asset's `files` group, in the
   * caller's channel (another channel's asset is a 404). The file must be in the mirror, online and
   * available — a near-line or offline file is a 409: a restore comes first; so is a rendition whose
   * transcode is not mirrored yet (its type is not known). The content type is
   * MAM's choice, from a fixed map (`mediaTypeOf`), and is signed with the rest.
   */
  async mediaUrl(
    caller: Caller,
    assetId: string,
    kind: string,
    variant?: string,
  ): Promise<{ url: string; expiresAt: string }> {
    const asset = await this.get(caller, assetId);
    this.authorize(caller, 'asset:read', await this.scopeOf(asset), 'files');
    const signing = this.options.mediaUrls;
    if (!signing) throw new Unavailable('media URLs are not configured on this platform');
    const file = (await this.options.store.filesOf(asset.id)).find(
      (f) => f.kind === kind && f.variant === variant,
    );
    if (!file) {
      throw new NotFound(`asset ${asset.id} has no ${variant ? `${kind}/${variant}` : kind} file`);
    }
    if (file.storage.tier !== 'online' || file.storage.status !== 'available') {
      throw new Conflict(
        `the ${kind} file of asset ${asset.id} is ${file.storage.tier}/${file.storage.status} — restore it first`,
      );
    }
    // A rendition's container is MTS's word (`transcode.completed`), and HSM's `file.placed` for the
    // same file can arrive FIRST — two consumers of one stream, no order between them. Until the
    // type is known there is no honest content type to sign: an octet stream is not a video a
    // player will play, and the URL would carry that for its whole life. A 409 is retried; a
    // wrongly typed URL is not (found by smoke on main: `application/octet-stream` for the proxy).
    const fileType = file.fileType ?? (kind === 'original' ? asset.fileType : undefined);
    if (fileType === undefined) {
      throw new Conflict(
        `the ${kind} file of asset ${asset.id} is placed but its transcode is not recorded yet, so its type is unknown — try again shortly`,
      );
    }
    const contentType = mediaTypeOf(fileType);
    const exp = Math.floor(this.now().getTime() / 1000) + signing.ttlSeconds;
    const url = signMediaUrl(signing.key, {
      channelId: asset.channelId,
      assetId: asset.id,
      kind,
      ...(variant !== undefined ? { variant } : {}),
      contentType,
      exp,
    });
    return { url, expiresAt: new Date(exp * 1000).toISOString() };
  }

  async files(caller: Caller, assetId: string): Promise<FileRef[]> {
    const asset = await this.get(caller, assetId);
    this.authorize(caller, 'asset:read', await this.scopeOf(asset), 'files');
    return this.options.store.filesOf(assetId);
  }

  /**
   * `transcode.completed`: every rendition becomes (or replaces) a FileRef, and the asset has
   * renditions — the same bump `attachRenditions` makes, with the same audit action, plus one
   * audit record per file at the file's own revision. An asset that already HAS renditions is not
   * written at all: a second completion changes its files, not the asset, and a revision whose
   * delta is empty records nothing (it used to bump anyway, and every such bump was one more writer
   * racing the editor — #385).
   *
   * The asset write is compare-and-set on the version read here: if an editor committed in
   * between, the StaleWrite goes to the broker and the redelivery reads afresh.
   */
  async mirrorTranscode(msg: Message): Promise<MirrorOutcome> {
    const envelope = this.envelopeOf<EventPayloads['transcode.completed']>(
      msg,
      'transcode.completed',
    );
    // A render's completion is not a rendition of an asset MAM has: it IS the asset (EP-26.6).
    if (envelope.payload.editProjectId !== undefined) return this.renderCompleted(msg, envelope);
    const { assetId, renditions, jobId } = envelope.payload;
    const existing = await this.assetInChannel(assetId, envelope.channelId);
    const current = new Map(
      (await this.options.store.filesOf(assetId)).map((f) => [fileKey(f.kind, f.variant), f]),
    );
    const now = this.now().toISOString();
    const files = renditions.map((r) =>
      fileFromRendition(r, {
        channelId: envelope.channelId,
        assetId,
        messageId: msg.id,
        now,
        // EP-29.4: match the existing row by kind AND variant — a filmstrip's `sprite` and `cues`
        // are one kind, and keying on kind alone would make each overwrite the other.
        ...defined({ existing: current.get(fileKey(r.kind, r.variant)) }),
      }),
    );
    // EP-27.5: the duration MTS measured. The original's probe is the asset's duration (ingest
    // stamped it `technical`), so a rendition's measure is proposed only where the asset has none,
    // or where a PERSON typed one — and there it is held beside theirs, never written over it.
    const measured = measuredDuration(renditions);
    const proposes =
      measured !== undefined &&
      (existing.durationSec === undefined ||
        existing.provenance?.['durationSec']?.source === 'user');
    const derivation = proposes
      ? deriveInto(
          existing,
          { durationSec: measured },
          { source: 'technical', by: 'mts', at: now, ...defined({ jobId }) },
        )
      : undefined;
    const changedFields = derivation
      ? [...derivation.applied, ...derivation.held.map((f) => `derived.${f}`)]
      : [];
    const updated: Asset | undefined =
      existing.hasRenditions && changedFields.length === 0
        ? undefined
        : {
            ...(derivation?.asset ?? existing),
            hasRenditions: true,
            version: existing.version + 1,
            updatedAt: now,
          };
    const caller = systemCaller(envelope.channelId, envelope);
    const assetEvent =
      updated && changedFields.length > 0
        ? this.eventRecord(caller, envelope.channelId, 'asset.updated', {
            assetId,
            changedFields,
            source: 'technical',
            ...(changedFields.includes('durationSec')
              ? { durationSec: updated.durationSec ?? null }
              : {}),
          })
        : undefined;
    const assetAudit = updated
      ? this.auditRecord(
          caller,
          updated,
          existing,
          existing.hasRenditions ? 'asset.updated' : 'asset.attachRenditions',
        )
      : undefined;
    const fileAudits = files.map((f) =>
      this.fileAudit(caller, f, current.get(fileKey(f.kind, f.variant)), 'transcode.completed'),
    );
    let outcome: MirrorOutcome = 'applied';
    await this.options.store.transaction(async (tx) => {
      if (!(await tx.markSeen(msg.id))) {
        outcome = 'duplicate';
        return;
      }
      if (updated) await tx.put(updated, existing.version);
      // Each row on the version read above (#751): a placement of the same file in between is a
      // StaleFile, and the redelivery builds on it rather than over it.
      for (const f of files) await tx.putFile(f, current.get(fileKey(f.kind, f.variant))?.version);
      if (assetEvent) await tx.enqueue(assetEvent);
      if (assetAudit) await tx.enqueue(assetAudit);
      for (const a of fileAudits) await tx.enqueue(a);
    });
    if (updated) await this.evictCached(assetId);
    return outcome;
  }

  /**
   * A render's `transcode.completed` (EP-26.6 / 26.7; media-editor.md §5.1): the rendered file is
   * the `original` of a NEW asset, under the id minted when the render was requested. In ONE
   * transaction: the asset (state `created`, its metadata the source's — or, with a target, the
   * version chain's copy of the target's, and the link), its file rows, the project `rendered`, the
   * audit deltas of all three and the seen-mark. Every one of them or none.
   *
   * A completion this project is not waiting for — applied already, or a render a later one
   * superseded — changes nothing. A target that cannot be linked any more (someone versioned it
   * while the render ran) does not lose the render: the asset stands alone, and the project says
   * why. The write is the platform's own: the render was authorized when it was requested.
   */
  private async renderCompleted(
    msg: Message,
    envelope: Envelope<EventPayloads['transcode.completed']>,
  ): Promise<MirrorOutcome> {
    const { assetId, renditions, jobId, editProjectId } = envelope.payload;
    const project = await this.options.store.editProject(editProjectId!);
    if (!project || project.channelId !== envelope.channelId) {
      throw new NotFound(`no edit project ${editProjectId} in channel ${envelope.channelId}`);
    }
    if (project.state !== 'rendering' || project.outputAssetId !== assetId) return 'duplicate';
    if (await this.options.store.get(assetId)) return 'duplicate';
    const original = renditions.find((r) => r.kind === 'original');
    if (!original) {
      throw new ValidationError(`render ${jobId ?? '?'} of ${editProjectId} carried no original`);
    }

    const at = this.now().toISOString();
    const source = await this.options.store.get(project.sourceAssetId);
    const sourceHere = source && source.channelId === project.channelId ? source : undefined;
    const received: Asset = {
      id: assetId,
      channelId: project.channelId,
      title: sourceHere?.title ?? `Edit of ${project.sourceAssetId}`,
      mediaType: sourceHere?.mediaType ?? project.mediaKind,
      fileType: original.fileType ?? 'bin',
      state: 'created',
      version: 1,
      hasRenditions: false,
      createdBy: project.renderRequestedBy ?? project.createdBy,
      createdAt: at,
      updatedAt: at,
      ...defined({ durationSec: original.durationSec }),
    };
    // What the platform says of new media: the editor's measure, outranked by any person's word.
    const derivation = { source: 'technical', by: 'editor', at, ...defined({ jobId }) } as const;
    const base = stampedBy(received, ['title', 'mediaType', 'fileType', 'durationSec'], derivation);

    // The next version of the target, when one was asked for and can still be made.
    let target: Asset | undefined;
    let versionRefused: string | undefined;
    if (project.targetAssetId !== undefined) {
      const found = await this.options.store.get(project.targetAssetId);
      const problem =
        !found || found.channelId !== project.channelId
          ? `asset ${project.targetAssetId} is gone`
          : versionProblem(found, base)?.message;
      if (problem) versionRefused = problem;
      else target = found;
    }
    // The metadata it takes: the target's by the version chain's rule, or — standing alone — the
    // source's, so the render inherits the source's category scope (§10) rather than landing
    // unscoped; titled as the edit it is.
    const from = target ?? sourceHere;
    let asset: Asset = base;
    if (from) asset = cloneOnto(from, base).asset;
    if (!target) {
      const { replacesId: _replaces, ...standalone } = asset;
      asset = sourceHere
        ? stampedBy({ ...standalone, title: `${sourceHere.title} (edit)` }, ['title'], derivation)
        : standalone;
    }
    const [fromTags, fromDoc] = from
      ? await Promise.all([
          this.options.store.tagsOf(from.id),
          this.options.store.extended(from.id),
        ])
      : [[], undefined];
    const tags = mergeTagLabels(fromTags, []);
    const doc = mergeExtended(fromDoc ?? {}, {});

    const superseded: Asset | undefined = target
      ? { ...target, replacedById: asset.id, version: target.version + 1, updatedAt: at }
      : undefined;
    const files = renditions.map((r) =>
      fileFromRendition(r, { channelId: project.channelId, assetId, messageId: msg.id, now: at }),
    );
    const rendered: EditProject = {
      ...project,
      state: 'rendered',
      ...defined({ renderJobId: jobId, versionRefused }),
      version: project.version + 1,
      updatedAt: at,
    };
    const caller = systemCaller(envelope.channelId, envelope);
    const duplicate = new Error('duplicate');
    try {
      await this.commitWith(
        caller,
        asset,
        undefined,
        {
          type: 'asset.created',
          payload: {
            assetId: asset.id,
            core: {
              title: asset.title,
              fileType: asset.fileType,
              ...defined({ durationSec: asset.durationSec }),
            },
          },
        },
        async (tx) => {
          if (!(await tx.markSeen(msg.id))) throw duplicate;
          if (tags.labels.length > 0) {
            await tx.setTags(
              asset.id,
              asset.channelId,
              tags.labels.map((t) => ({ id: ulid(), ...t })),
            );
          }
          if (Object.keys(doc.merged).length > 0) {
            await tx.putExtended(asset.id, asset.channelId, doc.merged);
          }
          for (const f of files) {
            await tx.putFile(f);
            await tx.enqueue(this.fileAudit(caller, f, undefined, 'transcode.completed'));
          }
          if (superseded && target) {
            await tx.put(superseded, target.version);
            await tx.enqueue(
              this.eventRecord(caller, superseded.channelId, 'asset.replaced', {
                oldId: superseded.id,
                newId: asset.id,
              } satisfies EventPayloads['asset.replaced']),
            );
            await tx.enqueue(this.auditRecord(caller, superseded, target, 'asset.replaced'));
          }
          await tx.putEditProject(rendered, project.version);
          await tx.enqueue(
            this.editProjectAudit(caller, rendered, project, 'edit-project.rendered'),
          );
        },
        { tagLabels: tags.labels.map((t) => t.label), extended: doc.merged },
      );
    } catch (err) {
      if (err === duplicate) return 'duplicate';
      throw err;
    }
    if (superseded) await this.evictCached(superseded.id);
    return 'applied';
  }

  /**
   * A render's `transcode.failed` (EP-26.8's backend; media-editor.md §5.1): the project moves to
   * `failed` with MTS's reason, its timeline kept for the next attempt. Any other transcode's
   * failure is not MAM's to record (`skipped`): Notifications tells whoever asked.
   */
  async renderFailed(msg: Message): Promise<MirrorOutcome | 'skipped'> {
    const envelope = this.envelopeOf<EventPayloads['transcode.failed']>(msg, 'transcode.failed');
    const { editProjectId, assetId, jobId, error } = envelope.payload;
    if (editProjectId === undefined) return 'skipped';
    const project = await this.options.store.editProject(editProjectId);
    if (!project || project.channelId !== envelope.channelId) {
      throw new NotFound(`no edit project ${editProjectId} in channel ${envelope.channelId}`);
    }
    if (project.state !== 'rendering' || project.outputAssetId !== assetId) return 'duplicate';
    const failed: EditProject = {
      ...project,
      state: 'failed',
      failure: { code: error.code, message: error.message },
      ...defined({ renderJobId: jobId }),
      version: project.version + 1,
      updatedAt: this.now().toISOString(),
    };
    const caller = systemCaller(envelope.channelId, envelope);
    let outcome: MirrorOutcome = 'applied';
    await this.options.store.transaction(async (tx) => {
      if (!(await tx.markSeen(msg.id))) {
        outcome = 'duplicate';
        return;
      }
      await tx.putEditProject(failed, project.version);
      await tx.enqueue(
        this.editProjectAudit(caller, failed, project, 'edit-project.render-failed'),
      );
    });
    return outcome;
  }

  /**
   * `file.placed`: the ledger's word on where a file is — its path and tier, and the checksum
   * when HSM sent one — on the row of that kind, or a new row when nothing announced the file
   * before (the original, placed after ingest). The asset row does not change.
   */
  async mirrorPlacement(msg: Message): Promise<MirrorOutcome> {
    const envelope = this.envelopeOf<EventPayloads['file.placed']>(msg, 'file.placed');
    const placed = envelope.payload;
    await this.assetInChannel(placed.assetId, envelope.channelId);
    const kind = placed.renditionKind ?? 'original';
    const existing = (await this.options.store.filesOf(placed.assetId)).find(
      (f) => f.kind === kind && f.variant === placed.variant,
    );
    const file = fileFromPlacement(placed, {
      channelId: envelope.channelId,
      messageId: msg.id,
      now: this.now().toISOString(),
      ...defined({ existing }),
    });
    const caller = systemCaller(envelope.channelId, envelope);
    const audit = this.fileAudit(caller, file, existing, 'file.placed');
    let outcome: MirrorOutcome = 'applied';
    await this.options.store.transaction(async (tx) => {
      if (!(await tx.markSeen(msg.id))) {
        outcome = 'duplicate';
        return;
      }
      // On the version read above (#751): a transcode of the same file in between is a StaleFile,
      // and the redelivery keeps the type it recorded.
      await tx.putFile(file, existing?.version);
      await tx.enqueue(audit);
    });
    return outcome;
  }

  /**
   * `file.moved`: HSM moved a file's bytes to another tier (ADR-0009). The row of that kind and
   * variant takes the new path and tier. A move for a row this mirror has not seen yet is THROWN —
   * `file.placed` travels on another subject and may not have been applied yet; the redelivery finds
   * it. Skipping would leave the row pointing at bytes that are gone.
   */
  async mirrorMove(msg: Message): Promise<MirrorOutcome> {
    const envelope = this.envelopeOf<EventPayloads['file.moved']>(msg, 'file.moved');
    const moved = envelope.payload;
    await this.assetInChannel(moved.assetId, envelope.channelId);
    const kind = moved.renditionKind ?? 'original';
    const existing = (await this.options.store.filesOf(moved.assetId)).find(
      (f) => f.kind === kind && f.variant === moved.variant,
    );
    if (!existing) {
      throw new NotFound(`no ${kind} file of asset ${moved.assetId} to move yet`);
    }
    const file = fileFromMove(moved, existing, {
      messageId: msg.id,
      now: this.now().toISOString(),
    });
    const caller = systemCaller(envelope.channelId, envelope);
    const audit = this.fileAudit(caller, file, existing, 'file.moved');
    let outcome: MirrorOutcome = 'applied';
    await this.options.store.transaction(async (tx) => {
      if (!(await tx.markSeen(msg.id))) {
        outcome = 'duplicate';
        return;
      }
      await tx.putFile(file, existing.version);
      await tx.enqueue(audit);
    });
    return outcome;
  }

  /**
   * `ingest.accepted` (EP-15.5; mam.md §5 "create asset"): RIM accepted a file and placed it in HSM
   * as the original of an asset whose id RIM minted — the job's own id. MAM creates that asset, in
   * state `created`, with what RIM said about the file (title from the filename, media and file
   * type from the probe, who brought it in). The seen-mark commits with the asset, so a redelivery
   * is a duplicate; an asset that already exists in the SAME channel is a duplicate too (the
   * message was applied before its mark could be checked — or RIM's retry announced it twice); one
   * in ANOTHER channel is thrown, never overwritten.
   */
  async createFromIngest(msg: Message): Promise<MirrorOutcome> {
    const envelope = this.envelopeOf<EventPayloads['ingest.accepted']>(msg, 'ingest.accepted');
    const accepted = envelope.payload;
    const existing = await this.options.store.get(accepted.assetId);
    if (existing) {
      if (existing.channelId !== envelope.channelId) {
        throw new Conflict(`asset ${accepted.assetId} exists in another channel`);
      }
      return 'duplicate';
    }
    // EP-34.2: the category the ingest named — checked at intake (`checkIngestCategory`), so this is
    // the decision being carried out, not made. A category retired since then still files nothing
    // there: the asset is created uncategorized rather than lost, and the log says why.
    let categoryId: string | undefined;
    if (accepted.categoryId !== undefined) {
      try {
        categoryId = (await this.requireCategory(envelope.channelId, accepted.categoryId)).id;
      } catch (err) {
        if (!(err instanceof ValidationError)) throw err;
        this.options.onIngestCategoryDropped?.(err.message, {
          assetId: accepted.assetId,
          categoryId: accepted.categoryId,
        });
      }
    }
    const at = this.now().toISOString();
    const received: Asset = {
      id: accepted.assetId,
      channelId: envelope.channelId,
      ...defined({ categoryId }),
      title: accepted.title ?? accepted.filename ?? accepted.assetId,
      mediaType: accepted.mediaType ?? 'other',
      fileType: accepted.fileType ?? 'bin',
      state: 'created',
      version: 1,
      hasRenditions: false,
      createdBy: accepted.createdBy ?? 'rim',
      createdAt: at,
      updatedAt: at,
      ...defined({ durationSec: accepted.technicalMetadata?.durationSec }),
    };
    // EP-27.5: none of it is a person's — the name is the file's, the rest the probe's — so an
    // editor's later word on any of it wins, and a better measurement may still replace it.
    const asset = stampedBy(received, ['title', 'mediaType', 'fileType', 'durationSec'], {
      source: 'technical',
      by: 'rim',
      at,
      ...defined({ jobId: accepted.ingestJobId }),
    });
    const caller = systemCaller(envelope.channelId, envelope);
    const duplicate = new Error('duplicate');
    try {
      await this.commitWith(
        caller,
        asset,
        undefined,
        {
          type: 'asset.created',
          payload: {
            assetId: asset.id,
            core: {
              title: asset.title,
              fileType: asset.fileType,
              ...defined({ durationSec: asset.durationSec }),
            },
          },
        },
        async (tx) => {
          if (!(await tx.markSeen(msg.id))) throw duplicate;
        },
        { tagLabels: [], extended: {} },
      );
    } catch (err) {
      if (err === duplicate) return 'duplicate';
      throw err;
    }
    return 'applied';
  }

  /**
   * `feed.item.received` (EP-32.5; integration-feeds.md §13.4): an inbound feed found an item its
   * feed had not seen, mapped it, and minted the asset id. MAM creates that asset through the SAME
   * checks as `POST /assets` — a live, addable category of the channel, term ids of the right
   * vocabulary (each `lookup` label resolved in the channel's vocabulary first), tags, the extended
   * fields against the category's field schema — with the asset, its tags and its extended document
   * in ONE transaction. Every mapped field is `technical`, by `integration`: an editor's word wins.
   *
   * An item that fails a check is ACKNOWLEDGED, not retried — it would never pass: the seen-mark
   * commits with `feed.item.rejected` (every problem) and nothing is created. A redelivery, or an
   * asset already there in the same channel, is a duplicate; in another channel it is thrown.
   */
  async createFromFeed(msg: Message): Promise<FeedItemOutcome> {
    const envelope = this.envelopeOf<EventPayloads['feed.item.received']>(
      msg,
      'feed.item.received',
    );
    const item = envelope.payload;
    // A wire or a metadata item is someone else's (Newsroom's, later) — not an asset to create.
    if (item.targetType !== 'asset') return 'skipped';
    if (item.mappedAssetId === undefined) {
      throw new ValidationError(`feed.item.received ${msg.id} targets an asset but names no id`);
    }
    const assetId = item.mappedAssetId;
    const channelId = envelope.channelId;
    const existing = await this.options.store.get(assetId);
    if (existing) {
      if (existing.channelId !== channelId) {
        throw new Conflict(`asset ${assetId} exists in another channel`);
      }
      return 'duplicate';
    }

    const sorted = sortItemFields((item.fields ?? {}) as Record<string, unknown>);
    const problems = [...sorted.problems];
    const core = { ...sorted.core };

    // Labels to terms, in the channel's own vocabularies.
    const vocabularies = new Map<string, VocabularyTerm[]>();
    for (const lookup of sorted.lookups) {
      if (!vocabularies.has(lookup.vocabulary)) {
        vocabularies.set(
          lookup.vocabulary,
          await this.options.store.terms(channelId, lookup.vocabulary),
        );
      }
      const found = termForLabel(vocabularies.get(lookup.vocabulary)!, lookup.label);
      if ('problem' in found) {
        problems.push(`${lookup.field}: ${found.problem} in the ${lookup.vocabulary} vocabulary`);
      } else if (lookup.list) {
        const ids = core[lookup.field] as string[];
        if (!ids.includes(found.term.id)) ids.push(found.term.id);
      } else {
        core[lookup.field] = found.term.id;
      }
    }

    const input = core as unknown as CreateAssetInput;
    for (const field of ['title', 'mediaType', 'fileType'] as const) {
      if (typeof input[field] !== 'string' || !input[field].trim()) {
        problems.push(`${field}: is required to create an asset`);
      }
    }
    // EP-33.4: a feed writes a media type as a person does — an enabled entry of the channel.
    if (typeof input.mediaType === 'string' && input.mediaType.trim()) {
      const refused = mediaTypeProblem(await this.mediaTypesOf(channelId), input.mediaType);
      if (refused) problems.push(refused);
    }
    let category: Category | undefined;
    if (input.categoryId !== undefined) {
      try {
        category = await this.requireCategory(channelId, input.categoryId);
      } catch (err) {
        if (!(err instanceof ValidationError)) throw err;
        problems.push(`categoryId: ${err.message}`);
      }
    }
    problems.push(...defaultsProblems(core));
    try {
      await this.requireTerms(channelId, core);
    } catch (err) {
      if (!(err instanceof ValidationError)) throw err;
      problems.push(err.message);
    }
    const tags = parseTagLabels(sorted.tags);
    problems.push(...tags.errors.map((e) => `tags: ${e}`));

    const at = this.now().toISOString();
    const base: Asset = {
      id: assetId,
      channelId,
      title: input.title,
      mediaType: input.mediaType,
      fileType: input.fileType,
      state: 'created',
      version: 1,
      hasRenditions: false,
      createdBy: 'integration',
      createdAt: at,
      updatedAt: at,
      ...defined({
        description: input.description,
        categoryId: category?.id,
        structureId: input.structureId,
        genre: input.genre,
        supplyType: input.supplyType,
        productionGroup: input.productionGroup,
        productionDate: input.productionDate,
        textLanguage: input.textLanguage,
        subjectIds: input.subjectIds,
        classificationIds: input.classificationIds,
        episodeNo: input.episodeNo,
        durationSec: input.durationSec,
        allowedBroadcastCount: input.allowedBroadcastCount,
        expiresAt: input.expiresAt,
      }),
    };
    // The extended fields against the schema the asset would have — its category's, its media type's.
    if (Object.keys(sorted.extended).length > 0 && problems.length === 0) {
      const errors = validateExtended(await this.fieldsFor(base), sorted.extended, {
        ...defined({ vocabularies: this.options.vocabularies?.() }),
      });
      problems.push(...errors.map((e) => `extended.${e.field}: ${e.message}`));
    }

    const caller = systemCaller(channelId, envelope);
    const duplicate = new Error('duplicate');
    if (problems.length > 0) {
      try {
        await this.options.store.transaction(async (tx) => {
          if (!(await tx.markSeen(msg.id))) throw duplicate;
          await tx.enqueue(
            this.eventRecord(caller, channelId, 'feed.item.rejected', {
              feedId: item.feedId,
              itemId: item.itemId,
              mappedAssetId: assetId,
              problems,
              ...defined({ runId: item.runId }),
            } satisfies EventPayloads['feed.item.rejected']),
          );
        });
      } catch (err) {
        if (err === duplicate) return 'duplicate';
        throw err;
      }
      return 'rejected';
    }

    // EP-27.5: none of it is a person's — an editor's later word on any of it wins.
    const asset = stampedBy(base, Object.keys(core), {
      source: 'technical',
      by: 'integration',
      at,
      ...defined({ jobId: item.runId }),
    });
    const candidates = tags.labels.map((l) => ({ id: ulid(), ...l }));
    const fresh = new Set(candidates.map((c) => c.id));
    try {
      await this.commitWith(
        caller,
        asset,
        undefined,
        {
          type: 'asset.created',
          payload: {
            assetId: asset.id,
            core: {
              title: asset.title,
              fileType: asset.fileType,
              ...defined({ description: asset.description, durationSec: asset.durationSec }),
            },
          },
          ...(candidates.length > 0 || Object.keys(sorted.extended).length > 0
            ? {
                delta: {
                  ...(candidates.length > 0
                    ? { tags: { after: candidates.map((c) => c.label) } }
                    : {}),
                  ...(Object.keys(sorted.extended).length > 0
                    ? { extended: { after: sorted.extended } }
                    : {}),
                },
              }
            : {}),
        },
        async (tx) => {
          if (!(await tx.markSeen(msg.id))) throw duplicate;
          if (candidates.length > 0) {
            const resolved = await tx.setTags(asset.id, channelId, candidates);
            for (const tag of resolved) {
              if (!fresh.has(tag.id)) continue;
              await tx.enqueue(
                this.eventRecord(caller, channelId, 'taxonomy.updated', {
                  kind: 'tag',
                  action: 'created',
                  id: tag.id,
                  label: tag.label,
                }),
              );
            }
          }
          if (Object.keys(sorted.extended).length > 0) {
            await tx.putExtended(asset.id, channelId, sorted.extended as ExtendedValues);
          }
        },
        { tagLabels: tags.labels.map((l) => l.label), extended: sorted.extended },
      );
    } catch (err) {
      if (err === duplicate) return 'duplicate';
      throw err;
    }
    return 'applied';
  }

  /** The envelope, checked for shape, type and payload — a message that is not one is refused for good. */
  private envelopeOf<P extends object>(msg: Message, type: string): Envelope<P> {
    const shape = envelopeShapeErrors(msg.body);
    if (!shape.valid) {
      throw new ValidationError(
        `message ${msg.id} on ${msg.subject} is not an envelope: ${shape.errors.map((e) => `${e.path} ${e.message}`).join('; ')}`,
      );
    }
    const envelope = msg.body as Envelope;
    if (envelope.type !== type) {
      throw new ValidationError(`message ${msg.id} is a ${envelope.type}, not a ${type}`);
    }
    const check = validatePayload(type, envelope.payload);
    if (!check.valid) {
      throw new ValidationError(
        `${type} ${msg.id} does not match its schema: ${check.errors.map((e) => `${e.path} ${e.message}`).join('; ')}`,
      );
    }
    return envelope as unknown as Envelope<P>;
  }

  private async assetInChannel(assetId: string, channelId: string): Promise<Asset> {
    const asset = await this.options.store.get(assetId);
    if (!asset || asset.channelId !== channelId) {
      throw new NotFound(`no asset ${assetId} in channel ${channelId}`);
    }
    return asset;
  }

  /** The audit record of one file row (EP-19.2): entity `file`, revision the row's own version. */
  private fileAudit(
    caller: Caller,
    file: FileRef,
    before: FileRef | undefined,
    action: string,
  ): { id: string; message: { id: string; subject: string; body: Envelope } } {
    const payload: EventPayloads['audit.recorded'] = {
      entityType: 'file',
      entityId: file.id,
      revision: file.version,
      action,
      origin: { service: 'mam' },
      delta: delta(
        before as unknown as Record<string, unknown> | undefined,
        file as unknown as Record<string, unknown>,
      ),
    };
    return this.eventRecord(caller, file.channelId, 'audit.recorded', payload);
  }

  // --- the category tree (#260; data-model.md §2.6) ------------------------------------------------
  //
  // A tree per channel, its paths built from immutable keys. Read under `taxonomy:read`, written
  // under `taxonomy:admin` over the node's path — a channel's sports editor may hold it over
  // `/sports/` alone — with the write's field group: `core` (labels, kind, order, description) or
  // `policies` (mediaAddable, deprecation), as the authorization model groups a category. Every
  // write is a revision: the row (compare-and-set on its version), `taxonomy.updated` and an
  // `audit.recorded` delta commit together.

  /** The channel's tree in path order — the live part, unless the deprecated is asked for. */
  async categories(
    caller: Caller,
    options: { includeDeprecated?: boolean } = {},
  ): Promise<Category[]> {
    this.authorize(caller, 'taxonomy:read');
    const all = await this.options.store.categories(caller.channelId);
    return options.includeDeprecated ? all : live(all);
  }

  async category(caller: Caller, id: string): Promise<Category> {
    this.authorize(caller, 'taxonomy:read');
    return this.categoryInChannel(caller.channelId, id);
  }

  /** What a category inherits from its ancestors: each default and policy it does not set. */
  async categoryInherited(
    caller: Caller,
    id: string,
  ): Promise<Inheritance & { categoryId: string }> {
    this.authorize(caller, 'taxonomy:read');
    const node = await this.categoryInChannel(caller.channelId, id);
    const tree = await this.options.store.categories(caller.channelId);
    return { categoryId: node.id, ...inheritedByCategory(chainOf(tree, node)) };
  }

  async createCategory(caller: Caller, input: Partial<CreateCategoryInput>): Promise<Category> {
    refuse(createProblems(input));
    const valid = input as CreateCategoryInput;
    const parent =
      valid.parentId === undefined
        ? undefined
        : await this.categoryInChannel(caller.channelId, valid.parentId);
    await this.requireTerms(caller.channelId, valid.defaults ?? {}, 'defaults.');
    await this.requireCast(caller.channelId, valid.defaults?.cast, 'defaults.cast');
    const path = childPath(parent?.path, valid.key);
    const depth = (parent?.depth ?? 0) + 1;
    this.authorizeCategory(caller, path, [
      'core',
      ...(valid.defaults !== undefined ? ['defaults'] : []),
      ...(valid.mediaAddable !== undefined || POLICY_FIELDS.some((f) => valid[f] !== undefined)
        ? ['policies']
        : []),
    ]);
    if (depth > MAX_CATEGORY_DEPTH) {
      throw new ValidationError(`a category may be at most ${MAX_CATEGORY_DEPTH} levels deep`);
    }
    if (parent && (await this.deprecatedAt(parent))) {
      throw new ValidationError(`${parent.path} is deprecated — restore it before adding below it`);
    }
    const at = this.now().toISOString();
    const category: Category = {
      id: ulid(),
      channelId: caller.channelId,
      key: valid.key,
      path,
      depth,
      labels: trimmedLabels(valid.labels),
      sortOrder: valid.sortOrder ?? 0,
      mediaAddable: valid.mediaAddable ?? true,
      version: 1,
      createdBy: caller.userId,
      createdAt: at,
      updatedAt: at,
      ...defined({
        parentId: parent?.id,
        kind: valid.kind?.trim() || undefined,
        description: valid.description,
        defaults:
          valid.defaults && Object.keys(valid.defaults).length > 0 ? valid.defaults : undefined,
      }),
      ...policiesOf(valid),
    };
    await this.options.store.transaction(async (tx) => {
      await tx.putCategory(category);
      await tx.enqueue(this.categoryEvent(caller, category, 'created'));
      await tx.enqueue(this.categoryAudit(caller, category, undefined, 'category.created'));
    });
    return category;
  }

  async updateCategory(
    caller: Caller,
    id: string,
    version: number,
    input: Partial<UpdateCategoryInput> & Record<string, unknown>,
  ): Promise<Category> {
    refuse(updateProblems(input));
    const existing = await this.categoryInChannel(caller.channelId, id);
    // The category's own groups (authorization-model.md §4): `defaults` — what the media below
    // inherit — and `policies` — how the platform treats them — beside `core`; an `inherit` of a
    // field needs that field's group, since taking a value away is as much a change as setting one.
    const inherit = input.inherit ?? [];
    const groups = [
      ...(['labels', 'kind', 'sortOrder', 'description'].some((f) => input[f] !== undefined)
        ? ['core']
        : []),
      ...(input.defaults !== undefined ||
      inherit.some((f) =>
        ([...MEDIA_DEFAULT_FIELDS, ...LIST_DEFAULT_FIELDS, 'tags'] as readonly string[]).includes(
          f,
        ),
      )
        ? ['defaults']
        : []),
      ...(input.mediaAddable !== undefined ||
      input.deprecated !== undefined ||
      POLICY_FIELDS.some((f) => input[f] !== undefined) ||
      inherit.some((f) => (POLICY_FIELDS as readonly string[]).includes(f))
        ? ['policies']
        : []),
    ];
    this.authorizeCategory(caller, existing.path, groups);
    if (existing.version !== version) throw new StaleCategory(id, version);
    await this.requireTerms(caller.channelId, input.defaults ?? {}, 'defaults.');
    await this.requireCast(caller.channelId, input.defaults?.cast, 'defaults.cast');

    const next: Category = {
      ...existing,
      ...defined({
        labels: input.labels === undefined ? undefined : trimmedLabels(input.labels),
        kind: input.kind,
        sortOrder: input.sortOrder,
        mediaAddable: input.mediaAddable,
        description: input.description,
      }),
      ...policiesOf(input),
    };
    // Defaults MERGE: a field given is set, the rest kept; `inherit` takes a field off the node.
    const defaults: Record<string, unknown> = {
      ...existing.defaults,
      ...input.defaults,
      // Tag labels are kept as cleaned, de-duplicated labels — the form a tag is minted from.
      ...(input.defaults?.tags !== undefined
        ? { tags: parseTagLabels(input.defaults.tags).labels.map((l) => l.label) }
        : {}),
    };
    for (const field of inherit) {
      delete defaults[field];
      if ((POLICY_FIELDS as readonly string[]).includes(field)) {
        delete next[field as (typeof POLICY_FIELDS)[number]];
      }
    }
    if (Object.keys(defaults).length > 0) next.defaults = defaults as MediaDefaults;
    else delete next.defaults;
    if (input.deprecated === true && existing.deprecatedAt === undefined) {
      next.deprecatedAt = this.now().toISOString();
    }
    if (input.deprecated === false) delete next.deprecatedAt;
    // The window is judged on the node as it will be: an update may move one end past the other.
    const window = windowProblem(next as unknown as Record<string, unknown>);
    if (window) throw new ValidationError(window);
    if (JSON.stringify(next) === JSON.stringify(existing)) return existing; // nothing to record

    next.version = existing.version + 1;
    next.updatedAt = this.now().toISOString();
    const action =
      input.deprecated === true && existing.deprecatedAt === undefined ? 'deprecated' : 'updated';
    await this.options.store.transaction(async (tx) => {
      await tx.putCategory(next, existing.version);
      await tx.enqueue(this.categoryEvent(caller, next, action));
      await tx.enqueue(this.categoryAudit(caller, next, existing, `category.${action}`));
    });
    return next;
  }

  /**
   * Move a category, and everything below it, under another parent (or to the root) — in ONE
   * transaction, every node a revision. Grants follow the position: a grant on the old path stops
   * covering the subtree, one on the new path starts to — so the mover must hold `taxonomy:admin`
   * over BOTH (data-model.md §2.6).
   */
  async moveCategory(
    caller: Caller,
    id: string,
    input: { parentId?: string | null; version?: unknown },
  ): Promise<Category> {
    if (typeof input.version !== 'number' || !Number.isInteger(input.version)) {
      throw new ValidationError('version is required — the version of the category as read');
    }
    const existing = await this.categoryInChannel(caller.channelId, id);
    const target =
      input.parentId === undefined || input.parentId === null
        ? undefined
        : await this.categoryInChannel(caller.channelId, input.parentId);
    const destination = childPath(target?.path, existing.key);
    this.authorizeCategory(caller, existing.path, ['core']);
    this.authorizeCategory(caller, destination, ['core']);
    if (existing.version !== input.version) throw new StaleCategory(id, input.version);
    if ((target?.id ?? undefined) === existing.parentId) return existing; // already there
    if (target && within(target.path, existing.path)) {
      throw new ValidationError('a category cannot move under itself or one of its descendants');
    }

    const all = await this.options.store.categories(caller.channelId);
    const subtree = all.filter((c) => within(c.path, existing.path));
    const after = moved(subtree, existing, target);
    const deepest = Math.max(...after.map((c) => c.depth));
    if (deepest > MAX_CATEGORY_DEPTH) {
      throw new ValidationError(
        `the move would put a category ${deepest} levels deep; at most ${MAX_CATEGORY_DEPTH}`,
      );
    }
    const at = this.now().toISOString();
    const before = new Map(subtree.map((c) => [c.id, c]));
    const writes = after.map((c) => ({ ...c, version: c.version + 1, updatedAt: at }));
    await this.options.store.transaction(async (tx) => {
      for (const c of writes) {
        const was = before.get(c.id)!;
        await tx.putCategory(c, was.version);
        await tx.enqueue(this.categoryAudit(caller, c, was, 'category.moved'));
      }
      await tx.enqueue(this.categoryEvent(caller, writes[0]!, 'moved'));
    });
    return writes.find((c) => c.id === id)!;
  }

  private authorizeCategory(caller: Caller, path: string, groups: readonly string[]): void {
    for (const group of groups.length > 0 ? groups : [undefined]) {
      const decision = canEnforce(caller.policy, 'taxonomy:admin', {
        channelId: caller.channelId,
        categoryPath: path,
        ...defined({ fieldGroup: group }),
      });
      if (!decision.allowed) throw new Forbidden(decision.reason ?? 'missing taxonomy:admin');
    }
  }

  private async categoryInChannel(channelId: string, id: string): Promise<Category> {
    const category = await this.options.store.category(id);
    // Another channel's category is NOT FOUND, like another channel's asset.
    if (!category || category.channelId !== channelId) throw new NotFound(`no category ${id}`);
    return category;
  }

  /** When the category or an ancestor was deprecated — a deprecated branch takes no new media. */
  private async deprecatedAt(category: Category): Promise<string | undefined> {
    if (category.deprecatedAt) return category.deprecatedAt;
    const all = await this.options.store.categories(category.channelId);
    return all.find((c) => c.deprecatedAt && within(category.path, c.path))?.deprecatedAt;
  }

  /**
   * The category an asset is being put in: one of this channel's, live (neither it nor an ancestor
   * deprecated), and taking media directly (#260). A 422 otherwise — `categoryId` was an opaque
   * string nothing checked, and an asset could be filed under a category that did not exist.
   */
  private async requireCategory(channelId: string, id: string): Promise<Category> {
    const category = await this.options.store.category(id);
    if (!category || category.channelId !== channelId) {
      throw new ValidationError(`categoryId ${id} names no category of this channel`);
    }
    if (await this.deprecatedAt(category)) {
      throw new ValidationError(`${category.path} is deprecated — choose another category`);
    }
    if (!category.mediaAddable) {
      throw new ValidationError(
        `media cannot be added directly to ${category.path} — choose a category below it`,
      );
    }
    return category;
  }

  /** The category ids a browse filter matches: the one, or the one and everything below it. */
  private async categoryFilter(channelId: string, id: string, subtree: boolean): Promise<string[]> {
    if (!subtree) return [id];
    const all = await this.options.store.categories(channelId);
    const root = all.find((c) => c.id === id);
    return root ? all.filter((c) => within(c.path, root.path)).map((c) => c.id) : [];
  }

  private categoryEvent(
    caller: Caller,
    category: Category,
    action: 'created' | 'updated' | 'moved' | 'deprecated',
  ): ReturnType<MamService['eventRecord']> {
    return this.eventRecord(caller, category.channelId, 'taxonomy.updated', {
      kind: 'category',
      action,
      id: category.id,
      label: labelOf(category),
      path: category.path,
      // EP-34.3: BMS keeps categories' paths from this event and orders changes by it.
      version: category.version,
      ...defined({ parentId: category.parentId }),
      // EP-37.8: the EPG fields this node SETS — Integration resolves the rest over the paths it holds.
      epg: defined({
        showInEpg: category.showInEpg,
        epgTitle: category.epgTitle,
        epgDescription: category.epgDescription,
      }),
      // EP-37.10: the web profile fields this node SETS — the web connector resolves the rest.
      web: defined({
        webState: category.webState,
        sendTrigger: category.sendTrigger,
        webTarget: category.webTarget,
        webKeepDuration: category.webKeepDuration,
        publishStart: category.publishStart,
        publishEnd: category.publishEnd,
        webCategory: category.webCategory,
        webTitle: category.webTitle,
        webSummary: category.webSummary,
        webDescription: category.webDescription,
        featured: category.featured,
      }),
    } satisfies EventPayloads['taxonomy.updated']);
  }

  /** The audit record of one category revision: entity `category`, revision its own version. */
  private categoryAudit(
    caller: Caller,
    category: Category,
    before: Category | undefined,
    action: string,
  ): ReturnType<MamService['eventRecord']> {
    const payload: EventPayloads['audit.recorded'] = {
      entityType: 'category',
      entityId: category.id,
      revision: category.version,
      action,
      origin: { service: 'mam' },
      delta: delta(
        before as unknown as Record<string, unknown> | undefined,
        category as unknown as Record<string, unknown>,
      ),
    };
    return this.eventRecord(caller, category.channelId, 'audit.recorded', payload);
  }

  // --- controlled vocabularies (EP-28.3) --------------------------------------
  //
  // configuration-and-reference-data.md §2.3: stable id, mutable label; deprecate, never delete;
  // merge as one audited operation; a key for imports. Governed by `taxonomy:admin` in the channel —
  // with no category path, so a grant narrowed to a subtree cannot edit a channel-wide vocabulary.

  /** A vocabulary's terms, live unless the deprecated (and merged) are asked for. */
  async terms(
    caller: Caller,
    vocabulary: string,
    options: { includeDeprecated?: boolean } = {},
  ): Promise<VocabularyTerm[]> {
    this.authorize(caller, 'taxonomy:read');
    const all = await this.options.store.terms(caller.channelId, this.vocabulary(vocabulary));
    return options.includeDeprecated ? all : all.filter((t) => t.deprecatedAt === undefined);
  }

  async term(caller: Caller, vocabulary: string, id: string): Promise<VocabularyTerm> {
    this.authorize(caller, 'taxonomy:read');
    return this.termIn(caller.channelId, this.vocabulary(vocabulary), id);
  }

  async createTerm(
    caller: Caller,
    vocabulary: string,
    input: Partial<CreateTermInput>,
  ): Promise<VocabularyTerm> {
    const vocab = this.vocabulary(vocabulary);
    this.authorizeVocabulary(caller);
    refuseTerm(createTermProblems(input));
    const valid = input as CreateTermInput;
    refuseTerm(this.roleClassProblems(vocab, valid.roleClass, true));
    const at = this.now().toISOString();
    const term: VocabularyTerm = {
      id: ulid(),
      vocabulary: vocab,
      channelId: caller.channelId,
      key: valid.key,
      labels: trimmedLabels(valid.labels),
      sortOrder: valid.sortOrder ?? 0,
      version: 1,
      createdBy: caller.userId,
      createdAt: at,
      updatedAt: at,
      ...defined({
        description: valid.description,
        colour: valid.colour,
        external: valid.external,
        roleClass: valid.roleClass,
      }),
    };
    await this.options.store.transaction(async (tx) => {
      await tx.putTerm(term);
      await tx.enqueue(this.termEvent(caller, term, 'created'));
      await tx.enqueue(this.termAudit(caller, term, undefined, 'vocabulary-term.created'));
    });
    return term;
  }

  async updateTerm(
    caller: Caller,
    vocabulary: string,
    id: string,
    version: number,
    input: Partial<UpdateTermInput> & Record<string, unknown>,
  ): Promise<VocabularyTerm> {
    const vocab = this.vocabulary(vocabulary);
    this.authorizeVocabulary(caller);
    refuseTerm(updateTermProblems(input));
    refuseTerm(this.roleClassProblems(vocab, input.roleClass, false));
    const existing = await this.termIn(caller.channelId, vocab, id);
    if (existing.version !== version) throw new StaleTerm(id, version);
    if (input.deprecated === false && existing.replacedById !== undefined) {
      throw new ValidationError(
        `${existing.key} was merged into another term — it cannot be restored`,
      );
    }
    const next: VocabularyTerm = {
      ...existing,
      ...defined({
        labels: input.labels === undefined ? undefined : trimmedLabels(input.labels),
        description: input.description,
        sortOrder: input.sortOrder,
        colour: input.colour,
        external: input.external,
        roleClass: input.roleClass,
      }),
    };
    if (input.deprecated === true && existing.deprecatedAt === undefined) {
      next.deprecatedAt = this.now().toISOString();
    }
    if (input.deprecated === false) delete next.deprecatedAt;
    if (JSON.stringify(next) === JSON.stringify(existing)) return existing;
    next.version = existing.version + 1;
    next.updatedAt = this.now().toISOString();
    const action =
      input.deprecated === true && existing.deprecatedAt === undefined ? 'deprecated' : 'updated';
    await this.options.store.transaction(async (tx) => {
      await tx.putTerm(next, existing.version);
      await tx.enqueue(this.termEvent(caller, next, action));
      await tx.enqueue(this.termAudit(caller, next, existing, `vocabulary-term.${action}`));
    });
    return next;
  }

  /**
   * Merge a term INTO another of the same vocabulary (§2.3 rule 3): the term is deprecated with
   * `replacedById` pointing at the survivor — ONE audited write, no asset rewritten. Readers follow
   * the redirect; a write naming the merged term is refused with the survivor's name.
   */
  async mergeTerm(
    caller: Caller,
    vocabulary: string,
    id: string,
    input: { into?: unknown; version?: unknown },
  ): Promise<VocabularyTerm> {
    const vocab = this.vocabulary(vocabulary);
    this.authorizeVocabulary(caller);
    if (typeof input.version !== 'number' || !Number.isInteger(input.version)) {
      throw new ValidationError('version is required — the version of the term as read');
    }
    if (typeof input.into !== 'string') throw new ValidationError('into names the surviving term');
    const existing = await this.termIn(caller.channelId, vocab, id);
    if (existing.version !== input.version) throw new StaleTerm(id, input.version);
    if (existing.replacedById !== undefined) {
      throw new ValidationError(`${existing.key} is already merged`);
    }
    const into = await this.termIn(caller.channelId, vocab, input.into);
    if (into.id === existing.id) throw new ValidationError('a term cannot be merged into itself');
    if (into.deprecatedAt !== undefined) {
      throw new ValidationError(`${into.key} is deprecated — merge into a live term`);
    }
    const at = this.now().toISOString();
    const next: VocabularyTerm = {
      ...existing,
      replacedById: into.id,
      deprecatedAt: existing.deprecatedAt ?? at,
      version: existing.version + 1,
      updatedAt: at,
    };
    await this.options.store.transaction(async (tx) => {
      await tx.putTerm(next, existing.version);
      await tx.enqueue(this.termEvent(caller, next, 'merged'));
      await tx.enqueue(this.termAudit(caller, next, existing, 'vocabulary-term.merged'));
    });
    return next;
  }

  /** A cast role is on-screen or crew (EP-28.5) — and only a cast role has a class. */
  private roleClassProblems(vocab: Vocabulary, roleClass: unknown, creating: boolean): string[] {
    if (vocab !== 'cast-role') {
      return roleClass === undefined ? [] : ['only a cast-role term has a roleClass'];
    }
    return creating && roleClass === undefined
      ? ['roleClass is required for a cast role — on-screen or crew']
      : [];
  }

  // --- the people register (EP-28.5) ------------------------------------------
  //
  // data-model §1.4, FR-PPL-1/2: a name and an optional image reference — minimal PII (D5). Read
  // under `people:read`, written under `people:admin`, in the channel; deprecate, never delete, so
  // a cast entry naming a person who has left still resolves.

  async people(caller: Caller, options: { includeDeprecated?: boolean } = {}): Promise<Person[]> {
    this.authorize(caller, 'people:read');
    const all = await this.options.store.people(caller.channelId);
    return options.includeDeprecated ? all : all.filter((p) => p.deprecatedAt === undefined);
  }

  async person(caller: Caller, id: string): Promise<Person> {
    this.authorize(caller, 'people:read');
    return this.personIn(caller.channelId, id);
  }

  async createPerson(caller: Caller, input: Partial<CreatePersonInput>): Promise<Person> {
    this.authorizePeople(caller);
    refusePerson(personProblems(input as Record<string, unknown>, true));
    const at = this.now().toISOString();
    const person: Person = {
      id: ulid(),
      channelId: caller.channelId,
      name: input.name!.trim(),
      version: 1,
      createdBy: caller.userId,
      createdAt: at,
      updatedAt: at,
      ...defined({ imageRef: input.imageRef }),
    };
    await this.options.store.transaction(async (tx) => {
      await tx.putPerson(person);
      await tx.enqueue(
        this.eventRecord(caller, person.channelId, 'person.created', {
          personId: person.id,
          name: person.name,
          hasImage: person.imageRef !== undefined,
        } satisfies EventPayloads['person.created']),
      );
      await tx.enqueue(this.personAudit(caller, person, undefined, 'person.created'));
    });
    return person;
  }

  async updatePerson(
    caller: Caller,
    id: string,
    version: number,
    input: Partial<UpdatePersonInput>,
  ): Promise<Person> {
    this.authorizePeople(caller);
    refusePerson(personProblems(input as Record<string, unknown>, false));
    const existing = await this.personIn(caller.channelId, id);
    if (existing.version !== version) throw new StalePerson(id, version);
    const next: Person = {
      ...existing,
      ...defined({ name: input.name?.trim(), imageRef: input.imageRef }),
    };
    if (input.deprecated === true && existing.deprecatedAt === undefined) {
      next.deprecatedAt = this.now().toISOString();
    }
    if (input.deprecated === false) delete next.deprecatedAt;
    if (JSON.stringify(next) === JSON.stringify(existing)) return existing;
    next.version = existing.version + 1;
    next.updatedAt = this.now().toISOString();
    const action =
      input.deprecated === true && existing.deprecatedAt === undefined
        ? 'person.deprecated'
        : 'person.updated';
    await this.options.store.transaction(async (tx) => {
      await tx.putPerson(next, existing.version);
      await tx.enqueue(this.personAudit(caller, next, existing, action));
    });
    return next;
  }

  /**
   * Every cast entry names a live person of this channel and a live `cast-role` term of it — a
   * 422 naming each that does not (EP-28.5).
   */
  private async requireCast(
    channelId: string,
    cast: readonly CastEntry[] | undefined,
    where = 'cast',
  ): Promise<void> {
    if (!cast || cast.length === 0) return;
    const problems: string[] = [];
    for (const [i, entry] of cast.entries()) {
      const person = await this.options.store.person(entry.personId);
      if (!person || person.channelId !== channelId) {
        problems.push(`${where}[${i}].personId names no person of this channel`);
      } else if (person.deprecatedAt !== undefined) {
        problems.push(`${where}[${i}]: ${person.name} is deprecated in the people register`);
      }
      const role = await this.options.store.term(entry.roleId);
      if (!role || role.channelId !== channelId || role.vocabulary !== 'cast-role') {
        problems.push(`${where}[${i}].roleId must name a term of the cast-role vocabulary`);
      } else if (role.deprecatedAt !== undefined) {
        problems.push(`${where}[${i}]: the role ${role.key} is deprecated`);
      }
    }
    if (problems.length > 0) throw new ValidationError(problems.join('; '));
  }

  private authorizePeople(caller: Caller): void {
    const decision = canEnforce(caller.policy, 'people:admin', { channelId: caller.channelId });
    if (!decision.allowed) throw new Forbidden(decision.reason ?? 'missing people:admin');
  }

  private async personIn(channelId: string, id: string): Promise<Person> {
    const person = await this.options.store.person(id);
    if (!person || person.channelId !== channelId) throw new NotFound(`no person ${id}`);
    return person;
  }

  private personAudit(
    caller: Caller,
    person: Person,
    before: Person | undefined,
    action: string,
  ): ReturnType<MamService['eventRecord']> {
    const payload: EventPayloads['audit.recorded'] = {
      entityType: 'person',
      entityId: person.id,
      revision: person.version,
      action,
      origin: { service: 'mam' },
      delta: delta(
        before as unknown as Record<string, unknown> | undefined,
        person as unknown as Record<string, unknown>,
      ),
    };
    return this.eventRecord(caller, person.channelId, 'audit.recorded', payload);
  }

  /**
   * Every term a write names must be a live term of the field's vocabulary in this channel
   * (EP-28.3, decided with the product owner: the fields hold term ids). A merged term is refused
   * with the survivor named, a deprecated one as such, anything else as unknown — a 422 either way.
   */
  private async requireTerms(
    channelId: string,
    values: Partial<Record<string, unknown>>,
    where = '',
  ): Promise<void> {
    const problems: string[] = [];
    const named: [string, Vocabulary, string][] = [];
    for (const [field, vocab] of Object.entries(TERM_FIELDS) as [TermField, Vocabulary][]) {
      const id = values[field];
      if (typeof id === 'string') named.push([field, vocab, id]);
    }
    for (const [field, vocab] of Object.entries(TERM_LIST_FIELDS) as [string, Vocabulary][]) {
      const ids = values[field];
      if (Array.isArray(ids)) for (const id of ids) named.push([field, vocab, String(id)]);
    }
    for (const [field, vocab, id] of named) {
      const term = await this.options.store.term(id);
      if (!term || term.channelId !== channelId || term.vocabulary !== vocab) {
        problems.push(`${where}${field} must name a term of the ${vocab} vocabulary`);
      } else if (term.replacedById !== undefined) {
        const all = await this.options.store.terms(channelId, vocab);
        const survivor = resolveTerm(term, new Map(all.map((t) => [t.id, t])));
        problems.push(
          `${where}${field}: ${term.key} was merged into ${survivor.key} (${survivor.id}) — use that`,
        );
      } else if (term.deprecatedAt !== undefined) {
        problems.push(`${where}${field}: ${term.key} is deprecated — choose a live term`);
      }
    }
    if (problems.length > 0) throw new ValidationError(problems.join('; '));
  }

  private vocabulary(name: string): Vocabulary {
    if (!isVocabulary(name)) {
      throw new NotFound(`no vocabulary ${name} — one of ${VOCABULARIES.join(', ')}`);
    }
    return name;
  }

  private authorizeVocabulary(caller: Caller): void {
    const decision = canEnforce(caller.policy, 'taxonomy:admin', { channelId: caller.channelId });
    if (!decision.allowed) throw new Forbidden(decision.reason ?? 'missing taxonomy:admin');
  }

  private async termIn(
    channelId: string,
    vocabulary: Vocabulary,
    id: string,
  ): Promise<VocabularyTerm> {
    const term = await this.options.store.term(id);
    // Another channel's — or another vocabulary's — term is NOT FOUND here.
    if (!term || term.channelId !== channelId || term.vocabulary !== vocabulary) {
      throw new NotFound(`no ${vocabulary} term ${id}`);
    }
    return term;
  }

  private termEvent(
    caller: Caller,
    term: VocabularyTerm,
    action: 'created' | 'updated' | 'deprecated' | 'merged',
  ): ReturnType<MamService['eventRecord']> {
    return this.eventRecord(caller, term.channelId, 'taxonomy.updated', {
      kind: term.vocabulary,
      action,
      id: term.id,
      label: termLabel(term),
      ...defined({ replacedById: term.replacedById }),
    } satisfies EventPayloads['taxonomy.updated']);
  }

  /** One term revision: entity `vocabulary-term`, revision its own version. */
  // --- the media-type registry (EP-33.4; configuration-and-reference-data.md §12) ------------

  /** The channel's media types — built-ins (overridden or not) and its own (config:read/admin). */
  async mediaTypeRegistry(
    caller: Caller,
  ): Promise<{ registry: string; kinds: readonly MediaHandler[]; entries: MediaTypeEntry[] }> {
    this.authorizeConfig(caller, 'read');
    return {
      registry: MEDIA_TYPE_REGISTRY,
      kinds: MEDIA_HANDLERS,
      entries: await this.mediaTypesOf(caller.channelId),
    };
  }

  /** Add a media type of the channel's own (config:admin): a key no built-in and no entry has. */
  async createMediaType(caller: Caller, body: unknown): Promise<MediaTypeEntry> {
    this.authorizeConfig(caller, 'admin');
    const input = parseMediaTypeInput(body);
    if (isMediaHandler(input.key)) {
      throw new Conflict(`${input.key} is a built-in media type — change it, do not add it`);
    }
    const at = this.now().toISOString();
    const row: MediaTypeRow = {
      channelId: caller.channelId,
      key: input.key,
      kind: input.kind,
      labels: input.labels,
      ...defined({ icon: input.icon }),
      enabled: input.enabled,
      sortOrder: input.sortOrder,
      version: 1,
      createdBy: caller.userId,
      createdAt: at,
      updatedBy: caller.userId,
      updatedAt: at,
    };
    await this.options.store.transaction(async (tx) => {
      const configVersion = await tx.putMediaType(row);
      if (configVersion === undefined) {
        throw new Conflict(`the channel already has a media type ${input.key}`);
      }
      await this.announceMediaType(tx, caller, row, undefined, 'media-type.created', configVersion);
    });
    return effectiveMediaTypes([row]).find((e) => e.key === row.key)!;
  }

  /**
   * Replace an entry's labels, icon, enabled and order over the version read (config:admin) — a
   * built-in never written here is version 0, and its first write is an override. Not the key, not
   * the kind.
   */
  async replaceMediaType(caller: Caller, key: string, body: unknown): Promise<MediaTypeEntry> {
    this.authorizeConfig(caller, 'admin');
    const input = parseMediaTypeReplace(body);
    const rows = await this.options.store.mediaTypes(caller.channelId);
    const current = effectiveMediaTypes(rows).find((e) => e.key === key);
    if (!current) throw new NotFound(`media type ${key}`);
    if (current.version !== input.version) {
      throw new Conflict(
        `media type ${key} is at version ${current.version}, not ${input.version} — read it again`,
      );
    }
    const before = rows.find((r) => r.key === key);
    const at = this.now().toISOString();
    const row: MediaTypeRow = {
      channelId: caller.channelId,
      key,
      kind: current.kind,
      labels: input.labels,
      ...defined({ icon: input.icon }),
      enabled: input.enabled,
      sortOrder: input.sortOrder,
      version: current.version + 1,
      createdBy: before?.createdBy ?? caller.userId,
      createdAt: before?.createdAt ?? at,
      updatedBy: caller.userId,
      updatedAt: at,
    };
    await this.options.store.transaction(async (tx) => {
      const configVersion = await tx.putMediaType(row, before ? current.version : undefined);
      if (configVersion === undefined) {
        throw new Conflict(`media type ${key} changed meanwhile — read it again`);
      }
      await this.announceMediaType(tx, caller, row, current, 'media-type.updated', configVersion);
    });
    return effectiveMediaTypes([row]).find((e) => e.key === key)!;
  }

  /** The channel's media-type registry, effective. */
  private async mediaTypesOf(channelId: string): Promise<MediaTypeEntry[]> {
    return effectiveMediaTypes(await this.options.store.mediaTypes(channelId));
  }

  /** Reading the registry takes `config:read` or `config:admin`; writing it, `config:admin`. */
  private authorizeConfig(caller: Caller, need: 'read' | 'admin'): void {
    const context = { type: MEDIA_TYPE_REGISTRY, channelId: caller.channelId };
    const admin = canEnforce(caller.policy, 'config:admin', context);
    if (admin.allowed) return;
    if (need === 'read' && canEnforce(caller.policy, 'config:read', context).allowed) return;
    throw new Forbidden(admin.reason ?? `missing config:${need}`);
  }

  /** The write's audit (entity media-type, the delta) and its `config.changed` — in its transaction. */
  private async announceMediaType(
    tx: AssetTx,
    caller: Caller,
    row: MediaTypeRow,
    before: MediaTypeEntry | undefined,
    action: string,
    configVersion: number,
  ): Promise<void> {
    const after = effectiveMediaTypes([row]).find((e) => e.key === row.key)!;
    await tx.enqueue(
      this.eventRecord(caller, row.channelId, 'audit.recorded', {
        entityType: 'media-type',
        // The key IS the identity: unique in the channel, never changed.
        entityId: row.key,
        revision: row.version,
        action,
        origin: { service: 'mam' },
        delta: delta(
          before as unknown as Record<string, unknown> | undefined,
          after as unknown as Record<string, unknown>,
        ),
      } satisfies EventPayloads['audit.recorded']),
    );
    await tx.enqueue(
      this.eventRecord(caller, row.channelId, 'config.changed', {
        area: `mam.registry.${MEDIA_TYPE_REGISTRY}`,
        tier: 'registry',
        keys: [row.key],
        scopeLevel: 'channel',
        scopeId: row.channelId,
        configVersion,
      } satisfies EventPayloads['config.changed']),
    );
  }

  private termAudit(
    caller: Caller,
    term: VocabularyTerm,
    before: VocabularyTerm | undefined,
    action: string,
  ): ReturnType<MamService['eventRecord']> {
    const payload: EventPayloads['audit.recorded'] = {
      entityType: 'vocabulary-term',
      entityId: term.id,
      revision: term.version,
      action,
      origin: { service: 'mam' },
      delta: delta(
        before as unknown as Record<string, unknown> | undefined,
        term as unknown as Record<string, unknown>,
      ),
    };
    return this.eventRecord(caller, term.channelId, 'audit.recorded', payload);
  }

  // --- extensible metadata (EP-17.2) -----------------------------------------

  /**
   * The extensible document, the fields that govern it, and anything orphaned.
   *
   * All three together because none is useful alone: values without their definitions cannot be
   * rendered or labelled, and definitions without values cannot be filled in.
   */
  async extended(
    caller: Caller,
    id: string,
    options: ReadOptions = {},
  ): Promise<{
    values: ExtendedValues;
    fields: FieldDefinition[];
    orphaned: string[];
  }> {
    const fresh = options.fresh ?? false;
    const asset = await this.get(caller, id, options);
    // The RAW document is what is cached; the schema join happens here, on every read, so a
    // schema change needs no eviction.
    const [values, fields] = await Promise.all([
      this.cachedExtended(id, fresh),
      this.fieldsFor(asset),
    ]);
    const stored = values ?? {};
    return { values: stored, fields, orphaned: orphanedFields(fields, stored) };
  }

  /**
   * Patch the extensible document.
   *
   * A MERGE, not a replacement: a form that submits one section must not erase the others. An
   * explicit `null` clears a field, which is the only way to express removal in a merge — omitting
   * it means "leave alone".
   */
  async updateExtended(
    caller: Caller,
    id: string,
    patch: Readonly<Record<string, unknown>>,
  ): Promise<ExtendedValues> {
    return this.onCurrent(() => this.updateExtendedOnce(caller, id, patch));
  }

  private async updateExtendedOnce(
    caller: Caller,
    id: string,
    patch: Readonly<Record<string, unknown>>,
  ): Promise<ExtendedValues> {
    const asset = await this.fresh(caller, id);

    const fields = await this.fieldsFor(asset);
    const errors = validateExtended(fields, patch, {
      ...defined({ vocabularies: this.options.vocabularies?.() }),
    });
    if (errors.length > 0) {
      throw new ValidationError(errors.map((e) => `${e.field}: ${e.message}`).join('; '));
    }

    // Authorized AFTER validation, on the groups the patched fields declare. Order matters here:
    // an unknown field is already refused above, so the group lookup below only ever sees fields
    // that exist — otherwise a caller could probe which field names are defined by watching a 403
    // turn into a 422.
    this.authorizeGroups(
      caller,
      'asset:write',
      await this.scopeOf(asset),
      groupsForExtended(fields, Object.keys(patch)),
    );

    const current = (await this.options.store.extended(id)) ?? {};
    const merged: ExtendedValues = { ...current };
    for (const [name, value] of Object.entries(patch)) {
      if (value === null) delete merged[name];
      else merged[name] = value;
    }

    // Same transaction as the version bump: the document and the record it belongs to move
    // together, so a reader can never see a version that does not match the metadata.
    const updated: Asset = {
      ...asset,
      version: asset.version + 1,
      updatedAt: this.now().toISOString(),
    };
    const changedFields = Object.keys(patch).map((name) => `${EXTENDED_PREFIX}${name}`);
    if (changedFields.length === 0) return current;

    await this.commitWith(
      caller,
      updated,
      asset,
      {
        type: 'asset.updated',
        payload: { assetId: updated.id, changedFields, source: 'user' },
        // The document is in its own table: the record diff sees only the version bump.
        delta: { extended: { before: current, after: merged } },
      },
      async (tx) => tx.putExtended(id, asset.channelId, merged),
      // The MERGED document, not the stored one — a value written by this very call has to be
      // findable the moment it commits, and `sourcesFor` would read the version it replaces.
      { tagLabels: (await this.options.store.tagsOf(id)).map((t) => t.label), extended: merged },
    );

    return merged;
  }

  /**
   * Define or replace a FieldSchema — operator-managed configuration, not asset data (EP-27.4).
   *
   * Without `version` it is a NEW schema (an id the store already has is a 409); with it, a
   * compare-and-set replacement of exactly that version (another write in between is a 409, never
   * an overwrite). The body is judged whole first ({@link fieldSchemaProblems}): a 422 whose
   * `details.problems` place every refusal at its path. And it is audited — `audit.recorded` with
   * the delta in the transaction of the write; before EP-27.4 a schema change left no record at
   * all, though it changes what every asset in its scope must carry.
   */
  async putSchema(caller: Caller, input: FieldSchema, version?: number): Promise<FieldSchema> {
    // `metadata:admin` (decided by the product owner 2026-11-06), not `asset:write`: editing a
    // schema changes what every asset in its scope must carry, which is a governance action rather
    // than an editorial one — and its own, not the taxonomy keeper's (it was `taxonomy:admin` until
    // then). Reading schemas is unchanged: anyone who renders an asset's form reads them.
    this.authorize(caller, 'metadata:admin');
    if (input.channelId !== undefined && input.channelId !== caller.channelId) {
      throw new Forbidden('a schema cannot be written into another channel');
    }
    const problems = fieldSchemaProblems(input, ASSET_FIELD_GROUPS);
    if (problems.length > 0) {
      throw new ValidationError(
        problems.map((p) => (p.path ? `${p.path}: ${p.message}` : p.message)).join('; '),
        { problems },
      );
    }
    const existing = input.id
      ? (await this.options.store.schemas(caller.channelId)).find((s) => s.id === input.id)
      : undefined;
    if (version === undefined && existing)
      throw new Conflict(`field schema ${input.id} exists — replace it with ?version=`);
    if (version !== undefined) {
      if (!existing) throw new NotFound(`no field schema ${input.id ?? '(no id)'}`);
      if ((existing.version ?? 1) !== version) throw new StaleSchema(existing.id, version);
    }
    const next: FieldSchema = {
      id: input.id ?? ulid(),
      channelId: caller.channelId,
      mediaType: input.mediaType,
      ...defined({ categoryPath: input.categoryPath }),
      fields: input.fields,
      version: (existing?.version ?? 0) + 1,
    };
    await this.options.store.transaction(async (tx) => {
      await tx.putSchema(next, existing ? version : undefined);
      await tx.enqueue(
        this.eventRecord(caller, next.channelId, 'audit.recorded', {
          entityType: 'field-schema',
          entityId: next.id,
          revision: next.version!,
          action: existing ? 'field-schema.updated' : 'field-schema.created',
          origin: { service: 'mam' },
          delta: delta(
            existing as unknown as Record<string, unknown> | undefined,
            next as unknown as Record<string, unknown>,
          ),
        } satisfies EventPayloads['audit.recorded']),
      );
    });
    return next;
  }

  async schemas(caller: Caller): Promise<FieldSchema[]> {
    this.authorize(caller, 'asset:read');
    return this.options.store.schemas(caller.channelId);
  }

  // --- free-form tags (EP-17.3) ----------------------------------------------

  /** The tags on one asset. Scoped and authorized by {@link get}. */
  async tags(caller: Caller, id: string, options: ReadOptions = {}): Promise<Tag[]> {
    const asset = await this.get(caller, id, options);
    return this.cachedTags(asset.id, options.fresh ?? false);
  }

  /**
   * Every tag in the caller's channel — the cloud, and what an autocomplete offers.
   *
   * `taxonomy:read`, not the `taxonomy:admin` the service catalogue lists against `GET /tags`. That
   * table describes the *management* surface; gating the read behind admin would make tag
   * autocomplete an administrator-only feature, which defeats free-form tagging for every editor
   * the feature exists for. Administering the vocabulary — renaming, merging, deleting — is still
   * `taxonomy:admin` and still unbuilt.
   */
  async listTags(caller: Caller): Promise<Tag[]> {
    this.authorize(caller, 'taxonomy:read');
    return this.options.store.listTags(caller.channelId);
  }

  /**
   * MAM's reference snapshot — its vocabularies and the version they are at (EP-04.8).
   *
   * Channel-scoped like every other read here, and behind the same `taxonomy:read` grant as
   * `listTags`: the snapshot IS the tag vocabulary, so serving it more freely would hand out under
   * one name exactly what is guarded under another.
   *
   * `config.changed` (configuration-and-reference-data.md §5 step 3) is not emitted yet — that
   * belongs with the admin write path in EP-33. Until then holders converge on their cache TTL,
   * which the design already allows for: "convergence is bounded by the cache TTL".
   */
  async referenceSnapshot(caller: Caller): Promise<MamReferenceSnapshot> {
    this.authorize(caller, 'taxonomy:read');
    const [configVersion, mediaTypes, settingRows, tags, categories, ...terms] = await Promise.all([
      this.options.store.configVersion(),
      this.mediaTypesOf(caller.channelId),
      this.options.store.settings({ channelId: caller.channelId }),
      this.options.store.listTags(caller.channelId),
      this.options.store.categories(caller.channelId),
      ...VOCABULARIES.map((v) => this.options.store.terms(caller.channelId, v)),
    ]);
    // The LIVE terms of each vocabulary: what a picker offers and a write is validated against.
    const vocabularyTerms = Object.fromEntries(
      VOCABULARIES.map((v, i) => [
        v,
        terms[i]!.filter((t) => t.deprecatedAt === undefined).map((t) => ({
          id: t.id,
          key: t.key,
          label: termLabel(t),
          labels: t.labels,
        })),
      ]),
    ) as Record<Vocabulary, VocabularyTermRef[]>;
    return {
      configVersion,
      vocabularies: {
        tag: tags.map((t) => ({ id: t.id, key: t.normalized, label: t.label })),
        // The LIVE tree — what a picker offers and what an asset write is validated against.
        category: live(categories).map((c) => ({
          id: c.id,
          key: c.key,
          label: labelOf(c),
          labels: c.labels,
          path: c.path,
          mediaAddable: c.mediaAddable,
          ...defined({ parentId: c.parentId }),
        })),
        ...vocabularyTerms,
      },
      // Resolved for the channel, qualified by area (configuration §5 step 1). Never a sensitive or
      // a writersOnly one — the snapshot is cached and handed to every reader of the channel.
      settings: Object.fromEntries(
        mamSettingsAdmin
          .list()
          .filter((d) => d.sensitive !== true && d.writersOnly !== true)
          .map((d) => [
            `mam.${d.key}`,
            mamSettingsAdmin.resolve(d.key, settingRows, { channel: caller.channelId }).value,
          ]),
      ),
      registries: {
        [MEDIA_TYPE_REGISTRY]: mediaTypes
          .filter((e) => e.enabled)
          .map((e) => ({
            id: `${MEDIA_TYPE_REGISTRY}:${e.key}`,
            registry: MEDIA_TYPE_REGISTRY,
            kind: e.kind,
            key: e.key,
            labels: e.labels,
            enabled: true,
            sortOrder: e.sortOrder,
            ...(e.icon !== undefined ? { config: { icon: e.icon } } : {}),
          })),
      },
    };
  }

  // --- settings (EP-33.2) -----------------------------------------------------
  //
  // configuration-and-reference-data.md §2.4–2.5, §8: the descriptor is code (settings.ts), the
  // value a row at a level. @atlas/settings decides who may write a level and what each write
  // commits with; this commits it — the row, the snapshot's version bump, `audit.recorded` and
  // `config.changed` in ONE transaction.

  /** `GET /settings/mam`: every setting, resolved for the caller, with the rows behind it. */
  async settingsView(caller: Caller): Promise<SettingsView> {
    mamSettingsAdmin.authorizeRead(caller);
    const [rows, configVersion] = await Promise.all([
      this.options.store.settings({ channelId: caller.channelId, userId: caller.userId }),
      this.options.store.configVersion(),
    ]);
    return mamSettingsAdmin.view(caller, rows, configVersion);
  }

  /** `PUT /settings/mam/{key}`: set one level, compare-and-set on `version`. */
  async putSetting(
    caller: Caller,
    key: string,
    input: { level?: unknown; scopeId?: unknown; value?: unknown },
    version: number | undefined,
  ): Promise<SettingView> {
    if (typeof input.level !== 'string') throw new ValidationError('level is required');
    if (input.scopeId !== undefined && typeof input.scopeId !== 'string') {
      throw new ValidationError('scopeId must be a string');
    }
    if (!('value' in input)) throw new ValidationError('value is required');
    const scope = mamSettingsAdmin.scopeOf(caller, input.level, input.scopeId);
    // Read BEFORE the transaction (AGENTS.md §6) — the compare-and-set catches a write in between.
    const existing = await this.options.store.setting(key, scope.level, scope.scopeId);
    const write = mamSettingsAdmin.planSet(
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

  /** `DELETE /settings/mam/{key}?level=`: reset one level to inherited. */
  async resetSetting(
    caller: Caller,
    key: string,
    level: string,
    version: number | undefined,
  ): Promise<SettingView> {
    const scope = mamSettingsAdmin.scopeOf(caller, level);
    const existing = await this.options.store.setting(key, scope.level, scope.scopeId);
    const write = mamSettingsAdmin.planReset(caller, key, scope, existing, version, this.now());
    if (write) await this.commitSetting(caller, write);
    return this.settingOf(caller, key);
  }

  private async commitSetting(caller: Caller, write: SettingWrite): Promise<void> {
    try {
      await this.options.store.transaction(async (tx) => {
        const configVersion = await tx.putSetting(write.row, write.ifVersion);
        await tx.enqueue(this.eventRecord(caller, caller.channelId, 'audit.recorded', write.audit));
        await tx.enqueue(
          this.eventRecord(
            caller,
            caller.channelId,
            'config.changed',
            write.changed(configVersion),
          ),
        );
      });
    } catch (err) {
      // Another write reached this level between the read and the commit.
      if (err instanceof StaleSetting) throw new Conflict(err.message);
      throw err;
    } finally {
      // Before `config.changed` reaches this replica's own subscription: a read that follows this
      // write in the same replica must not be served the value it replaced.
      this.settingsCache.clear();
    }
  }

  private async settingOf(caller: Caller, key: string): Promise<SettingView> {
    const view = await this.settingsView(caller);
    const one = view.settings.find((v) => v.key === key);
    if (!one) throw new NotFound(`no setting "${key}" in mam`);
    return one;
  }

  /** A `config.changed` for area `mam` from any replica: drop what is cached. */
  onConfigChanged(): void {
    this.settingsCache.clear();
  }

  /**
   * A rejection's `retainUntil` when the request states none: rejectedAt + the channel's
   * `review.rejectedRetention`, or none at all when it is unset (FR-APP-8; decided 2026-11-27).
   */
  private async defaultRetention(channelId: string): Promise<string | undefined> {
    const rows = await this.settingsCache.get(channelId, () =>
      this.options.store.settings({ channelId }),
    );
    const retention = mamSettingsAdmin.resolve('review.rejectedRetention', rows, {
      channel: channelId,
    }).value;
    return typeof retention === 'string'
      ? addDuration(this.now(), retention).toISOString()
      : undefined;
  }

  /**
   * Replace an asset's tags.
   *
   * Whole-set: a tag input hands back the final list, and there is no partial form of "these are
   * the keywords". Labels the channel has not seen are minted on the spot — that is what makes a
   * tag free-form — and each minting is announced as `taxonomy.updated` so Search and Studio learn
   * about a new term without polling for one.
   */
  async setTags(caller: Caller, id: string, labels: readonly unknown[]): Promise<Tag[]> {
    return this.onCurrent(() => this.setTagsOnce(caller, id, labels));
  }

  private async setTagsOnce(
    caller: Caller,
    id: string,
    labels: readonly unknown[],
  ): Promise<Tag[]> {
    const asset = await this.fresh(caller, id);
    this.authorize(caller, 'asset:write', await this.scopeOf(asset), TAXONOMY_GROUP);

    const parsed = parseTagLabels(labels);
    if (parsed.errors.length > 0) throw new ValidationError(parsed.errors.join('; '));

    const current = await this.options.store.tagsOf(id);
    // Re-submitting the same set — which a form that PUTs on every keystroke does constantly — must
    // not bump the version or wake every consumer. Compared on the normalized form, so `FOOTBALL`
    // over an existing `football` is correctly nothing.
    if (sameTags(current, parsed.labels)) return current;

    // Candidate ids are minted HERE rather than in the adapter, so ULID generation stays a domain
    // concern and both stores behave identically. A candidate is used only if its label is new;
    // that is also how a newly minted tag is recognised below, without a second query.
    const candidates = parsed.labels.map((l) => ({ id: ulid(), ...l }));
    const fresh = new Set(candidates.map((c) => c.id));

    const updated: Asset = {
      ...asset,
      version: asset.version + 1,
      updatedAt: this.now().toISOString(),
    };

    // Read BEFORE the transaction — on Postgres a read inside it would not see the uncommitted
    // write anyway, and this is the prior state the audit delta needs.
    const previousLabels = (await this.options.store.tagsOf(id)).map((t) => t.label);

    let resolved: Tag[] = [];
    await this.commitWith(
      caller,
      updated,
      asset,
      {
        type: 'asset.updated',
        // `['tags']`, not a field-level list of what was added and removed. The contract's
        // `changedFields` names FIELDS; the before/after list is in the audit event (EP-19.2).
        payload: { assetId: updated.id, changedFields: ['tags'], source: 'user' },
        delta: { tags: { before: previousLabels, after: candidates.map((c) => c.label) } },
      },
      async (tx) => {
        resolved = await tx.setTags(id, asset.channelId, candidates);
        for (const tag of resolved) {
          if (!fresh.has(tag.id)) continue; // reused an existing tag — nothing new to announce
          await tx.enqueue(
            this.eventRecord(caller, asset.channelId, 'taxonomy.updated', {
              kind: 'tag',
              action: 'created',
              id: tag.id,
              label: tag.label,
            }),
          );
        }
      },
      // The labels being WRITTEN, not the ones stored — `parsed.labels` is what this transaction
      // is about to make true, and reading the store here would index the set being replaced.
      // A tag added and immediately searched for is the obvious case, and the one that would fail.
      {
        tagLabels: parsed.labels.map((l) => l.label),
        extended: (await this.options.store.extended(id)) ?? {},
      },
    );

    return resolved;
  }

  // --- the shot list (EP-27.3) -------------------------------------------------

  /** The asset's notable segments, in timeline order — `asset:read` on the `shotlist` group. */
  async shotlist(caller: Caller, id: string): Promise<{ assetId: string; items: ShotListItem[] }> {
    const asset = await this.get(caller, id);
    this.authorize(caller, 'asset:read', await this.scopeOf(asset), SHOTLIST_GROUP);
    return { assetId: asset.id, items: await this.options.store.shotlistOf(asset.id) };
  }

  /**
   * Replace an asset's shot list, whole — as tags are, and re-applied over the asset's current
   * version if a concurrent write lands between the read and the commit (`onCurrent`). A change is
   * an asset REVISION: `asset.updated` with `changedFields: ['shotlist']`, the before/after list in
   * the audit delta, so it is read in the asset's own history. The same list again changes nothing.
   */
  async setShotlist(
    caller: Caller,
    id: string,
    raw: unknown,
  ): Promise<{ assetId: string; items: ShotListItem[] }> {
    return this.onCurrent(() => this.setShotlistOnce(caller, id, raw));
  }

  private async setShotlistOnce(
    caller: Caller,
    id: string,
    raw: unknown,
  ): Promise<{ assetId: string; items: ShotListItem[] }> {
    const asset = await this.fresh(caller, id);
    this.authorize(caller, 'asset:write', await this.scopeOf(asset), SHOTLIST_GROUP);
    const { items, problems } = parseShotList(raw, durationMsOf(asset.durationSec));
    if (problems.length > 0)
      throw new ValidationError(
        `the shot list has ${problems.length} problem${problems.length === 1 ? '' : 's'}: ${problems
          .map((p) => `${p.path} ${p.message}`)
          .join('; ')}`,
        { problems },
      );
    // Read BEFORE the transaction: the prior state the audit delta needs.
    const current = await this.options.store.shotlistOf(asset.id);
    if (sameShotList(current, items)) return { assetId: asset.id, items: current };

    const updated: Asset = {
      ...asset,
      version: asset.version + 1,
      updatedAt: this.now().toISOString(),
    };
    await this.commitWith(
      caller,
      updated,
      asset,
      {
        type: 'asset.updated',
        payload: { assetId: updated.id, changedFields: ['shotlist'], source: 'user' },
        delta: { shotlist: { before: current, after: items } },
      },
      (tx) => tx.setShotlist(asset.id, asset.channelId, items),
    );
    return { assetId: asset.id, items };
  }

  // --- the media editor (EP-26.2; edit-project.ts, media-editor.md §3–5) ------
  //
  // An EditProject is MAM's OWN document — its own id and audit entity (`edit-project`), not an
  // asset revision — so it writes through `store.transaction` with its own audit record, the way a
  // category does, not through `commitWith` (which moves an asset). Authorization is the SOURCE
  // asset's: editing a project edits that asset's renditions (asset:write); reading it is asset:read.

  /** Start a draft project over an asset's renditions (FR-EDT-1). Scope: asset:write. */
  async createEditProject(caller: Caller, assetId: string): Promise<EditProject> {
    const asset = await this.fresh(caller, assetId);
    // Editing an asset's renditions is a `core` editorial act, like making a version (createVersion):
    // the render produces a new version of the asset, so the write belongs to the same group.
    this.authorize(caller, 'asset:write', await this.scopeOf(asset), 'core');
    // By the HANDLER its media type behaves as (EP-33.4): a channel's `promo` of video edits as video.
    const handler = handlerOf(await this.mediaTypesOf(asset.channelId), asset.mediaType);
    const mediaKind = editableMediaKind(handler ?? asset.mediaType);
    if (mediaKind === undefined) {
      throw new ValidationError(
        `${asset.mediaType} media cannot be edited — the editor handles video, audio and photo`,
      );
    }
    const project = newEditProject({
      channelId: caller.channelId,
      sourceAssetId: asset.id,
      mediaKind,
      createdBy: caller.userId,
      at: this.now().toISOString(),
    });
    await this.options.store.transaction(async (tx) => {
      await tx.putEditProject(project);
      await tx.enqueue(this.editProjectAudit(caller, project, undefined, 'edit-project.created'));
    });
    return project;
  }

  /** Load a project's timeline (FR-EDT-2). Scope: asset:read on the source asset. */
  /**
   * The edit projects over an asset, newest first (EP-26.3) — what the asset editor lists so an
   * editor reopens a timeline rather than starting another. Scope: asset:read on the asset; another
   * channel's asset, or one that does not exist, is a 404 like any read of it.
   */
  async editProjectsOf(caller: Caller, assetId: string): Promise<EditProject[]> {
    const asset = await this.get(caller, assetId);
    return this.options.store.editProjectsOf(caller.channelId, asset.id);
  }

  async editProject(caller: Caller, id: string): Promise<EditProject> {
    const project = await this.editProjectInChannel(caller, id);
    this.authorize(caller, 'asset:read', await this.sourceScopeOf(project));
    return project;
  }

  /**
   * Save the timeline, and optionally the output profile (FR-EDT-3). Compare-and-set on the
   * `version` the client read, so two editors never silently overwrite each other; a re-sent
   * timeline is no change; a project mid-render is refused.
   */
  async updateEditProject(
    caller: Caller,
    id: string,
    version: number,
    body: unknown,
  ): Promise<EditProject> {
    const existing = await this.editProjectInChannel(caller, id);
    this.authorize(caller, 'asset:write', await this.sourceScopeOf(existing), 'core');
    if (existing.state === 'rendering') {
      throw new Conflict(`edit project ${id} is rendering — wait for it to finish before editing`);
    }
    const { timeline, outputProfile, problems } = parseEditProjectPatch(body);
    // EP-26.5: transitions and filters that cannot be, for THIS media — refused at the save, so the
    // timeline never holds one (media-editor.md §5.3).
    this.refuseEditProject(
      problems.length > 0 ? problems : effectsProblems(timeline, existing.mediaKind),
    );
    const profile = outputProfile ?? existing.outputProfile;
    if (
      existing.state === 'draft' &&
      sameTimeline(existing.timeline, timeline) &&
      profile === existing.outputProfile
    ) {
      return existing;
    }
    const updated: EditProject = {
      ...existing,
      timeline,
      state: 'draft',
      ...defined({ outputProfile: profile }),
      version: existing.version + 1,
      updatedAt: this.now().toISOString(),
    };
    await this.options.store.transaction(async (tx) => {
      await tx.putEditProject(updated, version);
      await tx.enqueue(this.editProjectAudit(caller, updated, existing, 'edit-project.updated'));
    });
    return updated;
  }

  /**
   * Flatten the timeline into a render (FR-EDT-4): issue `editor.render.requested` to MTS and move
   * the project to `rendering`, in ONE transaction — the command and the state change commit
   * together or neither does. The rendered file arrives later as an asset of its own, under the id
   * minted HERE (`outputAssetId`), and — with a `targetAssetId` — as that asset's next version
   * (media-editor.md §5.1). Scope: asset:write on `core` of the source, and of the target.
   *
   * Everything that would doom the render is refused here rather than minutes later: a source that
   * lacks the file the clips name, a target already replaced or of another media type.
   */
  async renderEditProject(caller: Caller, id: string, body: unknown): Promise<EditProject> {
    const existing = await this.editProjectInChannel(caller, id);
    this.authorize(caller, 'asset:write', await this.sourceScopeOf(existing), 'core');
    const { outputProfile, targetAssetId, problems } = parseRenderInput(body);
    this.refuseEditProject(problems);
    const profile = outputProfile ?? existing.outputProfile;
    if (profile === undefined) {
      throw new ValidationError(
        'a render needs an outputProfile — pass one or set it on the project first',
      );
    }
    const problem = renderProblem(existing);
    if (problem) throw new ValidationError(`cannot render edit project ${id}: ${problem}`);

    const source = await this.options.store.get(existing.sourceAssetId);
    if (!source || source.channelId !== existing.channelId) {
      throw new ValidationError(
        `cannot render edit project ${id}: its source asset ${existing.sourceAssetId} is gone`,
      );
    }
    const ref = parseRenditionRef(existing.timeline.clips[0]!.renditionRef)!;
    const files = await this.options.store.filesOf(source.id);
    if (!files.some((f) => f.kind === ref.kind && f.variant === ref.variant)) {
      throw new ValidationError(
        `cannot render edit project ${id}: asset ${source.id} has no ${existing.timeline.clips[0]!.renditionRef} file to cut from`,
      );
    }
    if (targetAssetId !== undefined) {
      const target = await this.options.store.get(targetAssetId);
      if (!target || target.channelId !== caller.channelId) {
        throw new NotFound(`no asset ${targetAssetId}`);
      }
      // Superseding the target is an editorial act on IT (mam.md §13t), checked where it is.
      this.authorize(caller, 'asset:write', await this.scopeOf(target), 'core');
      if (target.replacedById !== undefined) {
        throw new Conflict(
          `asset ${target.id} is already replaced by ${target.replacedById} — render as the next version of the newest`,
        );
      }
      if (target.mediaType !== source.mediaType) {
        throw new ValidationError(
          `the render is ${source.mediaType}, and asset ${target.id} is ${target.mediaType}`,
        );
      }
    }

    // What the LAST render left (its job, its failure, its link) is not this render's.
    const {
      renderJobId: _job,
      failure: _failure,
      versionRefused: _refused,
      targetAssetId: _target,
      ...rest
    } = existing;
    const updated: EditProject = {
      ...rest,
      state: 'rendering',
      outputProfile: profile,
      outputAssetId: ulid(),
      renderRequestedBy: caller.userId,
      ...defined({ targetAssetId }),
      version: existing.version + 1,
      updatedAt: this.now().toISOString(),
    };
    const command: EventPayloads['editor.render.requested'] = {
      editProjectId: updated.id,
      sourceAssetId: updated.sourceAssetId,
      outputAssetId: updated.outputAssetId!,
      ...(targetAssetId !== undefined ? { targetAssetId } : {}),
      mediaKind: updated.mediaKind,
      timeline: updated.timeline,
      outputProfile: profile,
      requestedBy: caller.userId,
    };
    await this.options.store.transaction(async (tx) => {
      await tx.putEditProject(updated, existing.version);
      await tx.enqueue(
        this.eventRecord(caller, caller.channelId, 'editor.render.requested', command),
      );
      await tx.enqueue(
        this.editProjectAudit(caller, updated, existing, 'edit-project.render-requested'),
      );
    });
    return updated;
  }

  /** Load a project, confined to the caller's channel (a cross-tenant id reads as not found). */
  private async editProjectInChannel(caller: Caller, id: string): Promise<EditProject> {
    const project = await this.options.store.editProject(id);
    if (!project || project.channelId !== caller.channelId) {
      throw new NotFound(`no edit project ${id}`);
    }
    return project;
  }

  /** The source asset's scope for authorization — channel-only if the asset is gone. */
  private async sourceScopeOf(project: EditProject): Promise<AssetScope> {
    const asset = await this.options.store.get(project.sourceAssetId);
    return asset && asset.channelId === project.channelId ? this.scopeOf(asset) : {};
  }

  /** One ValidationError naming every edit-project problem at its path. */
  private refuseEditProject(problems: readonly EditProjectProblem[]): void {
    if (problems.length === 0) return;
    throw new ValidationError(
      `the edit project has ${problems.length} problem${
        problems.length === 1 ? '' : 's'
      }: ${problems.map((p) => `${p.path} ${p.message}`).join('; ')}`,
      { problems },
    );
  }

  /** The audit record of one edit-project revision: entity `edit-project`, revision its version. */
  private editProjectAudit(
    caller: Caller,
    project: EditProject,
    before: EditProject | undefined,
    action: string,
  ): ReturnType<MamService['eventRecord']> {
    const payload: EventPayloads['audit.recorded'] = {
      entityType: 'edit-project',
      entityId: project.id,
      revision: project.version,
      action,
      origin: { service: 'mam' },
      delta: delta(
        before as unknown as Record<string, unknown> | undefined,
        project as unknown as Record<string, unknown>,
      ),
    };
    return this.eventRecord(caller, project.channelId, 'audit.recorded', payload);
  }

  // --- simple search (EP-17.4) -----------------------------------------------

  /**
   * Find assets in the caller's channel by free text.
   *
   * Every hit is authorized INDIVIDUALLY. A read grant scoped to a category subtree makes "may this
   * user see it" a per-asset question, and a search that answered it once for the channel would
   * turn the index into a way to enumerate assets the caller cannot open — the classifieds version
   * of a permissions bug, where the titles leak even though the records do not.
   */
  async search(caller: Caller, q: string, options: { limit?: number } = {}): Promise<Asset[]> {
    // LENIENT here, and deliberately — this is an early-out, not the enforcement point.
    //
    // There is no meaningful channel-wide "may you search?" question: the answer is per asset, and
    // it is answered per asset by `mayRead` below with the strict evaluator and the full context.
    // Asking strictly *here* would be actively wrong, because a read grant scoped to a category
    // subtree cannot satisfy a check that names no category — so a Journalist scoped to `/news/`
    // would be refused outright rather than shown their own news assets. Strict-widens-on-omission
    // cuts both ways (authorization-model.md §5.1); this is the direction that denies too much.
    if (!can(caller.policy, 'asset:read', { channelId: caller.channelId }).allowed) {
      throw new Forbidden('no rule grants "asset:read"');
    }

    const parsed = parseQuery(q ?? '');
    if (parsed.exact.length === 0 && parsed.prefix === undefined) return [];

    const limit = Math.min(Math.max(options.limit ?? DEFAULT_SEARCH_LIMIT, 1), MAX_SEARCH_LIMIT);
    // Over-fetch, because the permission filter below removes rows the store cannot know about.
    // Bounded rather than unlimited: a caller who may read almost nothing would otherwise walk the
    // whole index one page at a time to find that out.
    const hits = await this.options.store.search(
      caller.channelId,
      parsed,
      limit * SEARCH_OVERFETCH,
    );

    const assets: Asset[] = [];
    for (const hit of hits) {
      if (assets.length >= limit) break;
      // Through the cache: a results page is one primary-key read per hit, and the same assets
      // top the same searches — this is the read the cache exists for.
      const asset = await this.cachedAsset(hit.assetId, false);
      // Belt and braces on the channel: the store filters by it, and a hit that somehow escaped
      // that filter must not be rescued by a permissive policy.
      if (!asset || asset.channelId !== caller.channelId) continue;
      if (!this.mayRead(caller, asset, await this.pathsOf([asset]))) continue;
      assets.push(asset);
    }
    return assets;
  }

  /**
   * Rebuild a channel's search index from the assets themselves.
   *
   * The index cannot drift — it commits with the row it describes — but it CAN become stale in a
   * different sense: changing the tokenizer changes what the same text indexes to, and every asset
   * written before that change is still carrying the old terms. So the read model has to be
   * rebuildable, exactly as [mam.md §6.2](../../../docs/architecture/services/mam.md) requires.
   *
   * `taxonomy:admin`: reindexing is an operator action, and on a large channel an expensive one.
   * It reads each asset's tags and document individually — fine for the MVP's scale, and the first
   * thing to revisit when this moves to a real search engine.
   */
  async reindex(caller: Caller, options: { batch?: number } = {}): Promise<{ indexed: number }> {
    this.authorize(caller, 'taxonomy:admin');
    const batch = Math.max(options.batch ?? 100, 1);

    let indexed = 0;
    let cursor: string | undefined;

    // Walked a batch at a time rather than loaded whole. Reading five million assets into memory to
    // rebuild their index is a rebuild that only works on a small channel — the exact scale at
    // which nobody needs it.
    for (;;) {
      const slice = await this.options.store.listByChannel(caller.channelId, {
        limit: batch,
        ...defined({ after: cursor }),
      });
      if (slice.length === 0) break;

      // Sources are read OUTSIDE the transaction. Reading through the store from inside would take
      // a second pooled connection while holding the first, which is how a rebuild deadlocks a
      // service under load rather than merely slowing it down.
      const prepared = await Promise.all(
        slice.map(async (asset) => {
          const sources = await this.sourcesFor(asset);
          return { asset, sources, facets: await this.facetsFor(asset, sources.tagLabels) };
        }),
      );
      await this.options.store.transaction(async (tx) => {
        for (const { asset, sources, facets } of prepared) {
          await tx.indexTerms(asset.id, asset.channelId, termsFor(asset, sources));
          await tx.indexFacets(asset.id, asset.channelId, facets);
        }
      });

      indexed += slice.length;
      cursor = slice[slice.length - 1]?.id;
      if (slice.length < batch) break;
    }
    return { indexed };
  }

  /**
   * Faceted search (EP-28.6; FR-TAX-5/6): AND across facets, OR within one, over the PROJECTED
   * effective values — so an asset found by its category's subject is found the moment the
   * category's re-projection lands. `q` narrows by the free-text index. Every hit is authorized
   * per asset like `search`; the counts are over what the caller may read on this page, so they
   * never disclose what it may not.
   */
  async advancedSearch(
    caller: Caller,
    input: { q?: string; facets?: Record<string, unknown>; limit?: number },
  ): Promise<{ items: Asset[]; facets: Record<string, Record<string, number>> }> {
    // Lenient early-out, for the reason `search` gives: the real check is per asset, below.
    if (!can(caller.policy, 'asset:read', { channelId: caller.channelId }).allowed) {
      throw new Forbidden('no rule grants "asset:read"');
    }
    const filters: FacetFilter[] = [];
    const problems: string[] = [];
    for (const [facet, values] of Object.entries(input.facets ?? {})) {
      if (!(FACETS as readonly string[]).includes(facet)) {
        problems.push(`no facet ${facet} — one of ${FACETS.join(', ')}`);
      } else if (!Array.isArray(values) || values.some((v) => typeof v !== 'string')) {
        problems.push(`${facet} must be a list of values`);
      } else if (values.length > 0) {
        // A tag is matched by its folded form, as it is projected.
        filters.push({
          facet,
          values:
            facet === 'tag' ? values.map((v) => String(v).toLowerCase()) : (values as string[]),
        });
      }
    }
    if (problems.length > 0) throw new ValidationError(problems.join('; '));

    const limit = Math.min(Math.max(input.limit ?? DEFAULT_SEARCH_LIMIT, 1), MAX_SEARCH_LIMIT);
    let within: string[] | undefined;
    if (input.q?.trim()) {
      const parsed = parseQuery(input.q);
      within = (
        await this.options.store.search(
          caller.channelId,
          parsed,
          MAX_SEARCH_LIMIT * SEARCH_OVERFETCH,
        )
      ).map((h) => h.assetId);
    }
    const ids = await this.options.store.facetSearch(
      caller.channelId,
      filters,
      limit * SEARCH_OVERFETCH,
      within,
    );
    const items: Asset[] = [];
    for (const id of ids) {
      if (items.length >= limit) break;
      const asset = await this.cachedAsset(id, false);
      if (!asset || asset.channelId !== caller.channelId) continue;
      if (!this.mayRead(caller, asset, await this.pathsOf([asset]))) continue;
      items.push(asset);
    }
    const facets: Record<string, Record<string, number>> = {};
    for (const row of await this.options.store.facetsOf(items.map((a) => a.id))) {
      const counts = (facets[row.facet] ??= {});
      counts[row.value] = (counts[row.value] ?? 0) + 1;
    }
    return { items, facets };
  }

  /**
   * An asset's effective facets (EP-28.6): what it IS for search, inherited values included —
   * the category and every category above it (so a node matches its subtree), the media
   * defaults and term lists as resolved, its tags or else its category's, its media type and
   * state. `tagLabels` is the asset's own tag set when the caller knows it (a write changing it).
   */
  private async facetsFor(
    asset: Asset,
    tagLabels?: readonly string[],
  ): Promise<{ facet: string; value: string }[]> {
    const ownTags = tagLabels ?? (await this.options.store.tagsOf(asset.id)).map((t) => t.label);
    const tree =
      asset.categoryId === undefined ? [] : await this.options.store.categories(asset.channelId);
    const node = tree.find((c) => c.id === asset.categoryId);
    const chain = node ? chainOf(tree, node) : [];
    const inheritance = node
      ? inheritedByAsset(asset, chain, ownTags.length > 0)
      : { defaults: {}, policies: {} };
    const effective = effectiveAsset(asset, inheritance);
    const out: { facet: string; value: string }[] = [];
    const add = (facet: string, value: unknown): void => {
      if (typeof value === 'string' && value !== '') out.push({ facet, value });
    };
    for (const c of chain) add('category', c.id);
    add('mediaType', effective.mediaType);
    add('state', effective.state);
    add('structure', effective.structureId);
    add('genre', effective.genre);
    add('supply-type', effective.supplyType);
    add('production-group', effective.productionGroup);
    for (const id of effective.subjectIds ?? []) add('subject', id);
    for (const id of effective.classificationIds ?? []) add('classification', id);
    const tags = ownTags.length > 0 ? ownTags : (inheritance.defaults.tags?.value ?? []);
    for (const label of tags) add('tag', label.toLowerCase());
    // FR-PPL-4: find assets by person — the effective cast, own entries and inherited roles alike.
    for (const id of new Set((effective.cast ?? []).map((e) => e.personId))) add('person', id);
    return out;
  }

  /**
   * Re-project every asset in a category's subtree (EP-28.6, decided with the product owner:
   * projection, re-projected on `taxonomy.updated`). A category's default reaches its assets'
   * facets here — batched, each batch its own transaction; idempotent, since a projection is a
   * function of what is stored now, so a redelivery or a race re-writes the same rows.
   */
  async reprojectCategory(
    channelId: string,
    categoryId: string,
    options: { batch?: number } = {},
  ): Promise<{ reprojected: number }> {
    const ids = await this.categoryFilter(channelId, categoryId, true);
    if (ids.length === 0) return { reprojected: 0 };
    const batch = Math.max(options.batch ?? 100, 1);
    let reprojected = 0;
    let after: string | undefined;
    for (;;) {
      const page = await this.options.store.listByChannel(channelId, {
        categoryIds: ids,
        limit: batch,
        ...defined({ after }),
      });
      if (page.length === 0) break;
      const prepared = await Promise.all(
        page.map(async (asset) => ({ asset, facets: await this.facetsFor(asset) })),
      );
      await this.options.store.transaction(async (tx) => {
        for (const { asset, facets } of prepared) {
          await tx.indexFacets(asset.id, asset.channelId, facets);
        }
      });
      reprojected += page.length;
      after = page[page.length - 1]?.id;
      if (page.length < batch) break;
    }
    return { reprojected };
  }

  /** An asset's current searchable sources, for the paths that are not changing them. */
  private async sourcesFor(asset: Asset): Promise<SearchSources> {
    const [tags, extended] = await Promise.all([
      this.options.store.tagsOf(asset.id),
      this.options.store.extended(asset.id),
    ]);
    return { tagLabels: tags.map((t) => t.label), extended: extended ?? {} };
  }

  /** Lenient-free read check for one asset. Same strict evaluator, no exception thrown. */
  private mayRead(caller: Caller, asset: Asset, paths: ReadonlyMap<string, string>): boolean {
    return canEnforce(caller.policy, 'asset:read', {
      channelId: caller.channelId,
      ...defined({
        categoryPath: asset.categoryId === undefined ? undefined : paths.get(asset.categoryId),
        ownerId: asset.createdBy,
        state: asset.state,
      }),
    }).allowed;
  }

  /**
   * What a check knows about an asset: its owner, and its category's PATH (#260) — looked up at
   * the time of the check, so a moved category is authorized where it is now. Before #260 the raw
   * `categoryId` was passed as the path, and a grant scoped to `/news/` matched no real asset. An
   * asset whose category does not exist has no path, and a category-scoped grant does not reach
   * it: fail closed.
   */
  private async scopeOf(asset: Asset): Promise<AssetScope> {
    const paths = await this.pathsOf([asset]);
    return {
      ...defined({
        categoryPath: asset.categoryId === undefined ? undefined : paths.get(asset.categoryId),
        ownerId: asset.createdBy,
        state: asset.state,
      }),
    };
  }

  /** The category paths of these assets, by category id — one query. */
  private async pathsOf(assets: readonly Asset[]): Promise<Map<string, string>> {
    const ids = assets.map((a) => a.categoryId).filter((id): id is string => id !== undefined);
    return ids.length === 0 ? new Map() : this.options.store.categoryPaths(ids);
  }

  /** The resolved field definitions for one asset. */
  private async fieldsFor(asset: Asset): Promise<FieldDefinition[]> {
    const [schemas, scope] = await Promise.all([
      this.options.store.schemas(asset.channelId),
      this.scopeOf(asset),
    ]);
    // By the category's PATH (#260): a schema keyed `/sports/` applies to everything under Sports.
    return resolveFields(schemas, {
      channelId: asset.channelId,
      mediaType: asset.mediaType,
      ...defined({ categoryPath: scope.categoryPath }),
    });
  }

  /**
   * The lifecycle's view of an asset, including the category's mandatory fields AND any extended
   * fields an operator marked required.
   *
   * This is where FR-MAM-2 meets FR-MAM-5: making a field required has to actually stop an asset
   * advancing, or "required" is a label on a form.
   */
  async contextFor(asset: Asset): Promise<LifecycleContext> {
    const extra = this.options.mandatoryFieldsFor?.(asset) ?? [];
    const [fields, values, inheritance] = await Promise.all([
      this.fieldsFor(asset),
      this.options.store.extended(asset.id),
      this.inheritanceOf(asset),
    ]);

    const requiredExtended = requiredFieldNames(fields).map((n) => `${EXTENDED_PREFIX}${n}`);
    const presentExtended = Object.entries(values ?? {})
      .filter(([, v]) => v !== undefined && v !== null && v !== '')
      .map(([name]) => `${EXTENDED_PREFIX}${name}`);

    return {
      state: asset.state,
      hasRenditions: asset.hasRenditions,
      mandatoryFields: [...new Set([...BASE_MANDATORY_FIELDS, ...extra, ...requiredExtended])],
      // A media default the category supplies is present (EP-28.2): requiring `genre` of a
      // drama season whose category sets it must not make every episode type it again.
      presentFields: [...presentFieldsOf(effectiveAsset(asset, inheritance)), ...presentExtended],
      ...defined({ expiresAt: asset.expiresAt, retainUntil: asset.retainUntil }),
    };
  }

  // --- internals -------------------------------------------------------------

  /**
   * STRICT authorization with the full resource context.
   *
   * Lenient `can()` would treat a predicate it cannot evaluate as satisfied, so an incomplete
   * context would yield a WIDER grant (authorization-model.md §5.1). Studio uses lenient to decide
   * what to show; a service enforcing must not.
   *
   * `fieldGroup` follows the same rule in the other direction: **omitting it widens the check**,
   * because a rule that declares field groups matches anyway when none was asked for. So it is
   * passed wherever the write belongs to a known group. Core and file writes do not name theirs
   * yet, so field-group scoping is only partly enforced — a gap, not a decision.
   */
  private authorize(
    caller: Caller,
    permission: string,
    scope?: AssetScope,
    fieldGroup?: string,
  ): void {
    const decision = canEnforce(caller.policy, permission, {
      channelId: caller.channelId,
      ...defined({
        categoryPath: scope?.categoryPath,
        ownerId: scope?.ownerId,
        state: scope?.state,
        fieldGroup,
      }),
    });
    if (!decision.allowed) throw new Forbidden(decision.reason ?? `missing ${permission}`);
  }

  /**
   * Authorize a write that spans SEVERAL field groups.
   *
   * Every group, not any: a patch touching `title` and `expiresAt` is a core write and a rights
   * write, and holding one is not holding the other. Checking them together — say by asking once
   * with whichever group happened to be first — would let a grant on the cheap half carry the
   * expensive one.
   *
   * An empty set falls back to the group-less check. That is not a loophole: it means the write
   * touches nothing this module has classified, and the broad question is the honest one to ask
   * rather than inventing a group to satisfy.
   */
  private authorizeGroups(
    caller: Caller,
    permission: string,
    scope: AssetScope | undefined,
    groups: readonly string[],
  ): void {
    if (groups.length === 0) {
      this.authorize(caller, permission, scope);
      return;
    }
    for (const group of groups) this.authorize(caller, permission, scope, group);
  }

  /**
   * Run a command that has no client-supplied base again on a {@link StaleWrite} (#385): it read
   * the asset, another writer committed it first, and the command is re-applied to what is stored
   * now — re-read, re-authorized, re-validated. A PATCH carries no `If-Match`; its meaning is "these
   * fields, on the asset as it is", so an editor is not refused because a rendition landed at the
   * same moment. Bounded: a row that keeps moving under three attempts is a 409.
   *
   * Consumers do NOT come through here — a consumer's StaleWrite goes to the broker, which
   * redelivers, and the redelivery reads afresh.
   */
  private async onCurrent<T>(fn: () => Promise<T>, attempts = 3): Promise<T> {
    for (let attempt = 1; ; attempt++) {
      try {
        return await fn();
      } catch (err) {
        if (!(err instanceof StaleWrite) || attempt >= attempts) throw err;
      }
    }
  }

  /** Write the record, its event and its audit delta in ONE transaction. */
  private async commit(
    caller: Caller,
    asset: Asset,
    before: Asset | undefined,
    eventType: string,
    payload: Record<string, unknown>,
    search?: SearchSources,
  ): Promise<void> {
    return this.commitWith(caller, asset, before, { type: eventType, payload }, undefined, search);
  }

  /**
   * The same unit of work, with an extra write joining it.
   *
   * `also` runs on the SAME tx handle, which is the whole point — a caller that reached for the
   * store instead would land in a different transaction and lose the atomicity silently.
   */
  private async commitWith(
    caller: Caller,
    asset: Asset,
    before: Asset | undefined,
    // The domain event, when the mutation has one to announce; or just the name of the operation,
    // for a mutation that does not (an internal lifecycle step, a rendition attach). Either way
    // the audit record is written — AGENTS.md §5.6: every mutating action, with a delta.
    event: ({ type: string; payload: Record<string, unknown> } | { action: string }) & {
      /**
       * Changes the record diff cannot see. `extended` and `tags` live in their own tables, so a
       * write to either changes nothing on the Asset row but `version` — the caller, which holds
       * both states, supplies the field-level entry itself.
       */
      delta?: Delta;
    },
    also?: (tx: AssetTx) => Promise<void>,
    search?: SearchSources,
  ): Promise<void> {
    const domain =
      'type' in event
        ? this.eventRecord(caller, asset.channelId, event.type, event.payload)
        : undefined;
    // EP-19.2. In the SAME transaction as the row and the domain event: an audit record that could
    // commit without its change, or a change without its record, is the dual-write drift the outbox
    // exists to prevent, and it is worse here because the record is what compliance reads.
    const audit = this.auditRecord(
      caller,
      asset,
      before,
      'type' in event ? event.type : event.action,
      event.delta,
    );
    // Computed BEFORE the transaction opens, from what is about to be written rather than from
    // what is stored — the whole point is that a tag or a document being changed by this very call
    // has to be findable the moment it commits. Paths that change no searchable text pass nothing,
    // and skip the write rather than rewriting identical rows.
    const terms = search ? termsFor(asset, search) : undefined;
    // EP-28.6: the asset's EFFECTIVE facets — inherited values included — read before the
    // transaction like the terms, from the state about to be written (a tag change passes its
    // new labels in `search`).
    const facets = await this.facetsFor(asset, search?.tagLabels);

    // Nothing is read back inside this block on purpose. On sqlite an uncommitted write is visible
    // to the same connection; on Postgres it is not visible outside the transaction's own client —
    // so a read here would work in tests and return stale data in production.
    await this.options.store.transaction(async (tx) => {
      // Compare-and-set on the version this mutation was computed from (#385): a new asset is
      // inserted, an existing one replaced only if nobody committed it in between.
      await tx.put(asset, before?.version);
      await also?.(tx);
      if (terms) await tx.indexTerms(asset.id, asset.channelId, terms);
      await tx.indexFacets(asset.id, asset.channelId, facets);
      // Domain event first, audit second: the relay publishes in outbox order, and a consumer that
      // reacts to the change should see the change before the record of it.
      if (domain) await tx.enqueue(domain);
      await tx.enqueue(audit);
    });
    // AFTER the commit, never before: an eviction before it would let a concurrent read refill
    // the cache with the row about to be replaced.
    await this.evictCached(asset.id);
  }

  /**
   * The `audit.recorded` event for one mutation (EP-19.2).
   *
   * `revision` is the asset's own `version`: it is bumped on every write, so it is exactly the
   * monotonic per-entity counter the contract asks for, and the sink's history aligns with the
   * number a client already sees on the record. `actor` and `correlationId` ride on the envelope,
   * as they do for every event.
   */
  private auditRecord(
    caller: Caller,
    asset: Asset,
    before: Asset | undefined,
    action: string,
    sideTables: Delta = {},
  ): { id: string; message: { id: string; subject: string; body: Envelope } } {
    const payload: EventPayloads['audit.recorded'] = {
      entityType: 'asset',
      entityId: asset.id,
      revision: asset.version,
      action,
      origin: { service: 'mam' },
      delta: {
        ...delta(
          before as unknown as Record<string, unknown> | undefined,
          asset as unknown as Record<string, unknown>,
        ),
        ...sideTables,
      },
    };
    return this.eventRecord(caller, asset.channelId, 'audit.recorded', payload);
  }

  /**
   * Validate a payload and wrap it in an addressed envelope, ready for the outbox.
   *
   * Validated before it is stored, not on the way out: an invalid payload in the outbox is a poison
   * message that fails every drain forever, and the transaction that could have rejected it has
   * long since committed.
   *
   * Separate from {@link commitWith} because one unit of work can carry more than one event — a tag
   * write announces the asset change AND every vocabulary term it minted, and all of them have to
   * commit with the rows they describe.
   */
  private eventRecord(
    caller: Caller,
    channelId: string,
    eventType: string,
    // `object`, not `Record<string, unknown>`: a generated payload type (EventPayloads[...]) is an
    // interface, and an interface has no implicit index signature. Same reasoning as buildEnvelope.
    payload: object,
  ): { id: string; message: { id: string; subject: string; body: Envelope } } {
    const check = validatePayload(eventType, payload);
    if (!check.valid) {
      throw new ValidationError(
        `${eventType} payload does not match its schema: ${check.errors.map((e) => `${e.path} ${e.message}`).join('; ')}`,
      );
    }

    const envelope: Envelope = buildEnvelope({
      type: eventType,
      channelId,
      // Validated against its schema two lines up, so the widening is earned rather than assumed.
      payload: payload as Record<string, unknown>,
      actor: { kind: caller.actorKind ?? 'user', id: caller.userId },
      ...defined({ correlationId: caller.correlationId, causationId: caller.causationId }),
    });

    return {
      id: envelope.messageId,
      message: {
        id: envelope.messageId,
        subject: subjectFor(channelId, eventType),
        body: envelope,
        // The trace context is captured HERE, where the event is created inside the request — not
        // where it is published. The outbox relay publishes minutes later on a timer with no
        // ambient context at all, so instrumenting `broker.publish()` would attach nothing and the
        // consumer would start a fresh trace. That is the difference between "an event happened"
        // and "this event happened BECAUSE of that request" (EP-13.3).
        ...defined({ headers: traceHeaders() }),
      },
    };
  }

  /**
   * Build the event payload for a lifecycle transition.
   *
   * Each of these contracts requires more than the asset id — an approval names its approver, a
   * rejection states its reason, an expiry records when. That is deliberate on the contract's
   * part: these are the events a compliance record is reconstructed from, and "asset 42 was
   * rejected" with no author and no cause is not a record of anything.
   */
  private payloadFor(
    caller: Caller,
    eventType: string,
    asset: Asset,
    options: {
      reason?: string;
      retainUntil?: string;
      reviewPointId?: string;
      scope?: AssetScope;
      keepDuration?: string;
    },
  ): Record<string, unknown> {
    // Who to tell, and what they must be able to read to be told (EP-25.5).
    const audience = {
      createdBy: asset.createdBy,
      ...defined({ categoryPath: options.scope?.categoryPath }),
    };
    const at = asset.updatedAt;
    switch (eventType) {
      case 'asset.reviewed':
        return {
          assetId: asset.id,
          reviewer: caller.userId,
          reviewedAt: at,
          reviewPointId: options.reviewPointId,
          ...audience,
        };
      case 'asset.approved':
        return {
          assetId: asset.id,
          approver: caller.userId,
          approvedAt: at,
          ...defined({
            expiresAt: asset.expiresAt,
            keepDuration: options.keepDuration,
            allowedBroadcastCount: asset.allowedBroadcastCount ?? undefined,
            reviewPointId: options.reviewPointId,
          }),
          ...audience,
        };
      case 'asset.rejected':
        return {
          assetId: asset.id,
          reason: options.reason,
          rejectedBy: caller.userId,
          rejectedAt: at,
          ...defined({ retainUntil: asset.retainUntil, reviewPointId: options.reviewPointId }),
          ...audience,
        };
      case 'asset.expired':
        // `expirySource` records where `expiresAt` came from — a per-asset value or the category
        // default snapshotted at approval (FR-TAX-7, EP-28.2).
        return { assetId: asset.id, expiredAt: at, expirySource: asset.expirySource ?? 'asset' };
      default:
        return { assetId: asset.id };
    }
  }
}

/** What a lifecycle transition's request may carry (`POST /assets/{id}/<verb>`). */
export interface TransitionOptions {
  /**
   * An approval's expiry (mam.yaml `approveAsset`): a date-time sets the asset's own, `null` makes
   * it PERMANENT, and omitted INHERITS — the category default, snapshotted at this approval.
   */
  expiresAt?: string | null;
  retainUntil?: string;
  reason?: string;
  /** A verdict's workflow review point (EP-22.6). */
  reviewPointId?: string;
  /**
   * EP-24.7: `false` for an approval at a review point that does not approve the asset — recorded,
   * announced as `asset.reviewed`, the state unchanged. Omitted or `true` approves it.
   */
  final?: boolean;
}

/**
 * The only fields a metadata update may touch.
 *
 * Deliberately an explicit list rather than a denylist: a denylist has to be updated every time a
 * field is added to `Asset`, and the failure mode of forgetting is that the new field becomes
 * writable by anyone with `asset:write` — including, one day, another field that matters as much
 * as `state`.
 */
const UPDATABLE_FIELDS = [
  'title',
  'description',
  'categoryId',
  'structureId',
  'genre',
  'supplyType',
  'productionGroup',
  'productionDate',
  'textLanguage',
  'subjectIds',
  'classificationIds',
  'cast',
  'episodeNo',
  'durationSec',
  'allowedBroadcastCount',
  'expiresAt',
] as const satisfies readonly (keyof UpdateAssetInput)[];

/**
 * The duration MTS measured for the media, from the renditions that play it whole — broadcast
 * first, then the proxy. A still has none.
 */
/** `POST /assets/{id}/versions`'s body: `{ assetId }`, the asset carrying the new media (EP-27.6). */
function parseVersionInput(body: unknown): string {
  const assetId =
    typeof body === 'object' && body !== null && !Array.isArray(body)
      ? (body as Record<string, unknown>)['assetId']
      : undefined;
  if (typeof assetId !== 'string' || !isUlid(assetId)) {
    throw new ValidationError('assetId is required: the asset carrying the new media, a ULID');
  }
  return assetId;
}

function measuredDuration(
  renditions: readonly { kind: string; durationSec?: number }[],
): number | undefined {
  for (const kind of ['broadcast', 'proxy']) {
    const found = renditions.find((r) => r.kind === kind && r.durationSec !== undefined);
    if (found) return found.durationSec;
  }
  return undefined;
}

/** The fields a new record sets that are a person's to own (EP-27.5): the writable ones and the kind. */
function personalFields(asset: Asset): string[] {
  const record = asset as unknown as Record<string, unknown>;
  return ['mediaType', 'fileType', ...UPDATABLE_FIELDS].filter((f) => record[f] !== undefined);
}

function pickUpdatable(patch: UpdateAssetInput): UpdateAssetInput {
  const out: Record<string, unknown> = {};
  for (const field of UPDATABLE_FIELDS) {
    if (patch[field] !== undefined) out[field] = patch[field];
  }
  return out as UpdateAssetInput;
}

/**
 * Drop undefined entries.
 *
 * `exactOptionalPropertyTypes` is on, so `{ a: undefined }` is not the same as `{}` — and on the
 * wire an explicit null is noise every consumer has to handle.
 */
/**
 * The ambient trace context as message headers, or undefined when nothing is being traced.
 *
 * Undefined rather than `{}` so an untraced deployment's messages are byte-identical to what they
 * were before tracing existed — an empty headers object would change every event envelope on the
 * wire for services that never turn tracing on.
 */
function traceHeaders(): Record<string, string> | undefined {
  const traceparent = currentTraceparent();
  return traceparent === undefined ? undefined : { traceparent };
}

/** The facets advanced search filters and counts by (EP-28.6). */
export const FACETS = [
  'category',
  'mediaType',
  'state',
  'structure',
  'genre',
  'supply-type',
  'production-group',
  'subject',
  'classification',
  'tag',
  // EP-28.5: who is on it, by role — the asset's own cast and every role it inherits.
  'person',
] as const;

/** Equal by value — a list re-sent with the same items is no change. */
function same(a: unknown, b: unknown): boolean {
  return a === b || JSON.stringify(a) === JSON.stringify(b);
}

function defined<T extends Record<string, unknown>>(
  source: T,
): { [K in keyof T]?: Exclude<T[K], undefined> } {
  // The return type strips `undefined` from the VALUES, not just the keys. `Partial<T>` would
  // leave `string | undefined`, which under exactOptionalPropertyTypes is not assignable to an
  // optional `string` — the very distinction this helper exists to preserve.
  return Object.fromEntries(Object.entries(source).filter(([, value]) => value !== undefined)) as {
    [K in keyof T]?: Exclude<T[K], undefined>;
  };
}

/**
 * The live part of a tree: neither deprecated nor below something deprecated. A deprecated branch
 * disappears from pickers as a whole, though its descendants keep their own state — restoring the
 * branch restores them (data-model.md §2.6).
 */
function live(all: readonly Category[]): Category[] {
  const dead = all.filter((c) => c.deprecatedAt).map((c) => c.path);
  return all.filter((c) => !dead.some((path) => within(c.path, path)));
}

function trimmedLabels(labels: Record<string, string>): Record<string, string> {
  return Object.fromEntries(Object.entries(labels).map(([k, v]) => [k, v.trim()]));
}

/**
 * The verdict a transition gives, from the asset AS IT NOW STANDS — so an approval records the
 * expiry it actually snapshotted (its own or the category's), and a rejection its retention.
 */
function verdictOf(
  asset: Asset,
  verdict: VerdictKind,
  decidedBy: string,
  extra: Pick<Verdict, 'reason' | 'reviewPointId' | 'automatic'>,
): Verdict {
  return {
    id: ulid(),
    assetId: asset.id,
    channelId: asset.channelId,
    verdict,
    decidedBy,
    decidedAt: asset.updatedAt,
    ...extra,
    ...(verdict === 'approved'
      ? defined({ expiresAt: asset.expiresAt, expirySource: asset.expirySource })
      : defined({ retainUntil: asset.retainUntil })),
  };
}

/**
 * The media type a URL serves a file as (ADR-0012), from its container — a FIXED map, so a content
 * type a browser would run (`text/html`) can never be chosen. Anything unknown is an octet stream.
 */
const MEDIA_TYPES: Readonly<Record<string, string>> = {
  mp4: 'video/mp4',
  m4v: 'video/mp4',
  mov: 'video/quicktime',
  webm: 'video/webm',
  mxf: 'application/mxf',
  m4a: 'audio/mp4',
  mp3: 'audio/mpeg',
  wav: 'audio/wav',
  aac: 'audio/aac',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  png: 'image/png',
  vtt: 'text/vtt',
};

export function mediaTypeOf(fileType: string | undefined): string {
  return (fileType && MEDIA_TYPES[fileType.toLowerCase()]) || 'application/octet-stream';
}

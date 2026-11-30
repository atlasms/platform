import { Injectable, inject } from '@angular/core';
import { map } from 'rxjs';
import { ApiClient } from './api-client.ts';
import type {
  Asset,
  AssetExtended,
  AssetInheritance,
  CreateAssetInput,
  ExtendedValues,
  FileRef,
  ShotList,
  ShotListItemInput,
  Tag,
  UpdateAssetInput,
  VerdictPage,
} from './generated/mam.types.ts';
import { MamOperations as ops } from './generated/mam.operations.ts';

/**
 * MAM reads, through the gateway (EP-20.1).
 *
 * Types come from `generated/` — projected from `docs/architecture/openapi/mam.yaml` — so this file
 * cannot quietly disagree with the contract about what an asset is. That is the whole point of
 * EP-11.5; hand-written interfaces here would put the drift straight back. The URLs come from the
 * same place (EP-02.4): each call names an operation, and the path, verb and parameters are the
 * contract's.
 */

/** A page of results. `nextCursor` absent means the channel is exhausted. */
export interface Page<T> {
  items: T[];
  nextCursor?: string;
}

export interface ListOptions {
  limit?: number;
  cursor?: string;
  /**
   * `desc` is newest-first, which is what "Recent" means.
   *
   * Not a client-side sort: page one of an ascending list is the OLDEST assets in the channel, so
   * sorting what arrives would put a "Recent" heading over precisely the wrong records.
   */
  order?: 'asc' | 'desc';
  /** Only assets in this category — the browse tree (#260). */
  categoryId?: string;
  /** With `categoryId`: that category and everything below it. */
  subtree?: boolean;
  /** Only these lifecycle states, comma-separated — `ready,expired` is the review queue (EP-24.9). */
  state?: string;
}

/** An approval as the review panel gives it (mam.yaml `approveAsset`). */
export interface ApproveInput {
  /** Omitted: inherit the category default. `null`: permanent. A date-time: this expiry. */
  expiresAt?: string | null;
  reviewPointId?: string;
  /** EP-24.7: false for an approval that only passes the asset on to the next review point. */
  final?: boolean;
}

/** A rejection — its reason is required; MAM refuses one without (422). */
export interface RejectInput {
  reason: string;
  retainUntil?: string;
  reviewPointId?: string;
}

/** What `POST /search` answers (mam.yaml): the page and, per facet, value → count on it. */
export interface FacetedPage {
  items: Asset[];
  facets: Record<string, Record<string, number>>;
}

@Injectable({ providedIn: 'root' })
export class AssetsService {
  private readonly api = inject(ApiClient);

  /** One page of the channel's catalogue. Identity and tenant come from the token, not from here. */
  list(options: ListOptions = {}) {
    // Spread, because an interface has no implicit index signature and `Query` needs one.
    return this.api.call(ops.listAssets, { query: { ...options } }).as<Page<Asset>>();
  }

  /**
   * One complete core record for an editor tab.
   *
   * `fresh` reads through MAM's asset cache (EP-17.7), by HTTP's own word for it. A refetch on a
   * live event wants it: the event and the cache's eviction are two consumers of one stream with
   * no order between them, so a plain read right after the event may still be the old record.
   */
  get(id: string, options: { fresh?: boolean } = {}) {
    return this.api
      .call(ops.getAsset, {
        params: { id },
        ...(options.fresh ? { headers: { 'cache-control': 'no-cache' } } : {}),
      })
      .as<Asset>();
  }

  /** A manual verdict (EP-24.9) — `asset:approve`; MAM judges whether the asset may be approved. */
  approve(id: string, input: ApproveInput = {}) {
    return this.api.call(ops.approveAsset, { params: { id }, body: input }).as<Asset>();
  }

  reject(id: string, input: RejectInput) {
    return this.api.call(ops.rejectAsset, { params: { id }, body: input }).as<Asset>();
  }

  /** The asset's shot list, in timeline order (EP-27.3). */
  shotlist(id: string) {
    return this.api.call(ops.getAssetShotList, { params: { id } }).as<ShotList>();
  }

  /** Replace the asset's shot list, whole; an item keeps its id across saves. */
  setShotlist(id: string, items: ShotListItemInput[]) {
    return this.api.call(ops.putAssetShotList, { params: { id }, body: { items } }).as<ShotList>();
  }

  /** Every verdict the asset was given, newest first (EP-24.4) — retained, never edited. */
  verdicts(id: string) {
    return this.api.call(ops.listVerdicts, { params: { id } }).as<VerdictPage>();
  }

  /** Save only changed, user-editable core fields; MAM remains the authorization boundary. */
  update(id: string, patch: UpdateAssetInput) {
    return this.api.call(ops.updateAsset, { params: { id }, body: patch }).as<Asset>();
  }

  /**
   * EP-27.5: drop a value MAM held beside a field a person set (taking it is an ordinary update of
   * the field). The asset comes back without it.
   */
  dismissDerived(id: string, field: string) {
    return this.api.call(ops.dismissAssetDerived, { params: { id, field } }).as<Asset>();
  }

  /** The asset's version chain, oldest first, itself included (EP-27.6). */
  versions(id: string) {
    return this.api.call(ops.listAssetVersions, { params: { id } }).as<{ items: Asset[] }>();
  }

  /**
   * Make `assetId` — an asset carrying the new media — the next version of `id` (EP-27.6). MAM
   * copies `id`'s metadata onto it and answers with the new version as it now stands.
   */
  createVersion(id: string, assetId: string) {
    return this.api.call(ops.createAssetVersion, { params: { id }, body: { assetId } }).as<Asset>();
  }

  /** What the asset inherits from its category chain, live, each value with its origin (EP-28.2). */
  inherited(id: string) {
    return this.api.call(ops.getAssetInherited, { params: { id } }).as<AssetInheritance>();
  }

  /** The asset's files as MAM mirrors them from HSM/MTS (EP-17.8) — the Files tab's rows. */
  files(id: string) {
    return this.api.call(ops.listAssetFiles, { params: { id } }).as<FileRef[]>();
  }

  /**
   * Simple search.
   *
   * The query goes as a PARAMETER, not interpolated into the path — `q` is user text and may
   * contain `/`, `?` or `#`, each of which would silently truncate or reroute a hand-built URL.
   */
  /**
   * Faceted search (EP-28.6): AND across facets, OR within one, over the projected effective
   * values; `q` optional. The page, and the facet counts over it.
   */
  advancedSearch(body: { q?: string; facets?: Record<string, string[]>; limit?: number }) {
    return this.api.call(ops.advancedSearch, { body }).as<FacetedPage>();
  }

  search(q: string, limit?: number) {
    // MAM's search contract is a bounded bare array (there is no search cursor yet). Normalize it
    // to the panel's page shape here so browse and search have one UI-facing interface without
    // lying about the wire response. A fake returning `{ items }` hid this mismatch in EP-20.1.
    return this.api
      .call(ops.simpleSearch, { query: { q, limit } })
      .as<Asset[]>()
      .pipe(map((items) => ({ items })));
  }

  /**
   * Asset counts per lifecycle state, for the whole channel.
   *
   * MAM answers this with a `GROUP BY` over an index rather than a scan, which is why it can cover
   * the channel instead of a page of it. It **403s** for a caller whose read grant is narrowed by
   * category, state or ownership: the aggregate cannot apply the per-asset check that `list()`
   * does, so for those callers it would not be a true statement. They count through `list()`
   * instead, which is filtered and therefore right for them — see the dashboard.
   */
  counts() {
    return this.api
      .call(ops.getAssetStateCounts)
      .as<{ counts: Record<string, number> }>()
      .pipe(map((body) => body.counts));
  }

  /** The asset's own tags (FR-TAX-1). */
  tagsOf(id: string) {
    return this.api.call(ops.listAssetTags, { params: { id } }).as<Tag[]>();
  }

  /** Replace the asset's tag set; a label the channel has not seen is minted. */
  setTags(id: string, tags: string[]) {
    return this.api.call(ops.setAssetTags, { params: { id }, body: { tags } }).as<Tag[]>();
  }

  /** The extended document, the field definitions governing it, and its orphaned keys (EP-17.2). */
  extended(id: string) {
    return this.api
      .call(ops.getAssetExtended, { params: { id }, headers: { 'cache-control': 'no-cache' } })
      .as<AssetExtended>();
  }

  /** Merge extended values — null removes one. */
  updateExtended(id: string, patch: ExtendedValues) {
    return this.api
      .call(ops.updateAssetExtended, { params: { id }, body: patch })
      .as<ExtendedValues>();
  }

  /**
   * A new asset with metadata only (`asset:write`): the catalogue record a file will be ingested
   * into, or a placeholder for one still to come. Its file arrives later through RIM.
   */
  create(input: CreateAssetInput) {
    return this.api.call(ops.createAsset, { body: input }).as<Asset>();
  }

  /** Rebuild the channel's search index from its assets (`taxonomy:admin`; mam.yaml). */
  reindexSearch() {
    return this.api.call(ops.reindexSearch).as<{ indexed: number }>();
  }

  /** The channel's tag vocabulary — what the filter list offers. */
  tags() {
    return this.api.call(ops.listTags).as<Tag[]>();
  }
}

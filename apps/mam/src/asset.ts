// The asset aggregate's core record (EP-17.1).
//
// Mirrors [data-model.md §1.1](../../../docs/architecture/data-model.md). Only the *core*
// relational fields live here — extensible per-media-type metadata (`AssetExtended`, EP-17.2) is a
// document store and is not modelled yet.

import type { AssetState } from './lifecycle.ts';
import type { CastEntry } from './person.ts';
import type { DerivedValue, FieldProvenance } from './provenance.ts';

export interface Asset {
  id: string;
  /** Tenant scope. Every query and every authorization check is bounded by this. */
  channelId: string;
  title: string;
  description?: string;
  /**
   * The media KIND — video, photo, audio, live-event. A vocabulary reference, not an enum: it is
   * operator-managed (configuration-and-reference-data.md tier 2), and it drives both the
   * extensible field schema and the expected file set.
   */
  mediaType: string;
  /**
   * The technical container/format, e.g. `mxf`. Distinct from `mediaType`, and carried separately
   * because the `asset.created` contract requires it — one describes what the thing IS, the other
   * how it is stored.
   */
  fileType: string;
  categoryId?: string;
  /**
   * The media defaults (EP-28.2): set here, they override the category's; absent, the category
   * chain supplies them when they are read (inheritance.ts). Stored only when the asset sets them.
   */
  structureId?: string;
  genre?: string;
  supplyType?: string;
  productionGroup?: string;
  /** `YYYY-MM-DD`. */
  productionDate?: string;
  /**
   * The language the title and the description are WRITTEN in, a BCP 47 tag (EP-45.11) — what a
   * screen reader pronounces them in. Not the language spoken in the media.
   */
  textLanguage?: string;
  /**
   * Subject and classification TERM ids (EP-28.4). Absent: the category chain's list is inherited;
   * present — even empty — the asset's own list replaces it whole.
   */
  subjectIds?: string[];
  classificationIds?: string[];
  /**
   * Cast & crew (EP-28.5): a person in a `cast-role`. Inherited PER ROLE — a role the asset names
   * replaces the category's people for it; every other role is inherited.
   */
  cast?: CastEntry[];
  state: AssetState;
  episodeNo?: number;
  durationSec?: number;
  allowedBroadcastCount?: number;
  recommendedBroadcastStart?: string;
  recommendedBroadcastEnd?: string;
  /** Enforced usable-until. Absent ⇒ permanent. */
  expiresAt?: string;
  /**
   * Where `expiresAt` came from: `category` when it is the category's `defaultExpiry` snapshotted at
   * approval (EP-28.2, FR-TAX-7); absent when the asset's own — `asset.expired` reports it.
   */
  expirySource?: 'asset' | 'category';
  /**
   * Who approved it last — a user id, or `mam` for an automatic approval (EP-28.7). What
   * `asset.expired` names as `priorApprover` when the approval lapses (EP-24.5).
   */
  approvedBy?: string;
  /** Purge time for rejected media. */
  retainUntil?: string;
  /** A new media FILE means a new asset id; this chains the versions (EP-27.6, versions.ts). */
  replacesId?: string;
  /**
   * The version that superseded this one, set when it was made — the chain read forwards without a
   * query. A replaced asset keeps its state (`replaced` is not one, lifecycle.ts) but takes no
   * further verdict, and is not made a version again: a new version is made from the newest.
   */
  replacedById?: string;
  version: number;
  /** Renditions attached by MTS. Gates `markReady`. */
  hasRenditions: boolean;
  /**
   * Who or what set each core field (EP-27.5, provenance.ts), by field name. Absent for a field set
   * before EP-27.5 — which ranks as a person's — and left off the record when empty.
   */
  provenance?: Record<string, FieldProvenance>;
  /**
   * Values measured, or proposed by AI, for fields a person owns: held here, never applied, until a
   * person takes one (a PATCH of the field) or dismisses it.
   */
  derived?: Record<string, DerivedValue>;
  createdBy: string;
  createdAt: string;
  updatedAt: string;
}

/** What a caller may set when creating. Identity, state and audit fields are the service's. */
export interface CreateAssetInput {
  title: string;
  mediaType: string;
  fileType: string;
  description?: string;
  categoryId?: string;
  structureId?: string;
  genre?: string;
  supplyType?: string;
  productionGroup?: string;
  productionDate?: string;
  textLanguage?: string;
  subjectIds?: string[];
  classificationIds?: string[];
  cast?: CastEntry[];
  episodeNo?: number;
  durationSec?: number;
  allowedBroadcastCount?: number;
  expiresAt?: string;
}

/**
 * What a caller may change.
 *
 * `state` is absent on purpose: lifecycle moves through explicit transitions with their own guards
 * and events, never through a metadata PATCH. Allowing it here would route approval around review.
 */
export type UpdateAssetInput = Partial<Omit<CreateAssetInput, 'mediaType' | 'fileType'>>;

/** Fields the platform always requires before an asset may go `ready`, whatever its category. */
export const BASE_MANDATORY_FIELDS: readonly string[] = ['title', 'mediaType', 'categoryId'];

/** Which of an asset's fields are actually populated — feeds the mandatory-metadata gate. */
export function presentFieldsOf(asset: Asset): readonly string[] {
  return Object.entries(asset)
    .filter(([, value]) => value !== undefined && value !== null && value !== '')
    .map(([key]) => key);
}

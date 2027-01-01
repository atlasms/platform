// GENERATED FROM docs/architecture/openapi/mam.yaml — DO NOT EDIT.
//
// Regenerate with `npm run api:types`. `npm run api:check` fails the build when this file and the
// contract disagree, which is the whole point: MAM's API shape is decided in the contract
// and this file is a projection of it, not a second opinion.

export type Ulid = string;

export interface FieldDefinition {
  /** The key in the asset's extended document — stable: renaming one orphans its values. */
  name: string;
  label: string;
  /** Tier 0 — code switches on it. */
  type: 'string' | 'text' | 'number' | 'boolean' | 'date' | 'enum' | 'vocabulary';
  required?: boolean;
  /** An enum field's values — at least one, none twice; only on an enum. */
  options?: string[];
  /** The controlled vocabulary a vocabulary field draws from. */
  vocabulary?: string;
  /** The asset field group that authorizes it (#225) — core when absent. */
  fieldGroup?: string;
  /** A string or text field's bound. */
  maxLength?: number;
  helpText?: string;
}

/** A set of custom fields and where they apply — a media type, narrowed by a category path prefix. */
export interface FieldSchema {
  /** Minted on create when absent (a ULID); a write naming one that exists needs `?version=`. */
  id?: string;
  /** The caller's — a schema is never written into another channel. */
  channelId?: string;
  mediaType: string;
  /** A materialized category path (`/sports/football/`), matched as a prefix; absent = the whole channel. */
  categoryPath?: string;
  fields: FieldDefinition[];
  /** Bumped on every write (EP-27.4); a schema stored before reads as 1. */
  version?: number;
}

/** One review verdict, as it was given (EP-24.4) — retained, never edited. */
export interface Verdict {
  id: Ulid;
  assetId: Ulid;
  channelId: string;
  verdict: 'approved' | 'rejected';
  /** The user who gave it — `mam` for an automatic approval. */
  decidedBy: string;
  decidedAt: string;
  /** A rejection's reason. */
  reason?: string;
  /** The workflow review step it was given at (EP-22.6). */
  reviewPointId?: string;
  /** The expiry the approval snapshotted. */
  expiresAt?: string;
  expirySource?: 'asset' | 'category';
  /** Until when the rejected media is kept. */
  retainUntil?: string;
  /** True when no person gave it: the category chain needs no review (EP-28.7). */
  automatic?: boolean;
  /** False for an approval at a review point that did not approve the asset (EP-24.7): recorded, the asset passed on, its state unchanged. Absent on every verdict that decided the asset. */
  final?: boolean;
}

export interface VerdictPage {
  items: Verdict[];
}

/** common.schema.json MetadataSource: a person, a measurement of the media, or AI enrichment — ranked in that order (mam.md §13u). */
export type MetadataSource = 'user' | 'technical' | 'ai';

export interface FieldProvenance {
  source: MetadataSource;
  /** The user id for `user`; the service that measured it for `technical` (rim, mts); the AI service for `ai`. */
  by: string;
  at: string;
  /** An AI value's confidence. */
  confidence?: number;
  /** The ingest, transcode or enrichment job it came from. */
  jobId?: Ulid;
}

export interface DerivedValue {
  /** The value the field would have taken — the field's own type. */
  value: unknown;
  source: MetadataSource;
  by: string;
  at: string;
  confidence?: number;
  jobId?: Ulid;
}

export interface ShotList {
  assetId: Ulid;
  items: ShotListItem[];
}

export interface ShotListItemInput {
  id?: Ulid;
  /** Offset into the media timeline, in milliseconds. */
  startMs: number;
  /** After startMs. */
  endMs: number;
  description: string;
}

export interface ShotListItem {
  id: Ulid;
  startMs: number;
  endMs: number;
  description: string;
}

/** One of an asset's files, as MAM mirrors it from HSM/MTS (data-model.md §1.5; file.schema.json). A file belongs to exactly one asset; unique per (asset, kind, variant). */
export interface FileRef {
  id: Ulid;
  channelId: string;
  assetId: Ulid;
  kind: 'original' | 'proxy' | 'broadcast' | 'thumbnail' | 'vtt-filmstrip' | 'hover-preview';
  /** A subtitle language, a thumbnail index — what tells two files of one kind apart. */
  variant?: string;
  storage: {
    path: string;
    tier: 'online' | 'near-line' | 'offline';
    status: 'available' | 'restoring' | 'missing' | 'quarantined';
  };
  checksum: { algorithm: string; value: string };
  sizeBytes?: number;
  durationSec?: number;
  /** The container as MTS named it (`mp4`, `mxf`, …) — absent on a row no transcode announced. A media URL takes its content type from it (ADR-0012). */
  fileType?: string;
  /** Frames per second of its video, as MTS measured it — unrounded. The editing proxy's frame grid: the player shows frame floor(mediaTime·fps) (ADR-0011). Absent on a still, audio, or a row no transcode announced. */
  frameRate?: number;
  /** The event that last wrote this row — the ledger entry it mirrors. */
  sourceMessageId: Ulid;
  /** Bumped on every write to the row; the audit revision. */
  version: number;
  updatedAt: string;
}

/** A signed URL for one file (ADR-0012). A bearer capability until `expiresAt`: kept in memory, never logged. Relative to the platform origin. */
export interface MediaUrl {
  /** `/media/v1/{assetId}/{kind}?ch=…&v=…&ct=…&exp=…&sig=…` — served by HSM, no bearer. */
  url: string;
  expiresAt: string;
}

export interface Tag {
  id: Ulid;
  channelId: string;
  /** As FIRST typed. What Studio displays. */
  label: string;
  normalized: string;
}

/** The complete core asset record returned by MAM. Extensible metadata and tags have separate resources. */
export interface Asset {
  id: Ulid;
  channelId: string;
  title: string;
  description?: string;
  /** Operator-managed media kind vocabulary key. */
  mediaType: string;
  durationSec?: number;
  fileType: string;
  categoryId?: string;
  /** A media default (EP-28.2): the id of a live structure term (EP-28.3); inherited from the category chain when absent. */
  structureId?: string;
  /** A media default (EP-28.2): the id of a live genre term (EP-28.3). Set here it overrides the category's; absent, the category chain supplies it (GET /assets/{id}/inherited). */
  genre?: string;
  /** A media default (EP-28.2): the id of a live supply-type term (EP-28.3). */
  supplyType?: string;
  /** A media default (EP-28.2): the id of a live production-group term (EP-28.3). */
  productionGroup?: string;
  /** A media default (EP-28.2). */
  productionDate?: string;
  /** A media default (EP-45.11): the language the title and the description are written in, as a BCP 47 tag — not the language spoken in the media. What a screen reader pronounces them in (WCAG 3.1.2). Absent, the category chain supplies it; absent there too, a reader falls back to the channel's content.language (IAM, /settings/studio). */
  textLanguage?: string;
  /** Subject TERM ids (EP-28.4). Absent inherits the category chain's list; present — even empty — replaces it. */
  subjectIds?: Ulid[];
  /** Classification TERM ids (EP-28.4). Absent inherits; present replaces. */
  classificationIds?: Ulid[];
  /** Cast & crew (EP-28.5), inherited PER ROLE: a role named here replaces the category's people for it; every other role is inherited. */
  cast?: CastEntry[];
  state:
    | 'created'
    | 'processing'
    | 'ready'
    | 'approved'
    | 'expired'
    | 'rejected'
    | 'replaced'
    | 'purged';
  episodeNo?: number;
  allowedBroadcastCount?: number;
  recommendedBroadcastStart?: string;
  recommendedBroadcastEnd?: string;
  version: number;
  /** Usable-until; past this the media is unusable and needs re-review (FR-APP-7). Absent = permanent. */
  expiresAt?: string;
  /** category when expiresAt is the category's defaultExpiry, snapshotted at approval (FR-TAX-7); absent when the asset's own. */
  expirySource?: 'asset' | 'category';
  /** Who approved it last — a user id, or mam for an automatic approval. Named as priorApprover when the approval lapses (EP-24.5). */
  approvedBy?: string;
  /** For rejected media: purge time (FR-APP-8). */
  retainUntil?: string;
  /** The version this one supersedes (EP-27.6). */
  replacesId?: Ulid;
  /** The version that superseded this one — set, the asset takes no further verdict (EP-27.6). */
  replacedById?: Ulid;
  /** True once MTS renditions have been attached; individual files arrive through the FileRef projection (EP-17.8). */
  hasRenditions: boolean;
  /** Who or what set each core field (EP-27.5, FR-MAM-8), by field name. A field set before EP-27.5 has no entry — read it as possibly a person's: it is never overwritten by a derived value. */
  provenance?: Record<string, FieldProvenance>;
  /** Values MAM measured, or AI proposed, for fields a person owns — held here, never applied (EP-27.5). Taken by PATCHing the field, dropped by DELETE /assets/{id}/derived/{field}. */
  derived?: Record<string, DerivedValue>;
  createdBy: string;
  createdAt: string;
  updatedAt: string;
}

export interface CreateAssetInput {
  title: string;
  mediaType: string;
  fileType: string;
  description?: string;
  categoryId?: string;
  structureId?: string;
  /** A media default (EP-28.2): the id of a live genre term (EP-28.3). Set here it overrides the category's; absent, the category chain supplies it (GET /assets/{id}/inherited). */
  genre?: string;
  /** A media default (EP-28.2): the id of a live supply-type term (EP-28.3). */
  supplyType?: string;
  /** A media default (EP-28.2): the id of a live production-group term (EP-28.3). */
  productionGroup?: string;
  /** A media default (EP-28.2). */
  productionDate?: string;
  /** A media default (EP-45.11): the language the title and the description are written in, as a BCP 47 tag — not the language spoken in the media. What a screen reader pronounces them in (WCAG 3.1.2). Absent, the category chain supplies it; absent there too, a reader falls back to the channel's content.language (IAM, /settings/studio). */
  textLanguage?: string;
  /** Subject TERM ids (EP-28.4). Absent inherits the category chain's list; present — even empty — replaces it. */
  subjectIds?: Ulid[];
  /** Classification TERM ids (EP-28.4). Absent inherits; present replaces. */
  classificationIds?: Ulid[];
  /** Cast & crew (EP-28.5), inherited PER ROLE: a role named here replaces the category's people for it; every other role is inherited. */
  cast?: CastEntry[];
  episodeNo?: number;
  durationSec?: number;
  allowedBroadcastCount?: number;
  expiresAt?: string;
}

/** User-editable core metadata. Omitted fields are unchanged. */
export interface UpdateAssetInput {
  title?: string;
  description?: string;
  categoryId?: string;
  structureId?: string;
  /** A media default (EP-28.2): the id of a live genre term (EP-28.3). Set here it overrides the category's; absent, the category chain supplies it (GET /assets/{id}/inherited). */
  genre?: string;
  /** A media default (EP-28.2): the id of a live supply-type term (EP-28.3). */
  supplyType?: string;
  /** A media default (EP-28.2): the id of a live production-group term (EP-28.3). */
  productionGroup?: string;
  /** A media default (EP-28.2). */
  productionDate?: string;
  /** A media default (EP-45.11): the language the title and the description are written in, as a BCP 47 tag — not the language spoken in the media. What a screen reader pronounces them in (WCAG 3.1.2). Absent, the category chain supplies it; absent there too, a reader falls back to the channel's content.language (IAM, /settings/studio). */
  textLanguage?: string;
  /** Subject TERM ids (EP-28.4). Absent inherits the category chain's list; present — even empty — replaces it. */
  subjectIds?: Ulid[];
  /** Classification TERM ids (EP-28.4). Absent inherits; present replaces. */
  classificationIds?: Ulid[];
  /** Cast & crew (EP-28.5), inherited PER ROLE: a role named here replaces the category's people for it; every other role is inherited. */
  cast?: CastEntry[];
  episodeNo?: number;
  durationSec?: number;
  allowedBroadcastCount?: number;
  expiresAt?: string;
  /** Media defaults the asset stops setting, so its category's value shows through again — reset to inherited (EP-28.2/28.4). Not with a value for the same field. */
  inherit?: (
    | 'structureId'
    | 'genre'
    | 'supplyType'
    | 'productionGroup'
    | 'productionDate'
    | 'textLanguage'
    | 'subjectIds'
    | 'classificationIds'
    | 'cast'
  )[];
}

/** A node of the channel's category tree (../data-model.md §2.6): a hierarchical vocabulary term whose path is built from immutable keys. */
export interface Category {
  id: string;
  channelId: string;
  /** Absent at the root. */
  parentId?: string;
  /** Fixed at creation; unique among its siblings. */
  key: string;
  /** The keys from the root, slash-separated with a trailing slash: /sports/football/. What category-scoped grants and field schemas match by prefix. */
  path: string;
  depth: number;
  /** Display labels by locale tag (en, ar, ...). Mutable. */
  labels: Record<string, string>;
  description?: string;
  /** The node's role — department, program, season, ... A word, not an enum: code never branches on it. */
  kind?: string;
  sortOrder: number;
  /** Whether media may be put directly here; usually false on organizational nodes. */
  mediaAddable: boolean;
  defaults?: MediaDefaults;
  /** A policy (EP-28.2): media here needs manual approval. Absent: inherited from the nearest ancestor that sets it. */
  reviewNeeded?: boolean;
  /** A policy: ISO-8601 duration media stays ONLINE after use (data-model §2.5). Inherited when absent. */
  keepDuration?: string;
  /** A policy: an instant, or an ISO-8601 duration from approval — the expiresAt media approved here without one receives, snapshotted (FR-TAX-7). Inherited when absent. */
  defaultExpiry?: string;
  /** EP-37.2 (FR-INT-6): whether airings of media here appear in the EPG. Inherited when absent. */
  showInEpg?: boolean;
  /** EP-37.2: the EPG title for airings here — a programme's name. Inherited when absent. */
  epgTitle?: string;
  /** EP-37.2: the EPG description for airings here. Inherited when absent. */
  epgDescription?: string;
  /** EP-37.3 (FR-INT-7): the web state media here take by default. Inherited when absent. */
  webState?: 'published' | 'unpublished';
  /** EP-37.3: when media here are sent to the site (the web connector, EP-37.10). Inherited when absent. */
  sendTrigger?: 'on-approval' | 'on-broadcast' | 'manual';
  /** EP-37.3: ISO-8601 duration — how long media stay published on the site once sent. Inherited when absent. */
  webKeepDuration?: string;
  /** EP-37.3: the publish window opens — nothing is sent before it. Inherited when absent. */
  publishStart?: string;
  /** EP-37.3: the publish window closes — media are withdrawn at it. After publishStart when a node sets both. */
  publishEnd?: string;
  /** EP-37.3: the site's own category for media here. Inherited when absent. */
  webCategory?: string;
  /** EP-37.10: the key of the site (Integration's web-target registry) media here publish to. Inherited when absent. */
  webTarget?: string;
  /** EP-37.3: web-facing title default. Inherited when absent. */
  webTitle?: string;
  /** EP-37.3: web-facing summary default. Inherited when absent. */
  webSummary?: string;
  /** EP-37.3: web-facing description default. Inherited when absent. */
  webDescription?: string;
  /** EP-37.3: the site features media here. Inherited when absent. */
  featured?: boolean;
  /** Hidden from pickers and refuses new media; existing references keep resolving. */
  deprecatedAt?: string;
  version: number;
  createdBy: string;
  createdAt: string;
  updatedAt: string;
}

export interface CreateCategoryInput {
  /** Absent for a root category. */
  parentId?: string;
  key: string;
  labels: Record<string, string>;
  description?: string;
  kind?: string;
  sortOrder?: number;
  mediaAddable?: boolean;
  defaults?: MediaDefaults;
  /** A policy (EP-28.2): media here needs manual approval. Absent: inherited from the nearest ancestor that sets it. */
  reviewNeeded?: boolean;
  /** A policy: ISO-8601 duration media stays ONLINE after use (data-model §2.5). Inherited when absent. */
  keepDuration?: string;
  /** A policy: an instant, or an ISO-8601 duration from approval — the expiresAt media approved here without one receives, snapshotted (FR-TAX-7). Inherited when absent. */
  defaultExpiry?: string;
  /** EP-37.2 (FR-INT-6): whether airings of media here appear in the EPG. Inherited when absent. */
  showInEpg?: boolean;
  /** EP-37.2: the EPG title for airings here — a programme's name. Inherited when absent. */
  epgTitle?: string;
  /** EP-37.2: the EPG description for airings here. Inherited when absent. */
  epgDescription?: string;
  /** EP-37.3 (FR-INT-7): the web state media here take by default. Inherited when absent. */
  webState?: 'published' | 'unpublished';
  /** EP-37.3: when media here are sent to the site (the web connector, EP-37.10). Inherited when absent. */
  sendTrigger?: 'on-approval' | 'on-broadcast' | 'manual';
  /** EP-37.3: ISO-8601 duration — how long media stay published on the site once sent. Inherited when absent. */
  webKeepDuration?: string;
  /** EP-37.3: the publish window opens — nothing is sent before it. Inherited when absent. */
  publishStart?: string;
  /** EP-37.3: the publish window closes — media are withdrawn at it. After publishStart when a node sets both. */
  publishEnd?: string;
  /** EP-37.3: the site's own category for media here. Inherited when absent. */
  webCategory?: string;
  /** EP-37.10: the key of the site (Integration's web-target registry) media here publish to. Inherited when absent. */
  webTarget?: string;
  /** EP-37.3: web-facing title default. Inherited when absent. */
  webTitle?: string;
  /** EP-37.3: web-facing summary default. Inherited when absent. */
  webSummary?: string;
  /** EP-37.3: web-facing description default. Inherited when absent. */
  webDescription?: string;
  /** EP-37.3: the site features media here. Inherited when absent. */
  featured?: boolean;
}

/** Omitted fields are unchanged. The key and the parent are not here — the key never changes, the parent changes by a move. */
export interface UpdateCategoryInput {
  labels?: Record<string, string>;
  description?: string;
  kind?: string;
  sortOrder?: number;
  mediaAddable?: boolean;
  /** true deprecates, false restores. */
  deprecated?: boolean;
  defaults?: MediaDefaults;
  /** A policy (EP-28.2): media here needs manual approval. Absent: inherited from the nearest ancestor that sets it. */
  reviewNeeded?: boolean;
  /** A policy: ISO-8601 duration media stays ONLINE after use (data-model §2.5). Inherited when absent. */
  keepDuration?: string;
  /** A policy: an instant, or an ISO-8601 duration from approval — the expiresAt media approved here without one receives, snapshotted (FR-TAX-7). Inherited when absent. */
  defaultExpiry?: string;
  /** EP-37.2 (FR-INT-6): whether airings of media here appear in the EPG. Inherited when absent. */
  showInEpg?: boolean;
  /** EP-37.2: the EPG title for airings here — a programme's name. Inherited when absent. */
  epgTitle?: string;
  /** EP-37.2: the EPG description for airings here. Inherited when absent. */
  epgDescription?: string;
  /** EP-37.3 (FR-INT-7): the web state media here take by default. Inherited when absent. */
  webState?: 'published' | 'unpublished';
  /** EP-37.3: when media here are sent to the site (the web connector, EP-37.10). Inherited when absent. */
  sendTrigger?: 'on-approval' | 'on-broadcast' | 'manual';
  /** EP-37.3: ISO-8601 duration — how long media stay published on the site once sent. Inherited when absent. */
  webKeepDuration?: string;
  /** EP-37.3: the publish window opens — nothing is sent before it. Inherited when absent. */
  publishStart?: string;
  /** EP-37.3: the publish window closes — media are withdrawn at it. After publishStart when a node sets both. */
  publishEnd?: string;
  /** EP-37.3: the site's own category for media here. Inherited when absent. */
  webCategory?: string;
  /** EP-37.10: the key of the site (Integration's web-target registry) media here publish to. Inherited when absent. */
  webTarget?: string;
  /** EP-37.3: web-facing title default. Inherited when absent. */
  webTitle?: string;
  /** EP-37.3: web-facing summary default. Inherited when absent. */
  webSummary?: string;
  /** EP-37.3: web-facing description default. Inherited when absent. */
  webDescription?: string;
  /** EP-37.3: the site features media here. Inherited when absent. */
  featured?: boolean;
  /** Defaults or policies this node stops setting, so they are inherited again. Not with a value for the same field. */
  inherit?: (
    | 'structureId'
    | 'genre'
    | 'supplyType'
    | 'productionGroup'
    | 'productionDate'
    | 'textLanguage'
    | 'subjectIds'
    | 'classificationIds'
    | 'tags'
    | 'cast'
    | 'reviewNeeded'
    | 'keepDuration'
    | 'defaultExpiry'
    | 'showInEpg'
    | 'epgTitle'
    | 'epgDescription'
    | 'webState'
    | 'sendTrigger'
    | 'webKeepDuration'
    | 'publishStart'
    | 'publishEnd'
    | 'webCategory'
    | 'webTarget'
    | 'webTitle'
    | 'webSummary'
    | 'webDescription'
    | 'featured'
  )[];
}

/** A media default (data-model §2.1): a field of the asset a category supplies when the asset sets none. */
export type MediaDefaultField =
  'structureId' | 'genre' | 'supplyType' | 'productionGroup' | 'productionDate' | 'textLanguage';

/** The media defaults a category SETS (EP-28.2); merged on update — a field given is set, the rest kept. */
export interface MediaDefaults {
  structureId?: string;
  genre?: string;
  supplyType?: string;
  productionGroup?: string;
  productionDate?: string;
  /** The language media here have their titles and descriptions in, a BCP 47 tag (EP-45.11). */
  textLanguage?: string;
  subjectIds?: Ulid[];
  classificationIds?: Ulid[];
  /** Tag labels for media with no tags of their own (EP-28.4); stored cleaned and de-duplicated. */
  tags?: string[];
  /** Cast defaults, inherited per role (EP-28.5). */
  cast?: CastEntry[];
}

export interface InheritedStringList {
  value: string[];
  from: InheritedFrom;
}

export interface InheritedString {
  value: string;
  from: InheritedFrom;
}

export interface InheritedBoolean {
  value: boolean;
  from: InheritedFrom;
}

/** The category the value is set on — the nearest up the chain that sets it. */
export interface InheritedFrom {
  categoryId: string;
  path: string;
}

export interface Inheritance {
  /** Each media default NOT set locally, from the nearest category that sets it. A field absent here is set locally, or set nowhere. */
  defaults: {
    structureId?: InheritedString;
    genre?: InheritedString;
    supplyType?: InheritedString;
    productionGroup?: InheritedString;
    productionDate?: InheritedString;
    textLanguage?: InheritedString;
    subjectIds?: InheritedStringList;
    classificationIds?: InheritedStringList;
    tags?: InheritedStringList;
    cast?: InheritedCastEntry[];
  };
  policies: {
    reviewNeeded?: InheritedBoolean;
    keepDuration?: InheritedString;
    defaultExpiry?: InheritedString;
    showInEpg?: InheritedBoolean;
    epgTitle?: InheritedString;
    epgDescription?: InheritedString;
    webState?: InheritedString;
    sendTrigger?: InheritedString;
    webKeepDuration?: InheritedString;
    publishStart?: InheritedString;
    publishEnd?: InheritedString;
    webCategory?: InheritedString;
    webTarget?: InheritedString;
    webTitle?: InheritedString;
    webSummary?: InheritedString;
    webDescription?: InheritedString;
    featured?: InheritedBoolean;
  };
}

export type AssetInheritance = Inheritance & { assetId: Ulid };

export type CategoryInheritance = Inheritance & { categoryId: string };

export interface MoveCategoryInput {
  /** The new parent; null or absent moves the category to the root. */
  parentId?: string | null;
  /** The category's version as read. */
  version: number;
}

/** A person in the people register (EP-28.5): minimal PII by design (D5, FR-PPL-2) — a name and an optional image reference. What they did on a piece of media is the asset's cast entry. */
export interface Person {
  id: Ulid;
  channelId: string;
  name: string;
  /** A reference to an image (an asset id or a URL) — never the bytes. */
  imageRef?: string;
  deprecatedAt?: string;
  version: number;
  createdBy: string;
  createdAt: string;
  updatedAt: string;
}

export interface CreatePersonInput {
  name: string;
  imageRef?: string;
}

export interface UpdatePersonInput {
  name?: string;
  imageRef?: string;
  /** true deprecates, false restores. */
  deprecated?: boolean;
}

/** A person in a role — the role a cast-role term, whose roleClass says on-screen or crew (EP-28.5). */
export interface CastEntry {
  personId: Ulid;
  roleId: Ulid;
}

export type InheritedCastEntry = CastEntry & { from: InheritedFrom };

/** A media-editor timeline over one source asset (basic-NLE, D3). Full model in ../services/media-editor.md. On a PATCH only `timeline` and `outputProfile` are read; the rest are server-managed. `version` is the compare-and-set token — pass the version you read as `?version=` when saving. */
export interface EditProject {
  id: Ulid;
  sourceAssetId: Ulid;
  mediaKind: 'video' | 'audio' | 'photo';
  state: 'draft' | 'rendering' | 'rendered' | 'failed';
  timeline: {
    clips: {
      renditionRef: string;
      inSec: number;
      outSec: number;
      transitionIn?: 'dissolve' | 'fade-black' | 'wipe-left' | 'wipe-right';
      transitionSec?: number;
      filters?: (
        'grayscale' | 'sepia' | 'brighten' | 'darken' | 'contrast' | 'blur' | 'sharpen' | 'mute'
      )[];
    }[];
  };
  /** MTS profile (Tier-1 registry) a render encodes with; settable on the project or given at render. */
  outputProfile?: string;
  /** The MTS job that rendered it — set when MTS answers (media-editor.md §5.1). */
  renderJobId?: Ulid;
  /** The asset the last render becomes — minted when the render is requested, so its progress can be followed (transcode.progress carries it as assetId); the asset exists once the project is rendered. */
  outputAssetId?: Ulid;
  /** The asset the last render was asked to become the next version of (the version chain). */
  targetAssetId?: Ulid;
  /** Who asked for the last render — the rendered asset's creator. */
  renderRequestedBy?: string;
  /** Why the last render failed (state failed) — MTS's words. Cleared by the next render. */
  failure?: { code: string; message: string };
  /** Set on a rendered project whose asset could NOT be linked as the next version of targetAssetId (someone versioned it first): the asset stands alone, and this says why. */
  versionRefused?: string;
  /** Compare-and-set token; every save bumps it. */
  version: number;
  createdBy: string;
  createdAt: string;
  updatedAt: string;
}

/** The flat vocabularies MAM manages (EP-28.3). The SET is code-known; the terms are data. Categories and tags have their own resources. */
export type VocabularyName =
  | 'structure'
  | 'genre'
  | 'supply-type'
  | 'production-group'
  | 'classification'
  | 'subject'
  | 'cast-role';

/** cast-role terms only (EP-28.5): whether the role is in front of the camera or behind it. Required on a cast-role term, refused on any other. Tier 0 — ../schemas/common.schema.json#/$defs/RoleClass. */
export type RoleClass = 'on-screen' | 'crew';

/** A term of a controlled vocabulary — see ../schemas/vocabulary-term.schema.json and ../configuration-and-reference-data.md §2.3: stable id, mutable label, deprecate-not-delete, merge via replacedById. */
export interface VocabularyTerm {
  id: Ulid;
  vocabulary: VocabularyName;
  channelId: string;
  /** Fixed at creation; unique per vocabulary and channel — what imports and feeds map by. */
  key: string;
  labels: Record<string, string>;
  description?: string;
  sortOrder: number;
  colour?: string;
  /** Third-party identifiers (EPG codes, ...). */
  external?: Record<string, string>;
  roleClass?: RoleClass;
  /** Out of the pickers; every reference still resolves. */
  deprecatedAt?: string;
  replacedById?: Ulid;
  version: number;
  createdBy: string;
  createdAt: string;
  updatedAt: string;
}

export interface CreateTermInput {
  key: string;
  labels: Record<string, string>;
  description?: string;
  sortOrder?: number;
  colour?: string;
  external?: Record<string, string>;
  roleClass?: RoleClass;
}

/** Omitted fields are unchanged. Not the key; not the replacement — that is a merge. */
export interface UpdateTermInput {
  labels?: Record<string, string>;
  description?: string;
  sortOrder?: number;
  colour?: string;
  external?: Record<string, string>;
  roleClass?: RoleClass;
  /** true deprecates, false restores (not a merged term). */
  deprecated?: boolean;
}

/** An asset's extended document: field name -> value, as its field schema defines it (EP-17.2). In a PATCH, null removes a field. */
export type ExtendedValues = Record<string, unknown>;

/** What GET /assets/{id}/extended answers (EP-17.2): the values, the field definitions that govern them, and the keys no field defines any more. */
export interface AssetExtended {
  values: ExtendedValues;
  fields: FieldDefinition[];
  /** Keys whose field was renamed or removed: kept, no longer governed. */
  orphaned: string[];
}

/** Versioned bundle of this service's reference data. See ../configuration-and-reference-data.md §5. */
export interface ReferenceSnapshot {
  configVersion: number;
  vocabularies?: Record<string, VocabularyTerm[]>;
  /** Tier-1 registries by name (EP-33.4): media-type - the channel's ENABLED media types, what a picker offers. */
  registries?: Record<string, RegistryEntry[]>;
  /** Resolved values for the caller's channel by qualified key (mam.review.rejectedRetention): null when unset with no default. Sensitive settings are left out. EP-33.2. */
  settings?: Record<string, unknown>;
}

/** Tier 0 - what code branches on (probe, renditions, the media editor). Added by release, never by an operator. */
export type MediaHandler = 'video' | 'audio' | 'image' | 'document' | 'live-event' | 'other';

/** One entry of a Tier-1 registry, as the snapshot carries it (@atlas/reference RegistryEntry). */
export interface RegistryEntry {
  id: string;
  registry: string;
  /** The entry's Tier-0 handler. */
  kind: string;
  key: string;
  labels?: Record<string, string>;
  enabled?: boolean;
  sortOrder?: number;
  config?: Record<string, unknown>;
}

export interface MediaTypeInput {
  /** What an asset's mediaType holds. Never changes. */
  key: string;
  kind: MediaHandler;
  /** By locale (en, ar, fa, ...). */
  labels: Record<string, string>;
  /** A glyph. */
  icon?: string;
  /** Default true. false hides it from pickers and refuses it for a new value; assets keep it. */
  enabled?: boolean;
  sortOrder?: number;
}

export interface MediaTypeReplace {
  labels: Record<string, string>;
  icon?: string;
  enabled: boolean;
  sortOrder: number;
  /** The version read - 0 for a built-in not yet overridden. */
  version: number;
}

export interface MediaTypeEntry {
  key: string;
  kind: MediaHandler;
  labels: Record<string, string>;
  icon?: string;
  enabled: boolean;
  sortOrder: number;
  /** Defined by code - a channel overrides it, never adds or removes it. */
  builtIn: boolean;
  /** 0 - a built-in as code defines it, never written in this channel. */
  version: number;
  updatedBy?: string;
  updatedAt?: string;
}

export interface MediaTypeRegistry {
  registry: 'media-type';
  /** The handlers an entry may have. */
  kinds: MediaHandler[];
  entries: MediaTypeEntry[];
}

/** A level a value is written at. Nearest wins: code default, deployment, channel, category, user. */
export type SettingLevel = 'deployment' | 'channel' | 'category' | 'user';

/** Where a resolved value came from. `default` is the descriptor's own: no row at any level. */
export type SettingOrigin = 'default' | 'deployment' | 'channel' | 'category' | 'user';

/** One setting as declared in code (../schemas/setting-descriptor.schema.json). */
export interface SettingDescriptor {
  key: string;
  area: string;
  type:
    | 'string'
    | 'text'
    | 'int'
    | 'number'
    | 'boolean'
    | 'duration'
    | 'cron'
    | 'date-time'
    | 'oneOf'
    | 'manyOf'
    | 'json'
    | 'template'
    | 'reference';
  label?: string;
  description?: string;
  group?: string;
  default?: unknown;
  required?: boolean;
  scope: SettingLevel;
  min?: number;
  max?: number;
  minLength?: number;
  maxLength?: number;
  pattern?: string;
  options?: { value: unknown; label?: string; description?: string }[];
  refTarget?: string;
  sensitive?: boolean;
  /** A stored value is shown only to a caller who may write the level it is stored at. */
  writersOnly?: boolean;
  restart?: boolean;
  permission?: string;
  deprecated?: boolean;
  replacedBy?: string;
  since?: string;
}

/** The row at one level. value is absent when the level was reset (set false) or it is not shown to the caller (redacted). */
export interface SettingLevelValue {
  /** The value at this level. */
  value?: unknown;
  /** False after a reset: the row is kept, so its version (the audit revision) carries on. */
  set: boolean;
  /** Send it back as ?version= to change or reset this level. */
  version: number;
  updatedBy: string;
  updatedAt: string;
  /** There is a value and this caller is not shown it: the setting is sensitive, or writersOnly and they may not write this level. */
  redacted?: boolean;
}

export interface SettingView {
  key: string;
  descriptor: SettingDescriptor;
  resolved: {
    value?: unknown;
    origin: SettingOrigin;
    scopeId?: string;
    overridable: boolean;
    redacted?: boolean;
  };
  /** The rows behind it, by level: the platform's, the caller's channel's and the caller's own. */
  levels: {
    deployment?: SettingLevelValue;
    channel?: SettingLevelValue;
    category?: SettingLevelValue;
    user?: SettingLevelValue;
  };
  /** The levels this caller may write. */
  writable: SettingLevel[];
}

export interface SettingsView {
  area: string;
  /** The service's reference-data version, the snapshot's. */
  configVersion: number;
  settings: SettingView[];
}

export interface SettingWriteInput {
  level: SettingLevel;
  /** The channel or user id. Defaults to the caller's own, and must be it; none at deployment. */
  scopeId?: string;
  /** The value, valid against the descriptor. */
  value: unknown;
}

/** RFC 9457 Problem Details, served as application/problem+json, with the platform's keys kept: `code` is the machine key (a closed enum — VALIDATION, UNAUTHORIZED, FORBIDDEN, NOT_FOUND, CONFLICT, PAYLOAD_TOO_LARGE, RATE_LIMITED, UNAVAILABLE, INTERNAL), `message` the text. The RFC members are derived from them: `type` is https://atlas.example/problems/<code>, `title` is constant per code, `detail` equals `message`, `instance` is urn:atlas:correlation:<correlationId>. */
export interface Error {
  type: string;
  title: string;
  status: number;
  detail: string;
  instance?: string;
  code:
    | 'VALIDATION'
    | 'UNAUTHORIZED'
    | 'FORBIDDEN'
    | 'NOT_FOUND'
    | 'CONFLICT'
    | 'PAYLOAD_TOO_LARGE'
    | 'RATE_LIMITED'
    | 'UNAVAILABLE'
    | 'INTERNAL';
  message: string;
  details?: unknown;
  correlationId?: string;
}

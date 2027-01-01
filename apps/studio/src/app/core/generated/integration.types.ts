// GENERATED FROM docs/architecture/openapi/integration-feeds.yaml — DO NOT EDIT.
//
// Regenerate with `npm run api:types`. `npm run api:check` fails the build when this file and the
// contract disagree, which is the whole point: Integration's API shape is decided in the contract
// and this file is a projection of it, not a second opinion.

export type Ulid = string;

/** An inbound feed as an administrator writes it (EP-32.1). What it becomes — the mapping table (32.3), its schedule (32.4), the target of its items (32.5) — arrives with those stories, additively. A field the service does not know is a 422, not silently dropped. */
export interface InboundFeedInput {
  /** Trimmed; not unique — the id is the identity. */
  name: string;
  description?: string;
  /** How the source document is parsed — JSONPath or XPath sources in the mapping (32.3). */
  format: 'json' | 'xml';
  source: { url: string };
  targetType?: FeedTargetType;
  mapping?: FeedMapping;
  /** Run every so often (EP-32.4); absent, the feed runs only when asked (POST /feeds/{id}/run). */
  schedule?: { everyMinutes: number };
  /** false: never run. Feeds are disabled, never deleted. */
  enabled: boolean;
}

/** What each item becomes: an asset in MAM, or a wire item in Newsroom (EP-38.5). It decides which targets a mapping has. An asset when absent. */
export type FeedTargetType = 'asset' | 'wire';

/** A ready-made mapping: taken into a feed, previewed on what the agency really sends, and changed there. Nothing ties a feed to the one it began as. */
export interface FeedTemplate {
  id: string;
  name: string;
  format: 'json' | 'xml';
  targetType: FeedTargetType;
  mapping: FeedMapping;
}

/** Where the items are and what each becomes (EP-32.3; integration-feeds.md §6.2). Optional while a feed is being defined; a feed without one cannot run (32.4). Paths are Atlas's own restricted grammar — no filters, no functions, nothing evaluated. JSON - $ then .name, ['any name'], [n], [*]. XML - items absolute (/rss/channel/item); a source relative to the item (title, enclosure/@url, @id, or . for the item's own text), names as written with prefix. Checked on save - the paths parse, every target exists and is mapped once, each transform suits its target, and what every item must have is mapped - title, mediaType and fileType for an asset (MAM creates none without them; a constant row will do, EP-32.5), headline for a wire. */
export interface FeedMapping {
  /** The path to the items, from the document root. */
  items: string;
  /** EP-32.5 - the path, relative to the item, to the source's own stable id (RSS guid, a JSON id). An item is announced once per feed by it. Absent, an item is identified by the SHA-256 of its mapped fields (an edited item is then a new one). */
  key?: string;
  fields: MappingRow[];
}

export interface MappingRow {
  /** A path, relative to one item. Omitted only with a default transform - the row is then a constant (mediaType document for a wire feed). */
  source?: string;
  /** For an asset - title (required in every mapping), description, mediaType, fileType, categoryId, episodeNo, allowedBroadcastCount, durationSec, productionDate, textLanguage (BCP 47), expiresAt, genre, supplyType, productionGroup, structureId, subjectIds, classificationIds, tags — what MAM takes when it creates an asset — or extended.<key> for a category's extra field. For a wire - headline (required), body (plain text, a blank line between paragraphs), itemId (the agency's own id), publishedAt, embargoUntil, urgency (1 to 9), language (BCP 47). */
  target: string;
  transform?: MappingTransform;
}

/** At most one per row, from a closed set, each allowed only where it suits the target. trim and case (upper/lower) for text; number (a decimal string to a number); date with a STATED format (iso-8601, rfc-2822, unix-seconds, unix-millis, or a pattern of yyyy MM dd HH mm ss read at zone, Z or ±HH:MM); split / join with a separator; default (the value when the source yields nothing); lookup (the value is a LABEL in the target's own vocabulary, resolved when the item is created through MAM); html (markup to plain text, a blank line between its blocks). */
export interface MappingTransform {
  kind: 'trim' | 'case' | 'number' | 'date' | 'split' | 'join' | 'default' | 'lookup' | 'html';
  /** case only. */
  to?: 'upper' | 'lower';
  /** date only. */
  format?: string;
  /** date only; default Z. */
  zone?: string;
  /** split and join only. */
  separator?: string;
  /** default only — a number for integer/number targets. */
  value?: string | number;
}

/** One fetch of one feed (EP-32.4; integration-feeds.md §13.3). A feed has at most one queued or running run. A transient failure (network, timeout, 5xx, 429) is queued again after 1 then 5 minutes; the third fails the run. Anything else fails it at once. Item problems never fail a run. */
export interface FeedRun {
  id: Ulid;
  channelId: string;
  feedId: Ulid;
  feedVersion: number;
  trigger: 'schedule' | 'manual';
  /** Who asked for a manual run. */
  requestedBy?: string;
  state: 'queued' | 'running' | 'succeeded' | 'failed';
  attempt: number;
  notBefore: string;
  /** The replica running it, while it runs. */
  leaseHolder?: string;
  leaseUntil?: string;
  createdAt: string;
  startedAt?: string;
  finishedAt?: string;
  fetched?: { url?: string; status?: number; bytes?: number };
  itemCount?: number;
  itemsWithProblems?: number;
  /** EP-32.5 - items announced (feed.item.received) by this run, at most 500. */
  itemsNew?: number;
  /** EP-32.5 - items whose key the feed had already seen. */
  itemsDuplicate?: number;
  /** Why the last attempt failed. */
  error?: string;
  revision: number;
}

/** announced - feed.item.received went out and was not answered yet; created - MAM's asset.created, or Newsroom's wire.received, for the minted id; rejected - feed.item.rejected (EP-32.6). */
export type DeliveryStatus = 'announced' | 'created' | 'rejected';

/** One item a feed announced, and what it became (EP-32.6; integration-feeds.md §13.5). */
export interface FeedDelivery {
  feedId: Ulid;
  /** The item's key - the mapping's key or the SHA-256 of its fields. */
  itemKey: string;
  channelId: string;
  /** The asset id Integration minted for it. Absent for a wire. */
  assetId?: Ulid;
  /** The wire item's, for a wire. */
  wireId?: Ulid;
  /** The run that announced it. */
  runId: Ulid;
  firstSeenAt: string;
  status: DeliveryStatus;
  /** When the answer was recorded. */
  settledAt?: string;
  /** Why it was refused - rejected only. */
  problems?: string[];
}

export interface DeliveryPage {
  items: FeedDelivery[];
  /** The feed's items (the run's, with runId) in each status - the status filter aside. */
  counts: { announced: number; created: number; rejected: number };
  /** Pass as cursor for the next page; absent on the last. */
  next?: string;
}

export interface MappingPreviewRequest {
  format: 'json' | 'xml';
  targetType?: FeedTargetType;
  mapping: FeedMapping;
  /** The document text, pasted — at most 512 KiB. */
  sample: string;
}

export interface MappingPreview {
  /** How many items the items path reached. */
  itemCount: number;
  /** How many are answered here — the first 20 at most. */
  shown: number;
  items: { index: number; fields: Record<string, unknown>; problems: string[] }[];
}

export type InboundFeedReplace = InboundFeedInput & { version: number };

export type InboundFeed = InboundFeedInput & {
  id: Ulid;
  channelId: string;
  version: number;
  createdBy: string;
  createdAt: string;
  updatedAt: string;
};

/** An outbound feed as an administrator writes it (EP-37.4). What it serves arrives with the stories that build each kind — a launcher's apps (37.11), a custom definition (37.5), push delivery (37.6) — additively; a field the service does not know is a 422. */
export interface OutboundFeedInput {
  name: string;
  description?: string;
  /** The feed's name in /pub/{slug} — unique across the deployment (the URL names no channel) and fixed at creation, since partners hold URLs with it. */
  slug: string;
  /** What it serves: a custom shape (37.5), the EPG as XMLTV (37.8) or TV-Anytime (37.9), the HbbTV launcher (37.11). */
  kind: 'custom' | 'epg-xmltv' | 'epg-tv-anytime' | 'hbbtv-launcher';
  /** false: no key opens it. Feeds are disabled, never deleted. */
  enabled: boolean;
  /** EP-37.11: an hbbtv-launcher feed's red-button apps (only that kind has one; decided 2026-12-10). */
  launcher?: { apps: { name: string; url: string; categoryId?: string }[] };
  /** EP-37.6: where the feed's document is POSTed when it changes - XMLTV, TV-Anytime and custom feeds only. The host must be on the egress allowlist when a push is made (integration-feeds.md §13.18). */
  push?: { url: string };
  /** EP-37.5 part 2: a custom feed's definition - required for that kind and refused on any other (integration-feeds.md §13.17). */
  custom?: {
    source: { type: 'assets' | 'schedule'; categoryId?: string };
    format: 'json' | 'xml';
    fields: { from: string; as: string }[];
  };
}

export type OutboundFeedReplace = OutboundFeedInput & { version: number };

export type OutboundFeed = OutboundFeedInput & {
  id: Ulid;
  channelId: string;
  version: number;
  createdBy: string;
  createdAt: string;
  updatedAt: string;
};

/** What an HbbTV launcher polls (EP-37.11; integration-feeds.md §13.14). */
export interface LauncherDocument {
  channel: string;
  generatedAt: string;
  /** The programme on air - null when nothing is. */
  now: { title: string; subTitle?: string; start: string; end: string; live?: boolean } | null;
  /** The one after it - null when nothing follows. */
  next: { title: string; subTitle?: string; start: string; end: string; live?: boolean } | null;
  /** The feed's red-button apps offered now - an app with a category only while that subtree is on air. */
  apps: { name: string; url: string }[];
}

export interface WebTargetInput {
  /** What a category's webTarget names - unique in its channel and fixed at creation. */
  key: string;
  name: string;
  /** Where web records are POSTed: https, no credentials; its host must be on the egress allowlist. */
  url: string;
  enabled: boolean;
}

export type WebTargetReplace = WebTargetInput & { version: number };

export type WebTarget = WebTargetInput & {
  id: Ulid;
  channelId: string;
  version: number;
  hasSecret: boolean;
  createdBy: string;
  createdAt: string;
  updatedAt: string;
};

export interface IssuedWebTargetSecret {
  /** What the site checks every POST with: v1 = HMAC-SHA256(secret, "<t>.<body>"). Shown in this answer only. */
  secret: string;
}

export interface WebPublication {
  id: Ulid;
  channelId: string;
  /** The site's key, as the category's webTarget named it. */
  targetKey: string;
  assetId: string;
  /** The airing that triggered it (on broadcast), with its web overrides. */
  airing?: {
    scheduleId: string;
    itemId: string;
    start: string;
    end: string;
    webTitle?: string;
    webSummary?: string;
    webDescription?: string;
  };
  source: 'approval' | 'broadcast' | 'manual';
  state: 'queued' | 'published' | 'withdrawn' | 'failed' | 'skipped';
  /** When it is next acted on: published (queued) or withdrawn (published). */
  dueAt?: string;
  withdrawRequested?: boolean;
  publishedAt?: string;
  withdrawnAt?: string;
  attempt: number;
  lastError?: string;
  createdAt: string;
  revision: number;
}

export interface PushState {
  feedId: Ulid;
  /** The feed's push.url now; absent when it has none. */
  url?: string;
  /** Nothing is pushed until a secret is issued. */
  hasSecret: boolean;
  /** The last delivery. */
  lastPushedAt?: string;
  lastCheckedAt?: string;
  nextCheckAt?: string;
  /** Failed attempts at the current document; 0 after a delivery. */
  attempt: number;
  /** A push-now is waiting. */
  forced?: boolean;
  /** The last failed attempt's reason. */
  lastError?: string;
}

export interface IssuedPushSecret {
  /** Sign-checking secret for the receiver: v1 = HMAC-SHA256(secret, "<t>.<body>"). Shown in this answer only. */
  secret: string;
}

/** pull - a partner fetched /pub/{slug} with one of the feed's keys; push - the feed POSTed to its webhook (EP-37.6). */
export type ReceiptKind = 'pull' | 'push';

export interface DeliveryReceipt {
  id: Ulid;
  feedId: Ulid;
  channelId: string;
  kind: ReceiptKind;
  at: string;
  /** A pull: what Atlas answered. A push: what the receiver answered - 0 when it answered nothing. */
  status: number;
  /** The body's size, when one was sent. */
  bytes?: number;
  /** A pull: the key that opened the feed. */
  keyId?: Ulid;
  /** A pull: how it was asked. */
  method?: 'GET' | 'HEAD';
  /** An EPG pull: the first broadcast day served. */
  from?: string;
  /** An EPG pull: the last broadcast day served. */
  to?: string;
  /** Why it was not a delivery: a refused pull's reason or a failed push's. */
  detail?: string;
  correlationId?: string;
}

export interface ReceiptPage {
  items: DeliveryReceipt[];
  /** Pass as cursor for the next page; absent on the last. */
  next?: string;
}

export interface FeedKeyRequest {
  /** Whom the key is for, in the administrator's words. Trimmed. */
  label?: string;
}

/** A key's record — never its secret, never its hash. */
export interface FeedKey {
  id: Ulid;
  feedId: Ulid;
  channelId: string;
  /** The secret's first characters after afk_ — how a person tells keys apart. */
  prefix: string;
  label?: string;
  createdBy: string;
  createdAt: string;
  revokedBy?: string;
  /** Set: the key opens nothing. */
  revokedAt?: string;
}

export interface IssuedFeedKey {
  key: FeedKey;
  /** The key itself — shown in this answer only. Store it now; it cannot be shown again. */
  secret: string;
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

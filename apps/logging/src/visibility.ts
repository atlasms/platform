// Which log entries a caller may see (EP-19.3; FR-LOG-2: "some logs visible to some users, all
// retained").
//
// The rule is the websocket service's rule, on purpose: an event under `atlas.<ch>.<domain>.…`
// requires `<domain>:read` in that channel. What you may receive live and what you may read back
// from the log are the same question, and answering it two ways would let one of them drift wider.
//
// `audit.recorded` is the exception, and it is the same exception the history endpoint makes: its
// payload is an entity's before/after, so it takes the ENTITY's read permission — an asset's delta
// needs `asset:read`, not `audit:read`. The websocket service sends none of them, to anyone (#833).
//
// IAM's domains are the other: `user`, `group`, `role` and `permissions` events (EP-10.6) take
// `user:admin`. The authorization model defines no `user:read` — administering identities is one
// permission — and the identity trail is exactly what an administrator reads the log for. The
// websocket service keeps `<domain>:read` for them, which nobody holds: the trail is read here,
// not streamed to browsers, and that asymmetry is deliberate.

import { canEnforce, type EffectivePolicy } from '@atlas/policy';
import type { AuditEvent } from './store.ts';

/** What reading an entity's entries takes: a permission, and sometimes more than its name. */
export interface ReadRule {
  permission: string;
  fieldGroup?: string;
  /** Only a grant that is not narrowed to a channel will do: the entity is the platform's. */
  platform?: true;
}

/** The rule an entry requires, beyond `logs:read`. */
export function requiredRule(event: AuditEvent): ReadRule {
  const payload = event.payload as { entityType?: unknown; entityId?: unknown } | null;
  const entityType = payload?.entityType;
  if (event.type === 'audit.recorded' && typeof entityType === 'string') {
    return historyRule(entityType, typeof payload?.entityId === 'string' ? payload.entityId : '');
  }
  return typeRule(event.type, undefined);
}

/**
 * The rule of ONE entity's history: its type's, and for a setting the level it is written at. A
 * channel's grant reads its channel's values. A value written at `deployment` is the platform's, and
 * its before and after are read by whoever may write one (`config:admin`, unscoped: configuration
 * §8), although the write is recorded in the channel its writer was signed in to.
 */
export function historyRule(entityType: string, entityId: string): ReadRule {
  const rule = entityRule(entityType);
  return entityType === 'setting' && entityId.endsWith(DEPLOYMENT_LEVEL)
    ? { ...rule, platform: true }
    : rule;
}

/** How `@atlas/settings` ends the id of a value written for the platform (`entityIdOf`). */
const DEPLOYMENT_LEVEL = '@deployment';

/**
 * The rule from an entry's type alone, and for an `audit.recorded` the type of what it changed: all
 * a count of entries knows of them (EP-41.3). A count shows no value, so it needs no more.
 */
export function typeRule(type: string, entityType: string | undefined): ReadRule {
  if (type === 'audit.recorded') return entityRule(entityType ?? 'audit');
  return entityRule(type.split('.')[0] ?? type);
}

/** The permission an entry requires, beyond `logs:read` — {@link requiredRule} without its group. */
export function requiredPermission(event: AuditEvent): string {
  return requiredRule(event).permission;
}

/**
 * The read permission of an entity type — for its history and for its entries in the browse, one
 * answer. `<type>:read` by default; the exceptions are the domains whose administration is one
 * permission with no `:read` beside it: identities (`user:admin`), and the audit log's own
 * governance (`compliance:admin` — a retention policy's history is read by whoever may set it).
 */
export function entityPermission(entityType: string): string {
  return entityRule(entityType).permission;
}

/**
 * The full read rule of an entity type.
 *
 * The file set's entities — MTS's jobs and events (`transcode`, `transcode-job`) and MAM's file
 * rows (`file`) — read under `asset:read` on the `files` group, the grant MTS enforces for its
 * jobs and MAM for `GET /assets/{id}/files`, and the one the websocket service applies to the
 * same subjects. Under the `<type>:read` default they were readable by nobody: no role holds a
 * `transcode:read` or a `file:read`, and the catalogue defines neither.
 *
 * A transcode PROFILE's history is read by whoever may write the registry (`config:admin`), the
 * retention policy's rule: a Tier-1 entry's audience is its administrators. RIM's source and rule
 * administration — an acceptance rule set, a folder watcher (EP-15.2), a recorder (EP-39) — the same way, under
 * `ingest:admin`: under the default they read as `acceptance-rule-set:read` and `watcher:read`,
 * which no catalogue defines and no role holds, so their history was readable by nobody.
 */
export function entityRule(entityType: string): ReadRule {
  if (IAM_DOMAINS.has(entityType)) return { permission: 'user:admin' };
  if (GOVERNANCE.has(entityType)) return { permission: 'compliance:admin' };
  if (CONFIG_REGISTRIES.has(entityType)) return { permission: 'config:admin' };
  if (STORAGE_ADMINISTRATION.has(entityType)) return { permission: 'storage:admin' };
  if (INGEST_ADMINISTRATION.has(entityType)) return { permission: 'ingest:admin' };
  // A recorder's file handed over (`recording.segment.completed`, EP-39) is an ingest event: it
  // reads as the ingest queue does. Under the default it was `recording:read`, which no role holds.
  if (entityType === 'recording') return { permission: 'ingest:read' };
  // An alert (`alert.raised`) is operations' — the starter Ops role holds `ops:read`
  // (authorization-model.md §9). Under the default it was `alert:read`, which no role holds, and
  // the first producer (RIM's recording holes, EP-39) would have raised alerts nobody could read.
  if (entityType === 'alert') return { permission: 'ops:read' };
  if (FILE_SET.has(entityType)) return { permission: 'asset:read', fieldGroup: 'files' };
  // A rights window (EP-31) is an asset's rights, kept by Scheduling: it reads as MAM's `rights`
  // field group does, the grant Scheduling enforces on the window itself. Under the default it was
  // `rights-window:read`, which no catalogue defines and no role holds.
  if (entityType === 'rights-window') return { permission: 'asset:read', fieldGroup: 'rights' };
  // Send-to-air (EP-31.10, EP-31.7): a channel's export profiles, HSM's export of a playlist
  // (`playout-export`) and how it ended (`playout.export.*`) are read by whoever reads the schedule,
  // as Scheduling serves them. `export-profile:read` and `playout:read` exist nowhere.
  if (PLAYOUT.has(entityType)) return { permission: 'schedule:read' };
  // The newsroom's nouns (EP-38) are read under `news:read`, the one permission Newsroom enforces
  // for them and the socket applies to their events.
  if (NEWSROOM.has(entityType)) return { permission: 'news:read' };
  // A category (#260) is a term of the taxonomy, which `taxonomy:read` governs (authorization-model
  // §3). Under the default it was `category:read`, which no catalogue defines and no role holds.
  if (entityType === 'category') return { permission: 'taxonomy:read' };
  // A vocabulary term (EP-28.3) likewise: `vocabulary-term:read` exists nowhere.
  if (entityType === 'vocabulary-term') return { permission: 'taxonomy:read' };
  // A field schema (EP-27.4) is the taxonomy's configuration too; `field-schema:read` exists
  // nowhere, so under the default its change log — audited since EP-27.4 — was readable by no one.
  if (entityType === 'field-schema') return { permission: 'taxonomy:read' };
  // A person (EP-28.5) is the people register's, which `people:read` governs; `person:read`
  // exists nowhere.
  if (entityType === 'person') return { permission: 'people:read' };
  // An inbound feed run (EP-32.4) is its feed's: a person's "run now" is audited as the run's first
  // revision, read by whoever may read the feed. `feed` itself needs no line — `feed:read` is the
  // default — but `feed-run:read` exists nowhere.
  if (entityType === 'feed-run') return { permission: 'feed:read' };
  // An outbound feed's key (EP-37.4) reads under feed:admin — what listing the keys needs: who
  // holds a key, and its prefix, are the administrator's, not every reader's of the feed.
  if (entityType === 'feed-key') return { permission: 'feed:admin' };
  // A workflow's change log — its audit history, its instances' (`workflow-instance`), and every
  // `workflow.*` entry in the log — is read under a DEDICATED permission (EP-22.11, decided by the
  // product owner 2026-10-13): active workflows are visible to everyone, who changed them is not.
  // Under the default the instance's was `workflow-instance:read`, which nothing holds.
  if (entityType === 'workflow' || entityType === 'workflow-instance')
    return { permission: 'workflow:audit' };
  // A task's change log (EP-25.2, decided 2026-10-16): `task:audit` for anyone's — and its own
  // PARTICIPANTS read it without that, a per-entity exception the history route makes
  // (`taskParticipants`). Every `task.*` entry in the browse takes `task:audit`.
  if (entityType === 'task') return { permission: 'task:audit' };
  return { permission: `${entityType}:read` };
}

const IAM_DOMAINS: ReadonlySet<string> = new Set(['user', 'group', 'role', 'permissions']);
const GOVERNANCE: ReadonlySet<string> = new Set(['retention-policy']);
// HSM's storage targets (ADR-0009) are the storage administrators', as a transcode profile is the
// configuration administrators': under the default they read as `storage-target:read`, held by no one.
// EP-25.5: the notification-type registry is configuration too; EP-33.2: so is every Tier-3
// setting value (`setting`, entity `<area>.<key>@<level>[:<scopeId>]`), from any owning service —
// and the `config.changed` that announces one (domain `config`), which under the default read as
// `config:read`: no role holds it, so the announcement would have been readable by nobody.
// EP-33.4: a media-type entry (MAM's registry) — under the default, `media-type:read`, held by nobody.
const CONFIG_REGISTRIES: ReadonlySet<string> = new Set([
  'transcode-profile',
  'notification-type',
  'media-type',
  'setting',
  'config',
]);
const STORAGE_ADMINISTRATION: ReadonlySet<string> = new Set(['storage-target', 'tier-policy']);
const PLAYOUT: ReadonlySet<string> = new Set(['export-profile', 'playout', 'playout-export']);
const NEWSROOM: ReadonlySet<string> = new Set([
  'rundown',
  'rundown-template',
  'story',
  'script',
  'wire',
]);
const INGEST_ADMINISTRATION: ReadonlySet<string> = new Set([
  'acceptance-rule-set',
  'watcher',
  'recorder',
]);
// HSM's operations on a file (ADR-0009) read as the file does.
const FILE_SET: ReadonlySet<string> = new Set([
  'transcode',
  'transcode-job',
  'file',
  'file-operation',
  // EP-36: a restore of an asset's files, and the sweep's `checksum.*` verdicts on them. Under the
  // default they were `restore:read` and `checksum:read`, which no catalogue defines.
  'restore',
  'checksum',
]);

/**
 * STRICT evaluation with the full context. The channel is known and the permission is derived
 * from the entry itself, so a predicate the caller's rules declare but this request cannot satisfy
 * is a refusal — lenient mode would widen the grant (authorization-model.md §5.1).
 */
export function visible(policy: EffectivePolicy, channelId: string, event: AuditEvent): boolean {
  return satisfies(policy, channelId, requiredRule(event));
}

/** {@link visible}, for a {@link ReadRule} already known. */
export function satisfies(policy: EffectivePolicy, channelId: string, rule: ReadRule): boolean {
  return canEnforce(policy, rule.permission, contextOf(channelId, rule)).allowed;
}

/**
 * What a rule is evaluated in. A platform rule names no channel, so that the strict check refuses a
 * grant narrowed to one, as `@atlas/settings` asks it for a write.
 */
export function contextOf(
  channelId: string,
  { fieldGroup, platform }: ReadRule,
): { channelId?: string; fieldGroup?: string } {
  return {
    ...(platform ? {} : { channelId }),
    ...(fieldGroup !== undefined ? { fieldGroup } : {}),
  };
}

/**
 * Who took part in a task (EP-25.2): every user its history names in `participants` — assigned by
 * name, its maker, whoever claimed it or acted on it. Notifications keeps that list on the task and
 * every audit delta that changes it carries it, so the answer is read from the task's OWN records:
 * no other service is asked, and a participant stays one after the task moves on.
 */
export function taskParticipants(
  revisions: readonly { delta: Record<string, { before?: unknown; after?: unknown }> }[],
): Set<string> {
  const out = new Set<string>();
  for (const r of revisions) {
    const field = r.delta['participants'];
    for (const side of [field?.before, field?.after])
      if (Array.isArray(side)) for (const u of side) if (typeof u === 'string') out.add(u);
  }
  return out;
}

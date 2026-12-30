// The program table per channel (EP-18 v0): create a schedule for a broadcast day, edit its header,
// and write its reel — thinly.
//
// THIN is the design (data-model.md §3.4, §3.6; FR-SCH-9). The editor maintains the reel: reflow,
// anchors, no overlaps, gaps flagged. This service persists the `start`s it computed and refuses only
// what cannot be stored as a reel at all (schedule.ts `checkReel`). Overlap and gap detection are
// v1's `POST /validate`, on demand — never a gate on save.
//
// Every write goes out through the outbox in the same transaction as the rows (AGENTS.md §5.4):
// `schedule.updated` for consumers, and `audit.recorded` with the field-level delta (§5.6) — the
// same `commitWith` shape MAM uses.
//
// v1 (EP-31) adds the on-demand validation (validation.ts) and what it reads: MAM's word on each
// asset's approval, kept here from MAM's lifecycle events (approvals.ts) by `applyAssetEvent`, the
// service's first broker consumer. A clean run moves a draft to `validated`; any edit moves it
// back.

import {
  buildEnvelope,
  delta,
  envelopeShapeErrors,
  subjectFor,
  ulid,
  validatePayload,
  type Delta,
  type Envelope,
  type EventPayloads,
} from '@atlas/contracts';
import type { Message, OutboxRecord } from '@atlas/messaging';
import { canEnforce, compile, type EffectivePolicy } from '@atlas/policy';
import { Conflict, Forbidden, NotFound, Unavailable, ValidationError } from '@atlas/service-kit';
import {
  checkReel,
  endOf,
  inReelOrder,
  type CreateScheduleInput,
  type Schedule,
  type ScheduleItem,
  type ScheduleItemInput,
  type UpdateScheduleInput,
} from './schedule.ts';
import { APPROVAL_EVENTS, applyAssetEvent, assetOf, type MediaApproval } from './approvals.ts';
import { planCopy, type CopyRequest } from './copy.ts';
import type { DestinationSource, ExportProfile, ExportProfileInput } from './export-profiles.ts';
import type { RightsWindow, RightsWindowInput } from './rights.ts';
import type { ScheduleStore, ScheduleTx } from './store.ts';
import {
  DEFAULT_RENDITION,
  renditionKey,
  type AvailabilitySource,
  type RenditionState,
} from './availability.ts';
import {
  validateReel,
  type IssueKind,
  type ReelAvailability,
  type ValidationIssue,
} from './validation.ts';

/** What `POST /schedules/{id}/validate` answers (scheduling.yaml `ValidationReport`). */
export interface ValidationReport {
  scheduleId: string;
  version: number;
  state: Schedule['state'];
  valid: boolean;
  issues: ValidationIssue[];
  unchecked: IssueKind[];
  validatedAt: string;
}

/** What the consumer did with one asset event. */
export type ApprovalOutcome = 'applied' | 'unchanged' | 'duplicate' | 'ignored';

export interface Caller {
  userId: string;
  channelId: string;
  policy: EffectivePolicy;
  correlationId?: string;
  /** `service` for Scheduling's own writes (a consumer's), so the audit names no person. */
  actorKind?: 'user' | 'service';
}

/** Scheduling's own authority for a consumer's write — it holds nothing; it is never checked. */
const SYSTEM_POLICY = compile({ subjectId: 'scheduling', permVersion: 0, rules: [] });

export interface SchedulingServiceOptions {
  store: ScheduleStore;
  now?: () => Date;
  /** Trace context captured into the event where it is created (EP-13.3). */
  traceHeaders?: () => Record<string, string> | undefined;
  /** HSM, asked where renditions are (availability.ts). Omit and availability is `unchecked`. */
  availability?: AvailabilitySource;
  /** Why HSM could not be asked — the log's business; the report only says `unchecked`. */
  onAvailabilityError?: (err: unknown, context: { scheduleId: string }) => void;
  /** HSM's export allow-list (export-profiles.ts). Omit and every profile save is a 503. */
  destinations?: DestinationSource;
  /** Why HSM's allow-list could not be read — the log's business; the caller sees a 503. */
  onDestinationsError?: (err: unknown) => void;
}

export class SchedulingService {
  private readonly store: ScheduleStore;
  private readonly now: () => Date;
  private readonly traceHeaders: () => Record<string, string> | undefined;
  private readonly availability: AvailabilitySource | undefined;
  private readonly onAvailabilityError: (err: unknown, context: { scheduleId: string }) => void;
  private readonly destinations: DestinationSource | undefined;
  private readonly onDestinationsError: (err: unknown) => void;

  constructor(options: SchedulingServiceOptions) {
    this.store = options.store;
    this.now = options.now ?? (() => new Date());
    this.traceHeaders = options.traceHeaders ?? (() => undefined);
    this.availability = options.availability;
    this.onAvailabilityError = options.onAvailabilityError ?? (() => undefined);
    this.destinations = options.destinations;
    this.onDestinationsError = options.onDestinationsError ?? (() => undefined);
  }

  // --- reads ---------------------------------------------------------------------------------------------

  async get(caller: Caller, id: string): Promise<Schedule> {
    this.authorize(caller, 'schedule:read');
    const schedule = await this.store.get(id);
    // Another channel's schedule is "not found", not "forbidden": a 403 would confirm it exists.
    if (!schedule || schedule.channelId !== caller.channelId) throw new NotFound(`schedule ${id}`);
    return schedule;
  }

  async list(
    caller: Caller,
    options: { broadcastDate?: string; after?: string; limit?: number } = {},
  ): Promise<{ items: Schedule[]; nextCursor?: string }> {
    this.authorize(caller, 'schedule:read');
    const limit = Math.min(Math.max(options.limit ?? 50, 1), 200);
    const page = await this.store.list(caller.channelId, {
      ...(options.broadcastDate !== undefined ? { broadcastDate: options.broadcastDate } : {}),
      ...(options.after !== undefined ? { after: options.after } : {}),
      limit,
    });
    const last = page[page.length - 1];
    return { items: page, ...(page.length === limit && last ? { nextCursor: last.id } : {}) };
  }

  async items(caller: Caller, scheduleId: string): Promise<ScheduleItem[]> {
    await this.get(caller, scheduleId);
    return inReelOrder(await this.store.items(scheduleId));
  }

  // --- validation (EP-31) ------------------------------------------------------------------------------

  /**
   * Validate the reel as stored — advisory, never a gate on save (§3.4).
   *
   * A run with no critical issue moves a `draft` to `validated`; one with a critical issue moves a
   * `validated` schedule back to `draft` (an approval can lapse with no edit at all). A state change
   * is a write — version, `schedule.updated`, the audit delta — and is made only over the version
   * that was validated: an edit in between is a 409, since the report would describe a reel that
   * no longer exists. Every run emits `schedule.validated`, which the editor and Logging read.
   */
  async validate(caller: Caller, id: string): Promise<ValidationReport> {
    const schedule = await this.get(caller, id);
    this.authorize(caller, 'schedule:write');
    const items = await this.store.items(id);
    const mediaIds = [
      ...new Set(items.flatMap((i) => (i.mediaId !== undefined ? [i.mediaId] : []))),
    ];
    const approvals = new Map(
      (await this.store.approvals(schedule.channelId, mediaIds)).map((a) => [a.assetId, a]),
    );
    const categoryIds = [
      ...new Set(items.flatMap((i) => (i.categoryId !== undefined ? [i.categoryId] : []))),
    ];
    const rights = await this.store.rightsWindows(schedule.channelId, {
      assetIds: mediaIds,
      categoryIds,
    });
    const availability = await this.reelAvailability(schedule.channelId, id, items);
    const issues = validateReel(items, approvals, schedule.timezone, rights, availability);
    const valid = !issues.some((i) => i.severity === 'critical');
    const validatedAt = this.now().toISOString();

    const state =
      valid && schedule.state === 'draft'
        ? 'validated'
        : !valid && schedule.state === 'validated'
          ? 'draft'
          : schedule.state;
    const next: Schedule =
      state === schedule.state
        ? schedule
        : { ...schedule, state, version: schedule.version + 1, updatedAt: validatedAt };

    const validated = this.record(caller, schedule.channelId, 'schedule.validated', {
      scheduleId: id,
      valid,
      issues,
      validatedAt,
      version: next.version,
    } satisfies EventPayloads['schedule.validated']);

    if (next === schedule) {
      await this.store.transaction((tx) => tx.enqueue(validated));
    } else {
      await this.commit(
        caller,
        next,
        schedule,
        { items },
        undefined,
        {},
        {
          action: 'schedule.validated',
          ifVersion: schedule.version,
          also: [validated],
        },
      );
    }
    return {
      scheduleId: id,
      version: next.version,
      state: next.state,
      valid,
      issues,
      unchecked: availability === undefined ? ['availability'] : [],
      validatedAt,
    };
  }

  /**
   * HSM's answer for every rendition the reel airs — or `undefined` when it cannot be had (not
   * configured, or HSM away), so the validator does not run and the report says so.
   */
  private async reelAvailability(
    channelId: string,
    scheduleId: string,
    items: readonly ScheduleItem[],
  ): Promise<ReelAvailability | undefined> {
    if (this.availability === undefined) return undefined;
    const queries = new Map<string, { assetId: string; kind: string }>();
    for (const item of items) {
      if (item.mediaId === undefined) continue;
      const kind = item.renditionKind ?? DEFAULT_RENDITION;
      queries.set(renditionKey(item.mediaId, kind), { assetId: item.mediaId, kind });
    }
    if (queries.size === 0) return { channelId, states: new Map() };
    let answers: RenditionState[];
    try {
      answers = await this.availability.check([...queries.values()]);
    } catch (err) {
      this.onAvailabilityError(err, { scheduleId });
      return undefined;
    }
    return {
      channelId,
      states: new Map(answers.map((a) => [renditionKey(a.assetId, a.kind), a])),
    };
  }

  /**
   * One MAM lifecycle event into the approval record — the consumer of `atlas.*.asset.*`.
   *
   * The seen-mark and the record commit together (EP-03.3), so a redelivery is a duplicate and a
   * crash a retry. The record is read THROUGH the transaction and locked, so two replicas taking
   * two events of one asset cannot each apply theirs over the same old record. A message that is
   * not a well-formed envelope is thrown — retried, then dead-lettered — never skipped.
   */
  async applyAssetEvent(msg: Message): Promise<ApprovalOutcome> {
    const shape = envelopeShapeErrors(msg.body);
    if (!shape.valid) {
      throw new ValidationError(
        `message ${msg.id} on ${msg.subject} is not an envelope: ${shape.errors.map((e) => `${e.path} ${e.message}`).join('; ')}`,
      );
    }
    const envelope = msg.body as Envelope;
    // Every other asset.* (created, ready, replaced, …) says nothing about approval.
    if (!(APPROVAL_EVENTS as readonly string[]).includes(envelope.type)) return 'ignored';
    const check = validatePayload(envelope.type, envelope.payload);
    if (!check.valid) {
      throw new ValidationError(
        `${envelope.type} ${msg.id} does not match its schema: ${check.errors.map((e) => `${e.path} ${e.message}`).join('; ')}`,
      );
    }

    // EP-27.6: a replacement carries the old asset's OWN rights windows to the new version
    // (decided with the product owner) — without them the new media would be governed by its
    // category's windows, or by none: looser than the licence. Read before the transaction (they
    // are not written by it); copied in it, once, with the seen-mark and the record.
    const assetId = assetOf(envelope);
    const inherited =
      envelope.type === 'asset.replaced'
        ? (await this.store.rightsWindows(envelope.channelId, { assetIds: [assetId] })).filter(
            (w) => w.assetId === assetId,
          )
        : [];

    let outcome: ApprovalOutcome = 'unchanged';
    await this.store.transaction(async (tx) => {
      if (!(await tx.markSeen(msg.id))) {
        outcome = 'duplicate';
        return;
      }
      const current = await tx.approvalForUpdate(assetId);
      // An asset id is global, but a record is the channel's that announced it first; another
      // channel claiming the same id is not a fact about this record.
      if (current !== undefined && current.channelId !== envelope.channelId) {
        throw new Conflict(
          `asset ${assetId} is recorded in channel ${current.channelId}, not ${envelope.channelId}`,
        );
      }
      const next: MediaApproval | undefined = applyAssetEvent(current, envelope);
      if (next === undefined) return;
      if (!(await tx.putApproval(next, current !== undefined))) {
        // Another consumer created the record between our read and our insert: roll back (the
        // seen-mark with it) and let the broker redeliver, which reads the record it made.
        throw new Conflict(`approval record for ${assetId} was created concurrently; retry`);
      }
      if (next.replacedById !== undefined && current?.replacedById === undefined) {
        await this.carryRights(envelope, inherited, next.replacedById, tx);
      }
      outcome = 'applied';
    });
    return outcome;
  }

  /** Each of the old asset's windows, copied onto its new version — a new window, audited. */
  private async carryRights(
    envelope: Envelope,
    windows: readonly RightsWindow[],
    newId: string,
    tx: ScheduleTx,
  ): Promise<void> {
    const system: Caller = {
      userId: 'scheduling',
      channelId: envelope.channelId,
      policy: SYSTEM_POLICY,
      actorKind: 'service',
      ...(envelope.correlationId !== undefined ? { correlationId: envelope.correlationId } : {}),
    };
    const at = this.now().toISOString();
    for (const window of windows) {
      const copy: RightsWindow = {
        ...window,
        id: ulid(),
        assetId: newId,
        version: 1,
        createdBy: 'scheduling',
        createdAt: at,
        updatedAt: at,
        notes: window.notes ?? `Copied from ${window.assetId}'s window ${window.id} (new version)`,
      };
      await tx.putRightsWindow(copy);
      await tx.enqueue(this.rightsAudit(system, 'rights-window.copied', copy, undefined));
    }
  }

  // --- rights windows (EP-31; rights.ts) -------------------------------------------------------------
  //
  // An asset's rights are the MAM `rights` field group's business (authorization-model.md §9: the
  // Librarian holds `asset:write` on `files` and `rights`), so a window — when a channel may air
  // an asset or a category — is read and written under the same grants, strictly: `asset:read` /
  // `asset:write` with `fieldGroup: 'rights'`. A writer narrowed to a category subtree is refused,
  // as in MTS: Scheduling knows a category id, not its path, and strict evaluation denies what it
  // cannot check. Every write is audited (`rights-window`), in the transaction of the change.

  async listRightsWindows(
    caller: Caller,
    filter: { assetId?: string; categoryId?: string } = {},
  ): Promise<RightsWindow[]> {
    this.authorizeRights(caller, 'asset:read');
    if (filter.assetId === undefined && filter.categoryId === undefined) {
      return this.store.rightsWindows(caller.channelId);
    }
    return this.store.rightsWindows(caller.channelId, {
      ...(filter.assetId !== undefined ? { assetIds: [filter.assetId] } : {}),
      ...(filter.categoryId !== undefined ? { categoryIds: [filter.categoryId] } : {}),
    });
  }

  async getRightsWindow(caller: Caller, id: string): Promise<RightsWindow> {
    this.authorizeRights(caller, 'asset:read');
    return this.rightsWindowIn(caller, id);
  }

  async createRightsWindow(caller: Caller, input: RightsWindowInput): Promise<RightsWindow> {
    this.authorizeRights(caller, 'asset:write');
    const at = this.now().toISOString();
    const window: RightsWindow = {
      id: ulid(),
      channelId: caller.channelId,
      ...input,
      version: 1,
      createdBy: caller.userId,
      createdAt: at,
      updatedAt: at,
    };
    await this.store.transaction(async (tx) => {
      await tx.putRightsWindow(window);
      await tx.enqueue(this.rightsAudit(caller, 'rights-window.created', window, undefined));
    });
    return window;
  }

  /** Replace a window's terms, over the version the caller read (409 if it moved). */
  async updateRightsWindow(
    caller: Caller,
    id: string,
    version: number,
    input: RightsWindowInput,
  ): Promise<RightsWindow> {
    this.authorizeRights(caller, 'asset:write');
    const current = await this.rightsWindowIn(caller, id);
    const { assetId: _a, categoryId: _c, territory: _t, notes: _n, ...kept } = current;
    void _a;
    void _c;
    void _t;
    void _n;
    const next: RightsWindow = {
      ...kept,
      ...input,
      version: version + 1,
      updatedAt: this.now().toISOString(),
    };
    await this.store.transaction(async (tx) => {
      if (!(await tx.putRightsWindow(next, version))) {
        throw new Conflict(`rights window ${id} is not at version ${version}; reload it`);
      }
      await tx.enqueue(this.rightsAudit(caller, 'rights-window.updated', next, current));
    });
    return next;
  }

  async deleteRightsWindow(caller: Caller, id: string, version: number): Promise<void> {
    this.authorizeRights(caller, 'asset:write');
    const current = await this.rightsWindowIn(caller, id);
    await this.store.transaction(async (tx) => {
      if (!(await tx.deleteRightsWindow(id, version))) {
        throw new Conflict(`rights window ${id} is not at version ${version}; reload it`);
      }
      await tx.enqueue(
        this.rightsAudit(
          caller,
          'rights-window.deleted',
          { ...current, version: current.version + 1 },
          current,
          true,
        ),
      );
    });
  }

  private async rightsWindowIn(caller: Caller, id: string): Promise<RightsWindow> {
    const window = await this.store.rightsWindow(id);
    // Another channel's window is not found, not forbidden: a 403 would confirm it exists.
    if (!window || window.channelId !== caller.channelId) {
      throw new NotFound(`rights window ${id}`);
    }
    return window;
  }

  private authorizeRights(caller: Caller, permission: 'asset:read' | 'asset:write'): void {
    const decision = canEnforce(caller.policy, permission, {
      type: 'asset',
      channelId: caller.channelId,
      fieldGroup: 'rights',
    });
    if (!decision.allowed) {
      throw new Forbidden(decision.reason ?? `${permission} on the rights field group required`);
    }
  }

  private rightsAudit(
    caller: Caller,
    action: string,
    after: RightsWindow,
    before: RightsWindow | undefined,
    deleted = false,
  ): OutboxRecord {
    return this.record(caller, after.channelId, 'audit.recorded', {
      entityType: 'rights-window',
      entityId: after.id,
      revision: after.version,
      action,
      origin: { service: 'scheduling' },
      delta: deleted
        ? delta(before as unknown as Record<string, unknown>, {}) // every field: before, no after
        : delta(
            before as unknown as Record<string, unknown> | undefined,
            after as unknown as Record<string, unknown>,
          ),
    } satisfies EventPayloads['audit.recorded']);
  }

  // --- export profiles (EP-31.10; export-profiles.ts) ---------------------------------------------------
  //
  // Read under `schedule:read` — whoever sends a schedule to air picks one — and written under
  // `schedule:admin`, the channel's playout configuration. Every save asks HSM whether the
  // destination is on the deployment's allow-list FOR THIS CHANNEL; one it cannot ask is a 503,
  // never a profile saved unchecked. Audited (`export-profile`) in the transaction of the change.

  async listExportProfiles(caller: Caller): Promise<ExportProfile[]> {
    this.authorize(caller, 'schedule:read');
    return this.store.exportProfiles(caller.channelId);
  }

  async getExportProfile(caller: Caller, id: string): Promise<ExportProfile> {
    this.authorize(caller, 'schedule:read');
    return this.exportProfileIn(caller, id);
  }

  async createExportProfile(caller: Caller, input: ExportProfileInput): Promise<ExportProfile> {
    this.authorize(caller, 'schedule:admin');
    await this.checkProfile(caller, input, undefined);
    const at = this.now().toISOString();
    const profile: ExportProfile = {
      id: ulid(),
      channelId: caller.channelId,
      ...input,
      version: 1,
      createdBy: caller.userId,
      createdAt: at,
      updatedAt: at,
    };
    await this.store.transaction(async (tx) => {
      await tx.putExportProfile(profile);
      await tx.enqueue(this.profileAudit(caller, 'export-profile.created', profile, undefined));
    });
    return profile;
  }

  /** Replace a profile over the version the caller read (409 if it moved). */
  async updateExportProfile(
    caller: Caller,
    id: string,
    version: number,
    input: ExportProfileInput,
  ): Promise<ExportProfile> {
    this.authorize(caller, 'schedule:admin');
    const current = await this.exportProfileIn(caller, id);
    await this.checkProfile(caller, input, id);
    const next: ExportProfile = {
      ...current,
      ...input,
      version: version + 1,
      updatedAt: this.now().toISOString(),
    };
    await this.store.transaction(async (tx) => {
      if (!(await tx.putExportProfile(next, version))) {
        throw new Conflict(`export profile ${id} is not at version ${version}; reload it`);
      }
      await tx.enqueue(this.profileAudit(caller, 'export-profile.updated', next, current));
    });
    return next;
  }

  async deleteExportProfile(caller: Caller, id: string, version: number): Promise<void> {
    this.authorize(caller, 'schedule:admin');
    const current = await this.exportProfileIn(caller, id);
    await this.store.transaction(async (tx) => {
      if (!(await tx.deleteExportProfile(id, version))) {
        throw new Conflict(`export profile ${id} is not at version ${version}; reload it`);
      }
      await tx.enqueue(
        this.profileAudit(
          caller,
          'export-profile.deleted',
          { ...current, version: current.version + 1 },
          current,
          true,
        ),
      );
    });
  }

  /** The name is free in the channel, and HSM allow-lists the destination for it. */
  private async checkProfile(
    caller: Caller,
    input: ExportProfileInput,
    self: string | undefined,
  ): Promise<void> {
    const taken = (await this.store.exportProfiles(caller.channelId)).find(
      (p) => p.name === input.name && p.id !== self,
    );
    if (taken) throw new Conflict(`this channel already has an export profile named ${input.name}`);
    if (!this.destinations) {
      throw new Unavailable('export destinations cannot be checked: HSM is not configured');
    }
    let allowed;
    try {
      allowed = await this.destinations.list();
    } catch (err) {
      this.onDestinationsError(err);
      throw new Unavailable('export destinations cannot be checked now; try again');
    }
    const destination = allowed.find((d) => d.name === input.destination);
    // Not on the list and not this channel's read the same: the caller learns no other channel's.
    if (!destination || !destination.channels.includes(caller.channelId)) {
      throw new ValidationError(
        `destination ${input.destination} is not an export destination for this channel`,
      );
    }
  }

  private async exportProfileIn(caller: Caller, id: string): Promise<ExportProfile> {
    const profile = await this.store.exportProfile(id);
    // Another channel's profile is not found, not forbidden: a 403 would confirm it exists.
    if (!profile || profile.channelId !== caller.channelId) {
      throw new NotFound(`export profile ${id}`);
    }
    return profile;
  }

  private profileAudit(
    caller: Caller,
    action: string,
    after: ExportProfile,
    before: ExportProfile | undefined,
    deleted = false,
  ): OutboxRecord {
    return this.record(caller, after.channelId, 'audit.recorded', {
      entityType: 'export-profile',
      entityId: after.id,
      revision: after.version,
      action,
      origin: { service: 'scheduling' },
      delta: deleted
        ? delta(before as unknown as Record<string, unknown>, {})
        : delta(
            before as unknown as Record<string, unknown> | undefined,
            after as unknown as Record<string, unknown>,
          ),
    } satisfies EventPayloads['audit.recorded']);
  }

  // --- writes ---------------------------------------------------------------------------------------------

  async create(caller: Caller, input: CreateScheduleInput): Promise<Schedule> {
    this.authorize(caller, 'schedule:write');
    // One program table per channel per broadcast day (§3.1) — the UNIQUE constraint says the same,
    // but a clear 409 beats a driver error, and the check here names the day.
    if (await this.store.byDay(caller.channelId, input.broadcastDate)) {
      throw new Conflict(`a schedule for ${input.broadcastDate} already exists in this channel`);
    }
    const at = this.now().toISOString();
    const schedule: Schedule = {
      id: ulid(),
      channelId: caller.channelId,
      broadcastDate: input.broadcastDate,
      timezone: input.timezone,
      state: 'draft',
      ...(input.notes !== undefined ? { notes: input.notes } : {}),
      version: 1,
      createdBy: caller.userId,
      createdAt: at,
      updatedAt: at,
    };
    await this.commit(caller, schedule, undefined, { items: [] });
    return schedule;
  }

  async update(caller: Caller, id: string, input: UpdateScheduleInput): Promise<Schedule> {
    const existing = await this.get(caller, id);
    this.authorize(caller, 'schedule:write');
    const updated: Schedule = {
      ...existing,
      ...(input.timezone !== undefined ? { timezone: input.timezone } : {}),
      ...(input.notes !== undefined ? { notes: input.notes } : {}),
    };
    // A no-op PATCH — UIs submit whole forms — changes nothing and emits nothing.
    const changes = delta(
      existing as unknown as Record<string, unknown>,
      updated as unknown as Record<string, unknown>,
    );
    if (Object.keys(changes).length === 0) return existing;
    const next = this.bump(updated);
    await this.commit(caller, next, existing, { items: await this.store.items(id) });
    return next;
  }

  /**
   * The editor's save: replace the whole reel, as given.
   *
   * Ids the editor sends are kept, so an item's history survives a save; absent ids are minted.
   * `end` is computed here. The reel-level invariants are checked over the whole reel; overlap and
   * gap are not — they are the editor's, and v1's /validate.
   */
  async replaceItems(
    caller: Caller,
    scheduleId: string,
    inputs: readonly ScheduleItemInput[],
  ): Promise<ScheduleItem[]> {
    const schedule = await this.get(caller, scheduleId);
    this.authorize(caller, 'schedule:write');
    const items = inputs.map((i) => this.materialize(scheduleId, i));
    checkReel(items);
    const before = await this.store.items(scheduleId);
    const next = this.bump(schedule);
    await this.commit(
      caller,
      next,
      schedule,
      { items },
      async (tx) => tx.replaceItems(scheduleId, items),
      { items: { before: inReelOrder(before), after: inReelOrder(items) } },
    );
    return inReelOrder(items);
  }

  /**
   * Copy a range of one reel onto another (§3.7, FR-SCH-13; copy.ts plans it). The source is read
   * under `schedule:read`, the target written under `schedule:write` — both this caller's channel —
   * and the write is a compare-and-set on the version the caller read of the TARGET: an overwrite
   * over a reel someone else has since edited would remove items they never saw. One write: the
   * target's whole reel, its `schedule.updated` and an `audit.recorded` (action `schedule.copied`)
   * whose delta is the reel before and after plus where it came from.
   */
  async copy(
    caller: Caller,
    sourceId: string,
    request: CopyRequest,
  ): Promise<{ schedule: Schedule; items: ScheduleItem[]; copied: number; removed: number }> {
    await this.get(caller, sourceId);
    const target = await this.get(caller, request.targetScheduleId);
    this.authorize(caller, 'schedule:write');
    if (target.version !== request.targetVersion) {
      throw new Conflict(
        `schedule ${target.id} is at version ${target.version}, not ${request.targetVersion}: reload it`,
      );
    }
    const source = await this.store.items(sourceId);
    const before = sourceId === target.id ? source : await this.store.items(target.id);
    const plan = planCopy(source, before, target.id, request);
    checkReel(plan.items);
    const next = this.bump(target);
    await this.commit(
      caller,
      next,
      target,
      { items: plan.items },
      async (tx) => tx.replaceItems(target.id, plan.items),
      {
        items: { before: inReelOrder(before), after: inReelOrder(plan.items) },
        copiedFrom: {
          after: {
            scheduleId: sourceId,
            ...(request.from !== undefined ? { from: request.from, to: request.to } : {}),
            at: request.at,
            mode: request.mode,
          },
        },
      },
      { action: 'schedule.copied', ifVersion: target.version },
    );
    return {
      schedule: next,
      items: inReelOrder(plan.items),
      copied: plan.copied,
      removed: plan.removed,
    };
  }

  async addItem(
    caller: Caller,
    scheduleId: string,
    input: ScheduleItemInput,
  ): Promise<ScheduleItem> {
    const schedule = await this.get(caller, scheduleId);
    this.authorize(caller, 'schedule:write');
    const item = this.materialize(scheduleId, input);
    const existing = await this.store.items(scheduleId);
    if (existing.some((e) => e.id === item.id))
      throw new Conflict(`item ${item.id} already exists`);
    checkReel([...existing, item]);
    const next = this.bump(schedule);
    await this.commit(
      caller,
      next,
      schedule,
      { items: [...existing, item] },
      async (tx) => tx.putItem(item),
      { [`items.${item.id}`]: { after: item } },
    );
    return item;
  }

  async updateItem(
    caller: Caller,
    scheduleId: string,
    itemId: string,
    patch: Partial<Omit<ScheduleItemInput, 'id'>>,
  ): Promise<ScheduleItem> {
    const schedule = await this.get(caller, scheduleId);
    this.authorize(caller, 'schedule:write');
    const current = await this.store.item(scheduleId, itemId);
    if (!current) throw new NotFound(`item ${itemId}`);
    const merged: ScheduleItem = {
      ...current,
      ...patch,
      id: current.id,
      scheduleId,
      end: endOf(patch.start ?? current.start, patch.durationSec ?? current.durationSec),
    };
    const others = (await this.store.items(scheduleId)).filter((i) => i.id !== itemId);
    checkReel([...others, merged]);
    const next = this.bump(schedule);
    await this.commit(
      caller,
      next,
      schedule,
      { items: [...others, merged] },
      async (tx) => tx.putItem(merged),
      { [`items.${itemId}`]: { before: current, after: merged } },
    );
    return merged;
  }

  async removeItem(caller: Caller, scheduleId: string, itemId: string): Promise<void> {
    const schedule = await this.get(caller, scheduleId);
    this.authorize(caller, 'schedule:write');
    const current = await this.store.item(scheduleId, itemId);
    if (!current) throw new NotFound(`item ${itemId}`);
    const all = await this.store.items(scheduleId);
    const removed = all.filter((i) => i.id === itemId || i.parentItemId === itemId);
    const next = this.bump(schedule);
    await this.commit(
      caller,
      next,
      schedule,
      { items: all.filter((i) => !removed.some((r) => r.id === i.id)) },
      async (tx) => tx.removeItem(scheduleId, itemId),
      Object.fromEntries(removed.map((r) => [`items.${r.id}`, { before: r }])),
    );
  }

  // --- the unit of work --------------------------------------------------------------------------------

  private authorize(caller: Caller, permission: string): void {
    const decision = canEnforce(caller.policy, permission, { channelId: caller.channelId });
    if (!decision.allowed) throw new Forbidden(decision.reason ?? `missing ${permission}`);
  }

  /** Every edit: a new version, and a validated schedule is a draft again (§3.1 Validated → Draft). */
  private bump(schedule: Schedule): Schedule {
    return {
      ...schedule,
      ...(schedule.state === 'validated' ? { state: 'draft' as const } : {}),
      version: schedule.version + 1,
      updatedAt: this.now().toISOString(),
    };
  }

  private materialize(scheduleId: string, input: ScheduleItemInput): ScheduleItem {
    const { id, ...rest } = input;
    return { id: id ?? ulid(), scheduleId, ...rest, end: endOf(input.start, input.durationSec) };
  }

  /**
   * The header row, the reel change, the domain event and the audit record: ONE transaction.
   *
   * `schedule.updated` carries the header's state and the item count — what an EPG feed or a panel
   * needs to know something changed — and (EP-39.4) its version and its LIVE items as they are after
   * the change, which RIM records: a recorder that follows the schedule captures them. Since EP-37.8
   * it also carries the broadcast day and its PROGRAMMES — every top-level media and live item —
   * which Integration keeps for the EPG and the schedule feeds. The audit record carries the DELTA: the header's field diff,
   * plus whatever the reel change was (`sideTables`), supplied by the caller because the rows are
   * not on the header.
   */
  private async commit(
    caller: Caller,
    schedule: Schedule,
    before: Schedule | undefined,
    /** The reel as it is after this change. */
    event: { items: readonly ScheduleItem[] },
    also?: (tx: ScheduleTx) => Promise<void>,
    sideTables: Delta = {},
    options: { action?: string; ifVersion?: number; also?: OutboxRecord[] } = {},
  ): Promise<void> {
    const updated = this.record(caller, schedule.channelId, 'schedule.updated', {
      scheduleId: schedule.id,
      state: schedule.state,
      itemCount: event.items.length,
      version: schedule.version,
      liveItems: event.items
        .filter((i) => i.itemType === 'live' && i.parentItemId === undefined)
        .map((i) => ({ itemId: i.id, start: i.start, end: i.end })),
      // EP-37.8 (decided 2026-12-08: events carry the EPG's data): the programmes, for Integration.
      broadcastDate: schedule.broadcastDate,
      timezone: schedule.timezone,
      items: programmesOf(event.items),
      media: mediaOf(event.items),
    } satisfies EventPayloads['schedule.updated']);
    const audit = this.record(caller, schedule.channelId, 'audit.recorded', {
      entityType: 'schedule',
      entityId: schedule.id,
      revision: schedule.version,
      action: options.action ?? (before === undefined ? 'schedule.created' : 'schedule.updated'),
      origin: { service: 'scheduling' },
      delta: {
        ...delta(
          before as unknown as Record<string, unknown> | undefined,
          schedule as unknown as Record<string, unknown>,
        ),
        ...sideTables,
      },
    } satisfies EventPayloads['audit.recorded']);

    await this.store.transaction(async (tx) => {
      if (!(await tx.put(schedule, options.ifVersion))) {
        throw new Conflict(
          options.action === 'schedule.validated'
            ? `schedule ${schedule.id} changed while it was being validated; validate it again`
            : `schedule ${schedule.id} changed under this write; reload it and try again`,
        );
      }
      await also?.(tx);
      await tx.enqueue(updated);
      await tx.enqueue(audit);
      for (const record of options.also ?? []) await tx.enqueue(record);
    });
  }

  private record(caller: Caller, channelId: string, type: string, payload: object): OutboxRecord {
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
      actor: { kind: caller.actorKind ?? 'user', id: caller.userId },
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

/**
 * Every item of a reel that airs a media, at any level (EP-36.3) — what HSM reads use from: a filler
 * or a clip inside a live item is an airing of its file as much as a programme is.
 */
export function mediaOf(
  items: readonly ScheduleItem[],
): NonNullable<EventPayloads['schedule.updated']['media']> {
  return items
    .filter((i): i is ScheduleItem & { mediaId: string } => i.mediaId !== undefined)
    .sort((a, b) => a.start.localeCompare(b.start) || a.id.localeCompare(b.id))
    .map((i) => ({
      mediaId: i.mediaId,
      start: i.start,
      end: i.end,
      ...(i.renditionKind !== undefined ? { renditionKind: i.renditionKind } : {}),
    }));
}

/**
 * A reel's programmes, as `schedule.updated` carries them (EP-37.8): its top-level media and live
 * items in reel order. A title, a filler or a break is not a programme, and a live item's
 * sub-schedule is the live programme's inside, not a programme of its own.
 */
export function programmesOf(
  items: readonly ScheduleItem[],
): NonNullable<EventPayloads['schedule.updated']['items']> {
  return items
    .filter(
      (i) => i.parentItemId === undefined && (i.itemType === 'media' || i.itemType === 'live'),
    )
    .sort((a, b) => a.seq - b.seq)
    .map((i) => ({
      itemId: i.id,
      start: i.start,
      end: i.end,
      ...(i.itemType === 'live' ? { live: true } : {}),
      ...(i.mediaId !== undefined ? { mediaId: i.mediaId } : {}),
      ...(i.mediaTitle !== undefined && i.mediaTitle !== '' ? { mediaTitle: i.mediaTitle } : {}),
      ...(i.categoryId !== undefined ? { categoryId: i.categoryId } : {}),
      ...(i.episode !== undefined ? { episode: i.episode } : {}),
      ...(i.featured ? { featured: true } : {}),
      ...(i.webTitle !== undefined ? { webTitle: i.webTitle } : {}),
      ...(i.webSummary !== undefined ? { webSummary: i.webSummary } : {}),
      ...(i.webDescription !== undefined ? { webDescription: i.webDescription } : {}),
    }));
}

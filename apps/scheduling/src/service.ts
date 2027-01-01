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
import { StaleSetting } from '@atlas/data';
import type { Message, OutboxRecord } from '@atlas/messaging';
import { canEnforce, compile, type EffectivePolicy } from '@atlas/policy';
import type { SettingValue } from '@atlas/reference';
import { Conflict, Forbidden, NotFound, Unavailable, ValidationError } from '@atlas/service-kit';
import type { SettingView, SettingsView, SettingWrite } from '@atlas/settings';
import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { airGate } from './air-gate.ts';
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
import {
  parseTvFormat,
  playlistClips,
  PlaylistRefusal,
  type KnownMedia,
  type PlaylistGuids,
  type TvFormat,
} from './playlist.ts';
import {
  playoutMedia,
  PlayoutRefusal,
  type PlayoutExportRequest,
  type PlayoutFile,
  type PlayoutTransport,
} from './playout.ts';
import type { RightsWindow, RightsWindowInput } from './rights.ts';
import {
  exportRecordView,
  HAND_OVER_GRACE_MS,
  HAND_OVER_LIMIT_MS,
  listed,
  type ExportRecord,
  type SendToAirInput,
} from './sending.ts';
import { PLAYLIST_SERIALIZERS } from './serializers.ts';
import {
  refusalBy,
  withBulletin,
  withoutBulletin,
  type KnownRundown,
  type RundownReady,
} from './rundowns.ts';
import { schedulingSettingsAdmin } from './settings.ts';
import type { ScheduleStore, ScheduleTx } from './store.ts';
import {
  DEFAULT_RENDITION,
  renditionKey,
  type AvailabilitySource,
  type RenditionQuery,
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
  /** HSM, which carries a playlist to a control room (playout.ts). Omit and nothing can be sent. */
  playout?: PlayoutTransport;
  /** Why HSM could not be asked: the log's business. */
  onPlayoutError?: (err: unknown, context: { scheduleId: string; exportId?: string }) => void;
}

/** A row moved between a read and its compare-and-set: nothing was written, and it is read again. */
class ChangedUnderneath extends Error {}

export class SchedulingService {
  private readonly store: ScheduleStore;
  private readonly now: () => Date;
  private readonly traceHeaders: () => Record<string, string> | undefined;
  private readonly availability: AvailabilitySource | undefined;
  private readonly onAvailabilityError: (err: unknown, context: { scheduleId: string }) => void;
  private readonly destinations: DestinationSource | undefined;
  private readonly onDestinationsError: (err: unknown) => void;
  private readonly playout: PlayoutTransport | undefined;
  private readonly onPlayoutError: NonNullable<SchedulingServiceOptions['onPlayoutError']>;

  constructor(options: SchedulingServiceOptions) {
    this.store = options.store;
    this.now = options.now ?? (() => new Date());
    this.traceHeaders = options.traceHeaders ?? (() => undefined);
    this.availability = options.availability;
    this.onAvailabilityError = options.onAvailabilityError ?? (() => undefined);
    this.destinations = options.destinations;
    this.onDestinationsError = options.onDestinationsError ?? (() => undefined);
    this.playout = options.playout;
    this.onPlayoutError = options.onPlayoutError ?? (() => undefined);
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

  /** Every issue the reel has as stored, and whether HSM could say where its files are. */
  private async assess(
    schedule: Schedule,
    items: readonly ScheduleItem[],
  ): Promise<{ issues: ValidationIssue[]; availability: ReelAvailability | undefined }> {
    const approvals = await this.approvalsOf(schedule.channelId, items);
    const categoryIds = [
      ...new Set(items.flatMap((i) => (i.categoryId !== undefined ? [i.categoryId] : []))),
    ];
    const rights = await this.store.rightsWindows(schedule.channelId, {
      assetIds: [...new Set(items.flatMap((i) => (i.mediaId !== undefined ? [i.mediaId] : [])))],
      categoryIds,
    });
    const availability = await this.reelAvailability(schedule.channelId, schedule.id, items);
    const issues = validateReel(items, approvals, schedule.timezone, rights, availability);
    return { issues, availability };
  }

  private async approvalsOf(
    channelId: string,
    items: readonly ScheduleItem[],
  ): Promise<Map<string, MediaApproval>> {
    const mediaIds = [
      ...new Set(items.flatMap((i) => (i.mediaId !== undefined ? [i.mediaId] : []))),
    ];
    const held = await this.store.approvals(channelId, mediaIds);
    return new Map(held.map((a) => [a.assetId, a]));
  }

  /**
   * Validate the reel as stored — advisory, never a gate on save (§3.4).
   *
   * A run with no critical issue moves a `draft` to `validated`, and a `failed` schedule too (§3.1);
   * one with a critical issue moves a
   * `validated` schedule back to `draft` (an approval can lapse with no edit at all). A state change
   * is a write — version, `schedule.updated`, the audit delta — and is made only over the version
   * that was validated: an edit in between is a 409, since the report would describe a reel that
   * no longer exists. Every run emits `schedule.validated`, which the editor and Logging read.
   */
  async validate(caller: Caller, id: string): Promise<ValidationReport> {
    const schedule = await this.get(caller, id);
    this.authorize(caller, 'schedule:write');
    const items = await this.store.items(id);
    const { issues, availability } = await this.assess(schedule, items);
    const valid = !issues.some((i) => i.severity === 'critical');
    const validatedAt = this.now().toISOString();

    const state =
      valid && (schedule.state === 'draft' || schedule.state === 'failed')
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

  // --- send-to-air (EP-31.7 ◆; sending.ts, playout.ts) --------------------------------------------------

  /**
   * Send the schedule, exactly as it is at the version named, to a control room.
   *
   * Everything that can say no is asked first, and nothing exists until all of them have said yes:
   * the reel validates with no critical issue, HSM has every file, the air gate passes, and the
   * serializer can write it. Then one transaction moves the schedule to `sending` and stores the
   * playlist with the request HSM is asked to carry out, and only after it is HSM asked. A crash in
   * between is picked up from what was stored (`handOverDue`).
   */
  async sendToAir(caller: Caller, id: string, input: SendToAirInput): Promise<ExportRecord> {
    const schedule = await this.get(caller, id);
    this.authorize(caller, 'schedule:send');
    if (schedule.version !== input.version) {
      throw new Conflict(
        `schedule ${id} is at version ${schedule.version}, not ${input.version}: reload it`,
      );
    }
    if (schedule.state === 'sending') throw new Conflict('this schedule is being sent already');
    if (schedule.state === 'draft') {
      throw new Conflict('this schedule is a draft: validate it before it is sent to air');
    }
    const profile = await this.exportProfileIn(caller, input.profileId);
    if (!this.playout) throw new Unavailable('nothing can be sent to air: HSM is not configured');
    const { tvFormat, audioOutputs } = await this.playoutOf(schedule.channelId);

    const items = await this.store.items(id);
    const { issues, availability } = await this.assess(schedule, items);
    if (!availability) {
      throw new Unavailable('HSM cannot say where the files are now; try again');
    }
    const critical = issues.filter((i) => i.severity === 'critical');
    if (critical.length > 0) {
      throw new Conflict(`not ready for air: ${listed(critical.map((i) => i.message))}`, {
        issues: critical,
      });
    }

    const files = await this.playoutFiles(schedule, profile, items);
    const media = new Map<string, KnownMedia>();
    for (const file of files) {
      // Without its checksum HSM could not be told which bytes to deliver: as good as not there.
      if (file.found && file.sha256 !== undefined) {
        media.set(renditionKey(file.assetId, file.kind), playoutMedia(file));
      }
    }
    const known = await this.store.playlistGuids(id);
    const { guids, minted } = playlistGuids(known, items);
    // The last thing before the playlist is written: what MAM has said until this moment counts.
    await this.passAirGate(schedule.channelId, items);
    const serializer = PLAYLIST_SERIALIZERS[profile.format];
    let text: string;
    try {
      text = serializer.serialize({
        name: schedule.broadcastDate,
        tvFormat,
        audioOutputs,
        clips: playlistClips(items, media),
        guids,
      });
    } catch (err) {
      if (!(err instanceof PlaylistRefusal)) throw err;
      throw new Conflict(
        `cannot be written as a playlist: ${listed(err.problems.map((p) => p.message))}`,
        { problems: err.problems },
      );
    }

    const at = this.now().toISOString();
    const sending: Schedule = {
      ...schedule,
      state: 'sending',
      version: schedule.version + 1,
      updatedAt: at,
    };
    const request: PlayoutExportRequest = {
      id: ulid(),
      channelId: schedule.channelId,
      scheduleId: id,
      destination: profile.destination,
      format: profile.format,
      pathRewrite: profile.pathRewrite,
      playlist: {
        name: `${schedule.channelId}-${schedule.broadcastDate}.${serializer.extension}`,
        text,
      },
      // Every one was found, and has a path: the playlist could not have been written otherwise.
      files: files.map(({ assetId, kind, sha256, path }) => ({
        assetId,
        kind,
        sha256: sha256!,
        path: path!,
      })),
    };
    const record: ExportRecord = {
      id: request.id,
      channelId: schedule.channelId,
      scheduleId: id,
      scheduleVersion: sending.version,
      profileId: profile.id,
      profileName: profile.name,
      format: profile.format,
      destination: profile.destination,
      playlist: request.playlist.name,
      itemCount: items.filter((i) => i.parentItemId === undefined).length,
      fileCount: files.length,
      state: 'sending',
      requestedBy: caller.userId,
      ...(caller.correlationId !== undefined ? { correlationId: caller.correlationId } : {}),
      version: 1,
      createdAt: at,
      updatedAt: at,
    };
    await this.commit(
      caller,
      sending,
      schedule,
      { items },
      async (tx) => {
        await tx.putPlaylistGuids(schedule, minted);
        await tx.insertExportRecord(record, JSON.stringify(request));
      },
      { [`exports.${record.id}`]: { after: exportRecordView(record) } },
      {
        action: 'schedule.sent-to-air',
        ifVersion: schedule.version,
        also: [
          this.record(caller, schedule.channelId, 'schedule.sent-to-air', {
            scheduleId: id,
            exportId: record.id,
            version: schedule.version,
            destination: profile.destination,
            format: profile.format,
          } satisfies EventPayloads['schedule.sent-to-air']),
        ],
      },
    );
    return this.handOver(record);
  }

  /** What the channel's playout is. Not set: nothing may be sent, rather than a list in a guess. */
  private async playoutOf(
    channelId: string,
  ): Promise<{ tvFormat: TvFormat; audioOutputs: number }> {
    const rows = await this.store.settings({ channelId });
    const setting = (key: string) =>
      schedulingSettingsAdmin.resolve(key, rows, { channel: channelId }).value;
    const text = setting('playout.tvFormat');
    const tvFormat = typeof text === 'string' ? parseTvFormat(text) : undefined;
    if (!tvFormat) {
      throw new Conflict(
        "set the playout's picture format first (setting playout.tvFormat): a playlist states it",
      );
    }
    return { tvFormat, audioOutputs: Number(setting('playout.audioOutputs')) };
  }

  /** Where HSM will put each file the playlist names, and what was measured of it. */
  private async playoutFiles(
    schedule: Schedule,
    profile: ExportProfile,
    items: readonly ScheduleItem[],
  ): Promise<PlayoutFile[]> {
    const wanted = new Map<string, RenditionQuery>();
    for (const item of items) {
      if (item.parentItemId !== undefined || item.mediaId === undefined) continue;
      const kind = item.renditionKind ?? DEFAULT_RENDITION;
      wanted.set(renditionKey(item.mediaId, kind), { assetId: item.mediaId, kind });
    }
    if (wanted.size === 0) return []; // the serializer says why
    try {
      return await this.playout!.files({
        channelId: schedule.channelId,
        destination: profile.destination,
        pathRewrite: profile.pathRewrite,
        files: [...wanted.values()],
      });
    } catch (err) {
      if (err instanceof PlayoutRefusal) throw new Conflict(`HSM refused: ${err.message}`);
      this.onPlayoutError(err, { scheduleId: schedule.id });
      throw new Unavailable('HSM cannot say where the files will be now; try again');
    }
  }

  private async passAirGate(channelId: string, items: readonly ScheduleItem[]): Promise<void> {
    const { allowed, blocked } = airGate(items, await this.approvalsOf(channelId, items));
    if (allowed) return;
    const title = new Map(items.map((i) => [i.id, i.mediaTitle?.trim() || i.mediaId || i.id]));
    const why = {
      'not-approved': 'is not approved',
      'expires-before-end': 'has an approval that ends before it does',
      'expiry-unreadable': 'has an approval whose end cannot be read',
    };
    throw new Conflict(
      `may not air: ${listed(blocked.map((b) => `${title.get(b.itemId)} at ${b.start} ${why[b.reason]}`))}`,
      { blocked },
    );
  }

  /**
   * Ask HSM to carry out what was stored. It takes it, refuses it (the sending has failed), or cannot
   * be reached, and then the sending is left for the next pass until it is too late to be of use.
   */
  private async handOver(record: ExportRecord): Promise<ExportRecord> {
    const request = await this.store.exportRequest(record.id);
    try {
      await this.playout!.deliver(request!);
    } catch (err) {
      if (err instanceof PlayoutRefusal) {
        return this.endExport(record, { state: 'failed', reason: `HSM refused: ${err.message}` });
      }
      this.onPlayoutError(err, { scheduleId: record.scheduleId, exportId: record.id });
      const waited = this.now().getTime() - Date.parse(record.createdAt);
      if (waited < HAND_OVER_LIMIT_MS) return record;
      const minutes = Math.round(waited / 60_000);
      return this.endExport(
        record,
        { state: 'failed', reason: `HSM could not be reached for ${minutes} minutes` },
        // Another replica may have reached it a moment ago.
        { unlessAccepted: true },
      );
    }
    const at = this.now().toISOString();
    const accepted = { ...record, acceptedAt: at, version: record.version + 1, updatedAt: at };
    const won = await this.store.transaction((tx) => tx.putExportRecord(accepted, record.version));
    // Another replica's pass, or HSM's answer that it is done already, came first.
    return won ? accepted : ((await this.store.exportRecord(record.id)) ?? accepted);
  }

  /** The sendings HSM has not taken: asked again. A pass, safe on every replica at once. */
  async handOverDue(): Promise<{ accepted: number; failed: number; waiting: number }> {
    const tally = { accepted: 0, failed: 0, waiting: 0 };
    if (!this.playout) return tally;
    const madeBefore = new Date(this.now().getTime() - HAND_OVER_GRACE_MS).toISOString();
    for (const record of await this.store.exportsToHandOver(madeBefore, 20)) {
      const after = await this.handOver(record);
      if (after.state === 'failed') tally.failed++;
      else if (after.acceptedAt === undefined && after.state === 'sending') tally.waiting++;
      else tally.accepted++;
    }
    return tally;
  }

  /** The failures that are Scheduling's to tell: HSM never had the export, so it raises no alert. */
  private async endExport(
    record: ExportRecord,
    end: { state: 'failed'; reason: string },
    options: { unlessAccepted?: boolean } = {},
  ): Promise<ExportRecord> {
    const caller = systemCaller(record.channelId, record.correlationId);
    await this.settleExport(caller, record.id, end, {
      ...options,
      also: [
        this.record(caller, record.channelId, 'alert.raised', {
          alertId: ulid(),
          source: 'scheduling',
          kind: 'send-to-air-failed',
          severity: 'critical',
          subjectRef: { entityType: 'schedule', entityId: record.scheduleId },
          message: `A schedule was not sent to ${record.destination}. ${end.reason}`.slice(0, 1000),
          raisedAt: this.now().toISOString(),
        } satisfies EventPayloads['alert.raised']),
      ],
    });
    return (await this.store.exportRecord(record.id)) ?? record;
  }

  /** `playout.export.completed` and `.failed`: how HSM says an export ended. */
  async applyPlayoutEvent(
    msg: Message,
  ): Promise<'applied' | 'unchanged' | 'duplicate' | 'ignored'> {
    const shape = envelopeShapeErrors(msg.body);
    if (!shape.valid) {
      throw new ValidationError(`message ${msg.id} on ${msg.subject} is not an envelope`);
    }
    const envelope = msg.body as Envelope;
    const { type } = envelope;
    if (type !== 'playout.export.completed' && type !== 'playout.export.failed') return 'ignored';
    const check = validatePayload(type, envelope.payload);
    if (!check.valid) {
      throw new ValidationError(
        `${type} ${msg.id} does not match its schema: ${check.errors.map((e) => `${e.path} ${e.message}`).join('; ')}`,
      );
    }
    const { exportId, reason } = envelope.payload as { exportId?: string; reason?: string };
    const record = exportId === undefined ? undefined : await this.store.exportRecord(exportId);
    // Not one of ours, or said in another channel's name: nothing it says is about this record.
    if (!record || record.channelId !== envelope.channelId) return 'ignored';
    return this.settleExport(
      systemCaller(envelope.channelId, envelope.correlationId),
      record.id,
      type === 'playout.export.completed'
        ? { state: 'sent' }
        : { state: 'failed', reason: reason ?? 'HSM gave no reason' },
      { messageId: msg.id },
    );
  }

  /**
   * A sending has ended: its record says so, and the schedule too if it is still the one that was
   * sent. An edit since made it a draft, and a newer sending has a version of its own; neither is
   * touched by this one's end. A delivery is final. A failure is not: HSM may deliver what
   * Scheduling gave up on, and then the control room has it.
   */
  private async settleExport(
    caller: Caller,
    exportId: string,
    end: { state: 'sent' } | { state: 'failed'; reason: string },
    options: { messageId?: string; also?: OutboxRecord[]; unlessAccepted?: boolean } = {},
  ): Promise<'applied' | 'unchanged' | 'duplicate'> {
    for (let attempt = 0; attempt < 5; attempt++) {
      const record = (await this.store.exportRecord(exportId))!;
      const schedule = await this.store.get(record.scheduleId);
      const items = await this.store.items(record.scheduleId);
      const at = this.now().toISOString();
      const over =
        record.state === 'sent' ||
        record.state === end.state ||
        (options.unlessAccepted === true && record.acceptedAt !== undefined);
      const { error: _e, ...rest } = record;
      void _e;
      const isCurrent =
        schedule !== undefined &&
        schedule.version === record.scheduleVersion &&
        (schedule.state === 'sending' || schedule.state === 'failed');
      const moved: Schedule | undefined = isCurrent
        ? { ...schedule, state: end.state, version: schedule.version + 1, updatedAt: at }
        : undefined;
      const ended: ExportRecord = {
        ...rest,
        state: end.state,
        ...(end.state === 'failed' ? { error: end.reason.slice(0, 2000) } : {}),
        ...(moved ? { scheduleVersion: moved.version } : {}),
        version: record.version + 1,
        updatedAt: at,
        completedAt: at,
      };
      const change: Delta = {
        [`exports.${exportId}`]: {
          before: exportRecordView(record),
          after: exportRecordView(ended),
        },
      };
      const action = end.state === 'sent' ? 'schedule.delivered' : 'schedule.send-failed';
      const records = over
        ? []
        : [
            ...(moved
              ? this.changeRecords(caller, moved, schedule, { items }, change, action)
              : schedule
                ? [this.scheduleAudit(caller, schedule, schedule, change, action)]
                : []),
            ...(options.also ?? []),
          ];
      try {
        let outcome: 'applied' | 'unchanged' | 'duplicate' = over ? 'unchanged' : 'applied';
        await this.store.transaction(async (tx) => {
          if (options.messageId !== undefined && !(await tx.markSeen(options.messageId))) {
            outcome = 'duplicate';
            return;
          }
          if (over) return;
          if (!(await tx.putExportRecord(ended, record.version))) throw new ChangedUnderneath();
          if (moved && !(await tx.put(moved, schedule!.version))) throw new ChangedUnderneath();
          for (const r of records) await tx.enqueue(r);
        });
        return outcome;
      } catch (err) {
        if (!(err instanceof ChangedUnderneath)) throw err;
      }
    }
    throw new Conflict(`export ${exportId} keeps changing; it is tried again`);
  }

  /** A schedule's sendings, newest first. */
  async exportsOf(caller: Caller, scheduleId: string): Promise<ExportRecord[]> {
    await this.get(caller, scheduleId);
    return this.store.exportRecords(scheduleId, 100);
  }

  // --- the newsroom's bulletins (EP-38.6; rundowns.ts) --------------------------------------------------

  /**
   * `rundown.ready`: the bulletin into the schedule of its day, in place of the one that was there, or
   * a refusal that says why not. Either way Newsroom is told, in the transaction of what was done.
   *
   * Nobody's `schedule:write` is asked for: who may hand a bulletin over is Newsroom's to enforce
   * (`news:send`), and the audit record of the schedule names them.
   */
  async placeRundown(
    msg: Message,
  ): Promise<'placed' | 'refused' | 'duplicate' | 'superseded' | 'ignored'> {
    const shape = envelopeShapeErrors(msg.body);
    if (!shape.valid) {
      throw new ValidationError(`message ${msg.id} on ${msg.subject} is not an envelope`);
    }
    const envelope = msg.body as Envelope<RundownReady>;
    if (envelope.type !== 'rundown.ready') return 'ignored';
    const check = validatePayload(envelope.type, envelope.payload);
    if (!check.valid) {
      throw new ValidationError(
        `${envelope.type} ${msg.id} does not match its schema: ${check.errors.map((e) => `${e.path} ${e.message}`).join('; ')}`,
      );
    }
    const { channelId, payload: rundown } = envelope;
    const { rundownId, rundownVersion } = rundown;
    const caller = systemCaller(channelId, envelope.correlationId);

    for (let attempt = 0; attempt < 5; attempt++) {
      const known = await this.store.rundown(rundownId);
      if (known !== undefined && known.channelId !== channelId) {
        throw new Conflict(`rundown ${rundownId} is another channel's`);
      }
      // A newer one was dealt with while this one was being delivered again.
      if (known !== undefined && known.version >= rundownVersion) return 'superseded';

      const target = await this.store.byDay(channelId, rundown.date);
      const reel = target === undefined ? [] : await this.store.items(target.id);
      // Handed over for another day before, it has to leave that one.
      const other =
        known?.scheduleId !== undefined && known.scheduleId !== target?.id
          ? await this.store.get(known.scheduleId)
          : undefined;
      const otherReel = other === undefined ? [] : await this.store.items(other.id);
      const leaves = otherReel.some((i) => i.id === rundownId) ? other : undefined;

      const at = this.now().toISOString();
      const refused = [target, ...(leaves !== undefined ? [leaves] : [])]
        .map((s) => ({ reason: refusalBy(s), date: s?.broadcastDate ?? rundown.date }))
        .find(({ reason }) => reason !== undefined);

      const writes: { before: Schedule; after: Schedule; reel: ScheduleItem[] }[] = [];
      const records: OutboxRecord[] = [];
      const handed = {
        rundown: { after: { id: rundownId, version: rundownVersion, by: rundown.by } },
      };
      const rewrite = (
        schedule: Schedule,
        was: ScheduleItem[],
        is: ScheduleItem[],
        action: string,
      ) => {
        checkReel(is);
        const after = this.bump(schedule);
        writes.push({ before: schedule, after, reel: is });
        records.push(
          ...this.changeRecords(
            caller,
            after,
            schedule,
            { items: is },
            { items: { before: inReelOrder(was), after: inReelOrder(is) }, ...handed },
            action,
          ),
        );
      };
      if (refused?.reason !== undefined) {
        records.push(
          this.record(caller, channelId, 'rundown.refused', {
            rundownId,
            rundownVersion,
            reason: refused.reason,
            date: refused.date,
            at,
          } satisfies EventPayloads['rundown.refused']),
        );
      } else {
        const day = target!;
        if (leaves !== undefined) {
          rewrite(
            leaves,
            otherReel,
            withoutBulletin(otherReel, rundownId),
            'schedule.rundown-removed',
          );
        }
        const next = withBulletin(reel, day.id, rundown);
        // Handed over again as it was: a schedule that was checked stays checked.
        const same = isDeepStrictEqual(inReelOrder(next), inReelOrder(reel));
        if (!same) rewrite(day, reel, next, 'schedule.rundown-placed');
        records.push(
          this.record(caller, channelId, 'rundown.placed', {
            rundownId,
            rundownVersion,
            scheduleId: day.id,
            scheduleVersion: same ? day.version : day.version + 1,
            start: new Date(rundown.start).toISOString(),
            end: endOf(rundown.start, rundown.durationSec),
            at,
          } satisfies EventPayloads['rundown.placed']),
        );
      }
      const scheduleId = refused === undefined ? target!.id : known?.scheduleId;
      const dealt: KnownRundown = {
        id: rundownId,
        channelId,
        version: rundownVersion,
        ...(scheduleId !== undefined ? { scheduleId } : {}),
      };
      try {
        return await this.store.transaction(async (tx) => {
          if (!(await tx.markSeen(msg.id))) return 'duplicate';
          if (!(await tx.putRundown(dealt, known?.version))) throw new ChangedUnderneath();
          for (const w of writes) {
            if (!(await tx.put(w.after, w.before.version))) throw new ChangedUnderneath();
          }
          // In this order: the bulletin's item has one id, and leaves one reel before it is in another.
          for (const w of writes) await tx.replaceItems(w.after.id, w.reel);
          for (const record of records) await tx.enqueue(record);
          return refused === undefined ? 'placed' : 'refused';
        });
      } catch (err) {
        if (!(err instanceof ChangedUnderneath)) throw err;
      }
    }
    throw new Conflict(
      `the schedule of ${rundown.date} keeps changing; rundown ${rundownId} is tried again`,
    );
  }

  // --- settings (EP-33.2's machinery; settings.ts) ------------------------------------------------------

  /** `GET /settings/scheduling`: every setting, resolved, with the rows behind it. */
  async settingsView(caller: Caller): Promise<SettingsView> {
    schedulingSettingsAdmin.authorizeRead(caller);
    const [rows, configVersion] = await Promise.all([
      this.store.settings({ channelId: caller.channelId, userId: caller.userId }),
      this.store.configVersion(),
    ]);
    return schedulingSettingsAdmin.view(caller, rows, configVersion);
  }

  /** `PUT /settings/scheduling/{key}`: set one level, compare-and-set on `version`. */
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
    const scope = schedulingSettingsAdmin.scopeOf(caller, input.level, input.scopeId);
    // Read BEFORE the transaction (AGENTS.md §6): the compare-and-set catches a write in between.
    const existing = await this.store.setting(key, scope.level, scope.scopeId);
    const value = input.value as SettingValue;
    const now = this.now();
    await this.commitSetting(
      caller,
      schedulingSettingsAdmin.planSet(caller, key, scope, value, existing, version, now),
    );
    return this.settingOf(caller, key);
  }

  /** `DELETE /settings/scheduling/{key}?level=`: reset one level to inherited. */
  async resetSetting(
    caller: Caller,
    key: string,
    level: string,
    version: number | undefined,
  ): Promise<SettingView> {
    const scope = schedulingSettingsAdmin.scopeOf(caller, level);
    const existing = await this.store.setting(key, scope.level, scope.scopeId);
    const write = schedulingSettingsAdmin.planReset(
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

  private async commitSetting(caller: Caller, write: SettingWrite): Promise<void> {
    try {
      await this.store.transaction(async (tx) => {
        const configVersion = await tx.putSetting(write.row, write.ifVersion);
        await tx.enqueue(this.record(caller, caller.channelId, 'audit.recorded', write.audit));
        await tx.enqueue(
          this.record(caller, caller.channelId, 'config.changed', write.changed(configVersion)),
        );
      });
    } catch (err) {
      // Another write reached this level between the read and the commit.
      if (err instanceof StaleSetting) throw new Conflict(err.message);
      throw err;
    }
  }

  private async settingOf(caller: Caller, key: string): Promise<SettingView> {
    const one = (await this.settingsView(caller)).settings.find((v) => v.key === key);
    if (!one) throw new NotFound(`no setting "${key}" in scheduling`);
    return one;
  }

  // --- MAM's events (EP-31; approvals.ts) ---------------------------------------------------------------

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
    const system = systemCaller(envelope.channelId, envelope.correlationId);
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

  /**
   * Every edit: a new version, and a draft again whatever it was (§3.1). A sending under way goes on
   * with the reel it was made from; its end no longer says anything of this one (`settleExport`).
   */
  private bump(schedule: Schedule): Schedule {
    return {
      ...schedule,
      state: 'draft',
      version: schedule.version + 1,
      updatedAt: this.now().toISOString(),
    };
  }

  private materialize(scheduleId: string, input: ScheduleItemInput): ScheduleItem {
    const { id, ...rest } = input;
    return { id: id ?? ulid(), scheduleId, ...rest, end: endOf(input.start, input.durationSec) };
  }

  /**
   * The header row, the reel change, the domain event and the audit record: ONE transaction, and a
   * compare-and-set on the version the change was made from. Two edits at once, or an edit and a
   * send, cannot both land: the reel that goes to air is the one its version names.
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
    const records = this.changeRecords(
      caller,
      schedule,
      before,
      event,
      sideTables,
      options.action ?? (before === undefined ? 'schedule.created' : 'schedule.updated'),
    );
    await this.store.transaction(async (tx) => {
      if (!(await tx.put(schedule, options.ifVersion ?? before?.version))) {
        throw new Conflict(
          options.action === 'schedule.validated'
            ? `schedule ${schedule.id} changed while it was being validated; validate it again`
            : `schedule ${schedule.id} changed under this write; reload it and try again`,
        );
      }
      await also?.(tx);
      for (const record of [...records, ...(options.also ?? [])]) await tx.enqueue(record);
    });
  }

  /**
   * What a change to a schedule announces, and its audit record.
   *
   * `schedule.updated` carries the header's state and the item count — what an EPG feed or a panel
   * needs to know something changed — and (EP-39.4) its version and its LIVE items as they are after
   * the change, which RIM records: a recorder that follows the schedule captures them. Since EP-37.8
   * it also carries the broadcast day and its PROGRAMMES — every top-level media and live item —
   * which Integration keeps for the EPG and the schedule feeds.
   */
  private changeRecords(
    caller: Caller,
    schedule: Schedule,
    before: Schedule | undefined,
    event: { items: readonly ScheduleItem[] },
    sideTables: Delta,
    action: string,
  ): OutboxRecord[] {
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
    return [updated, this.scheduleAudit(caller, schedule, before, sideTables, action)];
  }

  /**
   * The DELTA: the header's field diff, plus whatever else the change was (`sideTables`), supplied by
   * the caller because the rows are not on the header.
   */
  private scheduleAudit(
    caller: Caller,
    schedule: Schedule,
    before: Schedule | undefined,
    sideTables: Delta,
    action: string,
  ): OutboxRecord {
    return this.record(caller, schedule.channelId, 'audit.recorded', {
      entityType: 'schedule',
      entityId: schedule.id,
      revision: schedule.version,
      action,
      origin: { service: 'scheduling' },
      delta: {
        ...delta(
          before as unknown as Record<string, unknown> | undefined,
          schedule as unknown as Record<string, unknown>,
        ),
        ...sideTables,
      },
    } satisfies EventPayloads['audit.recorded']);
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

/** Scheduling itself, acting on what another service said. */
const systemCaller = (channelId: string, correlationId?: string): Caller => ({
  userId: 'scheduling',
  channelId,
  policy: SYSTEM_POLICY,
  actorKind: 'service',
  ...(correlationId !== undefined ? { correlationId } : {}),
});

/**
 * The ids a schedule's playlist carries: the ones it has had, and new ones for what is new. Sent
 * again, a schedule is the same playlist to the playout, with what changed in it changed.
 */
function playlistGuids(
  known: ReadonlyMap<string, string>,
  items: readonly ScheduleItem[],
): { guids: PlaylistGuids; minted: Map<string, string> } {
  const minted = new Map<string, string>();
  const guidOf = (element: string): string => {
    const have = known.get(element) ?? minted.get(element);
    if (have !== undefined) return have;
    const guid = randomUUID();
    minted.set(element, guid);
    return guid;
  };
  const guids: PlaylistGuids = {
    playlist: guidOf('playlist'),
    program: guidOf('program'),
    block: guidOf('block'),
    items: new Map(items.map((i) => [i.id, guidOf(`item:${i.id}`)])),
  };
  return { guids, minted };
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

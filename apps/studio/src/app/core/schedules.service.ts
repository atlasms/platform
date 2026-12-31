import { Injectable, inject } from '@angular/core';
import { ApiClient } from './api-client.ts';
import type {
  CopyResult,
  CopyScheduleInput,
  CreateSchedule,
  ExportProfile,
  ExportRecord,
  Schedule,
  ScheduleItem,
  ScheduleItemInput,
  SchedulePage,
  ScheduleWithItems,
  ValidationReport,
} from './generated/scheduling.types.ts';
import { SchedulingOperations as ops } from './generated/scheduling.operations.ts';

/**
 * Scheduling, through the gateway (EP-20.5). Types and operations come from `generated/` —
 * projected from `docs/architecture/openapi/scheduling.yaml`.
 *
 * The one write the editor uses is `replaceItems`: the whole reel, as the editor holds it. The
 * service stores what it is given (its write path is thin — data-model §3.4); the arrangement is
 * this app's responsibility, in `editors/reel.model.ts`.
 */
@Injectable({ providedIn: 'root' })
export class SchedulesService {
  private readonly api = inject(ApiClient);

  /** The channel's program tables, newest day first; `broadcastDate` narrows to one day. */
  list(options: { broadcastDate?: string; after?: string; limit?: number } = {}) {
    return this.api.call(ops.listSchedules, { query: { ...options } }).as<SchedulePage>();
  }

  create(body: CreateSchedule) {
    return this.api.call(ops.createSchedule, { body }).as<Schedule>();
  }

  /** The header with its reel, in reel order. */
  get(id: string) {
    return this.api.call(ops.getSchedule, { params: { id } }).as<ScheduleWithItems>();
  }

  /**
   * Validate the STORED reel (EP-31) — advisory; a clean run makes a draft `validated`. A 409
   * means the schedule changed while it was being validated.
   */
  validate(id: string) {
    return this.api.call(ops.validateSchedule, { params: { id } }).as<ValidationReport>();
  }

  /**
   * Copy a range of the stored reel `id` onto another schedule, or itself (EP-31, data-model §3.7):
   * a compare-and-set on the target's `targetVersion`, so a 409 means the target changed since it
   * was read.
   */
  copy(id: string, body: CopyScheduleInput) {
    return this.api.call(ops.copySchedule, { params: { id }, body }).as<CopyResult>();
  }

  /**
   * Send the schedule, exactly as it is at `version`, to the control room the profile names
   * (EP-31.7). 202 is "being sent", not "sent": the record in the answer, or a later one from
   * `sendings`, says how it ended. A 409 with `details` names every item that keeps it off air.
   */
  sendToAir(id: string, body: { profileId: string; version: number }) {
    return this.api.call(ops.sendToAir, { params: { id }, body }).as<ExportRecord>();
  }

  /** Each time the schedule was sent, newest first, and how that ended. */
  sendings(id: string) {
    return this.api.call(ops.listScheduleExports, { params: { id } }).as<ExportRecord[]>();
  }

  /** The control rooms this channel can send to, by name (EP-31.10). */
  exportProfiles() {
    return this.api.call(ops.listExportProfiles).as<ExportProfile[]>();
  }

  /** The editor's save: the reel as given, ids kept where sent. Returns the reel as stored. */
  replaceItems(id: string, items: ScheduleItemInput[]) {
    return this.api
      .call(ops.replaceScheduleItems, { params: { id }, body: items })
      .as<ScheduleItem[]>();
  }
}

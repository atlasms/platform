// A schedule on its way to air (EP-31.7; scheduling.md §6.1, §13f)
// ◆ CORRECTNESS-CRITICAL — two reviewers and pairing; not AI-fast-tracked (DoD §7).
//
// One record per sending, kept for good: which version of which schedule, to where, who sent it, and
// how it ended. The record is made in the transaction that moves the schedule to `sending`, with the
// whole request HSM is then asked to carry out, so a crash after it loses nothing: the hand-over is
// tried again, with the same id, from what was stored.
//
//   sending   HSM is asked (`acceptedAt` unset), or has it
//   sent      HSM delivered the files and the playlist (`playout.export.completed`)
//   failed    HSM refused it, could not be reached, or gave up (`playout.export.failed`)

import { isUlid } from '@atlas/contracts';
import { ValidationError } from '@atlas/service-kit';
import type { ExportFormat } from './export-profiles.ts';

export type ExportRecordState = 'sending' | 'sent' | 'failed';

export interface ExportRecord {
  /** HSM's id for the export too. */
  id: string;
  channelId: string;
  scheduleId: string;
  /**
   * The schedule's version as this sending last wrote it. An edit moves the schedule on, and from
   * then what becomes of this sending says nothing of the schedule.
   */
  scheduleVersion: number;
  profileId: string;
  /** The profile's name and terms as they were: it may be edited or deleted since. */
  profileName: string;
  format: ExportFormat;
  destination: string;
  /** The playlist's file name at the destination. */
  playlist: string;
  itemCount: number;
  fileCount: number;
  state: ExportRecordState;
  /** When HSM took it. */
  acceptedAt?: string;
  error?: string;
  requestedBy: string;
  correlationId?: string;
  version: number;
  createdAt: string;
  updatedAt: string;
  completedAt?: string;
}

/** The record on the wire (scheduling.yaml `ExportRecord`). */
export function exportRecordView(record: ExportRecord): object {
  const { correlationId: _c, ...rest } = record;
  void _c;
  return rest;
}

export interface SendToAirInput {
  profileId: string;
  /** The version of the schedule that was looked at. */
  version: number;
}

export function parseSendToAir(body: unknown): SendToAirInput {
  if (typeof body !== 'object' || body === null || Array.isArray(body)) {
    throw new ValidationError('the body is { profileId, version }');
  }
  const { profileId, version, ...rest } = body as Record<string, unknown>;
  const unknown = Object.keys(rest);
  if (unknown.length > 0) throw new ValidationError(`${unknown.join(', ')} is not a field here`);
  if (typeof profileId !== 'string' || !isUlid(profileId)) {
    throw new ValidationError('profileId is required: an export profile');
  }
  if (typeof version !== 'number' || !Number.isInteger(version) || version < 1) {
    throw new ValidationError('version is required: the version of the schedule you read');
  }
  return { profileId, version };
}

/** A hand-over the request itself is still making is left alone this long. */
export const HAND_OVER_GRACE_MS = 30_000;
/** HSM not reached for this long: the sending has failed, and someone must know. */
export const HAND_OVER_LIMIT_MS = 10 * 60_000;

/** A few of them in full, and how many more there are: a reel can fail on every item for one cause. */
export function listed(messages: readonly string[], most = 20): string {
  const more = messages.length - most;
  return messages.slice(0, most).join('; ') + (more > 0 ? `; and ${more} more` : '');
}

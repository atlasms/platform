// The schedule store: a port with two adapters, held to one conformance suite — MAM's shape.
//
// Rows with a MATERIALIZED `start`, `duration`, `seq` and a computed `end` (data-model.md §3.6),
// indexed on (channel, broadcast day, start) and on the (start, end) range, so "what is on air at
// T" is an index hit rather than a derivation. The write path stays thin: the store persists the
// reel it is given.

import type { StoredSetting } from '@atlas/data';
import type { OutboxRecord } from '@atlas/messaging';
import type { MediaApproval } from './approvals.ts';
import type { ExportProfile } from './export-profiles.ts';
import { Conflict } from '@atlas/service-kit';
import type { RightsWindow } from './rights.ts';
import type { KnownRundown } from './rundowns.ts';
import type { Schedule, ScheduleItem } from './schedule.ts';
import type { ExportRecord } from './sending.ts';

/** An item's id is its schedule's alone. Whose the other one is, is not said. */
export class ItemElsewhere extends Conflict {
  constructor(itemId: string) {
    super(`item ${itemId} cannot be put in this schedule; leave the id out for a new item`);
  }
}

export interface ScheduleStore {
  transaction<T>(fn: (tx: ScheduleTx) => Promise<T>): Promise<T>;
  get(id: string): Promise<Schedule | undefined>;
  /** One channel's schedules, newest broadcast day first, keyset on id. */
  list(
    channelId: string,
    options: { broadcastDate?: string; after?: string; limit: number },
  ): Promise<Schedule[]>;
  byDay(channelId: string, broadcastDate: string): Promise<Schedule | undefined>;
  items(scheduleId: string): Promise<ScheduleItem[]>;
  item(scheduleId: string, itemId: string): Promise<ScheduleItem | undefined>;
  /** Items on air in a channel within a window — the control-room read (§3.6). */
  onAir(channelId: string, from: string, to: string): Promise<ScheduleItem[]>;
  /** What MAM said about these assets' approval, in this channel (EP-31). Unknown ids are absent. */
  approvals(channelId: string, assetIds: readonly string[]): Promise<MediaApproval[]>;
  /** The newest hand-off of this rundown that was dealt with (rundowns.ts). */
  rundown(id: string): Promise<KnownRundown | undefined>;
  rightsWindow(id: string): Promise<RightsWindow | undefined>;
  /**
   * A channel's rights windows for any of these assets or categories — what validation needs for
   * one reel. With neither list, every window of the channel, by validFrom.
   */
  rightsWindows(
    channelId: string,
    subjects?: { assetIds?: readonly string[]; categoryIds?: readonly string[] },
  ): Promise<RightsWindow[]>;
  exportProfile(id: string): Promise<ExportProfile | undefined>;
  /** A channel's export profiles, by name (EP-31.10). */
  exportProfiles(channelId: string): Promise<ExportProfile[]>;
  exportRecord(id: string): Promise<ExportRecord | undefined>;
  /** A schedule's sendings, newest first. */
  exportRecords(scheduleId: string, limit: number): Promise<ExportRecord[]>;
  /** Sendings HSM has not taken yet, made at or before `madeBefore`, oldest first. */
  exportsToHandOver(madeBefore: string, limit: number): Promise<ExportRecord[]>;
  /** What HSM is asked for, as JSON: the playlist and its files. Apart from the record. */
  exportRequest(id: string): Promise<string | undefined>;
  /** The ids this schedule's playlist has carried, by what they are the id of. */
  playlistGuids(scheduleId: string): Promise<Map<string, string>>;
  /** Scheduling's settings rows (EP-33.2's table) that reach a caller in this channel. */
  settings(filter: { channelId: string; userId?: string }): Promise<StoredSetting[]>;
  setting(key: string, level: string, scopeId: string): Promise<StoredSetting | undefined>;
  /** The area's config version: the sum of its rows' versions. */
  configVersion(): Promise<number>;
  close(): Promise<void>;
}

export interface ScheduleTx {
  /**
   * Write the header. With `ifVersion`, only over that version (compare-and-set): `false` means
   * someone wrote in between and nothing was written.
   */
  put(schedule: Schedule, ifVersion?: number): Promise<boolean>;
  /**
   * Replace the schedule's whole reel. Rows are deleted and re-inserted; ids are the caller's. An id
   * that another schedule has is an `ItemElsewhere`, and nothing was written.
   */
  replaceItems(scheduleId: string, items: readonly ScheduleItem[]): Promise<void>;
  /** As `replaceItems` of the one. */
  putItem(item: ScheduleItem): Promise<void>;
  /** Remove one item and — if it is a live item — its sub-schedule. */
  removeItem(scheduleId: string, itemId: string): Promise<void>;
  /** Over that version, or the first (`undefined`); `false`: another was dealt with meanwhile. */
  putRundown(rundown: KnownRundown, ifVersion: number | undefined): Promise<boolean>;
  enqueue(record: OutboxRecord): Promise<void>;
  /** The consumer's dedup mark, in the same transaction as what it applies (EP-03.3). */
  markSeen(messageId: string): Promise<boolean>;
  /** An asset's approval record, read THROUGH the transaction and locked for its update. */
  approvalForUpdate(assetId: string): Promise<MediaApproval | undefined>;
  /**
   * Write an approval record. `existed: false` inserts only — `false` back means another consumer
   * created it first, and the caller retries rather than overwrite a fact it never read.
   */
  putApproval(approval: MediaApproval, existed: boolean): Promise<boolean>;
  /** Write a window; with `ifVersion`, only over that version (`false`: someone wrote first). */
  putRightsWindow(window: RightsWindow, ifVersion?: number): Promise<boolean>;
  /** Remove a window, only at that version; `false` if it moved or is gone. */
  deleteRightsWindow(id: string, ifVersion: number): Promise<boolean>;
  /**
   * Write an export profile; with `ifVersion`, only over that version (`false`: someone wrote
   * first). A name is unique in its channel — the caller checks it; the constraint backs it.
   */
  putExportProfile(profile: ExportProfile, ifVersion?: number): Promise<boolean>;
  /** Remove a profile, only at that version; `false` if it moved or is gone. */
  deleteExportProfile(id: string, ifVersion: number): Promise<boolean>;
  insertExportRecord(record: ExportRecord, request: string): Promise<void>;
  /** Replace a record at a version; `false`: it moved. */
  putExportRecord(record: ExportRecord, ifVersion: number): Promise<boolean>;
  /** Keep ids minted for a playlist. One that is there already stays as it is. */
  putPlaylistGuids(
    schedule: { id: string; channelId: string },
    guids: ReadonlyMap<string, string>,
  ): Promise<void>;
  /** Write a settings row (compare-and-set on `ifVersion`); the area's config version after it. */
  putSetting(row: Omit<StoredSetting, 'area'>, ifVersion?: number): Promise<number>;
}

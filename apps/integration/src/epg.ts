// The EPG's read models (EP-37.8; integration-feeds.md §13.9, decided 2026-12-08: events carry the
// EPG's data). Integration builds the EPG and the schedule feeds from what it HOLDS — never by
// asking Scheduling or MAM at build time — so it keeps two copies, each from one event:
//
// - every schedule's PROGRAMMES, from `schedule.updated` (the list replaces what was held);
// - every category's path, version and the EPG fields it SETS, from `taxonomy.updated` (kind
//   `category`) — resolved nearest-wins over the paths, as MAM resolves them (data-model §2.3).
//
// Both are applied only over an OLDER version, so a redelivery or a late message never moves a copy
// back. A move is announced for the moved node only (its descendants' paths change with it), so
// every category held under the old path has that prefix rewritten — BMS's rule (bms.md §13k).
// Idempotent: the seen-mark commits with the writes. Read before the transaction, written in it.

import {
  envelopeShapeErrors,
  validatePayload,
  type Envelope,
  type EventPayloads,
} from '@atlas/contracts';
import type { Broker, Message, Subscription } from '@atlas/messaging';
import { ValidationError } from '@atlas/service-kit';
import type { IntegrationStore } from './store.ts';

/** `*` is the channel token. */
export const EPG_PATTERNS = ['atlas.*.schedule.updated', 'atlas.*.taxonomy.updated'] as const;

export type Programme = NonNullable<EventPayloads['schedule.updated']['items']>[number];

/** One schedule's programmes as Integration holds them. */
export interface EpgSchedule {
  scheduleId: string;
  channelId: string;
  broadcastDate: string;
  timezone: string;
  version: number;
  programmes: Programme[];
}

/** The EPG fields a category sets itself (MAM's EP-37.2 policies). */
export type EpgFields = NonNullable<EventPayloads['taxonomy.updated']['epg']>;

/** The web profile fields a category sets itself (MAM's EP-37.3 policies and webTarget; EP-37.10). */
export type WebFields = NonNullable<EventPayloads['taxonomy.updated']['web']>;

/** One category as Integration holds it. */
export interface EpgCategory {
  channelId: string;
  categoryId: string;
  path: string;
  /** Absent only for a descendant whose path a move rewrote before its own change arrived. */
  version?: number;
  /** EP-37.8 part 2: the category's label — the programme's title where no `epgTitle` is set. */
  label?: string;
  epg: EpgFields;
  /** EP-37.10: the web profile fields it sets. Absent on a category held from before EP-37.10. */
  web?: WebFields;
}

export type EpgOutcome = 'applied' | 'stale' | 'duplicate' | 'ignored';

export async function applyEpgEvent(store: IntegrationStore, msg: Message): Promise<EpgOutcome> {
  const shape = envelopeShapeErrors(msg.body);
  if (!shape.valid) throw new ValidationError(`message ${msg.id} is not an envelope`);
  const { type, payload } = msg.body as Envelope;
  if (type !== 'schedule.updated' && type !== 'taxonomy.updated') return 'ignored';
  const check = validatePayload(type, payload);
  if (!check.valid) {
    throw new ValidationError(
      `${type} ${msg.id} does not match its schema: ${check.errors.map((e) => `${e.path} ${e.message}`).join('; ')}`,
    );
  }
  return type === 'schedule.updated'
    ? applySchedule(store, msg.id, msg.body as Envelope<EventPayloads['schedule.updated']>)
    : applyCategory(store, msg.id, msg.body as Envelope<EventPayloads['taxonomy.updated']>);
}

async function applySchedule(
  store: IntegrationStore,
  messageId: string,
  envelope: Envelope<EventPayloads['schedule.updated']>,
): Promise<EpgOutcome> {
  const p = envelope.payload;
  // A producer from before EP-37.8 announces no programmes: there is nothing to hold.
  if (
    p.version === undefined ||
    p.items === undefined ||
    p.broadcastDate === undefined ||
    p.timezone === undefined
  ) {
    return 'ignored';
  }
  const held = await store.epgSchedule(p.scheduleId);
  if (held && held.channelId !== envelope.channelId) return 'ignored';
  if (held && held.version >= p.version) return 'stale';
  const next: EpgSchedule = {
    scheduleId: p.scheduleId,
    channelId: envelope.channelId,
    broadcastDate: p.broadcastDate,
    timezone: p.timezone,
    version: p.version,
    programmes: p.items,
  };
  return store.transaction(async (tx) => {
    if (!(await tx.markSeen(`epg:${messageId}`))) return 'duplicate';
    await tx.putEpgSchedule(next);
    return 'applied';
  });
}

async function applyCategory(
  store: IntegrationStore,
  messageId: string,
  envelope: Envelope<EventPayloads['taxonomy.updated']>,
): Promise<EpgOutcome> {
  const p = envelope.payload;
  if (p.kind !== 'category') return 'ignored';
  if (p.action !== 'deleted' && typeof p.path !== 'string') return 'ignored';
  const channelId = envelope.channelId;
  const held = await store.epgCategories(channelId);
  const mine = held.find((h) => h.categoryId === p.id);
  if (
    p.action !== 'deleted' &&
    mine?.version !== undefined &&
    p.version !== undefined &&
    p.version <= mine.version
  ) {
    return 'stale';
  }
  const writes: EpgCategory[] = [];
  const forget = p.action === 'deleted';
  if (!forget) {
    writes.push({
      channelId,
      categoryId: p.id,
      path: p.path!,
      ...(p.version !== undefined ? { version: p.version } : {}),
      ...((p.label ?? mine?.label) !== undefined ? { label: (p.label ?? mine?.label)! } : {}),
      // An event from before EP-37.8 carries no `epg`: keep what is held rather than erase it.
      epg: p.epg ?? mine?.epg ?? {},
      // Likewise `web` (EP-37.10): an older producer's event keeps what is held.
      ...((p.web ?? mine?.web) !== undefined ? { web: (p.web ?? mine?.web)! } : {}),
    });
    if (p.action === 'moved' && mine && mine.path !== p.path) {
      for (const h of held) {
        if (h.categoryId === p.id || !h.path.startsWith(mine.path)) continue;
        writes.push({ ...h, path: p.path! + h.path.slice(mine.path.length) });
      }
    }
  }
  return store.transaction(async (tx) => {
    if (!(await tx.markSeen(`epg:${messageId}`))) return 'duplicate';
    if (forget) await tx.deleteEpgCategory(channelId, p.id);
    for (const w of writes) await tx.putEpgCategory(w);
    return 'applied';
  });
}

/** The EPG fields in force at `path`: each the nearest category's that sets it (data-model §2.3). */
export function resolveEpg(categories: readonly EpgCategory[], path: string): EpgFields {
  const chain = categories
    .filter((c) => path.startsWith(c.path))
    .sort((a, b) => b.path.length - a.path.length);
  const out: EpgFields = {};
  for (const c of chain) {
    if (out.showInEpg === undefined && c.epg.showInEpg !== undefined) {
      out.showInEpg = c.epg.showInEpg;
    }
    if (out.epgTitle === undefined && c.epg.epgTitle !== undefined) out.epgTitle = c.epg.epgTitle;
    if (out.epgDescription === undefined && c.epg.epgDescription !== undefined) {
      out.epgDescription = c.epg.epgDescription;
    }
  }
  return out;
}

/**
 * The web profile a category PATH resolves to (EP-37.10; integration-feeds §13.19): each field from
 * the nearest category on the path that sets it — the way MAM resolves it (data-model §2.4).
 */
export function resolveWeb(categories: readonly EpgCategory[], path: string): WebFields {
  const chain = categories
    .filter((c) => path.startsWith(c.path))
    .sort((a, b) => b.path.length - a.path.length);
  const out: Record<string, unknown> = {};
  for (const c of chain) {
    for (const [field, value] of Object.entries(c.web ?? {})) {
      if (out[field] === undefined && value !== undefined) out[field] = value;
    }
  }
  return out as WebFields;
}

export interface EpgConsumerOptions {
  broker: Broker;
  store: IntegrationStore;
  maxAttempts?: number;
  onOutcome?: (subject: string, outcome: EpgOutcome) => void;
  onError?: (err: unknown, msg: Message) => void;
}

/** Keep the EPG's read models from every channel's schedule and taxonomy changes. */
export function startEpgConsumer(options: EpgConsumerOptions): Subscription[] {
  return EPG_PATTERNS.map((pattern) =>
    options.broker.subscribe(
      pattern,
      async (msg) => {
        try {
          options.onOutcome?.(msg.subject, await applyEpgEvent(options.store, msg));
        } catch (err) {
          options.onError?.(err, msg);
          throw err;
        }
      },
      { maxAttempts: options.maxAttempts ?? 5 },
    ),
  );
}

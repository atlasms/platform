// BMS's copy of MAM's category tree (EP-34.3; bms.md §13k, decided 2026-12-06): a flow scoped to a
// category takes its whole subtree, which needs paths — and categories move. MAM announces every
// category write as `taxonomy.updated` (kind `category`) with the category's path and version; this
// keeps each channel's id → path map from it.
//
// - created / updated / deprecated: the path, unless what is held is already newer (`version`);
// - moved: MAM announces the MOVED node only (its descendants' paths change with it), so every
//   category held under the old path has that prefix rewritten to the new one;
// - deleted: forgotten.
//
// Idempotent: the seen-mark commits with the writes. Read before the transaction, written in it
// (AGENTS.md §6) — two moves racing in one channel are MAM's to serialize, not this copy's.

import { envelopeShapeErrors, type Envelope, type EventPayloads } from '@atlas/contracts';
import type { Message } from '@atlas/messaging';
import { ValidationError } from '@atlas/service-kit';
import type { CategoryPath, WorkflowStore } from './store.ts';

/** Every channel's taxonomy changes — `*` is the channel token. */
export const TAXONOMY_UPDATED_PATTERN = 'atlas.*.taxonomy.updated';

export type CategoryOutcome = 'applied' | 'stale' | 'duplicate' | 'ignored';

export async function applyCategoryEvent(
  store: WorkflowStore,
  msg: Message,
): Promise<CategoryOutcome> {
  const shape = envelopeShapeErrors(msg.body);
  if (!shape.valid) throw new ValidationError(`message ${msg.id} is not an envelope`);
  const envelope = msg.body as Envelope<EventPayloads['taxonomy.updated']>;
  const p = envelope.payload;
  if (p.kind !== 'category') return 'ignored';
  if (p.action !== 'deleted' && typeof p.path !== 'string') return 'ignored';
  const channelId = envelope.channelId;
  const held = await store.categoryPaths(channelId);
  const mine = held.find((h) => h.categoryId === p.id);
  if (
    p.action !== 'deleted' &&
    mine?.version !== undefined &&
    p.version !== undefined &&
    p.version <= mine.version
  ) {
    return 'stale';
  }

  const writes: CategoryPath[] = [];
  let forget = false;
  if (p.action === 'deleted') {
    forget = true;
  } else {
    writes.push({
      channelId,
      categoryId: p.id,
      path: p.path!,
      ...(p.version !== undefined ? { version: p.version } : {}),
    });
    if (p.action === 'moved' && mine && mine.path !== p.path) {
      for (const h of held) {
        if (h.categoryId === p.id || !h.path.startsWith(mine.path)) continue;
        writes.push({ ...h, path: p.path + h.path.slice(mine.path.length) });
      }
    }
  }
  let outcome: CategoryOutcome = 'applied';
  await store.transaction(async (tx) => {
    if (!(await tx.markSeen(`taxonomy:${msg.id}`))) {
      outcome = 'duplicate';
      return;
    }
    if (forget) await tx.deleteCategoryPath(channelId, p.id);
    for (const w of writes) await tx.putCategoryPath(w);
  });
  return outcome;
}

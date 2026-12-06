// EP-34.2 (decided 2026-12-06) — ingest carries a category: an upload, a watch folder or a recorder
// may name the category its assets are filed in (and that selects their workflow, EP-34.3). Filing
// an asset in a category is an `asset:write` in its subtree, which only MAM can judge — RIM knows a
// category id, never its path. So before any bytes (an upload's start, a watcher or recorder saved)
// RIM ASKS MAM, signed with a READ key (`mam-read-keys`, ADR-0008):
// `POST /internal/v1/ingest-category`. MAM answers from the category and from the person's own IAM
// policy; RIM relays a no as MAM said it (403 / 422) and MAM away as a 503 — never as a yes.

import {
  Forbidden,
  INTERNAL_SIGNATURE_HEADER,
  signInternal,
  Unavailable,
  ValidationError,
} from '@atlas/service-kit';

export interface CategoryCheck {
  /** Resolves when `userId` may file ingested assets in `categoryId` of `channelId`; throws else. */
  check(channelId: string, categoryId: string, userId: string): Promise<void>;
}

const PATH = '/internal/v1/ingest-category';

export function mamCategoryCheck(options: {
  origin: string;
  /** The first of `mam-read-keys`. */
  key: string;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
  /** Why MAM could not be asked — the log's; the caller sees a 503. */
  onUnavailable?: (err: unknown) => void;
}): CategoryCheck {
  const doFetch = options.fetchImpl ?? fetch;
  return {
    async check(channelId, categoryId, userId) {
      const body = JSON.stringify({ channelId, categoryId, userId });
      let res: Response;
      try {
        res = await doFetch(new URL(PATH, options.origin), {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            [INTERNAL_SIGNATURE_HEADER]: signInternal(options.key, {
              method: 'POST',
              path: PATH,
              body,
            }),
          },
          body,
          signal: AbortSignal.timeout(options.timeoutMs ?? 5_000),
        });
      } catch (err) {
        options.onUnavailable?.(err);
        throw new Unavailable('the category cannot be checked now; try again');
      }
      if (res.status === 204) return;
      const problem = (await res.json().catch(() => ({}))) as { message?: unknown };
      const said = typeof problem.message === 'string' ? problem.message : undefined;
      if (res.status === 403) {
        throw new Forbidden(said ?? `you may not file assets in category ${categoryId}`);
      }
      if (res.status === 422) {
        throw new ValidationError(said ?? `categoryId ${categoryId} takes no media here`);
      }
      options.onUnavailable?.(new Error(`MAM ingest-category: ${res.status} ${said ?? ''}`));
      throw new Unavailable('the category cannot be checked now; try again');
    },
  };
}

/** For the suites: a fixed answer per `categoryId|userId`; anything else is MAM's 422. */
export function fakeCategoryCheck(
  answers: Record<string, 'yes' | 'forbidden'> = {},
): CategoryCheck & { asked: Array<[string, string, string]> } {
  const asked: Array<[string, string, string]> = [];
  return {
    asked,
    async check(channelId, categoryId, userId) {
      asked.push([channelId, categoryId, userId]);
      const answer = answers[`${categoryId}|${userId}`] ?? answers[categoryId];
      if (answer === 'yes') return;
      if (answer === 'forbidden') {
        throw new Forbidden(`${userId} may not file assets in ${categoryId}`);
      }
      throw new ValidationError(`categoryId ${categoryId} names no category of this channel`);
    },
  };
}

import { HttpErrorResponse } from '@angular/common/http';
import type { HandoffProblem } from './generated/newsroom.types.ts';

/**
 * Why Newsroom refused a write (newsroom.md §4):
 * - `stale`: somebody changed it since it was read. Reading it again is the way on.
 * - `problems`: a bulletin that cannot be handed over, with everything in its way.
 * - `elsewhere`: a story that is in another rundown by now.
 * - `gone`: it was deleted.
 * - `message`: anything else, in the service's own words, or null when there are none.
 */
export type NewsroomRefusal =
  | { readonly kind: 'stale' }
  | { readonly kind: 'problems'; readonly problems: readonly HandoffProblem[] }
  | { readonly kind: 'elsewhere'; readonly storyId: string; readonly rundownId: string }
  | { readonly kind: 'gone' }
  | { readonly kind: 'message'; readonly message: string | null };

export function newsroomRefusal(err: unknown): NewsroomRefusal {
  if (!(err instanceof HttpErrorResponse)) return { kind: 'message', message: null };
  const body = (typeof err.error === 'object' && err.error !== null ? err.error : {}) as {
    message?: unknown;
    details?: unknown;
  };
  if (err.status === 404) return { kind: 'gone' };
  if (err.status === 409) {
    const d = (body.details ?? {}) as {
      problems?: unknown;
      version?: unknown;
      storyId?: unknown;
      rundownId?: unknown;
    };
    if (Array.isArray(d.problems)) {
      return { kind: 'problems', problems: d.problems as HandoffProblem[] };
    }
    if (typeof d.rundownId === 'string' && typeof d.storyId === 'string') {
      return { kind: 'elsewhere', storyId: d.storyId, rundownId: d.rundownId };
    }
    if (typeof d.version === 'number') return { kind: 'stale' };
  }
  return { kind: 'message', message: typeof body.message === 'string' ? body.message : null };
}

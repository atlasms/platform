import { HttpErrorResponse } from '@angular/common/http';
import type { HandoffProblem, Paragraph } from './generated/newsroom.types.ts';

/**
 * Why Newsroom refused a write (newsroom.md §4):
 * - `stale`: somebody changed it since it was read. Reading it again is the way on.
 * - `script`: the script was changed since it was read, by whoever passes the story to Ready.
 * - `changed`: a paragraph somebody changed, with the paragraph as it is now.
 * - `problems`: a bulletin that cannot be handed over, with everything in its way.
 * - `elsewhere`: a story that is in another rundown by now.
 * - `used`: a wire that a story was made from already, with that story.
 * - `gone`: it was deleted.
 * - `message`: anything else, in the service's own words, or null when there are none.
 */
export type NewsroomRefusal =
  | { readonly kind: 'stale' }
  | { readonly kind: 'script' }
  | { readonly kind: 'changed'; readonly current: Paragraph }
  | { readonly kind: 'problems'; readonly problems: readonly HandoffProblem[] }
  | { readonly kind: 'elsewhere'; readonly storyId: string; readonly rundownId: string }
  | { readonly kind: 'used'; readonly storyId: string }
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
      current?: unknown;
      scriptVersion?: unknown;
      problems?: unknown;
      version?: unknown;
      storyId?: unknown;
      rundownId?: unknown;
    };
    if (typeof d.current === 'object' && d.current !== null) {
      return { kind: 'changed', current: d.current as Paragraph };
    }
    if (Array.isArray(d.problems)) {
      return { kind: 'problems', problems: d.problems as HandoffProblem[] };
    }
    if (typeof d.rundownId === 'string' && typeof d.storyId === 'string') {
      return { kind: 'elsewhere', storyId: d.storyId, rundownId: d.rundownId };
    }
    if (typeof d.storyId === 'string') return { kind: 'used', storyId: d.storyId };
    if (typeof d.scriptVersion === 'number') return { kind: 'script' };
    if (typeof d.version === 'number') return { kind: 'stale' };
  }
  return { kind: 'message', message: typeof body.message === 'string' ? body.message : null };
}

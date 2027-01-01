import { HttpErrorResponse } from '@angular/common/http';
import type {
  ExportRecord,
  Schedule,
  ValidationIssue,
} from '../core/generated/scheduling.types.ts';
import { wordsOf } from '../core/refusals.ts';

/** One reason a schedule may not be sent, and the item it is about when it is about one. */
export interface Fault {
  readonly itemId?: string;
  readonly text: string;
  /** In the person's own language: it runs the page's way, where a service's English never does. */
  readonly translated?: true;
}

/**
 * Why Scheduling refused to send:
 * - `stale` — the schedule moved on since it was read here;
 * - `faults` — items that keep it off air, every one of them named;
 * - `message` — anything else, in the service's own words.
 */
export type Refusal =
  | { readonly kind: 'stale' }
  | { readonly kind: 'faults'; readonly faults: readonly Fault[] }
  | { readonly kind: 'message'; readonly message: string | null };

/** What the air gate says of an item it stops (scheduling.md §13d): a reason, and no sentence. */
export interface Blocked {
  readonly itemId: string;
  readonly reason: string;
  readonly start: string;
}

/**
 * What a refused `POST /schedules/{id}/send-to-air` says (scheduling.md §13f). A 409 about items
 * carries them in `details`, under a name for each check: `issues` from validation, `problems` from
 * the playlist's serializer, `blocked` from the air gate. The message holds the same reasons, cut
 * short after a few; `details` holds them all, so the list is read from there. Only the air gate
 * sends reasons without words, which `say` puts into the person's language.
 */
export function refusalOf(err: unknown, say: (blocked: Blocked) => string): Refusal {
  const body =
    err instanceof HttpErrorResponse && typeof err.error === 'object' && err.error !== null
      ? (err.error as { message?: unknown; detail?: unknown; details?: unknown })
      : {};
  const details = (body.details ?? {}) as {
    issues?: ValidationIssue[];
    problems?: { itemId?: string; message: string }[];
    blocked?: Blocked[];
  };
  const faults: Fault[] = [
    ...listOf(details.issues).map((i) => fault(i.itemId, i.message)),
    ...listOf(details.problems).map((p) => fault(p.itemId, p.message)),
    ...listOf(details.blocked).map(
      (b) => ({ itemId: b.itemId, text: say(b), translated: true }) as const,
    ),
  ];
  if (faults.length > 0) return { kind: 'faults', faults };
  const message = [body.message, body.detail].find((m): m is string => typeof m === 'string');
  if (err instanceof HttpErrorResponse && err.status === 409 && /reload it/.test(wordsOf(err))) {
    return { kind: 'stale' };
  }
  return { kind: 'message', message: message ?? null };
}

const listOf = <T>(value: T[] | undefined): T[] => (Array.isArray(value) ? value : []);

const fault = (itemId: string | undefined, text: string): Fault =>
  itemId === undefined ? { text } : { itemId, text };

/**
 * The sending the control room last received, when the schedule is no longer that one — so the
 * screen can say that what airs is not what is shown. `scheduleVersion` is the schedule as that
 * sending left it; any other version was edited, or sent again, since.
 *
 * Nothing while a sending is under way: what the control room has is about to change.
 */
export function outdatedDelivery(
  schedule: Schedule,
  sendings: readonly ExportRecord[],
): ExportRecord | null {
  if (schedule.state === 'sending') return null;
  const last = sendings.find((s) => s.state === 'sent');
  return last && last.scheduleVersion !== schedule.version ? last : null;
}

/** How a sending ended, as HSM announced it (`playout.export.completed` and `.failed`). */
export type Ending = Pick<ExportRecord, 'state' | 'error'>;

/**
 * The sendings, with the endings heard live laid over the ones still `sending`. Scheduling hears
 * the same announcement as Studio, at its own pace, so a list read just after may not have it yet.
 */
export function withEndings(
  sendings: readonly ExportRecord[],
  endings: ReadonlyMap<string, Ending>,
): ExportRecord[] {
  return sendings.map((s) => {
    const ending = s.state === 'sending' ? endings.get(s.id) : undefined;
    return ending ? { ...s, ...ending } : s;
  });
}

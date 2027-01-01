import { HttpErrorResponse } from '@angular/common/http';

/** A service's refusal as a screen gets it; `rules` in `rest` is one translated (refusals.ts). */
export const refusal = (status: number, message: string, rest: object = {}): HttpErrorResponse =>
  new HttpErrorResponse({ status, error: { code: 'X', message, ...rest } });

/** What an `<atlas-failure>` in `root` says, or null when there is none. */
export function failureIn(root: HTMLElement): { what: string; why: string[] } | null {
  const shown = root.querySelector('atlas-failure[role="alert"]');
  if (!shown) return null;
  return {
    what: shown.querySelector('p')!.textContent!,
    why: [...shown.querySelectorAll('li')].map((li) => li.textContent!),
  };
}

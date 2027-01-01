import { DOCUMENT } from '@angular/common';
import { DestroyRef, inject, Injectable, signal } from '@angular/core';

/** Below 600px: a small window, or an ordinary one at 400% zoom (WCAG 1.4.10 measures at 320px). */
export const NARROW = '(max-width: 599.98px)';

/**
 * How wide the window is, as far as the layout asks (EP-45.9): when it is `narrow` the workbench
 * shows one thing at a time — the side bar over the editor, one editor group — instead of columns
 * side by side. The styles follow the same signal, as a class, so there is one breakpoint and the
 * focus handling can never disagree with what is drawn.
 */
@Injectable({ providedIn: 'root' })
export class Viewport {
  private readonly query = inject(DOCUMENT).defaultView?.matchMedia?.(NARROW);
  private readonly _narrow = signal(this.query?.matches ?? false);
  readonly narrow = this._narrow.asReadonly();

  constructor() {
    const query = this.query;
    if (!query) return;
    const changed = (): void => this._narrow.set(query.matches);
    query.addEventListener('change', changed);
    inject(DestroyRef).onDestroy(() => query.removeEventListener('change', changed));
  }
}

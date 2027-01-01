import { computed, Injectable, signal } from '@angular/core';
import { Subject } from 'rxjs';

/**
 * Live updates held still at the person's word (EP-45.10, WCAG 2.2.2).
 *
 * While it is on, nothing on screen changes by itself: no event reaches a screen, and nothing is
 * read again on a timer. What the person does is still answered as always. What is held back is not
 * kept: `resumed$` has every screen read what it shows, as after a reconnect, which is less work
 * than an hour's events and cannot leave a screen half way.
 *
 * It is not remembered: a reload and a sign-in start live. A Studio that came up silent the next
 * morning would show an operator yesterday's queue. And `since` is there to be shown, because a
 * screen that stands still looks like one where nothing happens.
 */
@Injectable({ providedIn: 'root' })
export class LivePause {
  private readonly _since = signal<string | null>(null);
  /** The moment, as ISO text. */
  readonly since = this._since.asReadonly();
  readonly on = computed(() => this._since() !== null);

  /** Updates go on: read what you show. */
  readonly resumed$ = new Subject<void>();

  pause(): void {
    if (!this.on()) this._since.set(new Date().toISOString());
  }

  resume(): void {
    if (!this.on()) return;
    this._since.set(null);
    this.resumed$.next();
  }

  /** The session ended. Nobody is there to catch up, and the next person starts live. */
  clear(): void {
    this._since.set(null);
  }
}

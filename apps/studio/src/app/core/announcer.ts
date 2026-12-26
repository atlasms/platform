import { Injectable, effect, inject, signal, untracked, type EffectRef } from '@angular/core';

/**
 * What a screen reader is told when something finishes without moving focus (EP-45.4, WCAG 4.1.3):
 * a save, a publish, a copy.
 *
 * A live region speaks a CHANGE to its text, and only once it is already in the page. A
 * `role="status"` element that an `@if` inserts together with its text is, to most screen readers,
 * a new element, not a change, and they say nothing. So the workbench renders one region that
 * is always there (`<div class="sr-only" role="status">`), and a screen only hands it the words.
 *
 * Errors are not sent here: they stay `role="alert"`. An alert is the one role that screen readers
 * announce when it is inserted, and it interrupts, which an error should.
 */
@Injectable({ providedIn: 'root' })
export class Announcer {
  private readonly text = signal('');

  /** The region's text. The workbench shows it; a spec reads it. */
  readonly message = this.text.asReadonly();

  /**
   * Says `text`. The same words twice ("Saved.", then "Saved." again on the next save) are still
   * a change: the second is told apart by a trailing no-break space, which nothing reads aloud.
   */
  say(text: string): void {
    if (text === '') return;
    this.text.set(this.text() === text ? `${text}\u00a0` : text);
  }
}

/**
 * Says whatever `source` gives, each time it changes to some text: a screen's visible notice
 * (`notice()`, a `saved()` message) is spoken through the workbench's region rather than its own.
 * Call it in a field initializer, where `inject` and `effect` work; it returns the effect.
 */
export function announce(source: () => string | null | undefined): EffectRef {
  const announcer = inject(Announcer);
  return effect(() => {
    const text = source();
    // Untracked: say() reads the region's text, and an effect that read it would run again on
    // every other screen's announcement and repeat its own.
    if (text) untracked(() => announcer.say(text));
  });
}

import { ChangeDetectionStrategy, Component, input } from '@angular/core';
import { rulesOf, wordsOf } from './refusals.ts';

/** What could not be done, and every reason the service gave: none when it never answered. */
export interface Failure {
  readonly what: string;
  readonly why: readonly string[];
}

export function failureOf(err: unknown, what: string): Failure {
  const why = wordsOf(err) === '' ? [] : rulesOf(err, what).map((rule) => rule.text);
  return { what, why: [...new Set(why)] };
}

/**
 * A failed action, said whole (EP-45.14, WCAG 3.3.1): what failed, and why. The first is Studio's
 * to say, because a service's reason can be as short as `schedule 01K…`; the second is the
 * service's, already in the reader's language (refusals.ts).
 *
 * ```html
 * @if (error(); as failure) {
 *   <atlas-failure class="message error" [failure]="failure" />
 * }
 * ```
 *
 * For an action, not a read: what could not be loaded is a network's or a permission's doing, and
 * the service's words add nothing a person can act on. Its `why` is empty.
 *
 * It is an alert, so render it only while there is something to say. How it looks is its class's:
 * `message error` for the box over an editor, `error` for a line in a pane.
 */
@Component({
  selector: 'atlas-failure',
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: { role: 'alert' },
  // One child: `.message` is a flex row, and the reasons go under the sentence.
  template: `
    <div>
      <p>{{ failure().what }}</p>
      @if (failure().why.length > 0) {
        <ul>
          @for (reason of failure().why; track reason) {
            <li>{{ reason }}</li>
          }
        </ul>
      }
    </div>
  `,
  styles: `
    :host {
      display: block;
    }
    p,
    ul {
      margin: 0;
      overflow-wrap: anywhere;
    }
    ul {
      margin-block-start: var(--spacing-size40);
      padding-inline-start: var(--spacing-size160);
    }
  `,
})
export class FailureMessage {
  readonly failure = input.required<Failure>();
}

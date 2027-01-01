import { ChangeDetectionStrategy, Component, input } from '@angular/core';
import type { ContentSource } from '../core/content-language.ts';
import { ContentText } from '../core/content-text.directive.ts';

let forms = 0;

/**
 * A form's id that is unique in the document, for the header's Save button: it sits in the header,
 * outside the form, and is tied to it by `form="…"` — so Save still submits the form, and Enter in a
 * field still saves. Two tabs of one editor are in the DOM at once, which is why it cannot be a
 * literal.
 */
export function formId(): string {
  forms += 1;
  return `atlas-form-${forms}`;
}

/**
 * The head of a form editor (issue 768, studio-frontend §5.3): sticky over the form as it scrolls,
 * it names the item and holds the editor's actions. On the first line the title, the item's key or
 * path, the projected state tags (`.tag`) and the version; at the end, everything else projected —
 * Save, Revert and the editor's other actions, Save first.
 *
 * It spans the editor's padding (`--editor-padding` on the host). An editor that fills its tab
 * edge to edge — the workflow designer — sets `--editor-head-inset` (the header's own inline
 * padding) and `--editor-head-gap` (the space under it) instead.
 */
@Component({
  selector: 'atlas-editor-header',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [ContentText],
  template: `
    <div class="name">
      <h2 [atlasText]="headingText()">{{ heading() }}</h2>
      @if (path()) {
        <code class="path" dir="ltr">{{ path() }}</code>
      }
      <ng-content select=".tag" />
      @if (version() !== null && version() !== undefined) {
        <span class="version">v{{ version() }}</span>
      }
    </div>
    <div class="actions">
      <ng-content />
    </div>
  `,
  styles: `
    :host {
      position: sticky;
      inset-block-start: 0;
      z-index: 1;
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      gap: var(--spacing-size40) var(--spacing-size120);
      margin-inline: calc(-1 * var(--editor-padding, 0px));
      margin-block-end: var(--editor-head-gap, var(--spacing-size120));
      padding: var(--spacing-size80) var(--editor-head-inset, var(--editor-padding, 0px));
      border-block-end: var(--size-stroke) solid var(--color-border);
      background: var(--color-bg);
    }
    /* In a short window, 400% zoom on a laptop, it would cover half of the form: it scrolls away. */
    @media (max-height: 400px) {
      :host {
        position: static;
      }
    }
    .name {
      display: flex;
      flex: 1 1 16rem;
      flex-wrap: wrap;
      align-items: baseline;
      gap: var(--spacing-size80);
      min-inline-size: 0;
    }
    h2 {
      margin: 0;
      overflow-wrap: anywhere;
    }
    .path,
    .version {
      font-size: var(--font-size-body2);
      color: var(--color-fg-muted);
    }
    .path {
      padding: 0;
      background: none;
      overflow-wrap: anywhere;
    }
    .actions {
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      gap: var(--spacing-size80);
    }
    .actions:empty {
      display: none;
    }
  `,
})
export class EditorHeader {
  /** What the item is called. */
  readonly heading = input.required<string>();
  /** Whose text that is (EP-45.11), when it is the customer's prose: a title, not a name. */
  readonly headingText = input<ContentSource>(false);
  /** Its key or path, in the reading direction of code — left to right in every locale. */
  readonly path = input<string | null | undefined>(null);
  /** The version the form was read at, shown as `v3`; null for an item that has none. */
  readonly version = input<number | null | undefined>(null);
}

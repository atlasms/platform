import { ChangeDetectionStrategy, Component, computed, inject, input, output } from '@angular/core';
import type { ContentSource } from '../core/content-language.ts';
import { ContentText } from '../core/content-text.directive.ts';
import type { Asset } from '../core/generated/mam.types.ts';
import { LocaleService } from '../core/locale.service.ts';

/**
 * Where an asset field's value came from (EP-27.5, FR-MAM-8; mam.md §13u), shown under the field.
 *
 * - A value a PERSON set says nothing — that is the ordinary case.
 * - A measured or AI value says so (`From the media file`, `Suggested by AI · 82%`), with who and when
 *   in its tooltip.
 * - A value MAM held beside a person's — it never writes over one — is offered: *Use this* puts it in
 *   the form (the editor's save is what takes it, and saving settles it); *Dismiss* drops it.
 *   Both are offered only to someone who may edit the field; MAM decides either way.
 */
@Component({
  selector: 'atlas-field-origin',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [ContentText],
  template: `
    @if (origin(); as o) {
      <p class="origin" [title]="o.by + ' · ' + o.at">{{ label(o.source, o.confidence) }}</p>
    }
    @if (held(); as h) {
      <p class="held" role="status" [title]="h.by + ' · ' + h.at">
        <span
          >{{ label(h.source, h.confidence) }}:
          <strong [atlasText]="text()">{{ show(h.value) }}</strong></span
        >
        @if (canEdit()) {
          <button type="button" (click)="use.emit(h.value)">
            {{ locale.t('provenance.use') }}
          </button>
          <button type="button" (click)="dismiss.emit()">
            {{ locale.t('provenance.dismiss') }}
          </button>
        }
      </p>
    }
  `,
  styles: `
    /* Under its field, in the form's control column (.fields, issue 768). */
    :host {
      display: block;
      grid-column: control;
      margin-block-start: calc(2px - var(--spacing-size100));
    }
    :host:empty {
      display: none;
    }
    p {
      margin: 0;
      font-size: 0.85em;
      color: var(--color-fg-muted);
    }
    .held {
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      gap: var(--spacing-size80);
      padding: var(--spacing-size40) var(--spacing-size80);
      border-radius: var(--radius-small);
      background: var(--color-info-bg);
      color: var(--color-fg);
    }
  `,
})
export class FieldOrigin {
  protected readonly locale = inject(LocaleService);

  readonly asset = input.required<Asset>();
  readonly field = input.required<string>();
  readonly canEdit = input(false);
  /** The held value, to be put in the form. */
  readonly use = output<unknown>();
  readonly dismiss = output<void>();

  /** The field's provenance, when it is not a person's. */
  protected readonly origin = computed(() => {
    const p = this.asset().provenance?.[this.field()];
    return p && p.source !== 'user' ? p : undefined;
  });

  protected readonly held = computed(() => this.asset().derived?.[this.field()]);
  /** A title or a description offered is in the asset's language; a duration is in none. */
  protected readonly text = computed<ContentSource>(() =>
    ['title', 'description'].includes(this.field()) ? this.asset() : false,
  );

  protected label(source: string, confidence?: number): string {
    const text = this.locale.t(`provenance.${source}`);
    return confidence === undefined ? text : `${text} · ${Math.round(confidence * 100)}%`;
  }

  protected show(value: unknown): string {
    return typeof value === 'string' || typeof value === 'number'
      ? String(value)
      : JSON.stringify(value);
  }
}

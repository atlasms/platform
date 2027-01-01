import { ChangeDetectionStrategy, Component, computed, inject, input } from '@angular/core';
import { Num, When } from '../core/format.pipes.ts';
import type { WireItem } from '../core/generated/newsroom.types.ts';
import { LocaleService } from '../core/locale.service.ts';

/** A wire as the agency sent it (EP-38.10): where it is from, what holds it back, and its text. */
@Component({
  selector: 'atlas-wire-text',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [Num, When],
  template: `
    <h4 dir="auto" [attr.lang]="wire().language ?? null">{{ wire().headline }}</h4>
    @if (held(); as until) {
      <p class="warning-text held">
        <span class="codicon codicon-warning" aria-hidden="true"></span>
        {{ locale.t('story.embargo') }} {{ until | when }}
      </p>
    }
    <dl>
      <dt>{{ locale.t('wires.feed') }}</dt>
      <dd>
        <bdi>{{ wire().sourceName ?? wire().source }}</bdi>
      </dd>
      @if (wire().publishedAt; as at) {
        <dt>{{ locale.t('wires.published') }}</dt>
        <dd>{{ at | when }}</dd>
      }
      <dt>{{ locale.t('wires.received') }}</dt>
      <dd>{{ wire().receivedAt | when }}</dd>
      @if (wire().urgency; as n) {
        <dt>{{ locale.t('wires.urgency') }}</dt>
        <dd>{{ n | num }}</dd>
      }
      @if (wire().itemId; as id) {
        <dt>{{ locale.t('wires.itemId') }}</dt>
        <dd>
          <code>{{ id }}</code>
        </dd>
      }
    </dl>
    @if (wire().body; as body) {
      <p class="text" dir="auto" [attr.lang]="wire().language ?? null">{{ body }}</p>
    } @else {
      <p class="muted">{{ locale.t('wires.noText') }}</p>
    }
  `,
  styles: `
    :host {
      display: grid;
      gap: var(--spacing-size80);
      min-inline-size: 0;
    }
    h4,
    p,
    dl,
    dd {
      margin: 0;
      overflow-wrap: anywhere;
    }
    h4 {
      font-size: var(--font-size-body1);
      font-weight: 600;
    }
    dl {
      display: grid;
      grid-template-columns: auto 1fr;
      gap: 2px var(--spacing-size120);
      font-size: var(--font-size-body2);
    }
    dt,
    .muted {
      color: var(--color-fg-muted);
    }
    .text {
      line-height: 1.6;
      white-space: pre-wrap;
    }
  `,
})
export class WireText {
  readonly wire = input.required<WireItem>();
  protected readonly locale = inject(LocaleService);

  /** Until when it is held back; nothing once that has passed. */
  protected readonly held = computed(() => {
    const until = this.wire().embargoUntil;
    return until !== undefined && Date.parse(until) > Date.now() ? until : null;
  });
}

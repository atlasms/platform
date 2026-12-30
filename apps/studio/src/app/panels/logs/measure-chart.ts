import { ChangeDetectionStrategy, Component, computed, inject, input, signal } from '@angular/core';
import { LocaleService } from '../../core/locale.service.ts';
import { formatWhen } from '../../core/format.ts';
import { axisOf, formatMeasure, type Unit } from './report.model.ts';

export interface Point {
  /** The bucket's start. */
  readonly start: string;
  readonly value: number | null;
}

/**
 * One measure over a period (EP-41.4): its total, and a column for each hour or day. One measure is
 * one chart in one colour, since measures differ in unit and an axis has one; the title says what
 * the columns are, so there is no legend and nothing is told by colour alone.
 *
 * The bucket under the pointer is read out beside its column. By keyboard the plot is one tab stop,
 * a slider over the buckets whose spoken value is that same reading, so ninety days are not ninety
 * stops. Everything here is also in the report's table.
 *
 * Laid out in the text's direction, so in Arabic and Persian time runs from the right, as the rest
 * of the page reads.
 */
@Component({
  selector: 'atlas-measure-chart',
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    <figure>
      <figcaption>
        <span class="name">{{ label() }}</span>
        <span class="total">{{ write(total()) }}</span>
      </figcaption>
      @if (axis(); as a) {
        <div class="chart">
          <div class="ticks" aria-hidden="true">
            @for (t of a.ticks; track t.value) {
              <span [style.inset-block-end.%]="(t.value / a.max) * 100">{{ t.label }}</span>
            }
          </div>
          <div
            class="plot"
            role="slider"
            tabindex="0"
            [attr.aria-label]="label()"
            aria-valuemin="1"
            [attr.aria-valuemax]="points().length"
            [attr.aria-valuenow]="(at() ?? points().length - 1) + 1"
            [attr.aria-valuetext]="reading(at() ?? points().length - 1)"
            (keydown)="onKey($event)"
            (focus)="at.set(at() ?? points().length - 1)"
            (blur)="at.set(null)"
            (pointerleave)="at.set(null)"
          >
            @for (t of a.ticks; track t.value) {
              <span class="line" [style.inset-block-end.%]="(t.value / a.max) * 100"></span>
            }
            @for (p of points(); track p.start; let i = $index) {
              <span class="slot" [class.at]="i === at()" (pointerenter)="at.set(i)">
                @if (p.value) {
                  <span class="column" [style.block-size.%]="(p.value / a.max) * 100"></span>
                }
              </span>
            }
            @if (at() !== null) {
              <span
                class="reading"
                aria-hidden="true"
                [class.end]="at()! >= points().length / 2"
                [style.--at.%]="((at()! + 0.5) / points().length) * 100"
              >
                <strong>{{ write(points()[at()!]?.value) }}</strong>
                <span>{{ when(at()!) }}</span>
              </span>
            }
          </div>
          <div class="dates" aria-hidden="true">
            <span>{{ date(0) }}</span>
            <span>{{ date(points().length - 1) }}</span>
          </div>
        </div>
      } @else {
        <p class="muted none">{{ locale.t('reports.noneInPeriod') }}</p>
      }
    </figure>
  `,
  styles: `
    figure {
      margin: 0;
      padding: var(--spacing-size120);
      border: var(--size-stroke) solid var(--color-border);
      border-radius: 4px;
      block-size: 100%;
      box-sizing: border-box;
    }
    figcaption {
      display: grid;
      gap: 2px;
      margin-block-end: var(--spacing-size120);
    }
    .name {
      color: var(--color-fg-muted);
      font-size: var(--font-size-body2);
    }
    .total {
      font-size: 1.5rem;
      font-weight: 600;
      line-height: 1.2;
    }
    .chart {
      display: grid;
      grid-template: 8rem auto / auto minmax(0, 1fr);
      column-gap: var(--spacing-size80);
      font-size: var(--font-size-body2);
    }
    .ticks {
      position: relative;
      min-inline-size: 3.5rem;
      color: var(--color-fg-muted);
      font-variant-numeric: tabular-nums;
    }
    .ticks span {
      position: absolute;
      inset-inline-end: 0;
      transform: translateY(50%);
      line-height: 1;
      white-space: nowrap;
    }
    .plot {
      position: relative;
      display: flex;
      min-inline-size: 0;
    }
    .line {
      position: absolute;
      inset-inline: 0;
      /* Not the border's colour: in the high-contrast palettes that is as loud as the data. */
      border-block-end: 1px solid color-mix(in srgb, var(--color-fg-muted) 22%, transparent);
      pointer-events: none;
    }
    .slot {
      position: relative;
      flex: 1 1 0;
      min-inline-size: 0;
      display: flex;
      align-items: end;
      justify-content: center;
    }
    .column {
      /* Two pixels apart, or a third of the slot where ninety days leave three pixels each. */
      inline-size: min(max(100% - 2px, 66%), 24px);
      min-block-size: 1px;
      border-start-start-radius: min(4px, 50%);
      border-start-end-radius: min(4px, 50%);
      background: var(--color-chart-blue);
    }
    .slot.at {
      background: var(--color-bg-hover);
    }
    .reading {
      position: absolute;
      inset-block-end: calc(100% + 2px);
      inset-inline-start: var(--at);
      z-index: 1;
      display: flex;
      gap: var(--spacing-size80);
      padding: 2px var(--spacing-size80);
      border: var(--size-stroke) solid var(--color-border);
      border-radius: 4px;
      background: var(--color-bg-raised);
      white-space: nowrap;
      pointer-events: none;
    }
    .reading.end {
      inset-inline: auto calc(100% - var(--at));
    }
    .reading span {
      color: var(--color-fg-muted);
    }
    .dates {
      grid-column: 2;
      display: flex;
      justify-content: space-between;
      margin-block-start: var(--spacing-size40);
      color: var(--color-fg-muted);
    }
    /* A background is not drawn in the system's own colours unless it asks to be. */
    @media (forced-colors: active) {
      .column {
        forced-color-adjust: none;
        background: CanvasText;
      }
      .slot.at .column {
        background: Highlight;
      }
    }
  `,
})
export class MeasureChart {
  protected readonly locale = inject(LocaleService);

  readonly label = input.required<string>();
  readonly unit = input.required<Unit>();
  readonly total = input.required<number | null>();
  readonly points = input.required<readonly Point[]>();
  readonly bucket = input.required<string>();

  /** The bucket being read, by pointer or keyboard. */
  protected readonly at = signal<number | null>(null);

  /** Null when there is nothing to draw: a row of empty days is not a chart. */
  protected readonly axis = computed(() => {
    const max = Math.max(0, ...this.points().map((p) => p.value ?? 0));
    return max > 0 ? axisOf(this.locale.locale(), this.unit(), max) : null;
  });

  protected write(value: number | null | undefined): string {
    return formatMeasure(this.locale.locale(), this.unit(), value);
  }

  protected when(i: number): string {
    const style = this.bucket() === 'hour' ? 'dateTime' : 'date';
    return formatWhen(this.locale.locale(), this.points()[i]?.start, style);
  }

  protected date(i: number): string {
    const style = this.bucket() === 'hour' ? 'time' : 'dayMonth';
    return formatWhen(this.locale.locale(), this.points()[i]?.start, style);
  }

  protected reading(i: number): string {
    return `${this.when(i)}: ${this.write(this.points()[i]?.value)}`;
  }

  /** The arrows move the way they point, and time runs with the text. */
  protected onKey(event: KeyboardEvent): void {
    const last = this.points().length - 1;
    const now = this.at() ?? last;
    const forward = this.locale.direction() === 'rtl' ? 'ArrowLeft' : 'ArrowRight';
    const back = this.locale.direction() === 'rtl' ? 'ArrowRight' : 'ArrowLeft';
    const to = (
      {
        [forward]: now + 1,
        [back]: now - 1,
        ArrowUp: now + 1,
        ArrowDown: now - 1,
        PageUp: now + 7,
        PageDown: now - 7,
        Home: 0,
        End: last,
      } as Record<string, number>
    )[event.key];
    if (to === undefined) return;
    event.preventDefault();
    this.at.set(Math.min(last, Math.max(0, to)));
  }
}

import {
  ChangeDetectionStrategy,
  Component,
  computed,
  effect,
  inject,
  input,
  signal,
  untracked,
} from '@angular/core';
import type { Subscription } from 'rxjs';
import type { Report } from '../../core/generated/logging.types.ts';
import { formatWhen } from '../../core/format.ts';
import { When } from '../../core/format.pipes.ts';
import { LocaleService } from '../../core/locale.service.ts';
import { LogsService } from '../../core/logs.service.ts';
import { MeasureChart, type Point } from './measure-chart.ts';
import {
  formatMeasure,
  PERIODS,
  queryOf,
  REPORT_VIEWS,
  type Measure,
  type Period,
} from './report.model.ts';

/** Where a breakdown's keys have names already; a key without one is shown as it is. */
const KEY_LABELS: Readonly<Record<string, string>> = {
  source: 'ingest.source.',
  rendition: 'assetEditor.fileKind.',
};

/**
 * One of logging's reports (EP-41.4; `GET /reports/{name}`, `GET /metrics`): a chart for each thing
 * it measures, its breakdown, and the same numbers as a table — over one period, chosen above all of
 * them, so every number on the page is about the same days.
 *
 * The days are the browser's own. While another period loads the last one stays, faded: the page
 * does not jump, and says it is busy.
 */
@Component({
  selector: 'atlas-report-view',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [MeasureChart, When],
  template: `
    <header>
      <h2>{{ locale.t('logs.view.' + name()) }}</h2>
      <p class="muted">{{ locale.t('reports.about.' + name()) }}</p>
      <div class="controls">
        <div class="segmented" role="radiogroup" [attr.aria-label]="locale.t('reports.period')">
          @for (p of periods; track p) {
            <label>
              <input
                type="radio"
                [name]="'period-' + name()"
                [value]="p"
                [checked]="p === period()"
                (change)="period.set(p)"
              />
              {{ locale.t('reports.periods.' + p) }}
            </label>
          }
        </div>
        <button
          type="button"
          class="action codicon codicon-refresh"
          [title]="locale.t('grid.refresh')"
          [attr.aria-label]="locale.t('grid.refresh')"
          [disabled]="loading()"
          (click)="load()"
        ></button>
      </div>
    </header>
    @if (error()) {
      <p class="error" role="alert">{{ error() }}</p>
    }
    @if (report(); as r) {
      <div class="report" [class.stale]="loading()" [attr.aria-busy]="loading()">
        <div class="charts">
          @for (c of charts(); track c.key) {
            <atlas-measure-chart
              [label]="locale.t('reports.measure.' + c.key)"
              [unit]="c.unit"
              [total]="r.totals[c.key] ?? null"
              [points]="c.points"
              [bucket]="r.bucket"
            />
          }
        </div>
        @if (r.breakdown; as b) {
          <section>
            <h3>{{ locale.t('reports.by.' + b.by) }}</h3>
            @if (b.rows.length === 0) {
              <p class="muted">{{ locale.t('reports.noneInPeriod') }}</p>
            } @else {
              <div
                class="scroll"
                tabindex="0"
                role="region"
                [attr.aria-label]="locale.t('reports.by.' + b.by)"
              >
                <table class="breakdown">
                  <thead>
                    <tr>
                      <th scope="col">{{ locale.t('reports.key.' + b.by) }}</th>
                      @for (m of broken(); track m.key) {
                        <th scope="col" class="number">
                          {{ locale.t('reports.measure.' + m.key) }}
                        </th>
                      }
                      @if (b.by === 'user') {
                        <th scope="col">{{ locale.t('reports.lastAt') }}</th>
                      }
                    </tr>
                  </thead>
                  <tbody>
                    @for (row of b.rows; track row.key) {
                      <tr>
                        <th scope="row">{{ keyLabel(b.by, row.key) }}</th>
                        @for (m of broken(); track m.key; let first = $first) {
                          <td class="number">
                            @if (first) {
                              <span class="track" aria-hidden="true">
                                <span
                                  class="bar"
                                  [style.inline-size.%]="share(row.values[m.key])"
                                ></span>
                              </span>
                            }
                            <span class="value">{{ write(m, row.values[m.key]) }}</span>
                          </td>
                        }
                        @if (b.by === 'user') {
                          <td>{{ row.lastAt | when }}</td>
                        }
                      </tr>
                    }
                  </tbody>
                </table>
              </div>
            }
          </section>
        }
        <details>
          <summary>{{ locale.t('reports.asTable') }}</summary>
          <div
            class="scroll"
            tabindex="0"
            role="region"
            [attr.aria-label]="locale.t('reports.asTable')"
          >
            <table class="numbers">
              <thead>
                <tr>
                  <th scope="col">{{ locale.t('reports.bucket.' + r.bucket) }}</th>
                  @for (m of measures(); track m.key) {
                    <th scope="col" class="number">{{ locale.t('reports.measure.' + m.key) }}</th>
                  }
                </tr>
              </thead>
              <tbody>
                @for (b of r.buckets; track b.start) {
                  <tr>
                    <th scope="row">{{ bucketLabel(b.start) }}</th>
                    @for (m of measures(); track m.key) {
                      <td class="number">{{ write(m, b.values[m.key]) }}</td>
                    }
                  </tr>
                }
              </tbody>
              <tfoot>
                <tr>
                  <th scope="row">{{ locale.t('reports.wholePeriod') }}</th>
                  @for (m of measures(); track m.key) {
                    <td class="number">{{ write(m, r.totals[m.key]) }}</td>
                  }
                </tr>
              </tfoot>
            </table>
          </div>
        </details>
      </div>
    } @else if (!error()) {
      <p class="muted">{{ locale.t('admin.loading') }}</p>
    }
  `,
  styles: `
    :host {
      display: block;
      block-size: 100%;
      box-sizing: border-box;
      overflow: auto;
      padding: var(--spacing-size120) var(--spacing-size200);
    }
    h2,
    h3,
    p {
      margin: 0;
    }
    h2 {
      font-size: var(--font-size-heading3);
    }
    h3 {
      margin-block-end: var(--spacing-size80);
      font-size: var(--font-size-label1);
    }
    .controls {
      display: flex;
      align-items: center;
      gap: var(--spacing-size80);
      margin-block: var(--spacing-size120);
    }
    .report {
      display: grid;
      /* Not as wide as a table in it asks for: each scrolls in its own region. */
      grid-template-columns: minmax(0, 1fr);
      gap: var(--spacing-size200);
    }
    .stale {
      opacity: 0.5;
    }
    .charts {
      display: grid;
      grid-template-columns: repeat(auto-fill, minmax(min(22rem, 100%), 1fr));
      gap: var(--spacing-size120);
    }
    .scroll {
      max-inline-size: 100%;
      overflow-x: auto;
    }
    table {
      border-collapse: collapse;
      font-size: var(--font-size-body2);
    }
    .breakdown {
      inline-size: 100%;
    }
    th,
    td {
      padding: var(--spacing-size40) var(--spacing-size80);
      border-block-end: var(--size-stroke) solid var(--color-border);
      text-align: start;
      white-space: nowrap;
      font-weight: 400;
    }
    thead th {
      color: var(--color-fg-muted);
    }
    tfoot :is(th, td) {
      font-weight: 600;
    }
    .number {
      text-align: end;
      font-variant-numeric: tabular-nums;
    }
    .track {
      display: inline-block;
      inline-size: 8rem;
      margin-inline-end: var(--spacing-size80);
      vertical-align: middle;
    }
    /* Units under units: a number is written left to right in Persian and Arabic too. */
    :host-context([dir='rtl']) .number {
      text-align: start;
    }
    /* As wide as the widest number, so every row's bar starts at one line. */
    .track + .value {
      display: inline-block;
      min-inline-size: 5rem;
    }
    .bar {
      display: block;
      block-size: 8px;
      border-start-end-radius: 4px;
      border-end-end-radius: 4px;
      background: var(--color-chart-blue);
    }
    summary {
      cursor: pointer;
      padding-block: var(--spacing-size40);
    }
    @media (forced-colors: active) {
      .bar {
        forced-color-adjust: none;
        background: CanvasText;
      }
    }
  `,
})
export class ReportPage {
  private readonly api = inject(LogsService);
  protected readonly locale = inject(LocaleService);
  protected readonly periods = PERIODS;

  /** A report's name, or `activity` for the channel's statistics. */
  readonly name = input.required<string>();

  protected readonly period = signal<Period>('30d');
  protected readonly report = signal<Report | null>(null);
  protected readonly loading = signal(false);
  protected readonly error = signal<string | null>(null);
  private request: Subscription | undefined;

  protected readonly measures = computed<readonly Measure[]>(
    () => REPORT_VIEWS.find((v) => v.id === this.name())?.measures ?? [],
  );

  protected readonly charts = computed<readonly (Measure & { points: Point[] })[]>(() => {
    const buckets = this.report()?.buckets ?? [];
    return this.measures().map((m) => ({
      ...m,
      points: buckets.map((b) => ({ start: b.start, value: b.values[m.key] ?? null })),
    }));
  });

  /** What the breakdown measures: not always all that the report does. */
  protected readonly broken = computed(() => {
    const said = this.report()?.breakdown?.rows[0]?.values ?? {};
    return this.measures().filter((m) => m.key in said);
  });

  constructor() {
    effect((onCleanup) => {
      this.name();
      this.period();
      untracked(() => this.load());
      onCleanup(() => this.request?.unsubscribe());
    });
  }

  load(): void {
    // The last period chosen is the one shown, whichever answer comes first.
    this.request?.unsubscribe();
    this.loading.set(true);
    this.error.set(null);
    this.request = this.api.report(this.name(), queryOf(this.period(), new Date())).subscribe({
      next: (r) => {
        this.report.set(r);
        this.loading.set(false);
      },
      error: (err: { error?: { message?: string } }) => {
        this.loading.set(false);
        this.error.set(err.error?.message ?? this.locale.t('admin.loadError'));
      },
    });
  }

  protected write(m: Measure, value: number | null | undefined): string {
    return formatMeasure(this.locale.locale(), m.unit, value);
  }

  protected bucketLabel(start: string): string {
    const style = this.report()?.bucket === 'hour' ? 'dateTime' : 'date';
    return formatWhen(this.locale.locale(), start, style);
  }

  protected keyLabel(by: string, key: string): string {
    if (key === 'unknown') return this.locale.t('reports.unknown');
    const lookup = (KEY_LABELS[by] ?? '') + key;
    const label = this.locale.t(lookup);
    return by in KEY_LABELS && label !== lookup ? label : key;
  }

  /** A row's bar, against the longest: the rows come largest first. */
  protected share(value: number | null | undefined): number {
    const first = this.broken()[0]?.key;
    const most = first ? (this.report()?.breakdown?.rows[0]?.values[first] ?? 0) : 0;
    return most > 0 ? ((value ?? 0) / most) * 100 : 0;
  }
}

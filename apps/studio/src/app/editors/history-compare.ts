import {
  ChangeDetectionStrategy,
  Component,
  computed,
  effect,
  inject,
  input,
  model,
  output,
  signal,
  untracked,
} from '@angular/core';
import type { Subscription } from 'rxjs';
import type { ContentSource } from '../core/content-language.ts';
import { ContentText } from '../core/content-text.directive.ts';
import type { HistoryDiff, HistoryEntry } from '../core/generated/logging.types.ts';
import { fill, formatWhen } from '../core/format.ts';
import { LocaleService } from '../core/locale.service.ts';
import { LogsService } from '../core/logs.service.ts';
import { isProse, shown } from './history-values.ts';

/**
 * Two of an entity's revisions compared (EP-41.5; logging's `GET /history/…/diff`): each field that
 * differs, long text and lists line by line as a version-control diff shows them. A line's sign says
 * which side it is on; the colour only repeats it.
 *
 * Each choice offers only what makes a pair: a `from` is always earlier than its `to`.
 */
@Component({
  selector: 'atlas-history-compare',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [ContentText],
  template: `
    <section [attr.aria-label]="locale.t('history.compare')">
      <header>
        <label>
          <span>{{ locale.t('history.compareFrom') }}</span>
          <select name="from" (change)="from.set(+$any($event.target).value)">
            @for (r of earlier(); track r) {
              <option [value]="r" [selected]="r === from()">{{ name(r) }}</option>
            }
          </select>
        </label>
        <label>
          <span>{{ locale.t('history.compareTo') }}</span>
          <select name="to" (change)="to.set(+$any($event.target).value)">
            @for (r of later(); track r) {
              <option [value]="r" [selected]="r === to()">{{ name(r) }}</option>
            }
          </select>
        </label>
        <button
          type="button"
          class="action codicon codicon-close"
          [title]="locale.t('history.compareClose')"
          [attr.aria-label]="locale.t('history.compareClose')"
          (click)="closed.emit()"
        ></button>
      </header>
      @if (error()) {
        <p class="error" role="alert">{{ error() }}</p>
      }
      @if (diff(); as d) {
        <div [class.stale]="loading()" [attr.aria-busy]="loading()">
          @if (!d.complete) {
            <p class="incomplete">
              <span class="codicon codicon-warning" aria-hidden="true"></span>
              {{ locale.t('history.incomplete') }}
            </p>
          }
          @if (d.fields.length === 0) {
            <p class="muted">{{ locale.t('history.noDifference') }}</p>
          }
          @for (f of d.fields; track f.field) {
            <div class="field" [attr.data-field]="f.field">
              <h4>
                <code>{{ f.field }}</code>
                <span class="muted">{{ locale.t('history.change.' + f.change) }}</span>
              </h4>
              <div class="lines">
                @for (l of linesOf(f); track $index) {
                  @switch (l.op) {
                    @case ('skip') {
                      <div class="line skip">{{ skipped(l.count ?? 0) }}</div>
                    }
                    @case ('add') {
                      <ins class="line add" dir="auto" [atlasText]="textIn(f.field)">{{
                        l.text
                      }}</ins>
                    }
                    @case ('remove') {
                      <del class="line remove" dir="auto" [atlasText]="textIn(f.field)">{{
                        l.text
                      }}</del>
                    }
                    @default {
                      <div class="line" dir="auto" [atlasText]="textIn(f.field)">{{ l.text }}</div>
                    }
                  }
                }
              </div>
            </div>
          }
        </div>
      } @else if (!error()) {
        <p class="muted">{{ locale.t('history.loading') }}</p>
      }
    </section>
  `,
  styles: `
    section {
      display: grid;
      gap: var(--spacing-size120);
      padding: var(--spacing-size120);
      margin-block-end: var(--spacing-size120);
      border: var(--size-stroke) solid var(--color-border);
      border-radius: 4px;
      background: var(--color-bg-raised);
    }
    header {
      display: flex;
      flex-wrap: wrap;
      align-items: end;
      gap: var(--spacing-size80);
    }
    header label {
      display: grid;
      gap: 2px;
      font-size: var(--font-size-body2);
    }
    header .action {
      margin-inline-start: auto;
    }
    p {
      margin: 0;
    }
    .stale {
      opacity: 0.5;
    }
    .field + .field,
    .incomplete + * {
      margin-block-start: var(--spacing-size120);
    }
    h4 {
      display: flex;
      gap: var(--spacing-size80);
      margin: 0 0 var(--spacing-size40);
      font-size: var(--font-size-label1);
      font-weight: 400;
    }
    h4 code {
      font-weight: 600;
      overflow-wrap: anywhere;
    }
    .lines {
      border: var(--size-stroke) solid var(--color-border);
      border-radius: 4px;
      background: var(--color-bg);
      font-family: var(--font-mono);
      font-size: var(--font-size-code);
    }
    .line {
      display: block;
      position: relative;
      min-block-size: 1.4em;
      padding-inline: 2em var(--spacing-size80);
      line-height: 1.4;
      white-space: pre-wrap;
      overflow-wrap: anywhere;
      text-decoration: none;
    }
    .add,
    .remove {
      color: var(--color-fg);
    }
    .add {
      background: color-mix(in srgb, var(--color-success) 16%, transparent);
    }
    .remove {
      background: color-mix(in srgb, var(--color-danger) 16%, transparent);
    }
    .add::before,
    .remove::before {
      position: absolute;
      inset-inline-start: 0.7em;
      font-weight: 600;
    }
    .add::before {
      content: '+';
    }
    .remove::before {
      content: '−';
    }
    .skip {
      padding-block: 2px;
      color: var(--color-fg-muted);
      font-family: inherit;
    }
  `,
})
export class HistoryCompare {
  private readonly api = inject(LogsService);
  protected readonly locale = inject(LocaleService);

  readonly entityType = input.required<string>();
  readonly entityId = input.required<string>();
  readonly revisions = input.required<readonly HistoryEntry[]>();
  /** Whose text the values are (EP-45.11): the item's own, where it says its language. */
  readonly textOf = input<ContentSource>('');
  readonly from = model.required<number>();
  readonly to = model.required<number>();
  readonly closed = output<void>();

  protected readonly diff = signal<HistoryDiff | null>(null);
  protected readonly loading = signal(false);
  protected readonly error = signal<string | null>(null);
  private request: Subscription | undefined;

  /** Newest first, as the timeline is; 0 is before the entity was made. */
  private readonly numbers = computed(() =>
    [...this.revisions().map((r) => r.revision), 0].sort((a, b) => b - a),
  );
  protected readonly earlier = computed(() => this.numbers().filter((r) => r < this.to()));
  protected readonly later = computed(() => this.numbers().filter((r) => r > this.from()));

  constructor() {
    effect((onCleanup) => {
      const pair = [this.entityType(), this.entityId(), this.from(), this.to()] as const;
      untracked(() => this.load(...pair));
      onCleanup(() => this.request?.unsubscribe());
    });
  }

  private load(type: string, id: string, from: number, to: number): void {
    this.request?.unsubscribe();
    this.loading.set(true);
    this.error.set(null);
    this.request = this.api.historyDiff(type, id, from, to).subscribe({
      next: (d) => {
        this.diff.set(d);
        this.loading.set(false);
      },
      error: (err: { status?: number }) => {
        this.loading.set(false);
        this.diff.set(null);
        this.error.set(
          this.locale.t(err.status === 403 ? 'history.forbidden' : 'history.loadError'),
        );
      },
    });
  }

  protected name(revision: number): string {
    if (revision === 0) return this.locale.t('history.beforeMade');
    const at = this.revisions().find((r) => r.revision === revision)?.at;
    return `#${revision} · ${formatWhen(this.locale.locale(), at, 'dateTime')}`;
  }

  /** Whose text a field's values are; most fields hold none. */
  protected textIn(field: string): ContentSource {
    return isProse(field) ? this.textOf() : false;
  }

  /** A field's lines: as logging cut them, or a short value as the one line it is. */
  protected linesOf(f: HistoryDiff['fields'][number]) {
    if (f.lines) return f.lines;
    return [
      ...('before' in f ? [{ op: 'remove', text: shown(f.before), count: undefined }] : []),
      ...('after' in f ? [{ op: 'add', text: shown(f.after), count: undefined }] : []),
    ];
  }

  protected skipped(count: number): string {
    return fill(this.locale.t('history.unchangedLines'), { count }, this.locale.locale());
  }
}

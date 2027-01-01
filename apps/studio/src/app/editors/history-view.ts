import {
  afterNextRender,
  ChangeDetectionStrategy,
  Component,
  computed,
  effect,
  ElementRef,
  inject,
  Injector,
  input,
  signal,
  untracked,
} from '@angular/core';
import type { ContentSource } from '../core/content-language.ts';
import { ContentText } from '../core/content-text.directive.ts';
import type { HistoryEntry } from '../core/generated/logging.types.ts';
import { LocaleService } from '../core/locale.service.ts';
import { LogsService } from '../core/logs.service.ts';
import { formatWhen } from '../core/format.ts';
import { EditorStore } from '../workbench/editor.store.ts';
import { hasEditor, openEntity } from './entity-link.ts';
import { HistoryCompare } from './history-compare.ts';
import { changesOf, isProse, nameIn, type FieldChange } from './history-values.ts';

/**
 * One entity's history (studio-frontend.md §6; logging's `GET /history/{entityType}/{id}`): every
 * revision newest first — who, when, the operation, the request it came from — and, field by
 * field, what it was before and what it became. A created field has only an after; a removed one
 * only a before.
 *
 * Logging decides what may be read: `logs:read` AND the entity's own read rule, so an empty
 * history can mean "nothing yet" or "not yours to read", and this says so rather than guessing.
 * Used as an editor tab (`history`) and inside the asset editor.
 *
 * Any two revisions are compared above the timeline (EP-41.5), line by line. In a tab of its own it
 * also opens the item it is the history of, where the item has an editor.
 */
@Component({
  selector: 'atlas-history',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [ContentText, HistoryCompare],
  template: `
    @if (openable() || (!pair() && revisions().length > 1)) {
      <div class="tools">
        @if (openable()) {
          <button type="button" class="open-item" (click)="openItem()">
            <span class="codicon codicon-go-to-file" aria-hidden="true"></span>
            {{ locale.t('history.openItem') }}
          </button>
        }
        @if (!pair() && revisions().length > 1) {
          <button type="button" class="compare" (click)="compare(revisions()[0]!)">
            <span class="codicon codicon-diff" aria-hidden="true"></span>
            {{ locale.t('history.compare') }}
          </button>
        }
      </div>
    }
    @if (error()) {
      <p class="error" role="alert">
        {{ error() }}
        <button type="button" class="link" (click)="load()">{{ locale.t('common.retry') }}</button>
      </p>
    } @else if (loading()) {
      <p class="muted">{{ locale.t('history.loading') }}</p>
    } @else if (revisions().length === 0) {
      <p class="muted">{{ locale.t('history.none') }}</p>
    } @else {
      @if (pair(); as p) {
        <atlas-history-compare
          [entityType]="entityType()"
          [entityId]="entityId()"
          [revisions]="revisions()"
          [textOf]="textOf()"
          [from]="p.from"
          [to]="p.to"
          (fromChange)="pair.set({ from: $event, to: p.to })"
          (toChange)="pair.set({ from: p.from, to: $event })"
          (closed)="pair.set(null)"
        />
      }
      <ol class="revisions" reversed>
        @for (r of revisions(); track r.messageId) {
          <li class="revision" [attr.data-revision]="r.revision">
            <div class="head">
              <strong>#{{ r.revision }}</strong>
              <code class="action">{{ r.action }}</code>
              <span class="muted">{{ when(r.at) }}</span>
              <span class="who">
                {{ locale.t(r.actorKind === 'service' ? 'history.service' : 'history.by') }}
                <code>{{ r.actorId ?? '—' }}</code>
              </span>
              @if (r.correlationId) {
                <code class="muted corr" [title]="locale.t('history.correlation')">{{
                  r.correlationId
                }}</code>
              }
              <button
                type="button"
                class="action codicon codicon-diff"
                [title]="locale.t('history.compareThis')"
                [attr.aria-label]="locale.t('history.compareThis') + ' #' + r.revision"
                (click)="compare(r)"
              ></button>
            </div>
            @if (changes(r).length > 0) {
              <div class="table-scroll">
                <table class="delta">
                  <thead>
                    <tr>
                      <th scope="col">{{ locale.t('history.field') }}</th>
                      <th scope="col">{{ locale.t('history.before') }}</th>
                      <th scope="col">{{ locale.t('history.after') }}</th>
                    </tr>
                  </thead>
                  <tbody>
                    @for (c of changes(r); track c.field) {
                      <tr>
                        <th scope="row">
                          <code>{{ c.field }}</code>
                        </th>
                        <td class="before">
                          @if (c.before !== undefined) {
                            <del [atlasText]="textIn(c.field)">{{ c.before }}</del>
                          } @else {
                            <span class="muted">—</span>
                          }
                        </td>
                        <td class="after">
                          @if (c.after !== undefined) {
                            <ins [atlasText]="textIn(c.field)">{{ c.after }}</ins>
                          } @else {
                            <span class="muted">{{ locale.t('history.removed') }}</span>
                          }
                        </td>
                      </tr>
                    }
                  </tbody>
                </table>
              </div>
            }
          </li>
        }
      </ol>
    }
  `,
  styles: `
    :host {
      display: block;
    }
    .revisions {
      list-style: none;
      margin: 0;
      padding: 0;
      display: grid;
      gap: var(--spacing-size80);
    }
    .revision {
      border: 1px solid var(--color-border);
      border-radius: 4px;
      padding: var(--spacing-size80);
    }
    .head {
      display: flex;
      flex-wrap: wrap;
      gap: var(--spacing-size80);
      align-items: baseline;
      font-size: var(--font-size-label1);
    }
    .tools {
      display: flex;
      flex-wrap: wrap;
      gap: var(--spacing-size80);
      margin-block-end: var(--spacing-size120);
    }
    .corr {
      font-size: var(--font-size-body2);
    }
    .head button {
      margin-inline-start: auto;
    }
    .delta {
      inline-size: 100%;
      margin-block-start: var(--spacing-size40);
      border-collapse: collapse;
      font-size: var(--font-size-body2);
    }
    .delta th,
    .delta td {
      text-align: start;
      vertical-align: top;
      padding: 2px var(--spacing-size40);
      border-block-start: 1px solid var(--color-border);
      overflow-wrap: anywhere;
    }
    del {
      color: var(--color-danger-text);
    }
    ins {
      color: var(--color-success-text);
      text-decoration: none;
    }
  `,
})
export class HistoryView {
  private readonly api = inject(LogsService);
  protected readonly locale = inject(LocaleService);
  private readonly editors = inject(EditorStore);
  private readonly host = inject<ElementRef<HTMLElement>>(ElementRef);
  private readonly injector = inject(Injector);

  readonly entityType = input.required<string>();
  readonly entityId = input.required<string>();
  /** Whose text the values are (EP-45.11): the item's own, where it says its language. */
  readonly textOf = input<ContentSource>('');
  /** Offer the item itself: not inside the item's own editor. */
  readonly linked = input(false);

  /** The two revisions being compared, when they are. */
  protected readonly pair = signal<{ from: number; to: number } | null>(null);
  protected readonly openable = computed(() => this.linked() && hasEditor(this.entityType()));

  /** Newest first. */
  protected readonly revisions = signal<HistoryEntry[]>([]);
  protected readonly loading = signal(true);
  protected readonly error = signal<string | null>(null);

  constructor() {
    effect(() => {
      this.entityType();
      this.entityId();
      untracked(() => {
        this.pair.set(null);
        this.load();
      });
    });
  }

  load(): void {
    this.loading.set(true);
    this.error.set(null);
    this.api.history(this.entityType(), this.entityId()).subscribe({
      next: (h) => {
        this.revisions.set([...h.revisions].sort((a, b) => b.revision - a.revision));
        this.loading.set(false);
      },
      error: (err: { status?: number }) => {
        this.loading.set(false);
        this.error.set(
          this.locale.t(err.status === 403 ? 'history.forbidden' : 'history.loadError'),
        );
      },
    });
  }

  /** A revision against the one before it, or against nothing for the first. */
  protected compare(r: HistoryEntry): void {
    const earlier = this.revisions().find((e) => e.revision < r.revision);
    this.pair.set({ from: earlier?.revision ?? 0, to: r.revision });
    // It opens above the timeline: far away, when asked for from an old revision.
    afterNextRender(
      () => this.host.nativeElement.querySelector<HTMLElement>('select[name=from]')?.focus(),
      { injector: this.injector },
    );
  }

  protected openItem(): void {
    const id = this.entityId();
    openEntity(this.editors, this.entityType(), id, nameIn(this.revisions()) ?? id);
  }

  /** Whose text a field's values are; most fields hold none. */
  protected textIn(field: string): ContentSource {
    return isProse(field) ? this.textOf() : false;
  }

  protected changes(r: HistoryEntry): FieldChange[] {
    return changesOf(r.delta);
  }

  protected when(at: string): string {
    return formatWhen(this.locale.locale(), at, 'dateTimeSeconds');
  }
}

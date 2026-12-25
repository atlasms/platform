import {
  ChangeDetectionStrategy,
  Component,
  effect,
  inject,
  input,
  signal,
  untracked,
} from '@angular/core';
import type { HistoryEntry } from '../core/generated/logging.types.ts';
import { LocaleService } from '../core/locale.service.ts';
import { LogsService } from '../core/logs.service.ts';

/** One field's change in a revision, as shown: the values already rendered as text. */
export interface FieldChange {
  field: string;
  before?: string;
  after?: string;
}

/** A delta's fields in name order, each value rendered once — strings bare, the rest as JSON. */
export function changesOf(delta: HistoryEntry['delta']): FieldChange[] {
  return Object.entries(delta ?? {})
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([field, change]) => {
      const c = (change ?? {}) as { before?: unknown; after?: unknown };
      return {
        field,
        ...('before' in c ? { before: shown(c.before) } : {}),
        ...('after' in c ? { after: shown(c.after) } : {}),
      };
    });
}

function shown(value: unknown): string {
  if (value === null) return 'null';
  if (typeof value === 'string') return value;
  return JSON.stringify(value);
}

/**
 * One entity's history (studio-frontend.md §6; logging's `GET /history/{entityType}/{id}`): every
 * revision newest first — who, when, the operation, the request it came from — and, field by
 * field, what it was before and what it became. A created field has only an after; a removed one
 * only a before.
 *
 * Logging decides what may be read: `logs:read` AND the entity's own read rule, so an empty
 * history can mean "nothing yet" or "not yours to read", and this says so rather than guessing.
 * Used as an editor tab (`history`) and inside the asset editor.
 */
@Component({
  selector: 'atlas-history',
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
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
            </div>
            @if (changes(r).length > 0) {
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
                          <del>{{ c.before }}</del>
                        } @else {
                          <span class="muted">—</span>
                        }
                      </td>
                      <td class="after">
                        @if (c.after !== undefined) {
                          <ins>{{ c.after }}</ins>
                        } @else {
                          <span class="muted">{{ locale.t('history.removed') }}</span>
                        }
                      </td>
                    </tr>
                  }
                </tbody>
              </table>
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
    .corr {
      font-size: var(--font-size-body2);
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

  readonly entityType = input.required<string>();
  readonly entityId = input.required<string>();

  /** Newest first. */
  protected readonly revisions = signal<HistoryEntry[]>([]);
  protected readonly loading = signal(true);
  protected readonly error = signal<string | null>(null);

  constructor() {
    effect(() => {
      this.entityType();
      this.entityId();
      untracked(() => this.load());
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

  protected changes(r: HistoryEntry): FieldChange[] {
    return changesOf(r.delta);
  }

  protected when(at: string): string {
    const date = new Date(at);
    if (Number.isNaN(date.getTime())) return at;
    return new Intl.DateTimeFormat(this.locale.locale(), {
      dateStyle: 'medium',
      timeStyle: 'medium',
    }).format(date);
  }
}

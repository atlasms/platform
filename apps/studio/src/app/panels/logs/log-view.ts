import { ChangeDetectionStrategy, Component, inject, signal } from '@angular/core';
import { FormsModule } from '@angular/forms';
import type { AuditEvent, LogQuery } from '../../core/generated/logging.types.ts';
import { LocaleService } from '../../core/locale.service.ts';
import { LogsService } from '../../core/logs.service.ts';
import { EditorStore } from '../../workbench/editor.store.ts';

/** What an audit record is about, when the entry is one. */
interface Audited {
  entityType: string;
  entityId: string;
  action: string;
  revision: number;
}

export function auditedOf(e: AuditEvent): Audited | undefined {
  if (e.type !== 'audit.recorded') return undefined;
  const p = e.payload as Partial<Audited> | null;
  if (!p || typeof p.entityType !== 'string' || typeof p.entityId !== 'string') return undefined;
  return {
    entityType: p.entityType,
    entityId: p.entityId,
    action: typeof p.action === 'string' ? p.action : '',
    revision: typeof p.revision === 'number' ? p.revision : 0,
  };
}

/** Open one entity's history as an editor tab (`history:<type>/<id>`). */
export function openHistory(editors: EditorStore, entityType: string, entityId: string): void {
  editors.open({
    type: 'history',
    resourceId: `${entityType}/${entityId}`,
    title: `${entityType} ${entityId}`,
    icon: 'codicon-history',
  });
}

/** A `datetime-local` value (the browser's zone) as an instant; '' when empty or not a time. */
function instant(local: string): string {
  if (!local) return '';
  const d = new Date(local);
  return Number.isNaN(d.getTime()) ? '' : d.toISOString();
}

/**
 * The log browse (FR-LOG-2; logging's `POST /logs/query`): the channel's log newest first,
 * filtered by event type, correlation id, actor and time. Logging filters by permission — an entry
 * whose subject the caller may not read is not sent — so this shows what there is to show.
 *
 * Each entry opens to its payload; an `audit.recorded` names its entity, whose whole history opens
 * as a tab; a correlation id filters to everything that one request caused.
 */
@Component({
  selector: 'atlas-log-view',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [FormsModule],
  template: `
    <form class="filters" (ngSubmit)="apply()">
      <input
        name="types"
        [(ngModel)]="types"
        autocomplete="off"
        [attr.aria-label]="locale.t('logs.types')"
        [title]="locale.t('logs.types')"
        placeholder="asset.created, audit.recorded"
      />
      <details class="more-filters" [open]="!!(correlationId || actorId || from || to)">
        <summary>{{ locale.t('logs.moreFilters') }}</summary>
        <label>
          <span>{{ locale.t('logs.correlation') }}</span>
          <input name="correlationId" [(ngModel)]="correlationId" autocomplete="off" />
        </label>
        <label>
          <span>{{ locale.t('logs.actor') }}</span>
          <input name="actorId" [(ngModel)]="actorId" autocomplete="off" />
        </label>
        <label>
          <span>{{ locale.t('logs.from') }}</span>
          <input name="from" type="datetime-local" [(ngModel)]="from" />
        </label>
        <label>
          <span>{{ locale.t('logs.to') }}</span>
          <input name="to" type="datetime-local" [(ngModel)]="to" />
        </label>
      </details>
      <div class="row">
        <button type="submit" [disabled]="loading()">{{ locale.t('logs.apply') }}</button>
        <button type="button" class="link" (click)="clear()">{{ locale.t('logs.clear') }}</button>
      </div>
    </form>

    @if (error()) {
      <p class="error" role="alert">{{ error() }}</p>
    }
    @if (entries().length === 0 && !loading()) {
      <p class="muted">{{ locale.t('logs.none') }}</p>
    }
    <ul class="list two-line entries">
      @for (e of entries(); track e.messageId) {
        <li class="entry" [attr.data-type]="e.type">
          <details>
            <summary class="list-row">
              <span class="label type">{{ e.type }}</span>
              <span class="description">
                <span class="when">{{ when(e.occurredAt) }}</span> ·
                @if (audited(e); as a) {
                  <span class="subject">{{ a.entityType }} {{ a.entityId }} #{{ a.revision }}</span>
                  ·
                }
                <span class="actor">{{ e.actorId ?? '—' }}</span>
              </span>
            </summary>
            <div class="row">
              @if (audited(e); as a) {
                <button type="button" class="link history" (click)="history(a)">
                  {{ locale.t('logs.openHistory') }}
                </button>
              }
              @if (e.correlationId) {
                <button
                  type="button"
                  class="link correlation"
                  (click)="byCorrelation(e.correlationId)"
                >
                  {{ locale.t('logs.sameRequest') }}
                </button>
              }
              <span class="muted seq">seq {{ e.seq }}</span>
            </div>
            <pre class="payload">{{ json(e.payload) }}</pre>
          </details>
        </li>
      }
    </ul>
    @if (loading()) {
      <p class="muted">{{ locale.t('admin.loading') }}</p>
    } @else if (cursor() !== undefined) {
      <button type="button" class="more" (click)="more()">{{ locale.t('admin.more') }}</button>
    }
  `,
  styles: `
    .filters {
      display: grid;
      gap: var(--spacing-size60);
      margin-block-end: var(--spacing-size80);
      font-size: var(--font-size-body2);
    }
    .more-filters {
      display: grid;
      gap: var(--spacing-size40);
    }
    .more-filters[open] {
      display: grid;
    }
    .more-filters label {
      display: grid;
      gap: 2px;
      margin-block-start: var(--spacing-size40);
    }
    .row {
      display: flex;
      flex-wrap: wrap;
      gap: var(--spacing-size40);
      align-items: center;
    }
    .entry {
      border-block-end: var(--size-stroke) solid var(--color-border);
    }
    .type {
      font-family: var(--font-mono);
      font-size: var(--font-size-code);
    }
    .payload {
      max-block-size: 16rem;
      margin-block: var(--spacing-size40);
      overflow: auto;
      font-size: var(--font-size-body2);
      background: var(--color-bg-raised);
      padding: var(--spacing-size40);
    }
  `,
})
export class LogView {
  private readonly api = inject(LogsService);
  private readonly editors = inject(EditorStore);
  protected readonly locale = inject(LocaleService);

  protected readonly entries = signal<AuditEvent[]>([]);
  protected readonly cursor = signal<number | undefined>(undefined);
  protected readonly loading = signal(false);
  protected readonly error = signal<string | null>(null);

  protected types = '';
  protected correlationId = '';
  protected actorId = '';
  protected from = '';
  protected to = '';

  constructor() {
    this.apply();
  }

  /** The filter as logging reads it — only what was given. */
  query(): LogQuery {
    const types = this.types
      .split(',')
      .map((t) => t.trim())
      .filter((t) => t !== '');
    const from = instant(this.from);
    const to = instant(this.to);
    return {
      limit: 50,
      ...(types.length > 0 ? { types } : {}),
      ...(this.correlationId.trim() ? { correlationId: this.correlationId.trim() } : {}),
      ...(this.actorId.trim() ? { actorId: this.actorId.trim() } : {}),
      ...(from ? { from } : {}),
      ...(to ? { to } : {}),
    };
  }

  apply(): void {
    this.entries.set([]);
    this.cursor.set(undefined);
    this.page(this.query());
  }

  protected more(): void {
    const before = this.cursor();
    if (before === undefined) return;
    this.page({ ...this.query(), before });
  }

  protected clear(): void {
    this.types = '';
    this.correlationId = '';
    this.actorId = '';
    this.from = '';
    this.to = '';
    this.apply();
  }

  protected byCorrelation(id: string): void {
    this.clear();
    this.correlationId = id;
    this.apply();
  }

  protected history(a: Audited): void {
    openHistory(this.editors, a.entityType, a.entityId);
  }

  protected audited(e: AuditEvent): Audited | undefined {
    return auditedOf(e);
  }

  protected json(payload: unknown): string {
    return JSON.stringify(payload, null, 2);
  }

  protected when(at: string): string {
    const date = new Date(at);
    if (Number.isNaN(date.getTime())) return at;
    return new Intl.DateTimeFormat(this.locale.locale(), {
      dateStyle: 'short',
      timeStyle: 'medium',
    }).format(date);
  }

  private page(query: LogQuery): void {
    this.loading.set(true);
    this.error.set(null);
    this.api.browse(query).subscribe({
      next: (page) => {
        this.entries.set([...this.entries(), ...page.items]);
        this.cursor.set(page.nextCursor);
        this.loading.set(false);
      },
      error: (err: { status?: number; error?: { message?: string } }) => {
        this.loading.set(false);
        // A 503 is the search index saying "not yet" (EP-07.4): worth saying so, not an outage.
        this.error.set(
          err.status === 503
            ? this.locale.t('logs.indexing')
            : (err.error?.message ?? this.locale.t('admin.loadError')),
        );
      },
    });
  }
}

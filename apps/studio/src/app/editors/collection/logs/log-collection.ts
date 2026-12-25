import { ChangeDetectionStrategy, Component, computed, inject, signal } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { map, tap } from 'rxjs';
import type { AuditEvent, LogQuery } from '../../../core/generated/logging.types.ts';
import { LogsService } from '../../../core/logs.service.ts';
import {
  auditedOf,
  logQuery,
  NO_LOG_FILTER,
  openHistory,
  type Audited,
  type LogFilter,
} from '../../../panels/logs/log.model.ts';
import { CollectionBase } from '../collection-base.ts';
import { CollectionLayout } from '../collection-layout.ts';
import { DataGrid, type GridColumn } from '../data-grid.ts';

/**
 * Logs › Log (FR-LOG-2; logging's `POST /logs/query`): the channel's log newest first, filtered by
 * event type, correlation id, actor and time — the query in a row under the toolbar, and the grid's
 * own filter over what has been read. Logging filters by permission — an entry whose subject the
 * caller may not read is not sent — so this shows what there is to show.
 *
 * The pane is the chosen entry: its payload; an `audit.recorded` names its entity, whose whole
 * history opens as a tab; its correlation id filters to everything that one request caused.
 */
@Component({
  selector: 'atlas-log-collection',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [FormsModule, CollectionLayout, DataGrid],
  template: `
    <atlas-collection-layout
      [heading]="locale.t('logs.view.log')"
      icon="codicon-output"
      [count]="rows().length"
      [busy]="loading()"
      [loaded]="loaded()"
      [error]="error()"
      [paneOpen]="paneOpen()"
      [paneTitle]="chosen()?.type ?? ''"
      [(filter)]="filter"
      (refresh)="apply()"
      (closePane)="closePane()"
    >
      <form filters class="query" (ngSubmit)="apply()">
        <label class="types">
          <span>{{ locale.t('logs.types') }}</span>
          <input
            name="types"
            [(ngModel)]="query.types"
            autocomplete="off"
            placeholder="asset.created, audit.recorded"
          />
        </label>
        <label>
          <span>{{ locale.t('logs.correlation') }}</span>
          <input name="correlationId" [(ngModel)]="query.correlationId" autocomplete="off" />
        </label>
        <label>
          <span>{{ locale.t('logs.actor') }}</span>
          <input name="actorId" [(ngModel)]="query.actorId" autocomplete="off" />
        </label>
        <label>
          <span>{{ locale.t('logs.from') }}</span>
          <input name="from" type="datetime-local" [(ngModel)]="query.from" />
        </label>
        <label>
          <span>{{ locale.t('logs.to') }}</span>
          <input name="to" type="datetime-local" [(ngModel)]="query.to" />
        </label>
        <span class="buttons">
          <button type="submit" class="primary apply" [disabled]="loading()">
            {{ locale.t('logs.apply') }}
          </button>
          <button type="button" class="clear" (click)="clear()">
            {{ locale.t('logs.clear') }}
          </button>
        </span>
      </form>
      <atlas-data-grid
        grid
        [columns]="columns"
        [rows]="rows()"
        [rowId]="rowId"
        [selected]="selected()"
        [filter]="filter()"
        [empty]="locale.t('logs.none')"
        (chosen)="choose($event)"
      />
      @if (loaded() && cursor() !== undefined) {
        <div below class="more-row">
          <button type="button" class="more" [disabled]="loading()" (click)="more()">
            {{ locale.t('admin.more') }}
          </button>
        </div>
      }
      @if (chosen(); as e) {
        <div detail class="entry">
          <dl class="facts">
            <dt>{{ locale.t('grid.when') }}</dt>
            <dd>{{ whenOf(e.occurredAt) }}</dd>
            <dt>{{ locale.t('logs.actor') }}</dt>
            <dd>{{ e.actorId ?? '—' }}</dd>
            <dt>seq</dt>
            <dd class="seq">{{ e.seq }}</dd>
            @if (audited(e); as a) {
              <dt>{{ locale.t('grid.subject') }}</dt>
              <dd>{{ a.entityType }} {{ a.entityId }} #{{ a.revision }}</dd>
            }
          </dl>
          <div class="buttons">
            @if (audited(e); as a) {
              <button type="button" class="history" (click)="history(a)">
                <span class="codicon codicon-history" aria-hidden="true"></span>
                {{ locale.t('logs.openHistory') }}
              </button>
            }
            @if (e.correlationId) {
              <button type="button" class="correlation" (click)="byCorrelation(e.correlationId)">
                {{ locale.t('logs.sameRequest') }}
              </button>
            }
          </div>
          <pre class="payload">{{ json(e.payload) }}</pre>
        </div>
      }
    </atlas-collection-layout>
  `,
  styleUrl: '../collection.scss',
  styles: `
    .query {
      display: flex;
      flex-wrap: wrap;
      align-items: end;
      gap: var(--spacing-size80) var(--spacing-size120);
      font-size: var(--font-size-body2);
    }
    .query label {
      display: grid;
      gap: 2px;
    }
    .query .types {
      flex: 1 1 16rem;
    }
    .query .types input {
      inline-size: 100%;
    }
    .more-row {
      padding: var(--spacing-size80) var(--spacing-size200);
      border-block-start: var(--size-stroke) solid var(--color-border);
    }
    .entry {
      display: grid;
      gap: var(--spacing-size80);
      padding: var(--spacing-size120);
    }
    .facts {
      display: grid;
      grid-template-columns: auto 1fr;
      gap: 2px var(--spacing-size120);
      margin: 0;
    }
    .facts dt {
      color: var(--color-fg-muted);
    }
    .facts dd {
      margin: 0;
      overflow-wrap: anywhere;
    }
    .payload {
      margin: 0;
      padding: var(--spacing-size80);
      overflow: auto;
      font-size: var(--font-size-code);
      background: var(--color-bg-raised);
    }
  `,
})
export class LogCollection extends CollectionBase<AuditEvent> {
  private readonly api = inject(LogsService);
  readonly rowId = (e: AuditEvent): string => e.messageId;

  /** The query as typed; applied by Apply (and Refresh). */
  protected query: LogFilter = { ...NO_LOG_FILTER };
  /** The query the grid's rows answer — what "More" pages on. */
  private applied: LogQuery = logQuery(NO_LOG_FILTER);
  protected readonly cursor = signal<number | undefined>(undefined);
  protected readonly chosen = computed(() =>
    this.rows().find((e) => e.messageId === this.selected()),
  );

  protected readonly columns: readonly GridColumn<AuditEvent>[] = [
    {
      key: 'when',
      label: this.locale.t('grid.when'),
      value: (e) => this.whenOf(e.occurredAt),
      width: '12rem',
    },
    { key: 'type', label: this.locale.t('logs.type'), value: (e) => e.type, mono: true },
    {
      key: 'subject',
      label: this.locale.t('grid.subject'),
      value: (e) => {
        const a = auditedOf(e);
        return a ? `${a.entityType} ${a.entityId} #${a.revision}` : '';
      },
    },
    {
      key: 'actor',
      label: this.locale.t('logs.actor'),
      value: (e) => e.actorId ?? '—',
      width: '12rem',
    },
  ];

  /** The first page of the applied query; the cursor says whether there is more. */
  protected fetch() {
    return this.api.browse(this.applied).pipe(
      tap((page) => this.cursor.set(page.nextCursor)),
      map((page) => page.items),
    );
  }

  apply(): void {
    this.applied = logQuery(this.query);
    this.cursor.set(undefined);
    this.load();
  }

  protected clear(): void {
    this.query = { ...NO_LOG_FILTER };
    this.apply();
  }

  protected byCorrelation(id: string): void {
    this.query = { ...NO_LOG_FILTER, correlationId: id };
    this.apply();
  }

  protected more(): void {
    const before = this.cursor();
    if (before === undefined || this.loading()) return;
    this.loading.set(true);
    this.api.browse({ ...this.applied, before }).subscribe({
      next: (page) => {
        this.rows.update((rows) => [...rows, ...page.items]);
        this.cursor.set(page.nextCursor);
        this.loading.set(false);
      },
      error: (err: unknown) => {
        this.loading.set(false);
        this.error.set(this.errorOf(err));
      },
    });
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

  protected whenOf(at: string): string {
    const date = new Date(at);
    if (Number.isNaN(date.getTime())) return at;
    return new Intl.DateTimeFormat(this.locale.locale(), {
      dateStyle: 'short',
      timeStyle: 'medium',
    }).format(date);
  }

  /** A 503 is the search index saying "not yet" (EP-07.4): worth saying so, not an outage. */
  protected override errorOf(err: unknown): string {
    const e = err as { status?: number; error?: { message?: string } } | null;
    return e?.status === 503
      ? this.locale.t('logs.indexing')
      : (e?.error?.message ?? this.locale.t('admin.loadError'));
  }
}

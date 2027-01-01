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
import { FeedsService } from '../core/feeds.service.ts';
import type {
  DeliveryPage,
  DeliveryStatus,
  FeedDelivery,
  FeedRun,
  InboundFeed,
} from '../core/generated/integration.types.ts';
import { LocaleService } from '../core/locale.service.ts';
import { PermissionService } from '../core/permission.service.ts';
import { EditorStore } from '../workbench/editor.store.ts';
import { Num } from '../core/format.pipes.ts';
import { formatWhen } from '../core/format.ts';
import { ServiceWords } from '../core/service-words.component.ts';

const STATUSES: readonly DeliveryStatus[] = ['announced', 'created', 'rejected'];
const PAGE = 50;

/**
 * A feed's activity (EP-32.7): its runs — with "Run now" — and its delivery log, what each item it
 * announced became (EP-32.4, 32.6; integration-feeds.md §13.3, §13.5). Picking a run narrows the
 * log to the items that run announced; an item that became an asset opens it.
 *
 * Nothing here polls: a run is queued, then worked within seconds — Refresh reads it again.
 */
@Component({
  selector: 'atlas-feed-activity',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [Num, ServiceWords],
  template: `
    <h3>{{ locale.t('feeds.runs') }}</h3>
    <div class="row">
      @if (canRun()) {
        <button type="button" [disabled]="running() || !runnable()" (click)="runNow()">
          {{ locale.t('feeds.runNow') }}
        </button>
      }
      <button type="button" class="link" (click)="reload()">{{ locale.t('feeds.refresh') }}</button>
    </div>
    @if (!runnable()) {
      <p class="muted">{{ locale.t('feeds.notRunnable') }}</p>
    }
    @if (runError()) {
      <p class="error" role="alert">{{ runError() }}</p>
    }
    @if (runs().length === 0) {
      <p class="muted">{{ locale.t('feeds.noRuns') }}</p>
    } @else {
      <div class="table-scroll">
        <table class="runs">
          <thead>
            <tr>
              <th>{{ locale.t('feeds.when') }}</th>
              <th>{{ locale.t('feeds.state') }}</th>
              <th>{{ locale.t('feeds.itemsCol') }}</th>
              <th></th>
            </tr>
          </thead>
          <tbody>
            @for (r of runs(); track r.id) {
              <tr [attr.aria-selected]="runFilter() === r.id">
                <td>
                  {{ when(r.startedAt ?? r.createdAt) }}
                  <small class="muted">{{ locale.t('feeds.trigger.' + r.trigger) }}</small>
                </td>
                <td>
                  <span class="chip" [attr.data-state]="r.state">{{
                    locale.t('feeds.runState.' + r.state)
                  }}</span>
                  @if (r.attempt > 1) {
                    <small class="muted">{{ locale.t('feeds.attempt') }} {{ r.attempt }}</small>
                  }
                  @if (r.error) {
                    <div>
                      <small class="error" [atlasWords]="r.error"></small>
                    </div>
                  }
                </td>
                <td>
                  @if (r.itemCount !== undefined) {
                    {{ r.itemCount | num }}
                    <small class="muted">
                      · {{ locale.t('feeds.new') }} {{ r.itemsNew ?? 0 }} ·
                      {{ locale.t('feeds.duplicate') }} {{ r.itemsDuplicate ?? 0 }} ·
                      {{ locale.t('feeds.withProblems') }} {{ r.itemsWithProblems ?? 0 }}
                    </small>
                  }
                </td>
                <td>
                  @if ((r.itemsNew ?? 0) > 0) {
                    <button type="button" class="link" (click)="filterRun(r.id)">
                      {{ locale.t('feeds.itsItems') }}
                    </button>
                  }
                </td>
              </tr>
            }
          </tbody>
        </table>
      </div>
    }

    <h3>{{ locale.t('feeds.deliveries') }}</h3>
    <div class="row filters">
      <label>
        <span>{{ locale.t('feeds.state') }}</span>
        <select [value]="statusFilter() ?? ''" (change)="filterStatus($any($event.target).value)">
          <option value="">{{ locale.t('feeds.allStatuses') }}</option>
          @for (s of statuses; track s) {
            <option [value]="s">{{ locale.t('feeds.status.' + s) }}</option>
          }
        </select>
      </label>
      @if (runFilter()) {
        <span class="chip">
          {{ locale.t('feeds.ofRun') }} {{ when(runOf(runFilter()!)?.createdAt) }}
          <button
            type="button"
            class="action"
            [attr.aria-label]="locale.t('feeds.allRuns')"
            (click)="filterRun(null)"
          >
            <span class="codicon codicon-close" aria-hidden="true"></span>
          </button>
        </span>
      }
    </div>
    @if (log(); as page) {
      <p class="counts">
        @for (s of statuses; track s) {
          <span class="chip" [attr.data-status]="s"
            >{{ locale.t('feeds.status.' + s) }} {{ page.counts[s] | num }}</span
          >
        }
      </p>
    }
    @if (logError()) {
      <p class="error" role="alert">{{ logError() }}</p>
    } @else if (items().length === 0) {
      <p class="muted">{{ locale.t('feeds.noDeliveries') }}</p>
    } @else {
      <ul class="log">
        @for (item of items(); track item.feedId + item.itemKey) {
          <li>
            <span class="chip" [attr.data-status]="item.status">{{
              locale.t('feeds.status.' + item.status)
            }}</span>
            <span class="key" dir="ltr" [title]="item.itemKey">{{ item.itemKey }}</span>
            <small class="muted">{{ when(item.settledAt ?? item.firstSeenAt) }}</small>
            @if (item.status === 'created' && item.assetId; as assetId) {
              <button type="button" class="link" (click)="openAsset(assetId, item.itemKey)">
                {{ locale.t('feeds.openAsset') }}
              </button>
            }
            @for (m of item.problems ?? []; track m) {
              <div>
                <small class="error">{{ m }}</small>
              </div>
            }
          </li>
        }
      </ul>
      @if (log()?.next) {
        <button type="button" class="link" [disabled]="loading()" (click)="more()">
          {{ locale.t('feeds.more') }}
        </button>
      }
    }
  `,
  styleUrls: ['./admin-editor.scss'],
  styles: `
    :host {
      display: block;
      padding: 0;
      max-inline-size: none;
    }
    .runs {
      inline-size: 100%;
      border-collapse: collapse;
      font-size: var(--font-size-label1);
    }
    .runs th {
      text-align: start;
      font-weight: normal;
      color: var(--color-fg-muted);
      font-size: var(--font-size-body2);
    }
    .runs td {
      padding-block: var(--spacing-size40);
      padding-inline-end: var(--spacing-size80);
      vertical-align: top;
      border-block-start: 1px solid var(--color-border);
    }
    .runs tr[aria-selected='true'] td {
      color: var(--color-fg-selected);
      background: var(--color-bg-selected);
    }
    .runs tr[aria-selected='true'] {
      outline: var(--size-stroke) solid var(--color-border-selected);
      outline-offset: -1px;
    }
    /* A state: the kit's tag, outlined in its colour. */
    .chip {
      display: inline-block;
      padding: 0 var(--spacing-size40);
      border: var(--size-stroke) solid currentColor;
      border-radius: var(--radius-xsmall);
      font-size: var(--font-size-label3);
      line-height: 14px;
      text-transform: uppercase;
      white-space: nowrap;
      color: var(--color-fg-muted);
    }
    .chip[data-state='failed'],
    .chip[data-status='rejected'] {
      color: var(--color-danger-text);
    }
    .chip[data-state='succeeded'],
    .chip[data-status='created'] {
      color: var(--color-success-text);
    }
    .filters label {
      display: grid;
      gap: 2px;
      font-size: var(--font-size-body2);
      color: var(--color-fg-muted);
    }
    .counts {
      display: flex;
      gap: var(--spacing-size40);
      flex-wrap: wrap;
    }
    .log {
      list-style: none;
      margin: 0;
      padding: 0;
      font-size: var(--font-size-label1);
    }
    .log li {
      padding-block: var(--spacing-size40);
      border-block-start: 1px solid var(--color-border);
    }
    .log .key {
      display: inline-block;
      max-inline-size: 24rem;
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
      vertical-align: bottom;
      margin-inline: var(--spacing-size40);
    }
  `,
})
export class FeedActivity {
  readonly feed = input.required<InboundFeed>();

  private readonly api = inject(FeedsService);
  private readonly editors = inject(EditorStore);
  private readonly permissions = inject(PermissionService);
  protected readonly locale = inject(LocaleService);

  protected readonly statuses = STATUSES;
  protected readonly runs = signal<FeedRun[]>([]);
  protected readonly runError = signal<string | null>(null);
  protected readonly running = signal(false);
  protected readonly log = signal<DeliveryPage | null>(null);
  protected readonly items = signal<FeedDelivery[]>([]);
  protected readonly logError = signal<string | null>(null);
  protected readonly loading = signal(false);
  protected readonly runFilter = signal<string | null>(null);
  protected readonly statusFilter = signal<DeliveryStatus | null>(null);

  /** UX only — Integration enforces `feed:run` (or `feed:admin`). */
  protected readonly canRun = computed(
    () => this.permissions.can('feed:run') || this.permissions.can('feed:admin'),
  );
  /** Integration refuses to run a disabled feed, or one with no mapping (409) — said before asking. */
  protected readonly runnable = computed(() => this.feed().enabled && !!this.feed().mapping);

  constructor() {
    // A saved feed is a new object: read its activity again (and on the first one).
    effect(() => {
      const id = this.feed().id;
      untracked(() => this.load(id));
    });
  }

  protected reload(): void {
    this.load(this.feed().id);
  }

  protected runNow(): void {
    if (this.running()) return;
    this.running.set(true);
    this.runError.set(null);
    this.api.run(this.feed().id).subscribe({
      next: (run) => {
        this.running.set(false);
        this.runs.update((rs) => [run, ...rs.filter((r) => r.id !== run.id)]);
      },
      error: (err: { status?: number; error?: { message?: string } }) => {
        this.running.set(false);
        this.runError.set(err.error?.message ?? this.locale.t('feeds.runError'));
      },
    });
  }

  protected filterRun(runId: string | null): void {
    this.runFilter.set(runId);
    this.readLog();
  }

  protected filterStatus(value: string): void {
    this.statusFilter.set(value === '' ? null : (value as DeliveryStatus));
    this.readLog();
  }

  protected more(): void {
    const next = this.log()?.next;
    if (next) this.readLog(next);
  }

  protected runOf(id: string): FeedRun | undefined {
    return this.runs().find((r) => r.id === id);
  }

  protected when(iso: string | undefined): string {
    return formatWhen(this.locale.locale(), iso);
  }

  protected openAsset(assetId: string, title: string): void {
    this.editors.open({
      type: 'asset',
      resourceId: assetId,
      title,
      icon: 'codicon-file-media',
    });
  }

  private load(feedId: string): void {
    this.runError.set(null);
    this.api.runs(feedId).subscribe({
      next: (runs) => this.runs.set(runs),
      error: () => this.runError.set(this.locale.t('admin.loadError')),
    });
    this.readLog();
  }

  /** The first page of the log as filtered — or, with a cursor, the next one appended. */
  private readLog(cursor?: string): void {
    this.loading.set(true);
    this.logError.set(null);
    const runId = this.runFilter();
    const status = this.statusFilter();
    this.api
      .deliveries(this.feed().id, {
        limit: PAGE,
        ...(runId ? { runId } : {}),
        ...(status ? { status } : {}),
        ...(cursor ? { cursor } : {}),
      })
      .subscribe({
        next: (page) => {
          this.loading.set(false);
          this.log.set(page);
          this.items.update((items) => (cursor ? [...items, ...page.items] : page.items));
        },
        error: () => {
          this.loading.set(false);
          this.logError.set(this.locale.t('admin.loadError'));
        },
      });
  }
}

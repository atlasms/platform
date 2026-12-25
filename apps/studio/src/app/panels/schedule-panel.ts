import {
  ChangeDetectionStrategy,
  Component,
  computed,
  inject,
  signal,
  type OnInit,
} from '@angular/core';
import type { Schedule } from '../core/generated/scheduling.types.ts';
import { LocaleService } from '../core/locale.service.ts';
import { PermissionService } from '../core/permission.service.ts';
import { SchedulesService } from '../core/schedules.service.ts';
import { EditorStore } from '../workbench/editor.store.ts';
import { RightsView } from './schedule/rights-view.ts';

type ScheduleView = 'days' | 'rights';

/**
 * The Schedule panel (EP-20.5): pick a broadcast day, open its program table — or create it.
 *
 * One program table per channel per day (data-model §3.1), so the panel's question is "which
 * day?", and the answer is either an existing schedule to open or a day with none yet. The list
 * below the picker is the channel's recent tables, newest day first, for the common case of going
 * back to yesterday's.
 *
 * The Rights view (EP-31) is the channel's rights windows — when it may air an asset or a
 * category, which validation holds each reel to. Revealed by `asset:read` on the rights group,
 * the grant Scheduling reads them under.
 */
@Component({
  selector: 'atlas-schedule-panel',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [RightsView],
  template: `
    <h2 class="panel-title">{{ locale.t('workbench.panels.schedule') }}</h2>
    @if (views().length > 1) {
      <nav
        class="views section-tabs"
        role="tablist"
        [attr.aria-label]="locale.t('workbench.panels.schedule')"
      >
        @for (v of views(); track v) {
          <button
            type="button"
            role="tab"
            [attr.aria-selected]="current() === v"
            [class.active]="current() === v"
            (click)="view.set(v)"
          >
            {{ locale.t('schedulePanel.view.' + v) }}
          </button>
        }
      </nav>
    }

    @if (current() === 'rights') {
      <atlas-rights-view />
    } @else {
      <form class="day" (submit)="openDay($event)">
        <label>
          <span class="visually-hidden">{{ locale.t('schedulePanel.broadcastDay') }}</span>
          <input
            type="date"
            required
            [value]="day()"
            (input)="day.set($any($event.target).value)"
          />
        </label>
        <button type="submit" [disabled]="busy()">{{ locale.t('schedulePanel.open') }}</button>
      </form>

      @if (error()) {
        <p class="error" role="alert">{{ error() }}</p>
      }
      @if (missing(); as none) {
        <p class="muted">
          {{ locale.t('schedulePanel.noTableFor') }} {{ none }}.
          @if (mayCreate()) {
            <button type="button" class="link" [disabled]="busy()" (click)="create(none)">
              {{ locale.t('schedulePanel.createIt') }}
            </button>
          }
        </p>
      }

      <p class="mode">{{ locale.t('schedulePanel.recent') }}</p>
      @if (loading()) {
        <p class="muted">{{ locale.t('schedulePanel.loading') }}</p>
      } @else if (recent().length === 0) {
        <p class="muted">{{ locale.t('schedulePanel.none') }}</p>
      } @else {
        <ul class="items">
          @for (schedule of recent(); track schedule.id) {
            <li>
              <button type="button" (click)="open(schedule)">
                <span class="title">{{ schedule.broadcastDate }}</span>
                <span class="state">{{ schedule.state }}</span>
              </button>
            </li>
          }
        </ul>
      }
    }
  `,
  styles: `
    .day {
      display: flex;
      gap: var(--spacing-size40);
      margin-block-end: var(--spacing-size80);
    }
    .day label {
      flex: 1;
    }
    .day input {
      inline-size: 100%;
    }
    /* A section header (paneview.css): 22px, 11px bold uppercase. */
    .mode {
      margin: var(--spacing-size80) 0 0;
      font-size: var(--font-size-body2);
      font-weight: 700;
      line-height: var(--size-pane-header);
      text-transform: uppercase;
    }
    /* List rows (list.css): 22px, the hover tint, reaching the side bar's edges. */
    .items {
      list-style: none;
      margin: 0 calc(-1 * var(--spacing-size120));
      padding: 0;
    }
    .items button {
      display: flex;
      gap: var(--spacing-size80);
      align-items: center;
      inline-size: 100%;
      block-size: var(--size-row);
      padding: 0 var(--spacing-size120) 0 var(--spacing-size200);
      border: 0;
      border-radius: 0;
      font-size: var(--font-size-body1);
      text-align: start;
      color: inherit;
      background: none;
    }
    .items button:hover:not(:disabled) {
      background: var(--color-bg-hover);
    }
    .items button:focus-visible {
      outline-offset: -1px;
    }
    .title {
      flex: 1;
    }
    .state {
      font-size: var(--font-size-body2);
      color: var(--color-fg-muted);
    }
    .muted,
    .error {
      font-size: var(--font-size-label1);
    }
    .visually-hidden {
      position: absolute;
      inline-size: 1px;
      block-size: 1px;
      overflow: hidden;
      clip-path: inset(50%);
    }
  `,
})
export class SchedulePanel implements OnInit {
  private readonly schedulesApi = inject(SchedulesService);
  private readonly editors = inject(EditorStore);
  private readonly permissions = inject(PermissionService);
  protected readonly locale = inject(LocaleService);

  protected readonly day = signal(new Date().toISOString().slice(0, 10));
  protected readonly recent = signal<Schedule[]>([]);
  protected readonly loading = signal(true);
  protected readonly busy = signal(false);
  protected readonly error = signal<string | null>(null);
  /** The day the user asked for that has no table yet. */
  protected readonly missing = signal<string | null>(null);
  protected readonly mayCreate = () => this.permissions.can('schedule:write');

  protected readonly view = signal<ScheduleView>('days');
  protected readonly views = computed<ScheduleView[]>(() =>
    this.permissions.can('asset:read', { fieldGroup: 'rights' }) ? ['days', 'rights'] : ['days'],
  );
  /** A view the caller lost the grant for falls back to the days. */
  protected readonly current = computed(() =>
    this.views().includes(this.view()) ? this.view() : 'days',
  );

  ngOnInit(): void {
    this.loadRecent();
  }

  protected loadRecent(): void {
    this.loading.set(true);
    this.schedulesApi.list({ limit: 30 }).subscribe({
      next: (page) => {
        this.recent.set(page.items);
        this.loading.set(false);
      },
      error: () => {
        this.error.set(this.locale.t('schedulePanel.loadError'));
        this.loading.set(false);
      },
    });
  }

  /** Open the day's table if there is one; otherwise offer to create it. */
  protected openDay(event: Event): void {
    event.preventDefault();
    const day = this.day();
    if (!day) return;
    this.busy.set(true);
    this.error.set(null);
    this.missing.set(null);
    this.schedulesApi.list({ broadcastDate: day, limit: 1 }).subscribe({
      next: (page) => {
        this.busy.set(false);
        const found = page.items[0];
        if (found) this.open(found);
        else this.missing.set(day);
      },
      error: () => {
        this.busy.set(false);
        this.error.set(this.locale.t('schedulePanel.loadError'));
      },
    });
  }

  protected create(day: string): void {
    this.busy.set(true);
    this.error.set(null);
    // The browser's zone as the broadcast day's zone: the operator is where the channel is, in
    // v0. A channel-configured zone is the reference-data story.
    const timezone = Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
    this.schedulesApi.create({ broadcastDate: day, timezone }).subscribe({
      next: (schedule) => {
        this.busy.set(false);
        this.missing.set(null);
        this.recent.update((list) => [schedule, ...list]);
        this.open(schedule);
      },
      error: () => {
        this.busy.set(false);
        this.error.set(this.locale.t('schedulePanel.createError'));
      },
    });
  }

  protected open(schedule: Schedule): void {
    this.editors.open({
      type: 'schedule',
      resourceId: schedule.id,
      title: `${this.locale.t('schedulePanel.tabPrefix')} ${schedule.broadcastDate}`,
    });
  }
}

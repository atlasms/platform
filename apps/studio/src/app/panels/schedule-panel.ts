import {
  ChangeDetectionStrategy,
  Component,
  computed,
  inject,
  signal,
  type OnInit,
} from '@angular/core';
import type { Schedule } from '../core/generated/scheduling.types.ts';
import { failureOf, FailureMessage, type Failure } from '../core/failure.component.ts';
import { LocaleService } from '../core/locale.service.ts';
import { formatWhen } from '../core/format.ts';
import { PermissionService } from '../core/permission.service.ts';
import { SchedulesService } from '../core/schedules.service.ts';
import { EditorStore } from '../workbench/editor.store.ts';
import { NavTree, type NavNode } from '../workbench/nav-tree.ts';
import { collectionLeaf, openCollection, openExportProfiles } from './collection-leaf.ts';

/**
 * The Schedule panel (EP-20.5): pick a broadcast day, open its program table — or create it.
 *
 * One program table per channel per day (data-model §3.1), so the panel's question is "which
 * day?", and the answer is either an existing schedule to open or a day with none yet. Below the
 * picker, a navigation tree (#768): the channel's recent tables, newest day first, each opening
 * its day as its OWN tab (a day is too big for a pane), for the common case of going back to
 * yesterday's.
 *
 * The tree's Rights windows leaf (EP-31) opens the channel's rights windows as a collection tab —
 * when it may air an asset or a category, which validation holds each reel to. Revealed by
 * `asset:read` on the rights group, the grant Scheduling reads them under. Its Export profiles leaf
 * (EP-31.12) opens the control rooms the channel sends to, for whoever may change them
 * (`schedule:admin`); whoever only sends sees them where a schedule is sent.
 */
@Component({
  selector: 'atlas-schedule-panel',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [NavTree, FailureMessage],
  template: `
    <h2 class="panel-title">{{ locale.t('workbench.panels.schedule') }}</h2>
    <form class="day" (submit)="openDay($event)">
      <label>
        <span class="sr-only">{{ locale.t('schedulePanel.broadcastDay') }}</span>
        <input type="date" required [value]="day()" (input)="day.set($any($event.target).value)" />
      </label>
      <button type="submit" [disabled]="busy()">{{ locale.t('schedulePanel.open') }}</button>
    </form>

    @if (error(); as failed) {
      <atlas-failure class="error" [failure]="failed" />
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

    <atlas-nav-tree
      [nodes]="tree()"
      [active]="active()"
      [label]="locale.t('workbench.panels.schedule')"
      (opened)="openNode($event)"
    />
    @if (loading()) {
      <p class="muted">{{ locale.t('schedulePanel.loading') }}</p>
    } @else if (recent().length === 0) {
      <p class="muted">{{ locale.t('schedulePanel.none') }}</p>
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
    .muted,
    .error {
      font-size: var(--font-size-label1);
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
  protected readonly error = signal<Failure | null>(null);
  /** The day the user asked for that has no table yet. */
  protected readonly missing = signal<string | null>(null);
  protected readonly mayCreate = () => this.permissions.can('schedule:write');

  /** The views first — the recent days below them can be a month long. */
  protected readonly tree = computed<readonly NavNode[]>(() => {
    const rights: NavNode[] = this.permissions.can('asset:read', { fieldGroup: 'rights' })
      ? [{ id: 'rights', label: this.locale.t('schedulePanel.view.rights'), icon: 'codicon-law' }]
      : [];
    const profiles: NavNode[] = this.permissions.can('schedule:admin')
      ? [
          {
            id: 'export-profiles',
            label: this.locale.t('schedulePanel.view.exportProfiles'),
            icon: 'codicon-broadcast',
          },
        ]
      : [];
    const days = this.recent().map((s) => ({
      id: 'day:' + s.id,
      label: formatWhen(this.locale.locale(), s.broadcastDate, 'date'),
      icon: 'codicon-calendar',
      decoration: this.locale.t('schedulePanel.state.' + s.state),
    }));
    return [
      ...rights,
      ...profiles,
      ...(days.length > 0
        ? [{ id: 'recent', label: this.locale.t('schedulePanel.recent'), children: days }]
        : []),
    ];
  });

  /** The focused tab's row: a day's table, or one of the views. */
  protected readonly active = computed(() => {
    const tab = this.editors.activeTab();
    if (tab?.type === 'schedule') return 'day:' + tab.resourceId;
    return collectionLeaf(this.editors, 'schedule/');
  });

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
        this.error.set({ what: this.locale.t('schedulePanel.loadError'), why: [] });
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
        this.error.set({ what: this.locale.t('schedulePanel.loadError'), why: [] });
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
      error: (err: unknown) => {
        this.busy.set(false);
        this.error.set(failureOf(err, this.locale.t('schedulePanel.createError')));
      },
    });
  }

  protected openNode(id: string): void {
    if (id === 'rights') {
      openCollection(
        this.editors,
        'schedule/rights',
        this.locale.t('schedulePanel.view.rights'),
        'codicon-law',
      );
      return;
    }
    if (id === 'export-profiles') {
      openExportProfiles(this.editors, this.locale.t('schedulePanel.view.exportProfiles'));
      return;
    }
    const schedule = this.recent().find((s) => 'day:' + s.id === id);
    if (schedule) this.open(schedule);
  }

  protected open(schedule: Schedule): void {
    this.editors.open({
      type: 'schedule',
      resourceId: schedule.id,
      title: `${this.locale.t('schedulePanel.tabPrefix')} ${formatWhen(this.locale.locale(), schedule.broadcastDate, 'date')}`,
    });
  }
}

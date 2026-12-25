import { ChangeDetectionStrategy, Component, computed, inject, signal } from '@angular/core';
import { FormsModule } from '@angular/forms';
import type { Recorder, RecorderStatus } from '../../../core/generated/rim.types.ts';
import { RecordersService } from '../../../core/recorders.service.ts';
import { RecorderEditor } from '../../recorder-editor.ts';
import { allDay, describeWindows, inputOf } from '../../recorder.model.ts';
import { CollectionBase } from '../collection-base.ts';
import { CollectionLayout, CollectionPane } from '../collection-layout.ts';
import { DataGrid, type GridColumn } from '../data-grid.ts';

/**
 * Ingest › Recorders (EP-39; ADR-0007): the channel's recorders — each one's windows in a line,
 * whether it is on, and its health (EP-39 slice 2) — each edited in the pane by the recorder
 * editor, where its captures are too. `ingest:admin`.
 */
@Component({
  selector: 'atlas-recorders-collection',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [FormsModule, CollectionLayout, CollectionPane, DataGrid, RecorderEditor],
  template: `
    <atlas-collection-layout
      [heading]="locale.t('ingest.view.recorders')"
      icon="codicon-record"
      [count]="rows().length"
      [busy]="loading()"
      [loaded]="loaded()"
      [error]="error()"
      [canCreate]="true"
      [createLabel]="locale.t('recorders.new')"
      [paneOpen]="paneOpen()"
      [paneTitle]="creating() ? locale.t('recorders.new') : (chosen()?.name ?? '')"
      [(filter)]="filter"
      (create)="startCreate()"
      (refresh)="refreshAll()"
      (closePane)="closePane()"
    >
      <atlas-data-grid
        grid
        [columns]="columns()"
        [rows]="rows()"
        [rowId]="rowId"
        [selected]="selected()"
        [filter]="filter()"
        [empty]="locale.t('recorders.none')"
        (chosen)="choose($event)"
      />
      @if (creating()) {
        <form detail class="create-form" (ngSubmit)="create()">
          <label>
            <span>{{ locale.t('recorders.name') }}</span>
            <input name="name" [(ngModel)]="name" autocomplete="off" required />
          </label>
          <label>
            <span>{{ locale.t('recorders.url') }}</span>
            <input
              name="url"
              [(ngModel)]="url"
              autocomplete="off"
              placeholder="udp://239.1.1.1:5000"
            />
          </label>
          <p class="muted">{{ locale.t('recorders.newHint') }}</p>
          @if (createError()) {
            <p class="error" role="alert">{{ createError() }}</p>
          }
          <button class="primary" type="submit" [disabled]="busy() || !name.trim() || !url.trim()">
            {{ locale.t('admin.create') }}
          </button>
        </form>
      } @else if (selected(); as id) {
        <atlas-collection-pane
          detail
          [paneId]="paneIdOf(id)"
          (saved)="refreshAll()"
          (closed)="paneClosed()"
          (dirtyChange)="paneDirtyChanged($event)"
        >
          @for (key of [id]; track key) {
            <atlas-recorder-editor [recorderId]="key" [tabId]="paneIdOf(key)" />
          }
        </atlas-collection-pane>
      }
    </atlas-collection-layout>
  `,
  styleUrl: '../collection.scss',
})
export class RecordersCollection extends CollectionBase<Recorder> {
  private readonly api = inject(RecordersService);
  readonly rowId = (r: Recorder): string => r.id;
  protected readonly chosen = computed(() => this.rows().find((r) => r.id === this.selected()));
  /** Each recorder's health; a recorder with none yet shows none. */
  private readonly statuses = signal<readonly RecorderStatus[]>([]);
  protected name = '';
  protected url = '';

  protected readonly columns = computed<readonly GridColumn<Recorder>[]>(() => {
    const byId = new Map(this.statuses().map((s) => [s.recorderId, s]));
    return [
      { key: 'name', label: this.locale.t('recorders.name'), value: (r) => r.name },
      {
        key: 'windows',
        label: this.locale.t('grid.windows'),
        value: (r) => `${describeWindows(r.windows)} (${r.timezone})`,
      },
      {
        key: 'state',
        label: this.locale.t('grid.state'),
        value: (r) => this.stateOf(r, byId.get(r.id)),
        tone: (r) => (!r.enabled ? 'danger' : byId.get(r.id)?.recording.length ? 'success' : null),
        width: '14rem',
      },
      {
        key: 'missed',
        label: this.locale.t('grid.last24h'),
        value: (r) => {
          const s = byId.get(r.id);
          return s && (s.missed24h > 0 || s.partial24h > 0)
            ? `${s.missed24h} ${this.locale.t('recorders.missed24h')} · ${s.partial24h} ${this.locale.t('recorders.partial24h')}`
            : '';
        },
        tone: (r) => ((byId.get(r.id)?.missed24h ?? 0) > 0 ? 'danger' : null),
        width: '12rem',
      },
    ];
  });

  override ngOnInit(): void {
    super.ngOnInit();
    this.readStatus();
  }

  protected refreshAll(): void {
    this.load();
    this.readStatus();
  }

  /** Health alongside the list; a failure here only leaves the rows without it. */
  private readStatus(): void {
    this.api
      .status()
      .subscribe({ next: (list) => this.statuses.set(list), error: () => undefined });
  }

  private stateOf(r: Recorder, s: RecorderStatus | undefined): string {
    if (!r.enabled) return this.locale.t('recorders.disabled');
    if (!s) return '';
    if (s.recording.length === 0) return this.locale.t('recorders.idle');
    const workers = [...new Set(s.recording.map((x) => x.holder))].join(', ');
    return `● ${this.locale.t('recorders.recordingOn')} ${workers}`;
  }

  protected fetch() {
    return this.api.list();
  }

  /**
   * A new recorder starts DISABLED, every day all day, hourly files, in this browser's zone: it
   * records nothing until someone has set its windows and switched it on in the pane. Starting it
   * recording at once, 24/7, from a name and a URL would be the surprising default.
   */
  protected create(): void {
    const name = this.name.trim();
    const url = this.url.trim();
    if (!name || !url || this.busy()) return;
    this.busy.set(true);
    this.createError.set(null);
    const body = inputOf({
      name,
      url,
      passphraseSecret: '',
      timezone: Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC',
      windows: [allDay()],
      fileMinutes: 60,
      padSeconds: 5,
      enabled: false,
      categoryId: '',
      followsSchedule: false,
    });
    this.api.create(body).subscribe({
      next: (recorder) => {
        this.name = '';
        this.url = '';
        this.created(recorder);
      },
      error: (err: { error?: { message?: string } }) =>
        this.createFailed(err.error?.message ?? this.locale.t('admin.createError')),
    });
  }
}

import {
  ChangeDetectionStrategy,
  Component,
  computed,
  inject,
  signal,
  viewChild,
  type ElementRef,
} from '@angular/core';
import { CategoriesService } from '../core/categories.service.ts';
import { pickerOptions } from '../core/category-tree.ts';
import type { Category } from '../core/generated/mam.types.ts';
import { IngestService } from '../core/ingest.service.ts';
import type { IngestJob, Recorder, RecorderStatus, Watcher } from '../core/generated/rim.types.ts';
import { IfCanDirective } from '../core/if-can.directive.ts';
import { LocaleService } from '../core/locale.service.ts';
import { ViewTabs, type ViewTab } from '../workbench/view-tabs.ts';
import { PermissionService } from '../core/permission.service.ts';
import { SessionStore } from '../core/session.store.ts';
import { UploadService } from '../core/upload.service.ts';
import { RecordersService } from '../core/recorders.service.ts';
import { WatchersService } from '../core/watchers.service.ts';
import { RecordersView } from './ingest/recorders-view.ts';
import { RulesView } from './ingest/rules-view.ts';
import { WatchersView } from './ingest/watchers-view.ts';
import { EditorStore } from '../workbench/editor.store.ts';

type IngestView = 'queue' | 'watchers' | 'recorders' | 'rules';

/**
 * The Ingest/Import panel (EP-20.3) — upload, queue, quarantine accept/reject.
 *
 * Backed by RIM through the gateway: the queue is the channel's jobs newest first (EP-15.6), a
 * quarantined one carries the acceptance rule's or the probe's reason (EP-15.3/15.4) until an
 * operator with `ingest:approve` accepts or rejects it, and Upload hands files to the uploader
 * (upload.service.ts) — chunked, resumable, against EP-15.1 — whose progress the transfer tray
 * shows. When an upload's job settles, its row joins the queue here without a refetch.
 *
 * The Watchers view (EP-15.2) is the channel's folder watchers, and the Rules view its acceptance
 * rule sets (EP-15.3) — what a job must be to be accepted, per source; both `ingest:admin`. The
 * panel holds the list because the queue needs it too: a watched job's `source` is its watcher's
 * id, and a row saying "Playout drops" is an answer where a ULID is a question. Someone without
 * `ingest:admin` cannot list watchers, and their queue says "Folder watcher" instead.
 */
@Component({
  selector: 'atlas-ingest-panel',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [ViewTabs, IfCanDirective, WatchersView, RecordersView, RulesView],
  template: `
    <h2 class="panel-title">{{ locale.t('ingest.title') }}</h2>
    @if (views().length > 1) {
      <atlas-view-tabs
        class="views"
        [tabs]="tabs()"
        [current]="current()"
        [label]="locale.t('ingest.title')"
        (chosen)="view.set($any($event))"
      />
    }

    @if (current() === 'queue') {
      <div class="actions">
        <!-- EP-34.2: where the uploaded assets are filed, and which workflow takes them. RIM asks
             MAM before any bytes, so a category this person may not file in fails at once. -->
        <label class="category" *atlasIfCan="'ingest:write'">
          <span>{{ locale.t('ingest.category') }}</span>
          <select [value]="categoryId()" (change)="categoryId.set($any($event.target).value)">
            <option value="">{{ locale.t('ingest.noCategory') }}</option>
            @for (o of categoryOptions(); track o.id) {
              <option [value]="o.id" [disabled]="!o.choosable">{{ o.label }}</option>
            }
          </select>
        </label>
        <button type="button" class="primary" *atlasIfCan="'ingest:write'" (click)="picker.click()">
          <span class="codicon codicon-cloud-upload" aria-hidden="true"></span>
          {{ locale.t('ingest.upload') }}
        </button>
      </div>
    }

    @if (current() === 'rules') {
      <atlas-rules-view [watchers]="watchers()" [recorders]="recorders()" />
    } @else if (current() === 'recorders') {
      <atlas-recorders-view
        [recorders]="recorders()"
        [statuses]="recorderStatuses()"
        [error]="recordersError()"
        (created)="recorders.update((list) => [...list, $event])"
      />
    } @else if (current() === 'watchers') {
      <atlas-watchers-view
        [watchers]="watchers()"
        [error]="watchersError()"
        (created)="watchers.update((list) => [...list, $event])"
      />
    } @else if (error()) {
      <p class="error" role="alert">{{ error() }}</p>
    } @else if (loading()) {
      <p class="muted">{{ locale.t('ingest.loading') }}</p>
    } @else if (jobs().length === 0) {
      <p class="muted">{{ locale.t('ingest.empty') }}</p>
    } @else {
      <ul class="list two-line">
        @for (job of jobs(); track job.id) {
          <li class="job-row" [class]="'job-row state-' + job.state">
            <div class="list-row" [title]="job.id">
              <span [class]="'codicon ' + sourceIcon(job)" aria-hidden="true"></span>
              <span class="label job-source">{{ sourceLabel(job) }}</span>
              <span class="decoration job-state" [attr.data-state]="job.state">{{
                locale.t('ingest.state.' + job.state)
              }}</span>
              <!-- Both are optional in the contract: a detected job exists before the watcher has
                   named its source or finished sizing the file. An em dash says "not known yet". -->
              <span class="description"
                >{{ formatSize(job.sizeBytes) }}
                @if (job.technicalMetadata; as tech) {
                  <!-- What the probe read (EP-15.4): the operator's one-line answer to "what is it".
                       Every field is optional — audio has no picture, a still has no rate. -->
                  · {{ formatTech(tech) }}
                }
                · <span class="job-id">{{ job.id }}</span></span
              >
            </div>
            @if (job.reason) {
              <p class="job-reason">{{ job.reason }}</p>
            }
            <div class="job-actions">
              @if (job.assetId) {
                <!-- EP-15.5: a registered job IS an asset now — the asset id is the job id. -->
                <button type="button" class="job-asset link" (click)="openAsset(job)">
                  {{ locale.t('ingest.openAsset') }}
                </button>
              }
              @if (job.state === 'quarantined') {
                <button
                  type="button"
                  class="primary accept"
                  (click)="accept(job)"
                  *atlasIfCan="'ingest:approve'"
                >
                  {{ locale.t('ingest.accept') }}
                </button>
                <button
                  type="button"
                  class="danger reject"
                  (click)="promptReject(job)"
                  *atlasIfCan="'ingest:approve'"
                >
                  {{ locale.t('ingest.reject') }}
                </button>
              }
            </div>
          </li>
        }
      </ul>
    }

    <!-- The native picker, driven by the button: no dialog of our own to keep accessible, and
         multiple, because a bulletin is rarely one file. -->
    <input
      #picker
      type="file"
      multiple
      hidden
      (change)="onFilesPicked($event)"
      [attr.aria-label]="locale.t('ingest.upload')"
    />
  `,
  styles: `
    :host {
      display: grid;
      grid-template-columns: minmax(0, 1fr);
      align-content: start;
      gap: var(--spacing-size80);
    }
    .muted,
    .error {
      margin: 0;
    }
    .list > li {
      padding-block-end: var(--spacing-size20);
    }
    .job-id {
      font-family: var(--font-mono);
    }
    .job-state[data-state='detected'] {
      color: var(--color-info);
    }
    .job-state[data-state='validating'],
    .job-state[data-state='quarantined'] {
      color: var(--color-warning-text);
    }
    .job-state[data-state='rejected'] {
      color: var(--color-danger-text);
    }
    .job-state[data-state='accepted'],
    .job-state[data-state='registered'] {
      color: var(--color-success-text);
    }
    .job-reason {
      margin-block: 0 var(--spacing-size40);
      font-size: var(--font-size-label1);
      color: var(--color-danger-text);
    }
    .job-actions {
      display: flex;
      gap: var(--spacing-size80);
    }
    .job-actions:empty {
      display: none;
    }
    .actions {
      display: grid;
      gap: var(--spacing-size80);
    }
    .category {
      display: grid;
      gap: var(--spacing-size40);
      font-size: var(--font-size-label1);
    }
  `,
})
export class IngestPanel {
  private readonly ingestApi = inject(IngestService);
  private readonly watchersApi = inject(WatchersService);
  private readonly recordersApi = inject(RecordersService);
  private readonly uploads = inject(UploadService);
  private readonly categoriesApi = inject(CategoriesService);
  private readonly permissions = inject(PermissionService);
  private readonly session = inject(SessionStore);
  protected readonly locale = inject(LocaleService);
  private readonly editors = inject(EditorStore);
  private readonly picker = viewChild<ElementRef<HTMLInputElement>>('picker');

  protected readonly jobs = signal<IngestJob[]>([]);
  /** EP-34.2: the channel's categories, for the upload's; '' is none. */
  private readonly categories = signal<Category[]>([]);
  protected readonly categoryId = signal('');
  protected readonly categoryOptions = computed(() =>
    pickerOptions(this.categories(), this.locale.locale()),
  );
  protected readonly loading = signal(false);
  protected readonly error = signal<string | null>(null);
  protected readonly watchers = signal<Watcher[]>([]);
  protected readonly watchersError = signal<string | null>(null);
  protected readonly recorders = signal<Recorder[]>([]);
  protected readonly recordersError = signal<string | null>(null);
  protected readonly recorderStatuses = signal<RecorderStatus[]>([]);

  /** UX only — RIM enforces `ingest:admin` on every watcher call. */
  private readonly canAdmin = computed(() => {
    this.session.policy(); // the dependency; the check reads it internally
    return this.permissions.can('ingest:admin');
  });
  protected readonly tabs = computed<readonly ViewTab[]>(() =>
    this.views().map((id) => ({ id, label: this.locale.t('ingest.view.' + id) })),
  );
  protected readonly views = computed<readonly IngestView[]>(() =>
    this.canAdmin() ? ['queue', 'watchers', 'recorders', 'rules'] : ['queue'],
  );
  protected readonly view = signal<IngestView>('queue');
  /** The chosen view, or the queue when the chosen one is no longer offered. */
  protected readonly current = computed<IngestView>(() =>
    this.views().includes(this.view()) ? this.view() : 'queue',
  );
  private readonly watcherNames = computed(
    () => new Map(this.watchers().map((w) => [w.id, w.name])),
  );
  private readonly recorderNames = computed(
    () => new Map(this.recorders().map((r) => [r.id, r.name])),
  );

  constructor() {
    this.load();
    // The upload's category picker (EP-34.2). Unreadable leaves it with "none" only.
    if (this.permissions.can('ingest:write')) {
      this.categoriesApi.list().subscribe({
        next: (all) => this.categories.set(all),
        error: () => undefined,
      });
    }
    if (this.canAdmin()) {
      this.loadWatchers();
      this.loadRecorders();
    }
  }

  private loadRecorders(): void {
    // Health alongside the list; a failure here only leaves the rows without it.
    this.recordersApi.status().subscribe({ next: (list) => this.recorderStatuses.set(list) });
    this.recordersApi.list().subscribe({
      next: (list) => {
        this.recorders.set(list);
        this.recordersError.set(null);
      },
      error: () => this.recordersError.set(this.locale.t('recorders.loadError')),
    });
  }

  private loadWatchers(): void {
    this.watchersApi.list().subscribe({
      next: (list) => {
        this.watchers.set(list);
        this.watchersError.set(null);
      },
      error: () => this.watchersError.set(this.locale.t('watchers.loadError')),
    });
  }

  /**
   * Where a job came from, in words: the web upload; a watcher by NAME when this session may list
   * watchers, "Folder watcher" when it may not; the raw id for a kind Studio does not know yet.
   * The id stays on the cell's title, for whoever needs to quote it.
   */
  /** A job's mark: where it came from — an upload, a watched folder, a recorder. */
  protected sourceIcon(job: IngestJob): string {
    if (job.sourceKind === 'watch') return 'codicon-eye';
    if (job.sourceKind === 'recorder') return 'codicon-record';
    return 'codicon-cloud-upload';
  }

  protected sourceLabel(job: IngestJob): string {
    if (job.sourceKind === 'upload') return this.locale.t('ingest.source.upload');
    if (job.sourceKind === 'watch') {
      return (
        (job.source ? this.watcherNames().get(job.source) : undefined) ??
        this.locale.t('ingest.source.watch')
      );
    }
    if (job.sourceKind === 'recorder') {
      return (
        (job.source ? this.recorderNames().get(job.source) : undefined) ??
        this.locale.t('ingest.source.recorder')
      );
    }
    return job.source || '—';
  }

  protected load(): void {
    this.loading.set(true);
    this.error.set(null);

    this.ingestApi.list({ limit: 100 }).subscribe({
      next: (page) => {
        this.jobs.set(page.items);
        this.loading.set(false);
      },
      error: () => {
        this.error.set(this.locale.t('ingest.loadError'));
        this.loading.set(false);
      },
    });
  }

  /**
   * Each picked file becomes a transfer; when its job has a verdict, the row joins the queue at
   * the top — the panel is the newest-first list, and this is the newest. The picker is reset so
   * choosing the same file again fires `change` again.
   */
  protected onFilesPicked(event: Event): void {
    const input = event.target as HTMLInputElement;
    const files = Array.from(input.files ?? []);
    input.value = '';
    const categoryId = this.categoryId();
    for (const file of files) {
      void this.uploads.start(file, categoryId ? { categoryId } : {}).then((transfer) => {
        if (transfer.state === 'done' && transfer.job) this.upsert(transfer.job);
      });
    }
  }

  /** The job as it came from its transfer: replaces its row, or leads the list. */
  private upsert(job: IngestJob): void {
    this.jobs.update((list) =>
      list.some((j) => j.id === job.id)
        ? list.map((j) => (j.id === job.id ? job : j))
        : [job, ...list],
    );
  }

  protected accept(job: IngestJob): void {
    this.ingestApi.accept(job.id).subscribe({
      next: (updated) => {
        this.jobs.update((list) => list.map((j) => (j.id === job.id ? updated : j)));
      },
      error: () => {
        this.error.set(this.locale.t('ingest.acceptError'));
      },
    });
  }

  protected promptReject(job: IngestJob): void {
    const reason = prompt(this.locale.t('ingest.rejectPrompt'));
    if (reason?.trim()) {
      this.reject(job, reason.trim());
    }
  }

  protected reject(job: IngestJob, reason: string): void {
    this.ingestApi.reject(job.id, reason).subscribe({
      next: (updated) => {
        this.jobs.update((list) => list.map((j) => (j.id === job.id ? updated : j)));
      },
      error: () => {
        this.error.set(this.locale.t('ingest.rejectError'));
      },
    });
  }

  /** `h264 1920×1080 16:9 25 fps · aac 2ch · 12.5 s` — whatever of it is known. */
  protected formatTech(tech: NonNullable<IngestJob['technicalMetadata']>): string {
    const picture = [
      tech.videoCodec,
      tech.width && tech.height ? `${tech.width}×${tech.height}` : undefined,
      tech.aspectRatio,
      tech.frameRate ? `${tech.frameRate} fps` : undefined,
    ].filter(Boolean);
    const sound = [
      tech.audioCodec,
      tech.audioChannels ? `${tech.audioChannels}ch` : undefined,
    ].filter(Boolean);
    const parts = [
      tech.container,
      picture.length ? picture.join(' ') : undefined,
      sound.length ? sound.join(' ') : undefined,
      tech.durationSec !== undefined ? `${tech.durationSec} s` : undefined,
    ].filter(Boolean);
    return parts.join(' · ');
  }

  /** A registered job's asset, as its editor tab — titled by the file it came from. */
  protected openAsset(job: IngestJob): void {
    if (!job.assetId) return;
    this.editors.open({
      type: 'asset',
      resourceId: job.assetId,
      title: job.filename ?? job.assetId,
      icon: 'codicon-file-media',
    });
  }

  protected formatSize(bytes: number | undefined): string {
    if (bytes === undefined) return '—';
    if (bytes < 1024) return `${bytes} B`;
    if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
    if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
    return `${(bytes / (1024 * 1024 * 1024)).toFixed(1)} GB`;
  }
}

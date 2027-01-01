import {
  ChangeDetectionStrategy,
  Component,
  computed,
  effect,
  inject,
  signal,
} from '@angular/core';
import { FormsModule } from '@angular/forms';
import { map } from 'rxjs';
import { failureOf, FailureMessage, type Failure } from '../../../core/failure.component.ts';
import { Announcer } from '../../../core/announcer.ts';
import type { IngestJob } from '../../../core/generated/rim.types.ts';
import { IfCanDirective } from '../../../core/if-can.directive.ts';
import { IngestService } from '../../../core/ingest.service.ts';
import { PermissionService } from '../../../core/permission.service.ts';
import { RecordersService } from '../../../core/recorders.service.ts';
import { TransferStore } from '../../../core/transfer.store.ts';
import { WatchersService } from '../../../core/watchers.service.ts';
import { ServiceWords } from '../../../core/service-words.component.ts';
import { CollectionBase } from '../collection-base.ts';
import { CollectionLayout } from '../collection-layout.ts';
import { DataGrid, type GridColumn, type Tone } from '../data-grid.ts';
import {
  formatSize,
  formatTech,
  NO_SOURCE_NAMES,
  sourceIcon,
  sourceLabel,
  type SourceNames,
} from './job.model.ts';

const TONE: Partial<Record<IngestJob['state'], Tone>> = {
  validating: 'warning',
  quarantined: 'warning',
  rejected: 'danger',
  accepted: 'success',
  registered: 'success',
};

/**
 * Ingest › Queue (EP-20.3; RIM through the gateway): the channel's jobs newest first (EP-15.6). A
 * quarantined one carries the acceptance rule's or the probe's reason (EP-15.3/15.4) until an
 * operator with `ingest:approve` accepts or rejects it — in the pane, which shows what the probe
 * read and, once registered, opens the asset (EP-15.5: the asset id is the job id).
 *
 * A job uploaded from anywhere in Studio joins the grid when its transfer settles (the transfer
 * tray's store), without a refetch. A watched or recorded job is named by its watcher or recorder
 * when this session may list them (`ingest:admin`), by its kind when it may not.
 */
@Component({
  selector: 'atlas-queue-collection',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [FormsModule, CollectionLayout, DataGrid, IfCanDirective, ServiceWords, FailureMessage],
  template: `
    <atlas-collection-layout
      [heading]="locale.t('ingest.view.queue')"
      icon="codicon-inbox"
      [count]="rows().length"
      [busy]="loading()"
      [loaded]="loaded()"
      [error]="error()"
      [paneOpen]="paneOpen()"
      [paneTitle]="chosen() ? title(chosen()!) : ''"
      [(filter)]="filter"
      (refresh)="load()"
      (closePane)="closePane()"
    >
      <atlas-data-grid
        grid
        [columns]="columns()"
        [rows]="rows()"
        [rowId]="rowId"
        [selected]="selected()"
        [filter]="filter()"
        [empty]="locale.t('ingest.empty')"
        (chosen)="pick($event)"
      />
      @if (chosen(); as job) {
        <div detail class="job">
          <dl class="facts">
            <dt>{{ locale.t('grid.source') }}</dt>
            <dd>
              <span [class]="'codicon ' + icon(job)" aria-hidden="true"></span>
              {{ source(job) }}
            </dd>
            <dt>{{ locale.t('grid.state') }}</dt>
            <dd class="state" [attr.data-tone]="tone(job)">
              {{ locale.t('ingest.state.' + job.state) }}
            </dd>
            <dt>{{ locale.t('grid.size') }}</dt>
            <dd>{{ size(job.sizeBytes) }}</dd>
            @if (job.technicalMetadata; as tech) {
              <dt>{{ locale.t('grid.media') }}</dt>
              <dd class="tech">{{ techOf(tech) }}</dd>
            }
            <dt>{{ locale.t('grid.id') }}</dt>
            <dd class="job-id">{{ job.id }}</dd>
            <dt>{{ locale.t('grid.updated') }}</dt>
            <dd>{{ when(job.updatedAt) }}</dd>
          </dl>
          @if (job.reason) {
            <p class="job-reason" role="note" [atlasWords]="job.reason" orPerson></p>
          }
          @if (actionError(); as failed) {
            <atlas-failure class="error" [failure]="failed" />
          }
          @if (job.assetId) {
            <div class="buttons">
              <button type="button" class="job-asset" (click)="openAsset(job)">
                <span class="codicon codicon-file-media" aria-hidden="true"></span>
                {{ locale.t('ingest.openAsset') }}
              </button>
            </div>
          }
          @if (job.state === 'quarantined') {
            <form class="decide" *atlasIfCan="'ingest:approve'" (ngSubmit)="reject(job)">
              <div class="buttons">
                <button
                  type="button"
                  class="primary accept"
                  [disabled]="busy()"
                  (click)="accept(job)"
                >
                  {{ locale.t('ingest.accept') }}
                </button>
              </div>
              <label>
                <span>{{ locale.t('ingest.rejectPrompt') }}</span>
                <textarea name="reason" rows="2" [(ngModel)]="reason"></textarea>
              </label>
              <div class="buttons">
                <button type="submit" class="danger reject" [disabled]="busy() || !reason.trim()">
                  {{ locale.t('ingest.reject') }}
                </button>
              </div>
            </form>
          }
        </div>
      }
    </atlas-collection-layout>
  `,
  styleUrl: '../collection.scss',
  styles: `
    .job,
    .decide {
      display: grid;
      gap: var(--spacing-size80);
    }
    .job {
      padding: var(--spacing-size120);
    }
    .decide label {
      display: grid;
      gap: var(--spacing-size40);
      font-size: var(--font-size-label1);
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
    .job-id {
      font-family: var(--font-mono);
    }
    .state[data-tone='danger'],
    .job-reason {
      color: var(--color-danger-text);
    }
    .state[data-tone='warning'] {
      color: var(--color-warning-text);
    }
    .state[data-tone='success'] {
      color: var(--color-success-text);
    }
    .job-reason {
      margin: 0;
    }
  `,
})
export class QueueCollection extends CollectionBase<IngestJob> {
  private readonly api = inject(IngestService);
  private readonly watchersApi = inject(WatchersService);
  private readonly recordersApi = inject(RecordersService);
  private readonly permissions = inject(PermissionService);
  private readonly transfers = inject(TransferStore);
  private readonly announcer = inject(Announcer);
  readonly rowId = (j: IngestJob): string => j.id;

  protected readonly names = signal<SourceNames>(NO_SOURCE_NAMES);
  protected readonly actionError = signal<Failure | null>(null);
  protected readonly chosen = computed(() => this.rows().find((j) => j.id === this.selected()));
  protected reason = '';

  protected readonly columns = computed<readonly GridColumn<IngestJob>[]>(() => {
    const names = this.names();
    return [
      {
        key: 'source',
        label: this.locale.t('grid.source'),
        value: (j) => sourceLabel(j, names, (k) => this.locale.t(k)),
        width: '12rem',
      },
      { key: 'file', label: this.locale.t('grid.file'), value: (j) => j.filename ?? '' },
      {
        key: 'state',
        label: this.locale.t('grid.state'),
        value: (j) => this.locale.t('ingest.state.' + j.state),
        tone: (j) => this.tone(j),
        width: '9rem',
      },
      {
        key: 'size',
        label: this.locale.t('grid.size'),
        value: (j) => formatSize(j.sizeBytes),
        align: 'end',
        width: '7rem',
      },
      {
        key: 'created',
        label: this.locale.t('grid.created'),
        value: (j) => this.when(j.createdAt),
        sortValue: (j) => j.createdAt,
        width: '12rem',
      },
    ];
  });

  /** A settled upload's job, from wherever it was started: added, or newer than the row it is. */
  private readonly uploads = effect(() => {
    const jobs = this.transfers
      .transfers()
      .filter((t) => t.state === 'done' && t.job)
      .map((t) => t.job!);
    if (jobs.length === 0) return;
    this.rows.update((rows) => {
      let next = rows;
      for (const job of jobs) {
        const at = next.findIndex((r) => r.id === job.id);
        if (at === -1) next = [job, ...next];
        else if (job.version > next[at]!.version) next = next.map((r, i) => (i === at ? job : r));
      }
      return next;
    });
  });

  override ngOnInit(): void {
    super.ngOnInit();
    // The names of the sources — `ingest:admin` lists them; without it a job says its kind.
    if (!this.permissions.can('ingest:admin')) return;
    this.watchersApi.list().subscribe({
      next: (list) =>
        this.names.update((n) => ({ ...n, watchers: new Map(list.map((w) => [w.id, w.name])) })),
      error: () => undefined,
    });
    this.recordersApi.list().subscribe({
      next: (list) =>
        this.names.update((n) => ({ ...n, recorders: new Map(list.map((r) => [r.id, r.name])) })),
      error: () => undefined,
    });
  }

  protected fetch() {
    return this.api.list({ limit: 100 }).pipe(map((page) => page.items));
  }

  protected pick(job: IngestJob): void {
    this.choose(job);
    this.reason = '';
    this.actionError.set(null);
  }

  protected title(job: IngestJob): string {
    return job.filename ?? job.id;
  }

  protected icon(job: IngestJob): string {
    return sourceIcon(job);
  }

  protected source(job: IngestJob): string {
    return sourceLabel(job, this.names(), (k) => this.locale.t(k));
  }

  protected tone(job: IngestJob): Tone {
    return TONE[job.state] ?? null;
  }

  protected size(bytes: number | undefined): string {
    return formatSize(bytes);
  }

  protected techOf(tech: NonNullable<IngestJob['technicalMetadata']>): string {
    return formatTech(tech);
  }

  protected accept(job: IngestJob): void {
    this.decide(this.api.accept(job.id), 'ingest.acceptError', 'accepted');
  }

  protected reject(job: IngestJob): void {
    const reason = this.reason.trim();
    if (!reason) return;
    this.decide(this.api.reject(job.id, reason), 'ingest.rejectError', 'rejected');
  }

  /** The job RIM returns replaces its row: no refetch of the whole queue. The decision is spoken. */
  private decide(
    request: ReturnType<IngestService['accept']>,
    failure: string,
    done: 'accepted' | 'rejected',
  ): void {
    this.busy.set(true);
    this.actionError.set(null);
    request.subscribe({
      next: (updated) => {
        this.busy.set(false);
        this.reason = '';
        this.announcer.say(this.locale.t('ingest.done.' + done));
        this.rows.update((rows) => rows.map((r) => (r.id === updated.id ? updated : r)));
      },
      error: (err: unknown) => {
        this.busy.set(false);
        this.actionError.set(failureOf(err, this.locale.t(failure)));
      },
    });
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
}

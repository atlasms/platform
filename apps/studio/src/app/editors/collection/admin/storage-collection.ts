import { NgTemplateOutlet } from '@angular/common';
import { ChangeDetectionStrategy, Component, computed, inject, signal } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { map, type Observable } from 'rxjs';
import type { StorageTarget, Tier } from '../../../core/generated/hsm.types.ts';
import { StorageTargetsService } from '../../../core/storage-targets.service.ts';
import { draftComplete, draftOf, emptyDraft, inputOf, type TargetDraft } from './storage.model.ts';
import { CollectionBase } from '../collection-base.ts';
import { CollectionLayout } from '../collection-layout.ts';
import { DataGrid, type GridColumn } from '../data-grid.ts';

const TIERS: readonly Tier[] = ['online', 'near-line', 'offline'];

/**
 * Admin › Media processing › Storage targets (ADR-0009): where HSM keeps each tier's files, for
 * this channel and the platform. A target is edited in the pane over the version read — a 409
 * re-reads and keeps nothing. Disabled, never deleted: files may still live there.
 */
@Component({
  selector: 'atlas-storage-collection',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [FormsModule, NgTemplateOutlet, CollectionLayout, DataGrid],
  template: `
    <atlas-collection-layout
      [heading]="locale.t('admin.storage')"
      icon="codicon-database"
      [count]="rows().length"
      [busy]="loading()"
      [loaded]="loaded()"
      [error]="error()"
      [canCreate]="true"
      [createLabel]="locale.t('storage.new')"
      [paneOpen]="paneOpen()"
      [paneTitle]="creating() ? locale.t('storage.new') : (chosen()?.name ?? '')"
      [(filter)]="filter"
      (create)="startNew()"
      (refresh)="load()"
      (closePane)="closePane()"
    >
      <atlas-data-grid
        grid
        [columns]="columns"
        [rows]="rows()"
        [rowId]="rowId"
        [selected]="selected()"
        [filter]="filter()"
        [empty]="locale.t('storage.none')"
        (chosen)="pick($event)"
      />
      @if (creating()) {
        <form detail class="create-form" (submit)="$event.preventDefault(); create()">
          <ng-container *ngTemplateOutlet="form; context: { d: draft }" />
          <label>
            <span>{{ locale.t('storage.scope') }}</span>
            <select name="scope" [(ngModel)]="scope">
              <option value="channel">{{ locale.t('admin.scopeChannel') }}</option>
              <option value="platform">{{ locale.t('admin.platformWide') }}</option>
            </select>
          </label>
          @if (createError()) {
            <p class="error" role="alert">{{ createError() }}</p>
          }
          <button class="primary create" type="submit" [disabled]="busy() || !complete(draft)">
            {{ locale.t('admin.create') }}
          </button>
        </form>
      } @else if (chosen(); as t) {
        <form detail class="create-form" (submit)="$event.preventDefault(); save(t)">
          <ng-container *ngTemplateOutlet="form; context: { d: editDraft }" />
          @if (writeError()) {
            <p class="error" role="alert">{{ writeError() }}</p>
          }
          <div class="buttons">
            <button class="primary save" type="submit" [disabled]="busy() || !complete(editDraft)">
              {{ locale.t('admin.save') }}
            </button>
            <button type="button" class="link" (click)="pick(t)">
              {{ locale.t('admin.revert') }}
            </button>
          </div>
        </form>
      }
    </atlas-collection-layout>

    <ng-template #form let-d="d">
      <div class="fields">
        <label>
          <span>{{ locale.t('storage.name') }}</span>
          <input name="name" [(ngModel)]="d.name" autocomplete="off" />
        </label>
        <label>
          <span>{{ locale.t('storage.tierLabel') }}</span>
          <select name="tier" [(ngModel)]="d.tier">
            @for (tier of tiers; track tier) {
              <option [value]="tier">{{ locale.t('storage.tier.' + tier) }}</option>
            }
          </select>
        </label>
        <label>
          <span>{{ locale.t('storage.kind') }}</span>
          <select name="kind" [(ngModel)]="d.kind">
            <option value="fs">{{ locale.t('storage.fs') }}</option>
            <option value="s3">S3</option>
          </select>
        </label>
        @if (d.kind === 'fs') {
          <label>
            <span>{{ locale.t('storage.root') }}</span>
            <input
              name="root"
              [(ngModel)]="d.root"
              autocomplete="off"
              placeholder="/mnt/atlas/online"
            />
          </label>
        } @else {
          <label>
            <span>{{ locale.t('storage.bucket') }}</span>
            <input name="bucket" [(ngModel)]="d.bucket" autocomplete="off" />
          </label>
          <label>
            <span>{{ locale.t('storage.endpoint') }}</span>
            <input
              name="endpoint"
              [(ngModel)]="d.endpoint"
              autocomplete="off"
              placeholder="https://s3.example"
            />
          </label>
          <label>
            <span>{{ locale.t('storage.region') }}</span>
            <input
              name="region"
              [(ngModel)]="d.region"
              autocomplete="off"
              placeholder="us-east-1"
            />
          </label>
          <label>
            <span>{{ locale.t('storage.prefix') }}</span>
            <input name="prefix" [(ngModel)]="d.prefix" autocomplete="off" />
          </label>
          <label class="check">
            <input type="checkbox" name="forcePathStyle" [(ngModel)]="d.forcePathStyle" />
            <span>{{ locale.t('storage.pathStyle') }}</span>
          </label>
          <label>
            <span>{{ locale.t('storage.credentialRef') }}</span>
            <input name="credentialRef" [(ngModel)]="d.credentialRef" autocomplete="off" />
          </label>
          <p class="muted">{{ locale.t('storage.credentialHint') }}</p>
        }
        <label class="check">
          <input type="checkbox" name="isDefault" [(ngModel)]="d.isDefault" />
          <span>{{ locale.t('storage.isDefault') }}</span>
        </label>
        <label class="check">
          <input type="checkbox" name="enabled" [(ngModel)]="d.enabled" />
          <span>{{ locale.t('storage.enabled') }}</span>
        </label>
      </div>
    </ng-template>
  `,
  styleUrl: '../collection.scss',
  styles: `
    .fields {
      display: grid;
      gap: var(--spacing-size80);
    }
    .fields label:not(.check) {
      display: grid;
      gap: var(--spacing-size40);
      font-size: var(--font-size-label1);
    }
  `,
})
export class StorageCollection extends CollectionBase<StorageTarget> {
  private readonly api = inject(StorageTargetsService);
  readonly rowId = (t: StorageTarget): string => t.id;

  protected readonly tiers = TIERS;
  protected readonly writeError = signal<string | null>(null);
  protected readonly chosen = computed(() => this.rows().find((t) => t.id === this.selected()));
  protected draft: TargetDraft = emptyDraft();
  protected editDraft: TargetDraft = emptyDraft();
  protected scope: 'channel' | 'platform' = 'channel';

  protected readonly columns: readonly GridColumn<StorageTarget>[] = [
    { key: 'name', label: this.locale.t('storage.name'), value: (t) => t.name },
    {
      key: 'tier',
      label: this.locale.t('storage.tierLabel'),
      value: (t) => this.locale.t('storage.tier.' + t.tier),
      width: '8rem',
    },
    {
      key: 'location',
      label: this.locale.t('grid.location'),
      value: (t) => (t.kind === 'fs' ? (t.root ?? '') : 's3://' + (t.s3?.bucket ?? '')),
      mono: true,
    },
    {
      key: 'scope',
      label: this.locale.t('grid.scope'),
      value: (t) => this.locale.t(t.channelId ? 'admin.scopeChannel' : 'admin.platformWide'),
      width: '9rem',
    },
    {
      key: 'state',
      label: this.locale.t('grid.state'),
      value: (t) =>
        !t.enabled
          ? this.locale.t('storage.disabled')
          : t.isDefault
            ? this.locale.t('storage.default')
            : '',
      tone: (t) => (t.enabled ? null : 'danger'),
      width: '8rem',
    },
  ];

  protected complete(d: TargetDraft): boolean {
    return draftComplete(d);
  }

  /** By tier, the channel's before the platform's, then by name. */
  protected fetch(): Observable<readonly StorageTarget[]> {
    return this.api
      .list()
      .pipe(
        map((list) =>
          [...list].sort((a, b) =>
            `${a.tier}.${a.channelId ? 0 : 1}.${a.name}`.localeCompare(
              `${b.tier}.${b.channelId ? 0 : 1}.${b.name}`,
            ),
          ),
        ),
      );
  }

  protected startNew(): void {
    this.draft = emptyDraft();
    this.startCreate();
  }

  /** The pane's form starts from the target chosen (and Revert starts it again). */
  protected pick(t: StorageTarget): void {
    this.choose(t);
    this.editDraft = draftOf(t);
    this.writeError.set(null);
  }

  protected create(): void {
    if (this.busy() || !draftComplete(this.draft)) return;
    this.busy.set(true);
    this.createError.set(null);
    this.api.create(inputOf(this.draft), this.scope).subscribe({
      next: (target) => {
        this.created(target);
        this.pick(target);
        this.load();
      },
      error: (err: { error?: { message?: string } }) =>
        this.createFailed(err.error?.message ?? this.locale.t('admin.writeError')),
    });
  }

  protected save(t: StorageTarget): void {
    if (this.busy() || !draftComplete(this.editDraft)) return;
    this.busy.set(true);
    this.writeError.set(null);
    this.api.update(t.id, t.version, inputOf(this.editDraft)).subscribe({
      next: (saved) => {
        this.busy.set(false);
        this.rows.update((rows) => rows.map((r) => (r.id === saved.id ? saved : r)));
        this.editDraft = draftOf(saved);
        this.formSettled();
        this.load();
      },
      error: (err: { status?: number; error?: { message?: string } }) => {
        this.busy.set(false);
        if (err.status === 409) {
          this.writeError.set(this.locale.t('storage.conflict'));
          this.load();
          return;
        }
        this.writeError.set(err.error?.message ?? this.locale.t('admin.writeError'));
      },
    });
  }
}

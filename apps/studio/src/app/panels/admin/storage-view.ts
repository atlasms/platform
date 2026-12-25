import { ChangeDetectionStrategy, Component, inject, signal } from '@angular/core';
import { NgTemplateOutlet } from '@angular/common';
import { FormsModule } from '@angular/forms';
import type { Observable } from 'rxjs';
import type { StorageTarget, StorageTargetInput, Tier } from '../../core/generated/hsm.types.ts';
import { LocaleService } from '../../core/locale.service.ts';
import { StorageTargetsService } from '../../core/storage-targets.service.ts';

const TIERS: readonly Tier[] = ['online', 'near-line', 'offline'];

/** A target as the form holds it — every field text or a flag, whichever kind it is. */
export interface TargetDraft {
  name: string;
  tier: Tier;
  kind: 'fs' | 's3';
  root: string;
  endpoint: string;
  region: string;
  bucket: string;
  prefix: string;
  forcePathStyle: boolean;
  credentialRef: string;
  isDefault: boolean;
  enabled: boolean;
}

export const emptyDraft = (): TargetDraft => ({
  name: '',
  tier: 'online',
  kind: 'fs',
  root: '',
  endpoint: '',
  region: '',
  bucket: '',
  prefix: '',
  forcePathStyle: false,
  credentialRef: '',
  isDefault: false,
  enabled: true,
});

export function draftOf(t: StorageTarget): TargetDraft {
  return {
    name: t.name,
    tier: t.tier,
    kind: t.kind,
    root: t.root ?? '',
    endpoint: t.s3?.endpoint ?? '',
    region: t.s3?.region ?? '',
    bucket: t.s3?.bucket ?? '',
    prefix: t.s3?.prefix ?? '',
    forcePathStyle: t.s3?.forcePathStyle ?? false,
    credentialRef: t.credentialRef ?? '',
    isDefault: t.isDefault ?? false,
    enabled: t.enabled ?? true,
  };
}

/** The input HSM takes: only the fields of the target's own kind, blanks left out. */
export function inputOf(d: TargetDraft): StorageTargetInput {
  const base = {
    name: d.name.trim(),
    tier: d.tier,
    kind: d.kind,
    isDefault: d.isDefault,
    enabled: d.enabled,
  };
  if (d.kind === 'fs') return { ...base, root: d.root.trim() };
  return {
    ...base,
    s3: {
      bucket: d.bucket.trim(),
      ...(d.endpoint.trim() ? { endpoint: d.endpoint.trim() } : {}),
      ...(d.region.trim() ? { region: d.region.trim() } : {}),
      ...(d.prefix.trim() ? { prefix: d.prefix.trim() } : {}),
      ...(d.forcePathStyle ? { forcePathStyle: true } : {}),
    },
    ...(d.credentialRef.trim() ? { credentialRef: d.credentialRef.trim() } : {}),
  };
}

/** Enough to send: a name, and the location its kind needs. HSM judges the rest. */
export function draftComplete(d: TargetDraft): boolean {
  if (!d.name.trim()) return false;
  return d.kind === 'fs' ? d.root.trim().startsWith('/') : d.bucket.trim() !== '';
}

/**
 * The Admin panel's Storage view (ADR-0009; HSM, `storage:admin`): where each tier's files are
 * written. The channel's own targets and the platform's, the default of each tier marked. A target
 * is disabled, never deleted — files placed there still name it. An S3 target's credential is the
 * NAME of an entry in HSM's credentials Secret, never the secret itself. Every save is over the
 * version read; a 409 reloads.
 */
@Component({
  selector: 'atlas-storage-view',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [FormsModule, NgTemplateOutlet],
  template: `
    <details class="new" [open]="creating()">
      <summary (click)="creating.set(!creating()); $event.preventDefault()">
        {{ locale.t('storage.new') }}
      </summary>
      <ng-container *ngTemplateOutlet="form; context: { d: draft }" />
      <label>
        <span>{{ locale.t('storage.scope') }}</span>
        <select name="scope" [(ngModel)]="scope">
          <option value="channel">{{ locale.t('admin.scopeChannel') }}</option>
          <option value="platform">{{ locale.t('admin.platformWide') }}</option>
        </select>
      </label>
      <button
        type="button"
        class="primary create"
        [disabled]="busy() || !complete(draft)"
        (click)="create()"
      >
        {{ locale.t('admin.create') }}
      </button>
    </details>

    @if (error()) {
      <p class="error" role="alert">
        {{ error() }}
        <button type="button" class="link" (click)="load()">
          {{ locale.t('categories.reload') }}
        </button>
      </p>
    }
    @if (loading()) {
      <p class="muted">{{ locale.t('admin.loading') }}</p>
    } @else if (targets().length === 0) {
      <p class="muted">{{ locale.t('storage.none') }}</p>
    } @else {
      <ul class="items">
        @for (t of targets(); track t.id) {
          <li class="target" [attr.data-id]="t.id">
            <div class="row">
              <span class="title">{{ t.name }}</span>
              <span class="state">{{ locale.t('storage.tier.' + t.tier) }}</span>
              <code class="muted">{{
                t.kind === 'fs' ? t.root : 's3://' + (t.s3?.bucket ?? '')
              }}</code>
              @if (t.isDefault) {
                <span class="state">{{ locale.t('storage.default') }}</span>
              }
              @if (!t.channelId) {
                <span class="state">{{ locale.t('admin.platformWide') }}</span>
              }
              @if (!t.enabled) {
                <span class="state" data-state="disabled">{{ locale.t('storage.disabled') }}</span>
              }
            </div>
            @if (editing() === t.id) {
              <ng-container *ngTemplateOutlet="form; context: { d: editDraft }" />
              <div class="row">
                <button
                  type="button"
                  class="primary save"
                  [disabled]="busy() || !complete(editDraft)"
                  (click)="save(t)"
                >
                  {{ locale.t('admin.save') }}
                </button>
                <button type="button" class="link" (click)="editing.set(null)">
                  {{ locale.t('admin.revert') }}
                </button>
              </div>
            } @else {
              <button type="button" class="link edit" (click)="edit(t)">
                {{ locale.t('vocab.edit') }}
              </button>
            }
          </li>
        }
      </ul>
    }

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
  styleUrl: './admin-view.scss',
  styles: `
    .fields {
      display: grid;
      gap: var(--spacing-size40);
      font-size: var(--font-size-body2);
    }
    .fields label {
      display: grid;
      gap: 2px;
    }
    .fields .check {
      display: flex;
      gap: var(--spacing-size40);
      align-items: center;
    }
    .target .row {
      display: flex;
      flex-wrap: wrap;
      gap: var(--spacing-size40);
      align-items: center;
    }
  `,
})
export class StorageView {
  private readonly api = inject(StorageTargetsService);
  protected readonly locale = inject(LocaleService);

  protected readonly tiers = TIERS;
  protected readonly targets = signal<StorageTarget[]>([]);
  protected readonly loading = signal(true);
  protected readonly error = signal<string | null>(null);
  protected readonly busy = signal(false);
  protected readonly creating = signal(false);
  protected readonly editing = signal<string | null>(null);

  protected draft: TargetDraft = emptyDraft();
  protected editDraft: TargetDraft = emptyDraft();
  protected scope: 'channel' | 'platform' = 'channel';

  constructor() {
    this.load();
  }

  protected complete(d: TargetDraft): boolean {
    return draftComplete(d);
  }

  protected load(): void {
    this.loading.set(true);
    this.api.list().subscribe({
      next: (list) => {
        this.targets.set(
          [...list].sort((a, b) =>
            `${a.tier}.${a.channelId ? 0 : 1}.${a.name}`.localeCompare(
              `${b.tier}.${b.channelId ? 0 : 1}.${b.name}`,
            ),
          ),
        );
        this.loading.set(false);
      },
      error: () => {
        this.error.set(this.locale.t('admin.loadError'));
        this.loading.set(false);
      },
    });
  }

  protected edit(t: StorageTarget): void {
    this.editDraft = draftOf(t);
    this.editing.set(t.id);
  }

  protected create(): void {
    if (this.busy() || !draftComplete(this.draft)) return;
    this.write(this.api.create(inputOf(this.draft), this.scope), () => {
      this.creating.set(false);
      this.draft = emptyDraft();
    });
  }

  protected save(t: StorageTarget): void {
    if (this.busy() || !draftComplete(this.editDraft)) return;
    this.write(this.api.update(t.id, t.version, inputOf(this.editDraft)), () =>
      this.editing.set(null),
    );
  }

  private write(request: Observable<StorageTarget>, then: () => void): void {
    this.busy.set(true);
    this.error.set(null);
    request.subscribe({
      next: () => {
        this.busy.set(false);
        then();
        this.load();
      },
      error: (err: { status?: number; error?: { message?: string } }) => {
        this.busy.set(false);
        if (err.status === 409) {
          this.error.set(this.locale.t('storage.conflict'));
          this.editing.set(null);
          this.load();
          return;
        }
        this.error.set(err.error?.message ?? this.locale.t('admin.writeError'));
      },
    });
  }
}

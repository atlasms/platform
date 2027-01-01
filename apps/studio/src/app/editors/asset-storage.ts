import { ChangeDetectionStrategy, Component, inject, input, signal } from '@angular/core';
import type { File as HsmFile } from '../core/generated/hsm.types.ts';
import { LocaleService } from '../core/locale.service.ts';
import { AssetLocationService } from '../core/storage-targets.service.ts';

/**
 * Where the asset's bytes are, asked of HSM itself (`GET /assets/{id}/location`): the storage
 * target and path of each file, its tier and status, and every replica. Asked on demand — the
 * Files table above is MAM's mirror and is enough to work with; this is the record to check it
 * against.
 */
@Component({
  selector: 'atlas-asset-storage',
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    <section class="storage">
      <button type="button" class="link locate" [disabled]="loading()" (click)="locate()">
        {{ locale.t('assetEditor.whereStored') }}
      </button>
      @if (error()) {
        <p class="note" role="alert">{{ error() }}</p>
      }
      @if (files(); as list) {
        @if (list.length === 0) {
          <p class="note">{{ locale.t('assetEditor.noStoredFiles') }}</p>
        } @else {
          <div class="table-scroll">
            <table class="files-table">
              <thead>
                <tr>
                  <th scope="col">{{ locale.t('assetEditor.fileKind') }}</th>
                  <th scope="col">{{ locale.t('assetEditor.storageTarget') }}</th>
                  <th scope="col">{{ locale.t('assetEditor.fileTier') }}</th>
                  <th scope="col">{{ locale.t('assetEditor.fileStatus') }}</th>
                  <th scope="col">{{ locale.t('assetEditor.filePath') }}</th>
                  <th scope="col">{{ locale.t('assetEditor.replicas') }}</th>
                </tr>
              </thead>
              <tbody>
                @for (f of list; track f.id) {
                  <tr [attr.data-status]="f.storage.status">
                    <td>
                      {{ locale.t('assetEditor.fileKind.' + f.kind)
                      }}{{ f.variant ? ' / ' + f.variant : '' }}
                    </td>
                    <td>
                      <code>{{ f.storage.targetId }}</code>
                    </td>
                    <td>{{ f.storage.tier }}</td>
                    <td>{{ locale.t('assetEditor.fileStatuses.' + f.storage.status) }}</td>
                    <td>
                      <code>{{ f.storage.path }}</code>
                    </td>
                    <td class="replicas">
                      @for (r of f.replicas; track r.targetId + r.path) {
                        <div>
                          <code>{{ r.targetId }}</code> · {{ r.tier }}
                        </div>
                      } @empty {
                        <span class="note">—</span>
                      }
                    </td>
                  </tr>
                }
              </tbody>
            </table>
          </div>
        }
      }
    </section>
  `,
  styles: `
    .storage {
      margin-block-start: var(--spacing-size120);
    }
    table {
      inline-size: 100%;
      border-collapse: collapse;
      font-size: var(--font-size-body2);
    }
    th,
    td {
      text-align: start;
      padding: 2px var(--spacing-size40);
      border-block-start: 1px solid var(--color-border);
      overflow-wrap: anywhere;
    }
  `,
})
export class AssetStorage {
  private readonly api = inject(AssetLocationService);
  protected readonly locale = inject(LocaleService);

  readonly assetId = input.required<string>();

  protected readonly files = signal<HsmFile[] | null>(null);
  protected readonly loading = signal(false);
  protected readonly error = signal<string | null>(null);

  protected locate(): void {
    this.loading.set(true);
    this.error.set(null);
    this.api.of(this.assetId()).subscribe({
      next: (files) => {
        this.loading.set(false);
        this.files.set(files);
      },
      error: (err: { status?: number }) => {
        this.loading.set(false);
        this.error.set(
          this.locale.t(
            err.status === 403 ? 'assetEditor.storageForbidden' : 'assetEditor.storageError',
          ),
        );
      },
    });
  }
}

import { ChangeDetectionStrategy, Component, computed, inject, signal } from '@angular/core';
import { CategoriesService } from '../core/categories.service.ts';
import { pickerOptions } from '../core/category-tree.ts';
import type { Category } from '../core/generated/mam.types.ts';
import { IfCanDirective } from '../core/if-can.directive.ts';
import { LocaleService } from '../core/locale.service.ts';
import { PermissionService } from '../core/permission.service.ts';
import { SessionStore } from '../core/session.store.ts';
import { UploadService } from '../core/upload.service.ts';
import { EditorStore } from '../workbench/editor.store.ts';
import { NavTree, type NavNode } from '../workbench/nav-tree.ts';
import { collectionLeaf, openCollection } from './collection-leaf.ts';

type IngestView = 'queue' | 'watchers' | 'recorders' | 'rules';

const VIEWS: readonly { id: IngestView; icon: string; admin: boolean }[] = [
  { id: 'queue', icon: 'codicon-inbox', admin: false },
  { id: 'watchers', icon: 'codicon-eye', admin: true },
  { id: 'recorders', icon: 'codicon-record', admin: true },
  { id: 'rules', icon: 'codicon-checklist', admin: true },
];

/**
 * The Ingest/Import panel (EP-20.3) — upload, and the way into the queue and its sources.
 *
 * Upload hands files to the uploader (upload.service.ts) — chunked, resumable, against EP-15.1 —
 * whose progress the transfer tray shows, filed in the category chosen beside it (EP-34.2: RIM asks
 * MAM before any bytes, so a category this person may not file in fails at once).
 *
 * Below it, since #768, a navigation tree whose leaves open collection tabs: the **Queue** (the
 * channel's jobs, accepted or rejected in the pane — editors/collection/ingest/), and for
 * `ingest:admin` the **Watchers** (EP-15.2), **Recorders** (EP-39) and **Acceptance rules**
 * (EP-15.3). Uploading opens the queue, where each job joins when its transfer settles.
 */
@Component({
  selector: 'atlas-ingest-panel',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [NavTree, IfCanDirective],
  template: `
    <h2 class="panel-title">{{ locale.t('ingest.title') }}</h2>
    <div class="actions" *atlasIfCan="'ingest:write'">
      <label class="category">
        <span>{{ locale.t('ingest.category') }}</span>
        <select [value]="categoryId()" (change)="categoryId.set($any($event.target).value)">
          <option value="">{{ locale.t('ingest.noCategory') }}</option>
          @for (o of categoryOptions(); track o.id) {
            <option [value]="o.id" [disabled]="!o.choosable">{{ o.label }}</option>
          }
        </select>
      </label>
      <button type="button" class="primary upload" (click)="picker.click()">
        <span class="codicon codicon-cloud-upload" aria-hidden="true"></span>
        {{ locale.t('ingest.upload') }}
      </button>
    </div>

    <atlas-nav-tree
      [nodes]="tree()"
      [active]="active()"
      [label]="locale.t('ingest.title')"
      (opened)="open($any($event))"
    />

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
  private readonly uploads = inject(UploadService);
  private readonly categoriesApi = inject(CategoriesService);
  private readonly permissions = inject(PermissionService);
  private readonly session = inject(SessionStore);
  private readonly editors = inject(EditorStore);
  protected readonly locale = inject(LocaleService);

  /** EP-34.2: the channel's categories, for the upload's; '' is none. */
  private readonly categories = signal<Category[]>([]);
  protected readonly categoryId = signal('');
  protected readonly categoryOptions = computed(() =>
    pickerOptions(this.categories(), this.locale.locale()),
  );

  /** UX only — RIM enforces `ingest:admin` on every watcher, recorder and rule call. */
  private readonly canAdmin = computed(() => {
    this.session.policy(); // the dependency; the check reads it internally
    return this.permissions.can('ingest:admin');
  });

  protected readonly tree = computed<readonly NavNode[]>(() =>
    VIEWS.filter((v) => !v.admin || this.canAdmin()).map((v) => ({
      id: v.id,
      label: this.locale.t('ingest.view.' + v.id),
      icon: v.icon,
    })),
  );

  protected readonly active = computed(() => collectionLeaf(this.editors, 'ingest/'));

  constructor() {
    // The upload's category picker (EP-34.2). Unreadable leaves it with "none" only.
    if (this.permissions.can('ingest:write')) {
      this.categoriesApi.list().subscribe({
        next: (all) => this.categories.set(all),
        error: () => undefined,
      });
    }
  }

  protected open(id: IngestView): void {
    const view = VIEWS.find((v) => v.id === id);
    if (view)
      openCollection(this.editors, 'ingest/' + id, this.locale.t('ingest.view.' + id), view.icon);
  }

  /**
   * Each picked file becomes a transfer, and the queue opens: each job joins it when its transfer
   * settles. The picker is reset so choosing the same file again fires `change` again.
   */
  protected onFilesPicked(event: Event): void {
    const input = event.target as HTMLInputElement;
    const files = Array.from(input.files ?? []);
    input.value = '';
    if (files.length === 0) return;
    const categoryId = this.categoryId();
    for (const file of files) void this.uploads.start(file, categoryId ? { categoryId } : {});
    this.open('queue');
  }
}

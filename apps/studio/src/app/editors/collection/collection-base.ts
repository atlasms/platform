import { Directive, computed, inject, input, signal, type OnInit } from '@angular/core';
import type { Observable } from 'rxjs';
import { LocaleService } from '../../core/locale.service.ts';
import { EditorStore } from '../../workbench/editor.store.ts';

/**
 * What every collection tab does (#768): read its items, keep the chosen one, open the pane on it
 * or on a "new" form, and read again when the pane's editor saves or deletes. A collection's own
 * component adds its columns, its create form and the editor its pane shows.
 *
 * Unsaved edits in the pane mark the TAB dirty (so closing it asks), and choosing another row or
 * closing the pane asks before throwing them away.
 */
@Directive()
export abstract class CollectionBase<T> implements OnInit {
  protected readonly locale = inject(LocaleService);
  protected readonly editors = inject(EditorStore);

  /** The collection tab's own id — what its dirty dot belongs to. */
  readonly tabId = input.required<string>();

  protected readonly rows = signal<readonly T[]>([]);
  protected readonly loading = signal(false);
  protected readonly loaded = signal(false);
  protected readonly error = signal<string | null>(null);
  protected readonly filter = signal('');
  /** The row the pane shows; null with `creating` false is a closed pane. */
  protected readonly selected = signal<string | null>(null);
  protected readonly creating = signal(false);
  protected readonly paneOpen = computed(() => this.creating() || this.selected() !== null);
  protected readonly busy = signal(false);
  protected readonly createError = signal<string | null>(null);
  private paneDirty = false;

  protected abstract fetch(): Observable<readonly T[]>;
  abstract readonly rowId: (row: T) => string;

  /** First read — after the subclass's own fields (its service) exist. */
  ngOnInit(): void {
    this.load();
  }

  /** A moment as the person's locale writes it (its calendar and digits, studio-frontend.md §5). */
  protected when(iso: string): string {
    return new Intl.DateTimeFormat(this.locale.locale(), {
      dateStyle: 'medium',
      timeStyle: 'short',
    }).format(new Date(iso));
  }

  /** The pane's tab id for the item: what its editor is given, and what the bridge listens for. */
  protected paneIdOf(id: string): string {
    return `${this.tabId()}#${id}`;
  }

  protected load(): void {
    this.loading.set(true);
    this.error.set(null);
    this.fetch().subscribe({
      next: (rows) => {
        this.rows.set(rows);
        this.loading.set(false);
        this.loaded.set(true);
        // A row deleted elsewhere takes its pane with it.
        const chosen = this.selected();
        if (chosen !== null && !rows.some((r) => this.rowId(r) === chosen)) this.selected.set(null);
      },
      error: (err: unknown) => {
        this.error.set(this.errorOf(err));
        this.loading.set(false);
      },
    });
  }

  /** What the toolbar says when a read fails; a view whose service says more overrides it. */
  protected errorOf(_err: unknown): string {
    return this.locale.t('admin.loadError');
  }

  protected choose(row: T): void {
    const id = this.rowId(row);
    if (id === this.selected() && !this.creating()) return;
    if (!this.mayLeave()) return;
    this.creating.set(false);
    this.selected.set(id);
  }

  protected startCreate(): void {
    if (!this.mayLeave()) return;
    this.selected.set(null);
    this.createError.set(null);
    this.creating.set(true);
  }

  protected closePane(): void {
    if (!this.mayLeave()) return;
    this.selected.set(null);
    this.creating.set(false);
  }

  /** A new item: it joins the grid and the pane moves to it. */
  protected created(row: T): void {
    this.busy.set(false);
    this.creating.set(false);
    this.rows.update((rows) => [row, ...rows.filter((r) => this.rowId(r) !== this.rowId(row))]);
    this.selected.set(this.rowId(row));
  }

  protected createFailed(message: string): void {
    this.createError.set(message);
    this.busy.set(false);
  }

  protected paneDirtyChanged(dirty: boolean): void {
    this.paneDirty = dirty;
    this.editors.setDirty(this.tabId(), dirty);
  }

  /** The pane's item is gone (its editor deleted it). */
  protected paneClosed(): void {
    this.paneDirtyChanged(false);
    this.selected.set(null);
    this.load();
  }

  private mayLeave(): boolean {
    if (!this.paneDirty) return true;
    if (!window.confirm(this.locale.t('grid.discardChanges'))) return false;
    this.paneDirtyChanged(false);
    return true;
  }
}

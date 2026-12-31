import {
  Directive,
  computed,
  effect,
  inject,
  input,
  signal,
  untracked,
  type OnInit,
} from '@angular/core';
import type { Observable } from 'rxjs';
import { LocaleService } from '../../core/locale.service.ts';
import { EditorStore } from '../../workbench/editor.store.ts';
import { formatWhen } from '../../core/format.ts';

/**
 * What every collection tab does (#768): read its items, keep the chosen one, open the pane on it
 * or on a "new" form, and read again when the pane's editor saves or deletes. A collection's own
 * component adds its columns, its create form and the editor its pane shows.
 *
 * Unsaved edits in the pane mark the TAB dirty (so closing it asks), and choosing another row or
 * closing the pane asks before throwing them away. They are of two kinds: an item editor in the
 * pane reports its own (`paneDirtyChanged`); a form the collection shows in the pane itself — the
 * "new" form, or an inline edit — is dirty from the first thing typed or chosen in it (#795).
 *
 * An inline edit is over ONE reading of its row (#830). `formRow` is that reading, apart from `rows`,
 * which any read replaces: a save over the version in `rows` would pass the very check that is there
 * to catch someone else's change. A view with such a form fills it in `fillForm`, saves over
 * `formRow()`, and hands the answer to `formSaved`, `rowWritten` or `formConflict`.
 */
@Directive({ host: { '(input)': 'onFormInput($event)', '(change)': 'onFormInput($event)' } })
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
  /** The chosen row as the pane's own form was filled from it: what its edits are over. */
  protected readonly formRow = signal<T | null>(null);
  /** Why the pane's own form was refused. */
  protected readonly writeError = signal<string | null>(null);
  private paneDirty = false;
  /** Something has been typed or chosen in a form of the pane's own (`form[detail]`). */
  private formDirty = false;
  /**
   * Another form in the pane, or none — another row, a "new" form, a created item, a closed pane —
   * holds nothing typed yet. Leaving one with changes asked first (`mayLeave`).
   */
  private readonly formChanges = effect(() => {
    this.creating();
    this.selected();
    untracked(() => this.formSettled());
  });

  protected abstract fetch(): Observable<readonly T[]>;
  abstract readonly rowId: (row: T) => string;

  /** The pane's own form starts from this row: a view that edits a row in the pane fills it here. */
  protected fillForm(_row: T): void {}

  /** First read — after the subclass's own fields (its service) exist. */
  ngOnInit(): void {
    this.load();
  }

  /** A moment as the person's locale writes it (its calendar and digits, studio-frontend.md §5). */
  protected when(iso: string): string {
    return formatWhen(this.locale.locale(), iso);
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
        const chosen = this.selected();
        if (chosen === null) return;
        const row = rows.find((r) => this.rowId(r) === chosen);
        // A row deleted elsewhere takes its pane with it. One read again reaches the pane's form
        // only while nothing in it is unsaved.
        if (!row) this.showRow(null);
        else if (!this.formDirty) this.startForm(row);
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
    this.showRow(row);
  }

  protected startCreate(): void {
    if (!this.mayLeave()) return;
    this.showRow(null);
    this.createError.set(null);
    this.creating.set(true);
  }

  /** False when the pane holds unsaved edits and the person chose to stay. */
  protected closePane(): boolean {
    if (!this.mayLeave()) return false;
    this.showRow(null);
    this.creating.set(false);
    return true;
  }

  private showRow(row: T | null): void {
    this.selected.set(row === null ? null : this.rowId(row));
    this.writeError.set(null);
    if (row === null) this.formRow.set(null);
    else this.startForm(row);
  }

  private startForm(row: T): void {
    this.formRow.set(row);
    this.fillForm(row);
  }

  /** A new item: it joins the grid and the pane moves to it. */
  protected created(row: T): void {
    this.busy.set(false);
    this.creating.set(false);
    this.rows.update((rows) => [row, ...rows.filter((r) => this.rowId(r) !== this.rowId(row))]);
    this.showRow(row);
  }

  protected createFailed(message: string): void {
    this.createError.set(message);
    this.busy.set(false);
  }

  protected paneDirtyChanged(dirty: boolean): void {
    this.paneDirty = dirty;
    this.syncDirty();
  }

  /**
   * A change in the collection's own pane form makes the tab dirty. Only there: the filter is
   * not work, and an item editor in the pane reports for itself.
   */
  protected onFormInput(event: Event): void {
    if (this.formDirty || !this.paneOpen()) return;
    const target = event.target as Element | null;
    if (!target?.closest?.('form[detail]')) return;
    this.formDirty = true;
    this.syncDirty();
  }

  /** The pane's own form holds nothing unsaved: an inline edit saved, or a form replaced. */
  protected formSettled(): void {
    if (!this.formDirty) return;
    this.formDirty = false;
    this.syncDirty();
  }

  /** Put the row back in the pane's own form, in place of what was typed. */
  protected revertForm(): void {
    const row = this.formRow();
    if (row === null) return;
    this.writeError.set(null);
    this.formSettled();
    this.startForm(row);
  }

  /** The pane's own form was saved: the answer is the row, and what the form starts from now. */
  protected formSaved(row: T): void {
    this.formSettled();
    this.rowWritten(row);
  }

  /**
   * The chosen row was written by something other than its form's Save (a button beside it). This
   * person made the new version, so what they are still typing is over that one now.
   */
  protected rowWritten(row: T): void {
    this.rows.update((rows) => rows.map((r) => (this.rowId(r) === this.rowId(row) ? row : r)));
    if (this.formDirty) this.formRow.set(row);
    else this.startForm(row);
  }

  /** Someone else changed the row first: it is read again, and the form is filled from that. */
  protected formConflict(message: string): void {
    this.writeError.set(message);
    this.formSettled();
    this.load();
  }

  private syncDirty(): void {
    this.editors.setDirty(this.tabId(), this.paneDirty || this.formDirty);
  }

  /** The pane's item is gone (its editor deleted it). */
  protected paneClosed(): void {
    this.paneDirtyChanged(false);
    this.showRow(null);
    this.load();
  }

  private mayLeave(): boolean {
    if (!this.paneDirty && !this.formDirty) return true;
    if (!window.confirm(this.locale.t('grid.discardChanges'))) return false;
    this.paneDirty = false;
    this.formDirty = false;
    this.syncDirty();
    return true;
  }
}

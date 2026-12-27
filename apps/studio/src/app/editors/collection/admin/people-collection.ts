import { ChangeDetectionStrategy, Component, computed, inject, signal } from '@angular/core';
import { FormsModule } from '@angular/forms';
import type { Observable } from 'rxjs';
import type { Person } from '../../../core/generated/mam.types.ts';
import { PeopleService } from '../../../core/people.service.ts';
import { PermissionService } from '../../../core/permission.service.ts';
import { CollectionBase } from '../collection-base.ts';
import { CollectionLayout } from '../collection-layout.ts';
import { DataGrid, type GridColumn } from '../data-grid.ts';

/**
 * Admin › Catalogue › People (EP-28.5): the people register — the cast and crew a credit names.
 * A person is renamed or deprecated in the pane (never deleted: credits keep pointing at them).
 */
@Component({
  selector: 'atlas-people-collection',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [FormsModule, CollectionLayout, DataGrid],
  template: `
    <atlas-collection-layout
      [heading]="locale.t('admin.people')"
      icon="codicon-account"
      [count]="rows().length"
      [busy]="loading()"
      [loaded]="loaded()"
      [error]="error()"
      [canCreate]="canWrite()"
      [createLabel]="locale.t('people.new')"
      [paneOpen]="paneOpen()"
      [paneTitle]="creating() ? locale.t('people.new') : (chosen()?.name ?? '')"
      [(filter)]="filter"
      (create)="startCreate()"
      (refresh)="load()"
      (closePane)="closePane()"
    >
      <label tools class="check">
        <input
          type="checkbox"
          [ngModel]="showDeprecated()"
          (ngModelChange)="showDeprecated.set($event); load()"
        />
        <span>{{ locale.t('categories.showDeprecated') }}</span>
      </label>
      <atlas-data-grid
        grid
        [columns]="columns"
        [rows]="rows()"
        [rowId]="rowId"
        [selected]="selected()"
        [filter]="filter()"
        [empty]="locale.t('people.none')"
        (chosen)="pick($event)"
      />
      @if (creating()) {
        <form detail class="create-form" (ngSubmit)="create()">
          <label>
            <span>{{ locale.t('people.name') }}</span>
            <input name="name" [(ngModel)]="name" autocomplete="off" required />
          </label>
          <label>
            <span>{{ locale.t('people.imageRef') }}</span>
            <input name="imageRef" [(ngModel)]="imageRef" autocomplete="off" />
          </label>
          <p class="muted">{{ locale.t('people.minimal') }}</p>
          @if (createError()) {
            <p class="error" role="alert">{{ createError() }}</p>
          }
          <button class="primary" type="submit" [disabled]="busy() || !name.trim()">
            {{ locale.t('admin.create') }}
          </button>
        </form>
      } @else if (chosen(); as p) {
        <form detail class="create-form" (ngSubmit)="save(p)">
          <label>
            <span>{{ locale.t('people.name') }}</span>
            <input name="editName" [(ngModel)]="editName" [disabled]="!canWrite()" required />
          </label>
          <label>
            <span>{{ locale.t('people.imageRef') }}</span>
            <input name="editImage" [(ngModel)]="editImage" [disabled]="!canWrite()" />
          </label>
          @if (writeError()) {
            <p class="error" role="alert">{{ writeError() }}</p>
          }
          @if (canWrite()) {
            <div class="buttons">
              <button class="primary" type="submit" [disabled]="busy() || !editName.trim()">
                {{ locale.t('admin.save') }}
              </button>
              <button
                type="button"
                [class.danger]="!p.deprecatedAt"
                [disabled]="busy()"
                (click)="deprecate(p)"
              >
                {{
                  p.deprecatedAt ? locale.t('categories.restore') : locale.t('categories.deprecate')
                }}
              </button>
            </div>
          }
        </form>
      }
    </atlas-collection-layout>
  `,
  styleUrl: '../collection.scss',
})
export class PeopleCollection extends CollectionBase<Person> {
  private readonly api = inject(PeopleService);
  private readonly permissions = inject(PermissionService);
  readonly rowId = (p: Person): string => p.id;

  protected readonly showDeprecated = signal(false);
  protected readonly writeError = signal<string | null>(null);
  /** UX only — MAM enforces `people:admin` in the channel. */
  protected readonly canWrite = computed(() => this.permissions.can('people:admin'));
  protected readonly chosen = computed(() => this.rows().find((p) => p.id === this.selected()));
  protected name = '';
  protected imageRef = '';
  protected editName = '';
  protected editImage = '';

  protected readonly columns: readonly GridColumn<Person>[] = [
    { key: 'name', label: this.locale.t('people.name'), value: (p) => p.name },
    { key: 'imageRef', label: this.locale.t('people.imageRef'), value: (p) => p.imageRef ?? '' },
    {
      key: 'state',
      label: this.locale.t('grid.state'),
      value: (p) => (p.deprecatedAt ? this.locale.t('categories.deprecated') : ''),
      tone: (p) => (p.deprecatedAt ? 'danger' : null),
      width: '9rem',
    },
    {
      key: 'updated',
      label: this.locale.t('grid.updated'),
      value: (p) => this.when(p.updatedAt),
      sortValue: (p) => p.updatedAt,
      width: '12rem',
    },
  ];

  protected fetch() {
    return this.api.list(this.showDeprecated());
  }

  /** The pane's form starts from the person chosen. */
  protected pick(p: Person): void {
    this.choose(p);
    this.editName = p.name;
    this.editImage = p.imageRef ?? '';
    this.writeError.set(null);
  }

  protected create(): void {
    const name = this.name.trim();
    if (this.busy() || !name) return;
    this.busy.set(true);
    this.createError.set(null);
    const imageRef = this.imageRef.trim();
    this.api.create({ name, ...(imageRef ? { imageRef } : {}) }).subscribe({
      next: (person) => {
        this.name = '';
        this.imageRef = '';
        this.created(person);
        this.pick(person);
      },
      error: (err: { error?: { message?: string } }) =>
        this.createFailed(err.error?.message ?? this.locale.t('admin.writeError')),
    });
  }

  protected save(p: Person): void {
    const imageRef = this.editImage.trim();
    this.write(
      this.api.update(p.id, p.version, {
        name: this.editName.trim(),
        ...(imageRef !== (p.imageRef ?? '') ? { imageRef } : {}),
      }),
    );
  }

  protected deprecate(p: Person): void {
    this.write(this.api.update(p.id, p.version, { deprecated: !p.deprecatedAt }));
  }

  /** Over the version read: a 409 means someone changed it since — read again, keep nothing. */
  private write(request: Observable<Person>): void {
    this.busy.set(true);
    this.writeError.set(null);
    request.subscribe({
      next: (person) => {
        this.busy.set(false);
        this.rows.update((rows) => rows.map((r) => (r.id === person.id ? person : r)));
        this.formSettled();
        this.load();
      },
      error: (err: { status?: number; error?: { message?: string } }) => {
        this.busy.set(false);
        this.writeError.set(
          err.status === 409
            ? this.locale.t('vocab.conflict')
            : (err.error?.message ?? this.locale.t('admin.writeError')),
        );
        if (err.status === 409) this.load();
      },
    });
  }
}

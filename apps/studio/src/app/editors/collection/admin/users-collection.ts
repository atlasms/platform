import { ChangeDetectionStrategy, Component, inject } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { EMPTY, expand, map, reduce, type Observable } from 'rxjs';
import type { User } from '../../../core/generated/iam.types.ts';
import { UsersService } from '../../../core/users.service.ts';
import { UserEditor } from '../../user-editor.ts';
import { CollectionBase } from '../collection-base.ts';
import { CollectionLayout, CollectionPane } from '../collection-layout.ts';
import { DataGrid, type GridColumn } from '../data-grid.ts';

/** The most pages one read follows — 10 000 accounts — before it stops and says "more below". */
const MAX_PAGES = 50;

/**
 * Admin › Users › Users (EP-20.7): every account in the channel, people and service principals
 * (ADR-0013), edited in the pane by the user editor.
 */
@Component({
  selector: 'atlas-users-collection',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [FormsModule, CollectionLayout, CollectionPane, DataGrid, UserEditor],
  template: `
    <atlas-collection-layout
      [heading]="locale.t('admin.users')"
      icon="codicon-person"
      [count]="rows().length"
      [busy]="loading()"
      [loaded]="loaded()"
      [error]="error()"
      [canCreate]="true"
      [createLabel]="locale.t('admin.newUser')"
      [paneOpen]="paneOpen()"
      [paneTitle]="creating() ? locale.t('admin.newUser') : (chosen()?.username ?? '')"
      [(filter)]="filter"
      (create)="startCreate()"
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
        [empty]="locale.t('admin.none')"
        (chosen)="choose($event)"
      />
      @if (creating()) {
        <form detail class="create-form" (ngSubmit)="create()">
          <label>
            <span>{{ locale.t('auth.username') }}</span>
            <input name="username" [(ngModel)]="username" autocomplete="off" required />
          </label>
          <label>
            <span>{{ locale.t('admin.name') }}</span>
            <input name="name" [(ngModel)]="name" autocomplete="off" />
          </label>
          <label class="check">
            <input type="checkbox" name="service" [(ngModel)]="service" />
            <span>{{ locale.t('admin.service.kind') }}</span>
          </label>
          @if (service) {
            <p class="muted">{{ locale.t('admin.service.createHint') }}</p>
          } @else {
            <label>
              <span>{{ locale.t('auth.password') }}</span>
              <!-- Optional: an account without one is SSO-only (iam.yaml CreateUser). -->
              <input
                name="password"
                type="password"
                [(ngModel)]="password"
                autocomplete="new-password"
              />
            </label>
          }
          @if (createError()) {
            <p class="error" role="alert">{{ createError() }}</p>
          }
          <button class="primary" type="submit" [disabled]="busy() || !username.trim()">
            {{ locale.t('admin.create') }}
          </button>
        </form>
      } @else if (selected(); as id) {
        <atlas-collection-pane
          detail
          [paneId]="paneIdOf(id)"
          (saved)="load()"
          (closed)="paneClosed()"
          (dirtyChange)="paneDirtyChanged($event)"
        >
          @for (key of [id]; track key) {
            <atlas-user-editor [userId]="key" [tabId]="paneIdOf(key)" />
          }
        </atlas-collection-pane>
      }
    </atlas-collection-layout>
  `,
  styleUrl: '../collection.scss',
})
export class UsersCollection extends CollectionBase<User> {
  private readonly api = inject(UsersService);
  readonly rowId = (u: User): string => u.id;
  protected username = '';
  protected name = '';
  protected password = '';
  /** ADR-0013: a service principal — `svc-` name, no password. */
  protected service = false;

  protected readonly columns: readonly GridColumn<User>[] = [
    { key: 'username', label: this.locale.t('auth.username'), value: (u) => u.username },
    { key: 'name', label: this.locale.t('admin.name'), value: (u) => u.name ?? '' },
    {
      key: 'kind',
      label: this.locale.t('grid.kind'),
      value: (u) =>
        u.kind === 'service' ? this.locale.t('admin.service.badge') : this.locale.t('grid.person'),
      width: '8rem',
    },
    {
      key: 'state',
      label: this.locale.t('grid.state'),
      value: (u) => this.locale.t('admin.state.' + u.state),
      tone: (u) => (u.state === 'disabled' || u.state === 'locked' ? 'danger' : null),
      width: '8rem',
    },
    {
      key: 'lastLogin',
      label: this.locale.t('grid.lastLogin'),
      value: (u) => (u.lastLogin ? this.when(u.lastLogin) : '—'),
      sortValue: (u) => u.lastLogin ?? '',
      width: '12rem',
    },
  ];

  protected chosen(): User | undefined {
    return this.rows().find((u) => u.id === this.selected());
  }

  /** Every page, keyset after keyset — a grid filters and sorts what it holds. */
  protected fetch(): Observable<readonly User[]> {
    let pages = 0;
    return this.api.list({ limit: 200 }).pipe(
      expand((page) =>
        page.nextCursor && ++pages < MAX_PAGES
          ? this.api.list({ limit: 200, after: page.nextCursor })
          : EMPTY,
      ),
      map((page) => page.items),
      reduce((all: User[], items) => [...all, ...items], []),
    );
  }

  protected create(): void {
    const username = this.username.trim();
    if (!username || this.busy()) return;
    this.busy.set(true);
    this.createError.set(null);
    const name = this.name.trim();
    this.api
      .create({
        username,
        ...(name ? { name } : {}),
        ...(this.service ? { kind: 'service' as const } : {}),
        ...(!this.service && this.password ? { password: this.password } : {}),
      })
      .subscribe({
        next: (user) => {
          this.username = '';
          this.name = '';
          this.password = '';
          this.service = false;
          this.created(user);
        },
        error: (err: { status?: number; error?: { message?: string } }) =>
          this.createFailed(
            err.status === 409
              ? this.locale.t('admin.usernameTaken')
              : (err.error?.message ?? this.locale.t('admin.createError')),
          ),
      });
  }
}

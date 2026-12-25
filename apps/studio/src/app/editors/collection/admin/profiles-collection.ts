import { ChangeDetectionStrategy, Component, computed, inject } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { map, type Observable } from 'rxjs';
import type { Profile, ProfileInput } from '../../../core/generated/mts.types.ts';
import { PermissionService } from '../../../core/permission.service.ts';
import { ProfilesService, type ProfileScope } from '../../../core/profiles.service.ts';
import { ProfileEditor } from '../../profile-editor.ts';
import { BUILT_IN_IDS, KINDS, PROFILE_ID, draftForKind, toInput } from '../../profile.model.ts';
import { CollectionBase } from '../collection-base.ts';
import { CollectionLayout, CollectionPane } from '../collection-layout.ts';
import { DataGrid, type GridColumn } from '../data-grid.ts';

/** One row: a stored profile, and what it means for the channel on screen. */
interface ProfileRow {
  readonly profile: Profile;
  readonly scope: ProfileScope;
  /** A platform-wide profile this channel redefines with an ENABLED one of its own. */
  readonly overridden: boolean;
  /** Its id is a built-in preset's, which it therefore redefines in its scope. */
  readonly redefinesBuiltIn: boolean;
}

/** The channel's before the platform's of the same id — the order MTS resolves them in. */
function toRows(list: readonly Profile[]): ProfileRow[] {
  const redefinedHere = new Set(list.filter((p) => p.channelId && p.enabled).map((p) => p.id));
  return list
    .map((profile): ProfileRow => {
      const scope: ProfileScope = profile.channelId ? 'channel' : 'platform';
      return {
        profile,
        scope,
        overridden: scope === 'platform' && redefinedHere.has(profile.id),
        redefinesBuiltIn: BUILT_IN_IDS.includes(profile.id),
      };
    })
    .sort(
      (a, b) =>
        a.profile.id.localeCompare(b.profile.id) ||
        (a.scope === b.scope ? 0 : a.scope === 'channel' ? -1 : 1),
    );
}

/** Admin › Media processing › Transcode profiles (EP-16.6): MTS's registry, both scopes. */
@Component({
  selector: 'atlas-profiles-collection',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [FormsModule, CollectionLayout, CollectionPane, DataGrid, ProfileEditor],
  template: `
    <atlas-collection-layout
      [heading]="locale.t('admin.profiles')"
      icon="codicon-gear"
      [count]="rows().length"
      [busy]="loading()"
      [loaded]="loaded()"
      [error]="error()"
      [canCreate]="canWrite()"
      [createLabel]="locale.t('admin.newProfile')"
      [paneOpen]="paneOpen()"
      [paneTitle]="creating() ? locale.t('admin.newProfile') : paneName()"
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
            <span>{{ locale.t('admin.profileId') }}</span>
            <input name="id" [(ngModel)]="id" autocomplete="off" placeholder="house-proxy" />
          </label>
          <p class="muted">{{ locale.t('admin.profileIdHint') }}</p>
          <label>
            <span>{{ locale.t('admin.name') }}</span>
            <input name="name" [(ngModel)]="name" autocomplete="off" required />
          </label>
          <label>
            <span>{{ locale.t('admin.profileKind') }}</span>
            <select name="kind" [(ngModel)]="kind">
              @for (k of kinds; track k) {
                <option [value]="k">{{ locale.t('admin.kind.' + k) }}</option>
              }
            </select>
          </label>
          @if (canWritePlatform()) {
            <label>
              <span>{{ locale.t('admin.profileScope') }}</span>
              <select name="scope" [(ngModel)]="scope">
                <option value="channel">{{ locale.t('admin.scopeChannel') }}</option>
                <option value="platform">{{ locale.t('admin.platformWide') }}</option>
              </select>
            </label>
          }
          @if (createError()) {
            <p class="error" role="alert">{{ createError() }}</p>
          }
          <button class="primary" type="submit" [disabled]="busy() || !name.trim() || !idOk()">
            {{ locale.t('admin.create') }}
          </button>
        </form>
      } @else if (selected(); as ref) {
        <atlas-collection-pane
          detail
          [paneId]="paneIdOf(ref)"
          (saved)="load()"
          (closed)="paneClosed()"
          (dirtyChange)="paneDirtyChanged($event)"
        >
          @for (key of [ref]; track key) {
            <atlas-profile-editor [profileRef]="key" [tabId]="paneIdOf(key)" />
          }
        </atlas-collection-pane>
      }
    </atlas-collection-layout>
  `,
  styleUrl: '../collection.scss',
})
export class ProfilesCollection extends CollectionBase<ProfileRow> {
  private readonly api = inject(ProfilesService);
  private readonly permissions = inject(PermissionService);
  /** The profile editor's own reference: `<scope>/<id>`. */
  readonly rowId = (r: ProfileRow): string => `${r.scope}/${r.profile.id}`;

  protected readonly kinds = KINDS;
  protected id = '';
  protected name = '';
  protected kind: ProfileInput['kind'] = 'proxy';
  protected scope: ProfileScope = 'channel';

  /** UX only — MTS enforces `config:admin` in the row's scope. */
  protected readonly canWrite = computed(() => this.permissions.can('config:admin'));
  /** A platform-wide write needs an UNSCOPED grant; a channel administrator is not offered it. */
  protected readonly canWritePlatform = computed(() =>
    this.permissions.canPlatformWide('config:admin'),
  );

  protected readonly columns: readonly GridColumn<ProfileRow>[] = [
    {
      key: 'name',
      label: this.locale.t('admin.name'),
      value: (r) => r.profile.name || r.profile.id,
    },
    { key: 'id', label: this.locale.t('grid.id'), value: (r) => r.profile.id, mono: true },
    {
      key: 'kind',
      label: this.locale.t('admin.profileKind'),
      value: (r) => this.locale.t('admin.kind.' + r.profile.kind),
      width: '8rem',
    },
    {
      key: 'scope',
      label: this.locale.t('grid.scope'),
      value: (r) =>
        this.locale.t(r.scope === 'platform' ? 'admin.platformWide' : 'admin.scopeChannel'),
      width: '9rem',
    },
    {
      key: 'state',
      label: this.locale.t('grid.state'),
      value: (r) =>
        !r.profile.enabled
          ? this.locale.t('admin.profileDisabled')
          : r.overridden
            ? this.locale.t('admin.profileOverridden')
            : r.redefinesBuiltIn
              ? this.locale.t('admin.profileBuiltIn')
              : '',
      tone: (r) => (r.profile.enabled ? null : 'danger'),
      width: '12rem',
    },
  ];

  protected paneName(): string {
    const row = this.rows().find((r) => this.rowId(r) === this.selected());
    return row ? row.profile.name || row.profile.id : '';
  }

  protected fetch(): Observable<readonly ProfileRow[]> {
    return this.api.list().pipe(map(toRows));
  }

  protected idOk(): boolean {
    return PROFILE_ID.test(this.id);
  }

  /**
   * Create with the kind's starting target — a valid profile on the first save — and show it,
   * where the target is edited. A platform-wide one says so in the body (`channelId: null`).
   */
  protected create(): void {
    const name = this.name.trim();
    if (!name || !this.idOk() || this.busy()) return;
    const scope: ProfileScope = this.canWritePlatform() ? this.scope : 'channel';
    this.busy.set(true);
    this.createError.set(null);
    const input = toInput(this.id, draftForKind(this.kind, name));
    this.api.create(scope === 'platform' ? { ...input, channelId: null } : input).subscribe({
      next: (profile) => {
        this.id = '';
        this.name = '';
        this.created({
          profile,
          scope,
          overridden: false,
          redefinesBuiltIn: BUILT_IN_IDS.includes(profile.id),
        });
        this.load();
      },
      error: (err: { status?: number; error?: { message?: string } }) =>
        this.createFailed(
          err.status === 409
            ? this.locale.t('admin.profileIdTaken')
            : (err.error?.message ?? this.locale.t('admin.createError')),
        ),
    });
  }
}

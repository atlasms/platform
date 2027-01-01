import {
  ChangeDetectionStrategy,
  Component,
  computed,
  effect,
  inject,
  signal,
  untracked,
} from '@angular/core';
import { Announcer } from '../../../core/announcer.ts';
import { ExportProfilesService } from '../../../core/export-profiles.service.ts';
import { fill } from '../../../core/format.ts';
import type { ExportProfile } from '../../../core/generated/scheduling.types.ts';
import { PermissionService } from '../../../core/permission.service.ts';
import { Problem } from '../../../core/problem.directive.ts';
import { NO_PROBLEMS, placeProblems, type Problems } from '../../../core/problems.ts';
import { SessionStore } from '../../../core/session.store.ts';
import { rulesOf, wordsOf } from '../../../core/refusals.ts';
import { CollectionBase } from '../collection-base.ts';
import { CollectionLayout } from '../collection-layout.ts';
import { DataGrid, type GridColumn } from '../data-grid.ts';
import {
  draftComplete,
  draftOf,
  EMPTY_PROFILE_DRAFT,
  FIELD_CONTROL,
  inputOf,
  playoutFolder,
  type ProfileDraft,
} from './export-profile.model.ts';

interface Refused {
  readonly status?: number;
  readonly error?: { readonly message?: string };
}

/**
 * Schedule › Export profiles (EP-31.12; scheduling.md §13b): the control rooms this channel can send
 * a schedule to, and the root each one's playout opens the files under. Made, changed and removed in
 * the pane by whoever holds `schedule:admin`; Scheduling enforces it.
 *
 * A destination is a name on a list HSM keeps for the deployment. Nothing this person may read tells
 * which names are the channel's, so the form offers those its other profiles use and lets the save,
 * which asks HSM, say no.
 *
 * The form holds the profile as it was read, version and all, apart from the grid's rows: a refresh
 * underneath unsaved edits must not hand them a newer version to overwrite.
 */
@Component({
  selector: 'atlas-export-profiles-collection',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [CollectionLayout, DataGrid, Problem],
  template: `
    <atlas-collection-layout
      [heading]="locale.t('schedulePanel.view.exportProfiles')"
      icon="codicon-broadcast"
      [count]="rows().length"
      [busy]="loading()"
      [loaded]="loaded()"
      [error]="error()"
      [canCreate]="mayWrite()"
      [createLabel]="locale.t('exportProfiles.new')"
      [paneOpen]="paneOpen()"
      [paneTitle]="creating() ? locale.t('exportProfiles.new') : (base()?.name ?? '')"
      [(filter)]="filter"
      (create)="startCreate()"
      (refresh)="load()"
      (closePane)="closePane()"
    >
      <p filters class="muted rule">{{ locale.t('exportProfiles.about') }}</p>
      <atlas-data-grid
        grid
        [columns]="columns"
        [rows]="rows()"
        [rowId]="rowId"
        [selected]="selected()"
        [filter]="filter()"
        [empty]="locale.t('exportProfiles.none')"
        (chosen)="choose($event)"
      />
      <form detail class="create-form" (submit)="$event.preventDefault(); save()">
        @if (conflict()) {
          <p class="error" role="alert">
            {{ locale.t('exportProfiles.conflict') }}
            <button type="button" class="link reload" (click)="reload()">
              {{ locale.t('exportProfiles.reload') }}
            </button>
          </p>
        }
        <label>
          <span>{{ locale.t('exportProfiles.name') }}</span>
          <input
            name="name"
            autocomplete="off"
            maxlength="120"
            [readOnly]="!mayWrite() || busy()"
            [value]="draft().name"
            (input)="set('name', $any($event.target).value)"
          />
          @for (m of problemsFor('name'); track m) {
            <small class="error" atlasProblem>{{ m }}</small>
          }
        </label>
        <label>
          <span>{{ locale.t('exportProfiles.destination') }}</span>
          <input
            name="destination"
            autocomplete="off"
            spellcheck="false"
            dir="ltr"
            [attr.list]="listId"
            [readOnly]="!mayWrite() || busy()"
            [value]="draft().destination"
            (input)="set('destination', $any($event.target).value)"
          />
          @for (m of problemsFor('destination'); track m) {
            <small class="error" atlasProblem>{{ m }}</small>
          }
          <small class="muted">{{ locale.t('exportProfiles.destinationHint') }}</small>
        </label>
        <datalist [id]="listId">
          @for (name of knownDestinations(); track name) {
            <option [value]="name"></option>
          }
        </datalist>
        <label>
          <span>{{ locale.t('exportProfiles.playoutRoot') }}</span>
          <input
            name="playoutRoot"
            autocomplete="off"
            spellcheck="false"
            dir="ltr"
            [readOnly]="!mayWrite() || busy()"
            [value]="draft().playoutRoot"
            (input)="set('playoutRoot', $any($event.target).value)"
          />
          @for (m of problemsFor('playoutRoot'); track m) {
            <small class="error" atlasProblem>{{ m }}</small>
          }
          <small class="muted">{{ locale.t('exportProfiles.playoutRootHint') }}</small>
        </label>
        @if (folder(); as path) {
          <p class="muted folder">
            {{ locale.t('exportProfiles.opens') }} <code dir="ltr">{{ path }}</code>
          </p>
        }
        @if (problems().general.length > 0) {
          <ul class="error general" role="alert">
            @for (m of problems().general; track m) {
              <li>
                <bdi>{{ m }}</bdi>
              </li>
            }
          </ul>
        }
        @if (mayWrite()) {
          <div class="buttons">
            <button class="primary save" type="submit" [disabled]="busy() || !ready()">
              {{ locale.t(creating() ? 'admin.create' : 'admin.save') }}
            </button>
            @if (!creating()) {
              <button
                type="button"
                class="revert"
                [disabled]="busy() || !dirty()"
                (click)="revert()"
              >
                {{ locale.t('admin.revert') }}
              </button>
              <button type="button" class="danger delete" [disabled]="busy()" (click)="remove()">
                {{ locale.t('exportProfiles.delete') }}
              </button>
            }
          </div>
        }
      </form>
    </atlas-collection-layout>
  `,
  styleUrl: '../collection.scss',
  styles: `
    .rule {
      margin: 0;
    }
    .folder {
      overflow-wrap: anywhere;
    }
    .general {
      padding-inline-start: var(--spacing-size160);
    }
    .delete {
      margin-inline-start: auto;
    }
  `,
})
export class ExportProfilesCollection extends CollectionBase<ExportProfile> {
  private readonly api = inject(ExportProfilesService);
  private readonly permissions = inject(PermissionService);
  private readonly session = inject(SessionStore);
  private readonly announcer = inject(Announcer);
  readonly rowId = (p: ExportProfile): string => p.id;

  private static lists = 0;
  protected readonly listId = `atlas-destinations-${++ExportProfilesCollection.lists}`;

  /** UX only: Scheduling enforces `schedule:admin`, for this channel. */
  protected readonly mayWrite = computed(() => this.permissions.can('schedule:admin'));

  /** The profile in the form, as it was read: the one its edits are over. Null for a new one. */
  protected readonly base = signal<ExportProfile | null>(null);
  protected readonly draft = signal<ProfileDraft>(EMPTY_PROFILE_DRAFT);
  protected readonly problems = signal<Problems>(NO_PROBLEMS);
  protected readonly conflict = signal(false);

  /** Compared as the body Scheduling would be sent, so retyping a value is not an edit. */
  protected readonly dirty = computed(() => {
    const before = this.base() ? draftOf(this.base()!) : EMPTY_PROFILE_DRAFT;
    return JSON.stringify(inputOf(this.draft())) !== JSON.stringify(inputOf(before));
  });
  protected readonly ready = computed(
    () => draftComplete(this.draft()) && this.dirty() && !this.conflict(),
  );
  protected readonly folder = computed(() =>
    playoutFolder(this.draft().playoutRoot, this.session.channelId() ?? ''),
  );
  protected readonly knownDestinations = computed(() =>
    [...new Set(this.rows().map((p) => p.destination))].sort(),
  );

  protected readonly columns: readonly GridColumn<ExportProfile>[] = [
    { key: 'name', label: this.locale.t('exportProfiles.name'), value: (p) => p.name },
    {
      key: 'destination',
      label: this.locale.t('exportProfiles.destination'),
      value: (p) => p.destination,
      mono: true,
      width: '11rem',
    },
    {
      key: 'playoutRoot',
      label: this.locale.t('exportProfiles.playoutRoot'),
      value: (p) => p.pathRewrite.playoutRoot,
      mono: true,
    },
    {
      key: 'format',
      label: this.locale.t('exportProfiles.format'),
      value: (p) => this.locale.t('exportProfiles.formats.' + p.format),
      width: '10rem',
    },
  ];

  constructor() {
    super();
    // A new form, or another row's.
    effect(() => {
      this.creating();
      this.selected();
      untracked(() => this.adopt(this.chosen() ?? null));
    });
    // The same row read again: taken into the form only while nothing in it is unsaved.
    effect(() => {
      const row = this.chosen();
      untracked(() => {
        if (row && row.id === this.base()?.id && !this.dirty()) this.adopt(row);
      });
    });
  }

  private chosen(): ExportProfile | undefined {
    const id = this.selected();
    return this.rows().find((p) => p.id === id);
  }

  protected fetch() {
    return this.api.list();
  }

  /** Already on a new form: what is typed there stays. */
  protected override startCreate(): void {
    if (!this.creating()) super.startCreate();
  }

  protected set(key: keyof ProfileDraft, value: string): void {
    this.draft.update((d) => ({ ...d, [key]: value }));
  }

  protected problemsFor(control: keyof ProfileDraft): readonly string[] {
    return Object.entries(this.problems().fields)
      .filter(([field]) => FIELD_CONTROL[field] === control)
      .flatMap(([, rules]) => rules);
  }

  protected revert(): void {
    this.adopt(this.base());
    this.formSettled();
  }

  /** The profile as it is now, in place of the edits it can no longer take. */
  protected reload(): void {
    this.revert();
    this.load();
  }

  protected save(): void {
    if (this.busy() || !this.ready() || !this.mayWrite()) return;
    const base = this.base();
    const body = inputOf(this.draft(), base?.format);
    this.begin();
    const write = base ? this.api.replace(base.id, base.version, body) : this.api.create(body);
    write.subscribe({
      next: (saved) => {
        this.announcer.say(this.locale.t('editor.saved'));
        this.adopt(saved);
        this.formSettled();
        if (base) {
          this.busy.set(false);
          this.rows.update((rows) => rows.map((r) => (r.id === saved.id ? saved : r)));
        } else {
          this.created(saved);
        }
        this.load();
      },
      error: (err: Refused) => this.refused(err),
    });
  }

  protected remove(): void {
    const base = this.base();
    if (!base || this.busy() || !this.mayWrite()) return;
    const question = fill(
      this.locale.t('exportProfiles.confirmDelete'),
      { name: base.name },
      this.locale.locale(),
    );
    if (!window.confirm(question)) return;
    this.begin();
    this.api.remove(base.id, base.version).subscribe({
      next: () => {
        this.announcer.say(this.locale.t('exportProfiles.deleted'));
        this.busy.set(false);
        this.formSettled();
        this.paneClosed();
      },
      error: (err: Refused) => this.refused(err),
    });
  }

  private begin(): void {
    this.busy.set(true);
    this.conflict.set(false);
    this.problems.set(NO_PROBLEMS);
  }

  /** Two things are a 409: a name another profile has, and a profile that moved on or is gone. */
  private refused(err: Refused): void {
    this.busy.set(false);
    const message = err.error?.message ?? this.locale.t('admin.writeError');
    if (err.status === 404 || (err.status === 409 && /reload it/.test(wordsOf(err)))) {
      this.conflict.set(true);
    } else if (err.status === 409) {
      this.problems.set({ fields: { name: [message] }, general: [] });
    } else if (err.status === 422) {
      this.problems.set(placeProblems(rulesOf(err, message), (path) => path in FIELD_CONTROL));
    } else {
      this.problems.set({ fields: {}, general: [message] });
    }
  }

  private adopt(profile: ExportProfile | null): void {
    this.base.set(profile);
    this.draft.set(profile ? draftOf(profile) : EMPTY_PROFILE_DRAFT);
    this.problems.set(NO_PROBLEMS);
    this.conflict.set(false);
  }
}

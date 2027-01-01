import { ChangeDetectionStrategy, Component, computed, inject, signal } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { map, tap, type Observable } from 'rxjs';
import type { VocabularyName, VocabularyTerm } from '../../../core/generated/mam.types.ts';
import { PermissionService } from '../../../core/permission.service.ts';
import {
  termLabel,
  VOCABULARY_NAMES,
  VocabulariesService,
} from '../../../core/vocabularies.service.ts';
import { wordsOf } from '../../../core/refusals.ts';
import { CollectionBase } from '../collection-base.ts';
import { CollectionLayout } from '../collection-layout.ts';
import { DataGrid, type GridColumn } from '../data-grid.ts';

const KEY = /^[a-z0-9][a-z0-9-]*$/;

/**
 * Admin › Catalogue › Vocabularies (EP-28.3): the flat controlled vocabularies, one at a time —
 * chosen in the toolbar. A term is relabelled, deprecated or merged into another in the pane;
 * its key is asked for once, because imports and feeds map by it. A write is over the version
 * read: a 409 is a reload, never a retry.
 */
@Component({
  selector: 'atlas-vocabularies-collection',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [FormsModule, CollectionLayout, DataGrid],
  template: `
    <atlas-collection-layout
      [heading]="locale.t('admin.vocabularies')"
      icon="codicon-tag"
      [count]="rows().length"
      [busy]="loading()"
      [loaded]="loaded()"
      [error]="error()"
      [canCreate]="canWrite()"
      [createLabel]="locale.t('vocab.new')"
      [paneOpen]="paneOpen()"
      [paneTitle]="creating() ? locale.t('vocab.new') : chosenLabel()"
      [(filter)]="filter"
      (create)="startCreate()"
      (refresh)="load()"
      (closePane)="closePane()"
    >
      <select
        #picker
        tools
        [attr.aria-label]="locale.t('vocab.vocabulary')"
        [ngModel]="vocabulary()"
        (ngModelChange)="pickVocabulary($event, picker)"
      >
        @for (v of names; track v) {
          <option [value]="v">{{ locale.t('vocab.name.' + v) }}</option>
        }
      </select>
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
        [empty]="locale.t('vocab.none')"
        (chosen)="choose($event)"
      />
      @if (creating()) {
        <form detail class="create-form" (ngSubmit)="create()">
          <label>
            <span>{{ locale.t('categories.key') }}</span>
            <input name="key" [(ngModel)]="key" autocomplete="off" placeholder="current-affairs" />
          </label>
          <p class="muted">{{ locale.t('vocab.keyHint') }}</p>
          <label>
            <span>{{ locale.t('categories.labelEn') }}</span>
            <input name="en" [(ngModel)]="en" autocomplete="off" />
          </label>
          <label>
            <span>{{ locale.t('categories.labelAr') }}</span>
            <input name="ar" lang="ar" dir="rtl" [(ngModel)]="ar" autocomplete="off" />
          </label>
          <label>
            <span>{{ locale.t('categories.labelFa') }}</span>
            <input name="fa" lang="fa" dir="rtl" [(ngModel)]="fa" autocomplete="off" />
          </label>
          @if (vocabulary() === 'cast-role') {
            <!-- EP-28.5: the class belongs to the role — a director is crew wherever it appears. -->
            <label>
              <span>{{ locale.t('vocab.roleClass') }}</span>
              <select name="roleClass" [(ngModel)]="roleClass">
                <option value="on-screen">{{ locale.t('vocab.onScreen') }}</option>
                <option value="crew">{{ locale.t('vocab.crew') }}</option>
              </select>
            </label>
          }
          @if (createError()) {
            <p class="error" role="alert">{{ createError() }}</p>
          }
          <button
            class="primary"
            type="submit"
            [disabled]="busy() || !keyOk() || !(en.trim() || ar.trim() || fa.trim())"
          >
            {{ locale.t('admin.create') }}
          </button>
        </form>
      } @else if (formRow(); as t) {
        <form detail class="create-form" (ngSubmit)="rename(t)">
          <p class="muted">
            <code>{{ t.key }}</code>
            @if (t.replacedById) {
              · {{ locale.t('vocab.mergedInto') }} {{ labelOf(t.replacedById) }}
            }
          </p>
          <label>
            <span>{{ locale.t('categories.labelEn') }}</span>
            <input name="editEn" [(ngModel)]="editEn" [disabled]="!canWrite()" />
          </label>
          <label>
            <span>{{ locale.t('categories.labelAr') }}</span>
            <input
              name="editAr"
              lang="ar"
              dir="rtl"
              [(ngModel)]="editAr"
              [disabled]="!canWrite()"
            />
          </label>
          <label>
            <span>{{ locale.t('categories.labelFa') }}</span>
            <input
              name="editFa"
              lang="fa"
              dir="rtl"
              [(ngModel)]="editFa"
              [disabled]="!canWrite()"
            />
          </label>
          @if (writeError()) {
            <p class="error" role="alert">{{ writeError() }}</p>
          }
          @if (canWrite()) {
            <div class="buttons">
              <button class="primary" type="submit" [disabled]="busy()">
                {{ locale.t('admin.save') }}
              </button>
            </div>
            @if (!t.replacedById) {
              <div class="buttons">
                @if (t.deprecatedAt) {
                  <button type="button" [disabled]="busy()" (click)="deprecate(t, false)">
                    {{ locale.t('categories.restore') }}
                  </button>
                } @else {
                  <button
                    type="button"
                    class="danger"
                    [disabled]="busy()"
                    (click)="deprecate(t, true)"
                  >
                    {{ locale.t('categories.deprecate') }}
                  </button>
                  <select
                    name="into"
                    [attr.aria-label]="locale.t('vocab.mergeInto')"
                    [(ngModel)]="mergeInto"
                  >
                    <option value="">{{ locale.t('vocab.mergeInto') }}</option>
                    @for (o of mergeTargets(t); track o.id) {
                      <option [value]="o.id">{{ label(o) }}</option>
                    }
                  </select>
                  <button type="button" [disabled]="busy() || !mergeInto" (click)="merge(t)">
                    {{ locale.t('vocab.merge') }}
                  </button>
                }
              </div>
              <p class="muted">{{ locale.t('vocab.mergeWhy') }}</p>
            }
          }
        </form>
      }
    </atlas-collection-layout>
  `,
  styleUrl: '../collection.scss',
})
export class VocabulariesCollection extends CollectionBase<VocabularyTerm> {
  private readonly api = inject(VocabulariesService);
  private readonly permissions = inject(PermissionService);
  readonly rowId = (t: VocabularyTerm): string => t.id;

  protected readonly names = VOCABULARY_NAMES;
  protected readonly vocabulary = signal<VocabularyName>('genre');
  protected readonly showDeprecated = signal(false);
  /** Every term, merged included — to name a merge's survivor even when it is hidden. */
  private readonly everything = signal<VocabularyTerm[]>([]);
  /** UX only — MAM enforces `taxonomy:admin` in the channel. */
  protected readonly canWrite = computed(() => this.permissions.can('taxonomy:admin'));

  protected key = '';
  protected roleClass: 'on-screen' | 'crew' = 'on-screen';
  protected en = '';
  protected ar = '';
  protected fa = '';
  protected editEn = '';
  protected editAr = '';
  protected editFa = '';
  protected mergeInto = '';

  protected readonly columns: readonly GridColumn<VocabularyTerm>[] = [
    { key: 'label', label: this.locale.t('grid.label'), value: (t) => this.label(t) },
    { key: 'key', label: this.locale.t('categories.key'), value: (t) => t.key, mono: true },
    {
      key: 'class',
      label: this.locale.t('vocab.roleClass'),
      value: (t) =>
        t.roleClass ? this.locale.t(t.roleClass === 'crew' ? 'vocab.crew' : 'vocab.onScreen') : '',
      width: '9rem',
    },
    {
      key: 'state',
      label: this.locale.t('grid.state'),
      value: (t) =>
        t.replacedById
          ? `${this.locale.t('vocab.mergedInto')} ${this.labelOf(t.replacedById)}`
          : t.deprecatedAt
            ? this.locale.t('categories.deprecated')
            : '',
      tone: (t) => (t.replacedById || t.deprecatedAt ? 'danger' : null),
      width: '14rem',
    },
  ];

  protected keyOk(): boolean {
    return KEY.test(this.key) && this.key.length <= 64;
  }

  protected label(t: VocabularyTerm): string {
    return termLabel(t, this.locale.locale());
  }

  protected labelOf(id: string): string {
    const t = this.everything().find((x) => x.id === id);
    return t ? this.label(t) : id;
  }

  protected chosenLabel(): string {
    const t = this.formRow();
    return t ? this.label(t) : '';
  }

  protected mergeTargets(t: VocabularyTerm): VocabularyTerm[] {
    return this.everything().filter((o) => o.id !== t.id && !o.deprecatedAt);
  }

  protected pickVocabulary(v: VocabularyName, picker: HTMLSelectElement): void {
    if (!this.closePane()) {
      picker.value = this.vocabulary(); // staying with the unsaved edits, so with their vocabulary
      return;
    }
    this.vocabulary.set(v);
    this.load();
  }

  /** Every term is read (merged ones name their survivor); the grid hides the deprecated. */
  protected fetch(): Observable<readonly VocabularyTerm[]> {
    return this.api.list(this.vocabulary(), true).pipe(
      tap((all) => this.everything.set(all)),
      map((all) => (this.showDeprecated() ? all : all.filter((t) => !t.deprecatedAt))),
    );
  }

  protected override fillForm(t: VocabularyTerm): void {
    const labels = t.labels as Record<string, string>;
    this.editEn = labels['en'] ?? '';
    this.editAr = labels['ar'] ?? '';
    this.editFa = labels['fa'] ?? '';
    this.mergeInto = '';
  }

  protected create(): void {
    if (this.busy() || !this.keyOk()) return;
    this.busy.set(true);
    this.createError.set(null);
    this.api
      .create(this.vocabulary(), {
        key: this.key,
        labels: this.labels(this.en, this.ar, this.fa),
        ...(this.vocabulary() === 'cast-role' ? { roleClass: this.roleClass } : {}),
      })
      .subscribe({
        next: (term) => {
          this.key = '';
          this.en = '';
          this.ar = '';
          this.fa = '';
          this.created(term);
          this.load();
        },
        error: (err: { error?: { message?: string } }) =>
          this.createFailed(err.error?.message ?? this.locale.t('admin.writeError')),
      });
  }

  protected rename(t: VocabularyTerm): void {
    const labels = this.labels(this.editEn, this.editAr, this.editFa);
    if (Object.keys(labels).length === 0) return;
    this.write(this.api.update(this.vocabulary(), t.id, t.version, { labels }), (saved) =>
      this.formSaved(saved),
    );
  }

  protected deprecate(t: VocabularyTerm, deprecated: boolean): void {
    this.write(this.api.update(this.vocabulary(), t.id, t.version, { deprecated }), (saved) =>
      this.rowWritten(saved),
    );
  }

  protected merge(t: VocabularyTerm): void {
    if (!this.mergeInto) return;
    this.write(this.api.merge(this.vocabulary(), t.id, this.mergeInto, t.version), (merged) =>
      this.formSaved(merged),
    );
  }

  private labels(en: string, ar: string, fa: string): Record<string, string> {
    const labels: Record<string, string> = {};
    if (en.trim()) labels['en'] = en.trim();
    if (ar.trim()) labels['ar'] = ar.trim();
    if (fa.trim()) labels['fa'] = fa.trim();
    return labels;
  }

  private write(request: Observable<VocabularyTerm>, done: (term: VocabularyTerm) => void): void {
    this.busy.set(true);
    this.writeError.set(null);
    request.subscribe({
      next: (term) => {
        this.busy.set(false);
        done(term);
        this.load();
      },
      error: (err: { status?: number; error?: { message?: string } }) => {
        this.busy.set(false);
        if (err.status === 409 && /changed since version/.test(wordsOf(err))) {
          this.formConflict(this.locale.t('vocab.conflict'));
        } else this.writeError.set(err.error?.message ?? this.locale.t('admin.writeError'));
      },
    });
  }
}

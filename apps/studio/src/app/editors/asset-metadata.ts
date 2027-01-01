import {
  ChangeDetectionStrategy,
  Component,
  effect,
  inject,
  input,
  output,
  signal,
  untracked,
} from '@angular/core';
import type { Observable } from 'rxjs';
import type { ContentSource } from '../core/content-language.ts';
import { ContentText } from '../core/content-text.directive.ts';
import { AssetsService } from '../core/assets.service.ts';
import type {
  ExtendedValues,
  FieldDefinition,
  Tag,
  VocabularyName,
  VocabularyTerm,
} from '../core/generated/mam.types.ts';
import { announce } from '../core/announcer.ts';
import { LocaleService } from '../core/locale.service.ts';
import { termLabel, VocabulariesService } from '../core/vocabularies.service.ts';
import { Problem } from '../core/problem.directive.ts';

/** A field's draft as text — what an input holds — for every type. */
export type Drafts = Record<string, string>;

/** A stored value as its control holds it. */
export function draftOfValue(field: FieldDefinition, value: unknown): string {
  if (value === undefined || value === null) return '';
  if (field.type === 'boolean') return value === true ? 'true' : 'false';
  return String(value);
}

/**
 * What changed, as MAM's merge reads it: a field set to its typed value, a field emptied to
 * `null` (removed). Untouched fields are not named. An unparseable number is reported, not sent.
 */
export function patchOf(
  fields: readonly FieldDefinition[],
  stored: ExtendedValues,
  drafts: Drafts,
): { patch: ExtendedValues; problems: Record<string, string> } {
  const patch: ExtendedValues = {};
  const problems: Record<string, string> = {};
  for (const field of fields) {
    const text = drafts[field.name] ?? '';
    if (text === draftOfValue(field, stored[field.name])) continue;
    if (text.trim() === '') {
      if (stored[field.name] !== undefined) patch[field.name] = null;
      continue;
    }
    switch (field.type) {
      case 'number': {
        const n = Number(text);
        if (Number.isNaN(n)) problems[field.name] = 'number';
        else patch[field.name] = n;
        break;
      }
      case 'boolean':
        patch[field.name] = text === 'true';
        break;
      default:
        patch[field.name] = text.trim();
    }
  }
  return { patch, problems };
}

/** Comma-separated labels as a set — trimmed, blanks dropped, case-insensitively once each. */
export function parseTags(text: string): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of text.split(',')) {
    const label = raw.trim();
    if (label === '' || seen.has(label.toLowerCase())) continue;
    seen.add(label.toLowerCase());
    out.push(label);
  }
  return out;
}

/**
 * The asset editor's Metadata section: its free-form **tags** (FR-TAX-1) and its **custom fields**
 * — the extended document its field schema defines (EP-17.2, EP-27.4). The schema picks each
 * control (text, long text, number, yes/no, date, one of a list, a vocabulary term). A save sends
 * only what changed and is a merge, an emptied field removed; MAM validates each field and
 * authorizes it on its own field group, so a field the caller may not write is shown, not editable.
 * Keys whose field was renamed or removed are listed as orphaned: kept, no longer governed.
 */
@Component({
  selector: 'atlas-asset-metadata',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [ContentText, Problem],
  template: `
    <section class="tags">
      <h4>{{ locale.t('assetEditor.tags') }}</h4>
      @if (canEdit()('core')) {
        <form class="row" (submit)="$event.preventDefault(); saveTags()">
          <input
            name="tags"
            [attr.aria-label]="locale.t('assetEditor.tags')"
            autocomplete="off"
            [value]="tagsDraft()"
            (input)="tagsDraft.set(text($event))"
            [attr.list]="'tag-suggestions-' + assetId()"
            [placeholder]="locale.t('assetEditor.tagsHint')"
          />
          <datalist [id]="'tag-suggestions-' + assetId()">
            @for (t of known(); track t.id) {
              <option [value]="t.label"></option>
            }
          </datalist>
          <button type="submit" class="primary save-tags" [disabled]="busy() || !tagsChanged()">
            {{ locale.t('admin.save') }}
          </button>
        </form>
      } @else {
        <p>{{ tagLabels() || locale.t('assetEditor.notSet') }}</p>
      }
    </section>

    <section class="custom">
      <h4>{{ locale.t('assetEditor.customFields') }}</h4>
      @if (fields() === null) {
        <p class="note">{{ locale.t('admin.loading') }}</p>
      } @else if (fields()!.length === 0) {
        <p class="note">{{ locale.t('assetEditor.noCustomFields') }}</p>
      } @else {
        <form class="fields" (submit)="$event.preventDefault(); saveFields()">
          @for (f of fields(); track f.name) {
            <div class="field" role="group" [attr.aria-label]="f.label" [attr.data-field]="f.name">
              <span atlasText>
                {{ f.label }}
                @if (f.required) {
                  <span class="req" aria-hidden="true">*</span>
                }
              </span>
              @switch (f.type) {
                @case ('text') {
                  <textarea
                    [atlasText]="textOf()"
                    [name]="f.name"
                    [attr.aria-label]="f.label"
                    rows="3"
                    [disabled]="!canEdit()(f.fieldGroup ?? 'core')"
                    [attr.maxlength]="f.maxLength ?? null"
                    [value]="drafts()[f.name] ?? ''"
                    (input)="set(f.name, text($event))"
                  ></textarea>
                }
                @case ('boolean') {
                  <select
                    [name]="f.name"
                    [attr.aria-label]="f.label"
                    [disabled]="!canEdit()(f.fieldGroup ?? 'core')"
                    (change)="set(f.name, text($event))"
                  >
                    <option value="" [selected]="!drafts()[f.name]">—</option>
                    <option value="true" [selected]="drafts()[f.name] === 'true'">
                      {{ locale.t('categories.yes') }}
                    </option>
                    <option value="false" [selected]="drafts()[f.name] === 'false'">
                      {{ locale.t('categories.no') }}
                    </option>
                  </select>
                }
                @case ('enum') {
                  <select
                    [name]="f.name"
                    [attr.aria-label]="f.label"
                    [disabled]="!canEdit()(f.fieldGroup ?? 'core')"
                    (change)="set(f.name, text($event))"
                  >
                    <option value="" [selected]="!drafts()[f.name]">—</option>
                    @for (o of f.options ?? []; track o) {
                      <option [value]="o" [selected]="drafts()[f.name] === o">{{ o }}</option>
                    }
                  </select>
                }
                @case ('vocabulary') {
                  <select
                    [name]="f.name"
                    [attr.aria-label]="f.label"
                    [disabled]="!canEdit()(f.fieldGroup ?? 'core')"
                    (change)="set(f.name, text($event))"
                  >
                    <option value="" [selected]="!drafts()[f.name]">—</option>
                    @for (t of termsOf(f); track t.id) {
                      <option [value]="t.id" [selected]="drafts()[f.name] === t.id">
                        {{ label(t) }}
                      </option>
                    }
                  </select>
                }
                @default {
                  <input
                    [atlasText]="f.type === 'string' ? textOf() : false"
                    [name]="f.name"
                    [attr.aria-label]="f.label"
                    [type]="f.type === 'number' ? 'number' : f.type === 'date' ? 'date' : 'text'"
                    autocomplete="off"
                    [disabled]="!canEdit()(f.fieldGroup ?? 'core')"
                    [attr.maxlength]="f.maxLength ?? null"
                    [value]="drafts()[f.name] ?? ''"
                    (input)="set(f.name, text($event))"
                  />
                }
              }
              @if (f.helpText) {
                <small class="note" atlasText>{{ f.helpText }}</small>
              }
              @if (problems()[f.name]; as p) {
                <small class="error" atlasProblem>{{ p }}</small>
              }
            </div>
          }
          <button type="submit" class="primary save-fields" [disabled]="busy()">
            {{ locale.t('admin.save') }}
          </button>
        </form>
      }
      @if (orphaned().length > 0) {
        <p class="note orphaned">
          {{ locale.t('assetEditor.orphaned') }}
          @for (k of orphaned(); track k) {
            <code>{{ k }}</code>
          }
        </p>
      }
    </section>

    @if (error()) {
      <p class="error" role="alert">{{ error() }}</p>
    }
    @if (saved()) {
      <p class="note">{{ locale.t('assetEditor.saved') }}</p>
    }
  `,
  styles: `
    section {
      margin-block-end: var(--spacing-size120);
    }
    /* A section header, as the asset editor's groups (paneview.css). */
    h4 {
      margin: var(--spacing-size120) 0 var(--spacing-size80);
      font-size: var(--font-size-body2);
      font-weight: 700;
      line-height: var(--size-pane-header);
      text-transform: uppercase;
    }
    .row {
      display: flex;
      gap: var(--spacing-size40);
    }
    .row input {
      flex: 1;
    }

    .req {
      color: var(--color-danger-text);
    }
  `,
})
export class AssetMetadata {
  private readonly api = inject(AssetsService);
  private readonly vocabularies = inject(VocabulariesService);
  protected readonly locale = inject(LocaleService);

  readonly assetId = input.required<string>();
  /** The asset, as the source of its text's language (EP-45.11). */
  readonly textOf = input<ContentSource>('');
  /** Whether the caller may write a field group — the asset editor's own check (UX only). */
  readonly canEdit = input<(group: string) => boolean>(() => false);
  /** Something was saved: the asset's version moved, so the editor re-reads it. */
  readonly changed = output<void>();

  private readonly tags = signal<Tag[]>([]);
  protected readonly known = signal<Tag[]>([]);
  protected readonly tagsDraft = signal('');
  protected readonly fields = signal<FieldDefinition[] | null>(null);
  private readonly stored = signal<ExtendedValues>({});
  protected readonly drafts = signal<Drafts>({});
  protected readonly orphaned = signal<string[]>([]);
  protected readonly problems = signal<Record<string, string>>({});
  private readonly terms = signal<Record<string, VocabularyTerm[]>>({});
  protected readonly busy = signal(false);
  protected readonly error = signal<string | null>(null);
  protected readonly saved = signal(false);
  /** Spoken through the workbench's live region (EP-45.4): inserted with its text, it would not be. */
  protected readonly announced = announce(() =>
    this.saved() ? this.locale.t('assetEditor.saved') : null,
  );

  constructor() {
    effect(() => {
      const id = this.assetId();
      untracked(() => this.load(id));
    });
  }

  protected tagLabels(): string {
    return this.tags()
      .map((t) => t.label)
      .join(', ');
  }

  protected tagsChanged(): boolean {
    return (
      parseTags(this.tagsDraft()).join('\u0000') !==
      this.tags()
        .map((t) => t.label)
        .join('\u0000')
    );
  }

  protected text(event: Event): string {
    return (event.target as HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement).value;
  }

  protected set(name: string, value: string): void {
    this.drafts.set({ ...this.drafts(), [name]: value });
    this.saved.set(false);
  }

  protected termsOf(f: FieldDefinition): VocabularyTerm[] {
    return f.vocabulary ? (this.terms()[f.vocabulary] ?? []) : [];
  }

  protected label(t: VocabularyTerm): string {
    return termLabel(t, this.locale.locale());
  }

  protected saveTags(): void {
    if (this.busy()) return;
    this.write(this.api.setTags(this.assetId(), parseTags(this.tagsDraft())), (tags) => {
      this.tags.set(tags);
      this.tagsDraft.set(tags.map((t) => t.label).join(', '));
    });
  }

  protected saveFields(): void {
    const fields = this.fields();
    if (this.busy() || !fields) return;
    const { patch, problems } = patchOf(fields, this.stored(), this.drafts());
    this.problems.set(
      Object.fromEntries(
        Object.keys(problems).map((k) => [k, this.locale.t('assetEditor.notANumber')]),
      ),
    );
    if (Object.keys(problems).length > 0 || Object.keys(patch).length === 0) return;
    this.write(this.api.updateExtended(this.assetId(), patch), (values) => {
      this.stored.set(values);
      this.drafts.set(draftsOf(fields, values));
    });
  }

  private write<T>(request: Observable<T>, then: (value: T) => void): void {
    this.busy.set(true);
    this.error.set(null);
    this.saved.set(false);
    request.subscribe({
      next: (value) => {
        this.busy.set(false);
        this.saved.set(true);
        then(value);
        this.changed.emit();
      },
      error: (err: { error?: { message?: string } }) => {
        this.busy.set(false);
        this.error.set(err.error?.message ?? this.locale.t('assetEditor.saveError'));
      },
    });
  }

  private load(id: string): void {
    this.fields.set(null);
    this.api.tagsOf(id).subscribe({
      next: (tags) => {
        this.tags.set(tags);
        this.tagsDraft.set(tags.map((t) => t.label).join(', '));
      },
      error: () => this.tags.set([]),
    });
    this.api.tags().subscribe({ next: (all) => this.known.set(all), error: () => undefined });
    this.api.extended(id).subscribe({
      next: (doc) => {
        this.fields.set(doc.fields);
        this.stored.set(doc.values);
        this.drafts.set(draftsOf(doc.fields, doc.values));
        this.orphaned.set(doc.orphaned);
        for (const v of new Set(doc.fields.map((f) => f.vocabulary).filter((v) => v))) {
          this.vocabularies.list(v as VocabularyName).subscribe({
            next: (terms) => this.terms.set({ ...this.terms(), [v!]: terms }),
            error: () => undefined,
          });
        }
      },
      error: (err: { status?: number }) => {
        this.fields.set([]);
        if (err.status !== 403) this.error.set(this.locale.t('assetEditor.customFieldsError'));
      },
    });
  }
}

function draftsOf(fields: readonly FieldDefinition[], values: ExtendedValues): Drafts {
  return Object.fromEntries(fields.map((f) => [f.name, draftOfValue(f, values[f.name])]));
}

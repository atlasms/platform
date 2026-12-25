import {
  ChangeDetectionStrategy,
  Component,
  computed,
  inject,
  input,
  signal,
  type OnInit,
} from '@angular/core';
import { FormsModule } from '@angular/forms';
import { LocaleService } from '../core/locale.service.ts';
import { PermissionService } from '../core/permission.service.ts';
import { NO_PROBLEMS, placeProblems, type Problems } from '../core/problems.ts';
import {
  RegistriesService,
  type RegistryClient,
  type RegistryEntry,
  type RegistryEntryReplace,
} from '../core/registries.service.ts';
import { EditorStore } from '../workbench/editor.store.ts';

/** The interface's languages — a label is written per language (as notification titles are). */
export const LABEL_LANGUAGES = ['en', 'ar', 'fa'] as const;

/** The form: a box per interface language, the rest flat. */
export interface EntryDraft {
  labels: Record<string, string>;
  icon: string;
  enabled: boolean;
  sortOrder: number;
}

export function draftOf(e: RegistryEntry): EntryDraft {
  const labels: Record<string, string> = { ...e.labels };
  for (const l of LABEL_LANGUAGES) labels[l] ??= '';
  return { labels, icon: e.icon ?? '', enabled: e.enabled, sortOrder: e.sortOrder };
}

/**
 * The body the owner is sent: every non-empty label (a language left empty is dropped, one the
 * entry had in another language is kept), the icon when there is one, over the version read.
 */
export function replaceOf(d: EntryDraft, version: number): RegistryEntryReplace {
  const labels = Object.fromEntries(
    Object.entries(d.labels)
      .map(([l, text]) => [l, text.trim()] as const)
      .filter(([, text]) => text !== ''),
  );
  return {
    labels,
    ...(d.icon.trim() !== '' ? { icon: d.icon.trim() } : {}),
    enabled: d.enabled,
    sortOrder: d.sortOrder,
    version,
  };
}

/** An entry's label in a locale: that language's, else English's, else any, else its key. */
export function entryLabel(e: Pick<RegistryEntry, 'labels' | 'key'>, locale: string): string {
  const language = locale.split('-')[0] ?? locale;
  return e.labels[language] ?? e.labels['en'] ?? Object.values(e.labels)[0] ?? e.key;
}

/** A kind's name, translated where the interface has one, else as the owner wrote it. */
export function kindLabel(
  locale: Pick<LocaleService, 't'>,
  registry: string,
  kind: string,
): string {
  const key = `registries.kinds.${registry}.${kind}`;
  const text = locale.t(key);
  return text === key ? kind : text;
}

const FIELDS = new Set([
  'labels',
  'icon',
  'enabled',
  'sortOrder',
  ...LABEL_LANGUAGES.map((l) => `labels.${l}`),
]);

/**
 * One entry of a Tier-1 registry, as an editor tab (EP-33.4; configuration §12): its labels per
 * language, icon, whether it is enabled and its order — the editable part. Its key and kind are
 * shown, never edited: what is stored by them stays what it was. A built-in is overridden by its
 * first save (from version 0). The owner's 422 lands under the field it names, its 409 above.
 */
@Component({
  selector: 'atlas-registry-entry-editor',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [FormsModule],
  template: `
    @if (loadError()) {
      <p class="error" role="alert">{{ loadError() }}</p>
    } @else if (!entry()) {
      <p class="muted">{{ locale.t('admin.loading') }}</p>
    } @else {
      <header class="head">
        <h2>{{ entry()!.icon ?? '' }} {{ title() }}</h2>
        <span class="state" dir="ltr">{{ entry()!.key }}</span>
        <span class="state">{{ kind() }}</span>
        <span class="state">v{{ entry()!.version }}</span>
        @if (entry()!.builtIn) {
          <span class="state">{{ locale.t('registries.builtIn') }}</span>
        }
      </header>
      <p class="muted">
        {{ locale.t(entry()!.builtIn ? 'registries.builtInHint' : 'registries.ownHint') }}
      </p>
      @if (error()) {
        <p class="error" role="alert">{{ error() }}</p>
      }
      @for (rule of problems().general; track rule) {
        <p class="error" role="alert">{{ rule }}</p>
      }
      <form (ngSubmit)="save()">
        <fieldset [disabled]="readOnly() || busy()">
          <div class="fields">
            @for (l of languages; track l) {
              <label>
                <span>{{ locale.t('registries.labelIn.' + l) }}</span>
                <input
                  [name]="'label-' + l"
                  [attr.dir]="l === 'en' ? 'ltr' : 'rtl'"
                  [ngModel]="d().labels[l]"
                  (ngModelChange)="setLabel(l, $event)"
                />
                @for (m of problemsFor('labels.' + l); track m) {
                  <small class="error">{{ m }}</small>
                }
              </label>
            }
            <label>
              <span>{{ locale.t('registries.icon') }}</span>
              <input
                name="icon"
                maxlength="8"
                [ngModel]="d().icon"
                (ngModelChange)="set('icon', $event)"
              />
              @for (m of problemsFor('icon'); track m) {
                <small class="error">{{ m }}</small>
              }
            </label>
            <label>
              <span>{{ locale.t('registries.sortOrder') }}</span>
              <input
                type="number"
                name="sortOrder"
                [ngModel]="d().sortOrder"
                (ngModelChange)="set('sortOrder', $event)"
              />
            </label>
            <label class="check">
              <input
                type="checkbox"
                name="enabled"
                [ngModel]="d().enabled"
                (ngModelChange)="set('enabled', $event)"
              />
              <span>{{ locale.t('registries.enabled') }}</span>
            </label>
          </div>
          @for (m of problemsFor('labels'); track m) {
            <small class="error">{{ m }}</small>
          }
          <p class="muted">{{ locale.t('registries.enabledHint') }}</p>
          @if (!readOnly()) {
            <div class="row actions">
              <button class="primary" type="submit" [disabled]="busy() || !dirty()">
                {{ locale.t('admin.save') }}
              </button>
              <button type="button" class="link" [disabled]="busy() || !dirty()" (click)="revert()">
                {{ locale.t('admin.revert') }}
              </button>
            </div>
          }
        </fieldset>
      </form>
    }
  `,
  styleUrls: ['./admin-editor.scss'],
  styles: `
    fieldset {
      margin: 0;
      padding: 0;
      border: none;
      min-inline-size: 0;
    }
    .fields {
      display: grid;
      grid-template-columns: repeat(auto-fill, minmax(12rem, 1fr));
      gap: var(--spacing-size80);
      margin-block-end: var(--spacing-size80);
    }
    .fields label {
      display: grid;
      gap: 2px;
      align-content: start;
      font-size: var(--font-size-body2);
      color: var(--color-fg-muted);
    }
    label.check {
      display: flex;
      gap: var(--spacing-size40);
      align-items: center;
    }
    .actions {
      margin-block-start: var(--spacing-size120);
    }
  `,
})
export class RegistryEntryEditor implements OnInit {
  /** `<registry>/<key>`, e.g. `media-type/promo`. */
  readonly entryRef = input.required<string>();
  readonly tabId = input.required<string>();

  private readonly api = inject(RegistriesService);
  private readonly editors = inject(EditorStore);
  private readonly permissions = inject(PermissionService);
  protected readonly locale = inject(LocaleService);

  protected readonly languages = LABEL_LANGUAGES;
  protected readonly entry = signal<RegistryEntry | null>(null);
  private readonly draft = signal<EntryDraft | null>(null);
  private client: RegistryClient | undefined;
  protected readonly loadError = signal<string | null>(null);
  protected readonly error = signal<string | null>(null);
  protected readonly problems = signal<Problems>(NO_PROBLEMS);
  protected readonly busy = signal(false);

  protected readonly d = computed(() => this.draft()!);
  /** UX only — the owner enforces `config:admin`. */
  protected readonly readOnly = computed(() => !this.permissions.can('config:admin'));
  protected readonly dirty = computed(() => {
    const e = this.entry();
    const d = this.draft();
    return (
      !!e &&
      !!d &&
      JSON.stringify(replaceOf(d, e.version)) !== JSON.stringify(replaceOf(draftOf(e), e.version))
    );
  });
  protected readonly title = computed(() => {
    const e = this.entry();
    return e ? entryLabel(e, this.locale.locale()) : '';
  });
  protected readonly kind = computed(() => {
    const e = this.entry();
    return e && this.client ? kindLabel(this.locale, this.client.name, e.kind) : '';
  });

  ngOnInit(): void {
    const [registry, ...rest] = this.entryRef().split('/');
    const key = rest.join('/');
    this.client = registry !== undefined ? this.api.client(registry) : undefined;
    if (!this.client) {
      this.loadError.set(this.locale.t('admin.loadError'));
      return;
    }
    this.client.list().subscribe({
      next: (r) => {
        const entry = r.entries.find((e) => e.key === key);
        if (entry) this.adopt(entry);
        else this.loadError.set(this.locale.t('registries.gone'));
      },
      error: () => this.loadError.set(this.locale.t('admin.loadError')),
    });
  }

  protected problemsFor(field: string): readonly string[] {
    return this.problems().fields[field] ?? [];
  }

  protected setLabel(language: string, text: string): void {
    this.change((d) => ({ ...d, labels: { ...d.labels, [language]: text } }));
  }

  protected set<K extends keyof EntryDraft>(key: K, value: EntryDraft[K]): void {
    this.change((d) => ({ ...d, [key]: value }));
  }

  protected revert(): void {
    const e = this.entry();
    if (e) this.adopt(e);
  }

  protected save(): void {
    const e = this.entry();
    const d = this.draft();
    if (!e || !d || !this.client || !this.dirty() || this.busy() || this.readOnly()) return;
    this.busy.set(true);
    this.error.set(null);
    this.problems.set(NO_PROBLEMS);
    this.client.replace(e.key, replaceOf(d, e.version)).subscribe({
      next: (saved) => {
        this.busy.set(false);
        this.adopt(saved);
      },
      error: (err: { status?: number; error?: { message?: string } }) => {
        this.busy.set(false);
        const message = err.error?.message;
        if (err.status === 422 && message) {
          this.problems.set(placeProblems(message, (path) => FIELDS.has(path)));
        } else if (err.status === 409) {
          this.error.set(this.locale.t('registries.stale'));
        } else {
          this.error.set(message ?? this.locale.t('admin.writeError'));
        }
      },
    });
  }

  private change(fn: (d: EntryDraft) => EntryDraft): void {
    this.draft.update((d) => (d ? fn(d) : d));
    this.editors.setDirty(this.tabId(), this.dirty());
  }

  private adopt(e: RegistryEntry): void {
    this.entry.set(e);
    this.draft.set(draftOf(e));
    this.problems.set(NO_PROBLEMS);
    this.editors.setDirty(this.tabId(), false);
  }
}

/**
 * Open an entry's tab. Here, not in the view: the editor area defers each editor kind, and an eager
 * import of an editor module would pull it back into the initial bundle.
 */
export function openRegistryEntry(
  editors: EditorStore,
  registry: string,
  entry: Pick<RegistryEntry, 'key'>,
  title: string,
): void {
  editors.open({
    type: 'registry-entry',
    resourceId: `${registry}/${entry.key}`,
    title,
    icon: 'codicon-list-unordered',
  });
}

import {
  ChangeDetectionStrategy,
  Component,
  computed,
  inject,
  input,
  output,
  signal,
} from '@angular/core';
import { FormsModule } from '@angular/forms';
import type { NotificationType } from '../../core/generated/notifications.types.ts';
import { LocaleService } from '../../core/locale.service.ts';
import {
  NotificationTypesService,
  type NotificationTypeChange,
} from '../../core/notification-types.service.ts';

/** The languages a title is written in — Notifications' LOCALES. */
export const TITLE_LANGUAGES = ['en', 'ar', 'fa'] as const;
type TitleLanguage = (typeof TITLE_LANGUAGES)[number];

interface Draft {
  severity: NotificationType['severity'];
  enabled: boolean;
  defaultOn: boolean;
  mandatory: boolean;
  title: Record<TitleLanguage, string>;
}

const draftOf = (t: NotificationType): Draft => ({
  severity: t.severity,
  enabled: t.enabled,
  defaultOn: t.defaultOn,
  mandatory: t.mandatory,
  title: Object.fromEntries(
    TITLE_LANGUAGES.map((l) => [l, (t.title as Record<string, string | undefined>)[l] ?? '']),
  ) as Record<TitleLanguage, string>,
});

/** Only what changed — Notifications keeps an override per field, over the built-in. */
export function changeOf(t: NotificationType, d: Draft): NotificationTypeChange {
  const was = draftOf(t);
  const change: NotificationTypeChange = {};
  if (d.severity !== was.severity) change.severity = d.severity;
  if (d.enabled !== was.enabled) change.enabled = d.enabled;
  if (d.defaultOn !== was.defaultOn) change.defaultOn = d.defaultOn;
  if (d.mandatory !== was.mandatory) change.mandatory = d.mandatory;
  const title: Partial<Record<TitleLanguage, string>> = {};
  for (const l of TITLE_LANGUAGES) {
    if (d.title[l].trim() && d.title[l] !== was.title[l]) title[l] = d.title[l].trim();
  }
  if (Object.keys(title).length > 0) change.title = title;
  return change;
}

/** The `{{slots}}` a title uses that its type does not have — Notifications refuses those. */
export function unknownSlots(title: string, vars: readonly string[]): string[] {
  return [...title.matchAll(/\{\{(\w+)\}\}/g)].map((m) => m[1]!).filter((v) => !vars.includes(v));
}

/**
 * The Admin panel's Notifications view (EP-25.5; `config:admin`): every notification type as it
 * applies in this channel. The event that raises one and who it goes to are code, shown and not
 * edited; the channel sets its title in each language (a template over the type's `{{slots}}`),
 * severity, whether it is on, on by default, or mandatory — a mandatory type cannot be turned off
 * by a person (EP-25.6). Saved over the override's version; a 409 reloads.
 */
@Component({
  selector: 'atlas-notification-types-view',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [FormsModule],
  template: `
    @if (error()) {
      <p class="error" role="alert">{{ error() }}</p>
    }
    @if (loading()) {
      <p class="muted">{{ locale.t('admin.loading') }}</p>
    } @else {
      <ul class="list">
        @for (t of shownTypes(); track t.key) {
          <li class="type" [attr.data-key]="t.key">
            <div class="list-row">
              <span class="label">{{ locale.t('inboxPanel.type.' + t.key) }}</span>
              <code class="description">{{ t.key }}</code>
              <span class="decoration" [attr.data-tone]="t.enabled ? null : 'danger'">
                {{ locale.t('notificationTypes.severity.' + t.severity) }}
              </span>
              @if (t.origin === 'channel') {
                <span class="decoration">{{ locale.t('notificationTypes.overridden') }}</span>
              }
            </div>
            <p class="muted">
              {{ locale.t('notificationTypes.raisedBy') }} <code>{{ t.event }}</code> →
              {{ t.recipients }}
            </p>
            @if (editing() === t.key) {
              <div class="fields">
                <label>
                  <span>{{ locale.t('notificationTypes.severityLabel') }}</span>
                  <select name="severity" [(ngModel)]="draft.severity">
                    @for (s of severities; track s) {
                      <option [value]="s">{{ locale.t('notificationTypes.severity.' + s) }}</option>
                    }
                  </select>
                </label>
                <label class="check">
                  <input type="checkbox" name="enabled" [(ngModel)]="draft.enabled" />
                  <span>{{ locale.t('notificationTypes.enabled') }}</span>
                </label>
                <label class="check">
                  <input type="checkbox" name="defaultOn" [(ngModel)]="draft.defaultOn" />
                  <span>{{ locale.t('notificationTypes.defaultOn') }}</span>
                </label>
                <label class="check">
                  <input type="checkbox" name="mandatory" [(ngModel)]="draft.mandatory" />
                  <span>{{ locale.t('notificationTypes.mandatory') }}</span>
                </label>
                @for (l of languages; track l) {
                  <label>
                    <span>{{ locale.t('notificationTypes.title.' + l) }}</span>
                    <input
                      [name]="'title-' + l"
                      [attr.lang]="l"
                      [attr.dir]="l === 'en' ? 'ltr' : 'rtl'"
                      [(ngModel)]="draft.title[l]"
                      autocomplete="off"
                    />
                  </label>
                  @if (slotProblem(t, l); as p) {
                    <p class="error field">{{ p }}</p>
                  }
                }
                @if (t.vars.length > 0) {
                  <p class="muted">
                    {{ locale.t('notificationTypes.slots') }}
                    @for (v of t.vars; track v) {
                      <code>{{ '{{' + v + '}}' }}</code>
                    }
                  </p>
                }
              </div>
              <div class="row">
                <button
                  type="button"
                  class="primary save"
                  [disabled]="busy() || invalid(t)"
                  (click)="save(t)"
                >
                  {{ locale.t('admin.save') }}
                </button>
                <button type="button" class="link" (click)="editing.set(null)">
                  {{ locale.t('admin.revert') }}
                </button>
              </div>
            } @else {
              <button type="button" class="link edit" (click)="edit(t)">
                {{ locale.t('vocab.edit') }}
              </button>
            }
          </li>
        }
      </ul>
    }
  `,
  styleUrl: './admin-view.scss',
  styles: `
    .type .row {
      display: flex;
      flex-wrap: wrap;
      gap: var(--spacing-size40);
      align-items: center;
    }
    .fields {
      display: grid;
      gap: var(--spacing-size40);
      font-size: var(--font-size-body2);
    }
    .fields label {
      display: grid;
      gap: 2px;
    }
    .fields .check {
      display: flex;
      gap: var(--spacing-size40);
      align-items: center;
    }
  `,
})
export class NotificationTypesView {
  private readonly api = inject(NotificationTypesService);
  protected readonly locale = inject(LocaleService);

  protected readonly languages = TITLE_LANGUAGES;
  protected readonly severities = ['info', 'warning', 'critical'] as const;
  protected readonly types = signal<NotificationType[]>([]);
  protected readonly loading = signal(true);
  protected readonly error = signal<string | null>(null);
  protected readonly busy = signal(false);
  protected readonly editing = signal<string | null>(null);
  /** One type only, open for editing — the view as a collection tab's pane (#768); null is all. */
  readonly only = input<string | null>(null);
  /** A type was saved. */
  readonly changed = output<void>();
  protected readonly shownTypes = computed(() => {
    const only = this.only();
    return only === null ? this.types() : this.types().filter((t) => t.key === only);
  });
  protected draft: Draft = {
    severity: 'info',
    enabled: true,
    defaultOn: true,
    mandatory: false,
    title: { en: '', ar: '', fa: '' },
  };

  constructor() {
    this.load();
  }

  protected load(): void {
    this.loading.set(true);
    this.api.list().subscribe({
      next: (types) => {
        this.types.set(types);
        this.loading.set(false);
        this.editOnly();
      },
      error: () => {
        this.error.set(this.locale.t('admin.loadError'));
        this.loading.set(false);
      },
    });
  }

  /** In a pane the one type is always open for editing. */
  private editOnly(): void {
    const only = this.types().find((t) => t.key === this.only());
    if (only) this.edit(only);
  }

  protected edit(t: NotificationType): void {
    this.draft = draftOf(t);
    this.editing.set(t.key);
  }

  protected slotProblem(t: NotificationType, l: TitleLanguage): string | null {
    const unknown = unknownSlots(this.draft.title[l], t.vars);
    return unknown.length > 0
      ? `${this.locale.t('notificationTypes.unknownSlot')} ${unknown.map((v) => `{{${v}}}`).join(', ')}`
      : null;
  }

  protected invalid(t: NotificationType): boolean {
    return TITLE_LANGUAGES.some((l) => this.slotProblem(t, l) !== null);
  }

  protected save(t: NotificationType): void {
    if (this.busy() || this.invalid(t)) return;
    const change = changeOf(t, this.draft);
    if (Object.keys(change).length === 0) {
      this.editing.set(null);
      return;
    }
    this.busy.set(true);
    this.error.set(null);
    this.api.put(t.key, t.version, change).subscribe({
      next: (updated) => {
        this.busy.set(false);
        this.editing.set(null);
        this.types.set(this.types().map((x) => (x.key === updated.key ? updated : x)));
        this.changed.emit();
        this.editOnly();
      },
      error: (err: { status?: number; error?: { message?: string } }) => {
        this.busy.set(false);
        if (err.status === 409) {
          this.editing.set(null);
          this.load();
          this.error.set(this.locale.t('notificationTypes.conflict'));
          return;
        }
        this.error.set(err.error?.message ?? this.locale.t('admin.writeError'));
      },
    });
  }
}

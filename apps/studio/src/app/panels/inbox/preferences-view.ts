import { HttpErrorResponse } from '@angular/common/http';
import {
  ChangeDetectionStrategy,
  Component,
  computed,
  inject,
  signal,
  type OnInit,
} from '@angular/core';
import type { Preferences } from '../../core/generated/notifications.types.ts';
import { InboxService } from '../../core/inbox.service.ts';
import { LocaleService } from '../../core/locale.service.ts';
import { reasonOf } from './inbox.model.ts';

/**
 * Inbox › Preferences (EP-25.9; notifications.md §13f): which notification types reach the caller.
 * A mandatory type's switch cannot be turned off. A page, not a grid: one form, saved whole.
 */
@Component({
  selector: 'atlas-preferences-view',
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    <h2 class="page-title">{{ locale.t('inboxPanel.view.preferences') }}</h2>
    @if (error()) {
      <p class="error" role="alert">{{ error() }}</p>
    }
    @if (preferences(); as prefs) {
      <ul class="prefs">
        @for (p of prefs.items; track p.key) {
          <li class="pref">
            <label class="check">
              <input
                type="checkbox"
                [checked]="isOn(p.key, p.on)"
                [disabled]="p.mandatory || busy()"
                (change)="toggle(p.key, $any($event.target).checked)"
              />
              <span>{{ locale.t('inboxPanel.type.' + p.key) }}</span>
              @if (p.mandatory) {
                <span class="muted">({{ locale.t('inboxPanel.mandatory') }})</span>
              }
            </label>
          </li>
        }
      </ul>
      <button class="primary save" type="button" [disabled]="busy() || !dirty()" (click)="save()">
        {{ locale.t('inboxPanel.save') }}
      </button>
    } @else if (!error()) {
      <p class="muted">{{ locale.t('admin.loading') }}</p>
    }
  `,
  styles: `
    .page-title {
      margin: 0 0 var(--spacing-size120);
      font-size: var(--font-size-heading3);
      font-weight: 600;
    }
    .prefs {
      display: grid;
      gap: var(--spacing-size60);
      margin: 0 0 var(--spacing-size160);
      padding: 0;
      list-style: none;
    }
    .check {
      display: flex;
      align-items: center;
      gap: var(--spacing-size60);
    }
    .muted {
      color: var(--color-fg-muted);
    }
  `,
})
export class PreferencesView implements OnInit {
  private readonly api = inject(InboxService);
  protected readonly locale = inject(LocaleService);

  protected readonly preferences = signal<Preferences | null>(null);
  /** The caller's unsaved switches, by type key. */
  protected readonly chosen = signal<Record<string, boolean>>({});
  protected readonly busy = signal(false);
  protected readonly error = signal<string | null>(null);
  protected readonly dirty = computed(() => Object.keys(this.chosen()).length > 0);

  ngOnInit(): void {
    this.load();
  }

  protected load(): void {
    this.api.preferences().subscribe({
      next: (prefs) => {
        this.preferences.set(prefs);
        this.chosen.set({});
      },
      error: () => this.error.set(this.locale.t('inboxPanel.loadError')),
    });
  }

  protected isOn(key: string, saved: boolean): boolean {
    return this.chosen()[key] ?? saved;
  }

  protected toggle(key: string, on: boolean): void {
    this.chosen.update((c) => ({ ...c, [key]: on }));
  }

  /** The whole set — what they chose before and what they changed now — over the version read. */
  protected save(): void {
    const prefs = this.preferences();
    if (!prefs) return;
    const types: Record<string, boolean> = {};
    for (const p of prefs.items) if (!p.mandatory && p.chosen) types[p.key] = p.on;
    Object.assign(types, this.chosen());
    this.busy.set(true);
    this.error.set(null);
    this.api.savePreferences(prefs.version, types).subscribe({
      next: (saved) => {
        this.busy.set(false);
        this.preferences.set(saved);
        this.chosen.set({});
      },
      error: (err: unknown) => {
        this.busy.set(false);
        // A 409 is someone else's save in between (another tab): read them again, never retry.
        if (err instanceof HttpErrorResponse && err.status === 409) {
          this.error.set(this.locale.t('inboxPanel.preferencesMoved'));
          this.load();
        } else this.error.set(reasonOf(err) ?? this.locale.t('inboxPanel.saveError'));
      },
    });
  }
}

import { ChangeDetectionStrategy, Component, computed, inject, signal } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { LocaleService } from '../../core/locale.service.ts';
import { PermissionService } from '../../core/permission.service.ts';
import {
  RegistriesService,
  type Registry,
  type RegistryClient,
  type RegistryEntry,
} from '../../core/registries.service.ts';
import { entryLabel, kindLabel, openRegistryEntry } from '../../editors/registry-entry-editor.ts';
import { EditorStore } from '../../workbench/editor.store.ts';

interface Loaded {
  client: RegistryClient;
  registry: Registry | null;
  error: string | null;
}

/**
 * The Admin panel's **Registries** view (EP-33.4; configuration-and-reference-data.md §12): every
 * Tier-1 registry Studio administers generically — today the media types — its entries (built-in
 * or the channel's own, enabled or not) and a new one. An entry opens as an EDITOR TAB
 * (registry-entry-editor.ts). Revealed by `config:read`/`config:admin`; adding is `config:admin`'s
 * (UX only — the owner enforces both).
 *
 * The view knows nothing of what a kind does: the owner's answer names the kinds an entry may have.
 */
@Component({
  selector: 'atlas-registries-view',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [FormsModule],
  template: `
    @for (r of loaded(); track r.client.name) {
      <h3 class="registry">{{ locale.t(r.client.titleKey) }}</h3>
      @if (r.error) {
        <p class="error" role="alert">{{ r.error }}</p>
      } @else if (!r.registry) {
        <p class="muted">{{ locale.t('admin.loading') }}</p>
      } @else {
        @if (canAdmin()) {
          <details class="new" [open]="creating() === r.client.name">
            <summary (click)="toggle(r.client.name); $event.preventDefault()">
              {{ locale.t('registries.new') }}
            </summary>
            <form (ngSubmit)="create(r.client, r.registry)">
              <label>
                <span>{{ locale.t('registries.key') }}</span>
                <input name="key" dir="ltr" [(ngModel)]="key" autocomplete="off" required />
              </label>
              <label>
                <span>{{ locale.t('registries.kind') }}</span>
                <select name="kind" [(ngModel)]="kind" required>
                  @for (k of r.registry.kinds; track k) {
                    <option [value]="k">{{ kindName(r.client.name, k) }}</option>
                  }
                </select>
              </label>
              <label>
                <span>{{ locale.t('registries.label') }}</span>
                <input name="label" [(ngModel)]="label" autocomplete="off" required />
              </label>
              <p class="muted">{{ locale.t('registries.keyHint') }}</p>
              @if (createError()) {
                <p class="error" role="alert">{{ createError() }}</p>
              }
              <button
                class="primary"
                type="submit"
                [disabled]="busy() || !key.trim() || !kind || !label.trim()"
              >
                {{ locale.t('admin.create') }}
              </button>
            </form>
          </details>
        }
        <ul class="items">
          @for (e of r.registry.entries; track e.key) {
            <li>
              <button type="button" (click)="open(r.client, e)">
                <span class="title">{{ e.icon ?? '' }} {{ labelOf(e) }}</span>
                <span class="muted" dir="ltr"
                  >{{ e.key }} · {{ kindName(r.client.name, e.kind) }}</span
                >
                @if (!e.enabled) {
                  <span class="state" data-state="disabled">{{
                    locale.t('registries.disabled')
                  }}</span>
                } @else if (e.builtIn) {
                  <span class="state">{{ locale.t('registries.builtIn') }}</span>
                }
              </button>
            </li>
          }
        </ul>
      }
    }
  `,
  styleUrl: './admin-view.scss',
  styles: `
    .registry {
      margin: var(--spacing-size80) 0 var(--spacing-size40);
      font-size: var(--font-size-label1);
    }
  `,
})
export class RegistriesView {
  private readonly api = inject(RegistriesService);
  private readonly editors = inject(EditorStore);
  private readonly permissions = inject(PermissionService);
  protected readonly locale = inject(LocaleService);

  protected readonly loaded = signal<Loaded[]>([]);
  protected readonly creating = signal<string | null>(null);
  protected readonly busy = signal(false);
  protected readonly createError = signal<string | null>(null);
  protected key = '';
  protected kind = '';
  protected label = '';

  protected readonly canAdmin = computed(() => this.permissions.can('config:admin'));

  constructor() {
    this.loaded.set(this.api.registries.map((client) => ({ client, registry: null, error: null })));
    for (const client of this.api.registries) this.read(client);
  }

  protected toggle(name: string): void {
    this.creating.set(this.creating() === name ? null : name);
    this.createError.set(null);
  }

  protected labelOf(e: RegistryEntry): string {
    return entryLabel(e, this.locale.locale());
  }

  protected kindName(registry: string, kind: string): string {
    return kindLabel(this.locale, registry, kind);
  }

  /**
   * A new entry, labelled in the interface's language and enabled; the rest — other languages, an
   * icon, the order — is set in its tab, which it opens in.
   */
  protected create(client: RegistryClient, registry: Registry): void {
    const key = this.key.trim();
    const label = this.label.trim();
    if (!key || !this.kind || !label || this.busy()) return;
    this.busy.set(true);
    this.createError.set(null);
    const language = this.locale.locale().split('-')[0] ?? 'en';
    client
      .create({ key, kind: this.kind as Registry['kinds'][number], labels: { [language]: label } })
      .subscribe({
        next: (entry) => {
          this.key = '';
          this.label = '';
          this.busy.set(false);
          this.creating.set(null);
          this.loaded.update((all) =>
            all.map((l) =>
              l.client === client && l.registry
                ? { ...l, registry: { ...registry, entries: [...l.registry.entries, entry] } }
                : l,
            ),
          );
          this.open(client, entry);
        },
        error: (err: { error?: { message?: string } }) => {
          this.busy.set(false);
          this.createError.set(err.error?.message ?? this.locale.t('admin.createError'));
        },
      });
  }

  protected open(client: RegistryClient, entry: RegistryEntry): void {
    openRegistryEntry(this.editors, client.name, entry, this.labelOf(entry));
  }

  private read(client: RegistryClient): void {
    client.list().subscribe({
      next: (registry) =>
        this.loaded.update((all) =>
          all.map((l) => (l.client === client ? { ...l, registry, error: null } : l)),
        ),
      error: () =>
        this.loaded.update((all) =>
          all.map((l) =>
            l.client === client ? { ...l, error: this.locale.t('admin.loadError') } : l,
          ),
        ),
    });
  }
}

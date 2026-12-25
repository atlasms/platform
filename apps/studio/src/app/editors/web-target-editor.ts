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
import type { WebTarget, WebTargetInput } from '../core/generated/integration.types.ts';
import { LocaleService } from '../core/locale.service.ts';
import { PermissionService } from '../core/permission.service.ts';
import { WebConnectorService } from '../core/web-connector.service.ts';
import { WebSitesStore } from '../core/web-sites.store.ts';
import { EditorStore } from '../workbench/editor.store.ts';

/** The editable half of a site. The key is not here: categories name the site by it. */
export interface SiteDraft {
  name: string;
  url: string;
  enabled: boolean;
}

export const siteDraftOf = (t: WebTarget): SiteDraft => ({
  name: t.name,
  url: t.url,
  enabled: t.enabled,
});

/** What Integration is sent — whole, the key as it is. */
export const siteInputOf = (t: WebTarget, d: SiteDraft): WebTargetInput => ({
  key: t.key,
  name: d.name.trim(),
  url: d.url.trim(),
  enabled: d.enabled,
});

/**
 * A site of the web connector, as an editor tab (EP-37.10; integration-feeds.md §13.19): its name,
 * address and whether it is used — the key is shown, not edited, because categories name the site
 * by it — and its signing secret, to `feed:admin` only (UX; Integration enforces it).
 *
 * The secret is shown ONCE, in the answer that issued it, then forgotten: it is never written
 * anywhere Studio keeps state. Issuing again replaces it at once, so the site must switch to the
 * new one — the panel asks first.
 */
@Component({
  selector: 'atlas-web-target-editor',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [FormsModule],
  template: `
    @if (loadError()) {
      <p class="error" role="alert">{{ loadError() }}</p>
    } @else if (!site()) {
      <p class="muted">{{ locale.t('admin.loading') }}</p>
    } @else {
      <header class="head">
        <h2>{{ site()!.name }}</h2>
        <span class="state">v{{ site()!.version }}</span>
      </header>
      @if (conflict()) {
        <p class="error" role="alert">
          {{ locale.t('webSites.conflict') }}
          <button type="button" class="link" (click)="reload()">
            {{ locale.t('outbound.reload') }}
          </button>
        </p>
      }
      @if (error()) {
        <p class="error" role="alert">{{ error() }}</p>
      }

      <form (ngSubmit)="save()">
        <fieldset [disabled]="readOnly() || busy()">
          <div class="fields">
            <label>
              <span>{{ locale.t('webSites.name') }}</span>
              <input name="name" [ngModel]="d().name" (ngModelChange)="set('name', $event)" />
            </label>
            <label>
              <span>{{ locale.t('webSites.key') }}</span>
              <input name="key" dir="ltr" [value]="site()!.key" disabled />
              <small class="muted">{{ locale.t('webSites.keyFixed') }}</small>
            </label>
            <label class="wide">
              <span>{{ locale.t('webSites.url') }}</span>
              <input
                name="url"
                dir="ltr"
                type="url"
                maxlength="2048"
                [ngModel]="d().url"
                (ngModelChange)="set('url', $event)"
              />
              <small class="muted">{{ locale.t('webSites.urlWhy') }}</small>
            </label>
            <label class="check">
              <input
                type="checkbox"
                name="enabled"
                [ngModel]="d().enabled"
                (ngModelChange)="set('enabled', $event)"
              />
              <span>{{ locale.t('webSites.enabled') }}</span>
            </label>
          </div>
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

      @if (!readOnly()) {
        <section class="signing" data-part="secret">
          <h3>{{ locale.t('webSites.secret') }}</h3>
          <p class="muted">{{ locale.t('webSites.secretWhy') }}</p>
          @if (secret(); as s) {
            <div class="secret" role="alert">
              <p>
                <strong>{{ locale.t('webSites.secretOnce') }}</strong>
              </p>
              <code dir="ltr" class="value">{{ s }}</code>
              <div class="row">
                <button type="button" (click)="copy(s)">{{ locale.t('outbound.copy') }}</button>
                @if (copied()) {
                  <span class="muted">{{ locale.t('outbound.copied') }}</span>
                }
                <button type="button" class="link" (click)="dismiss()">
                  {{ locale.t('outbound.stored') }}
                </button>
              </div>
            </div>
          }
          <p>
            {{ site()!.hasSecret ? locale.t('webSites.hasSecret') : locale.t('webSites.noSecret') }}
          </p>
          <button type="button" [disabled]="busy()" (click)="issue()">
            {{ site()!.hasSecret ? locale.t('webSites.rotate') : locale.t('webSites.issue') }}
          </button>
        </section>
      }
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
      grid-template-columns: repeat(auto-fill, minmax(14rem, 1fr));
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
    .fields label.wide {
      grid-column: 1 / -1;
    }
    .fields label.check {
      display: flex;
      align-items: center;
      gap: var(--spacing-size40);
    }
    .signing {
      margin-block-start: var(--spacing-size160);
    }
    .secret {
      border: 1px solid var(--color-border);
      padding: var(--spacing-size80);
      margin-block-end: var(--spacing-size80);
    }
    .secret .value {
      display: block;
      word-break: break-all;
      margin-block: var(--spacing-size40);
    }
  `,
})
export class WebTargetEditor implements OnInit {
  readonly siteId = input.required<string>();
  readonly tabId = input.required<string>();

  private readonly api = inject(WebConnectorService);
  private readonly sites = inject(WebSitesStore);
  private readonly editors = inject(EditorStore);
  private readonly permissions = inject(PermissionService);
  protected readonly locale = inject(LocaleService);

  protected readonly site = signal<WebTarget | null>(null);
  private readonly draft = signal<SiteDraft | null>(null);
  /** The secret just issued — held only until dismissed; never stored. */
  protected readonly secret = signal<string | null>(null);
  protected readonly copied = signal(false);
  protected readonly loadError = signal<string | null>(null);
  protected readonly error = signal<string | null>(null);
  protected readonly conflict = signal(false);
  protected readonly busy = signal(false);

  protected readonly d = computed(() => this.draft()!);
  /** UX only — Integration enforces `feed:admin` on writes and on the secret. */
  protected readonly readOnly = computed(() => !this.permissions.can('feed:admin'));
  protected readonly dirty = computed(() => {
    const t = this.site();
    const d = this.draft();
    return (
      !!t &&
      !!d &&
      JSON.stringify(siteInputOf(t, d)) !== JSON.stringify(siteInputOf(t, siteDraftOf(t)))
    );
  });

  ngOnInit(): void {
    this.reload();
  }

  protected reload(): void {
    this.conflict.set(false);
    this.error.set(null);
    this.api.site(this.siteId()).subscribe({
      next: (t) => this.adopt(t),
      error: () => this.loadError.set(this.locale.t('admin.loadError')),
    });
  }

  protected set<K extends keyof SiteDraft>(key: K, value: SiteDraft[K]): void {
    this.draft.update((d) => (d ? { ...d, [key]: value } : d));
    this.editors.setDirty(this.tabId(), this.dirty());
  }

  protected revert(): void {
    const t = this.site();
    if (t) this.adopt(t);
  }

  protected save(): void {
    const t = this.site();
    const d = this.draft();
    if (!t || !d || !this.dirty() || this.busy() || this.readOnly()) return;
    this.begin();
    this.api.replaceSite(t.id, siteInputOf(t, d), t.version).subscribe({
      next: (saved) => {
        this.busy.set(false);
        this.adopt(saved);
      },
      error: (err: { status?: number; error?: { message?: string } }) => this.fail(err),
    });
  }

  protected issue(): void {
    const t = this.site();
    if (!t || this.busy() || this.readOnly()) return;
    if (t.hasSecret && !globalThis.confirm?.(this.locale.t('webSites.rotateConfirm'))) return;
    this.begin();
    this.api.issueSecret(t.id).subscribe({
      next: ({ secret }) => {
        this.busy.set(false);
        this.copied.set(false);
        this.secret.set(secret);
        // The secret is a new version of the site: read it again, so a save is over that version.
        this.api.site(t.id).subscribe({ next: (fresh) => this.adopt(fresh) });
      },
      error: (err: { status?: number; error?: { message?: string } }) => this.fail(err),
    });
  }

  protected copy(secret: string): void {
    void globalThis.navigator?.clipboard?.writeText(secret).then(() => this.copied.set(true));
  }

  protected dismiss(): void {
    this.secret.set(null);
    this.copied.set(false);
  }

  private begin(): void {
    this.busy.set(true);
    this.error.set(null);
    this.conflict.set(false);
  }

  private fail(err: { status?: number; error?: { message?: string } }): void {
    this.busy.set(false);
    if (err.status === 409 && this.dirty()) this.conflict.set(true);
    else this.error.set(err.error?.message ?? this.locale.t('admin.writeError'));
  }

  /** Every answer Integration gives for the site is the one the other views show (#766). */
  private adopt(t: WebTarget): void {
    this.sites.put(t);
    this.site.set(t);
    this.draft.set(siteDraftOf(t));
    this.editors.setDirty(this.tabId(), false);
  }
}

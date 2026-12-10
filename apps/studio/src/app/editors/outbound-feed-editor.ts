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
import type {
  FeedKey,
  OutboundFeed,
  OutboundFeedInput,
} from '../core/generated/integration.types.ts';
import { LocaleService } from '../core/locale.service.ts';
import { OutboundFeedsService } from '../core/outbound-feeds.service.ts';
import { PermissionService } from '../core/permission.service.ts';
import { EditorStore } from '../workbench/editor.store.ts';

export type OutboundKind = OutboundFeedInput['kind'];
export const OUTBOUND_KINDS: readonly OutboundKind[] = [
  'epg-xmltv',
  'epg-tv-anytime',
  'hbbtv-launcher',
  'custom',
];

/** The editable half of an outbound feed. The slug is not here: it is fixed at creation. */
export interface OutboundDraft {
  name: string;
  description: string;
  kind: OutboundKind;
  enabled: boolean;
}

export const draftOf = (f: OutboundFeed): OutboundDraft => ({
  name: f.name,
  description: f.description ?? '',
  kind: f.kind,
  enabled: f.enabled,
});

/** What Integration is sent — whole, the slug as it is. */
export const inputOf = (f: OutboundFeed, d: OutboundDraft): OutboundFeedInput => ({
  name: d.name.trim(),
  ...(d.description.trim() !== '' ? { description: d.description } : {}),
  slug: f.slug,
  kind: d.kind,
  enabled: d.enabled,
});

/** Open an outbound feed as an editor tab. */
export function openOutboundFeed(
  editors: EditorStore,
  feed: Pick<OutboundFeed, 'id' | 'name'>,
): void {
  editors.open({ type: 'outbound-feed', resourceId: feed.id, title: feed.name, icon: '⇡' });
}

/**
 * An outbound feed, as an editor tab (EP-37.12; integration-feeds.md §13.8, §13.11). Its definition —
 * name, kind, enabled; the slug and the URL a partner pulls are shown, not edited — and its API
 * keys, to `feed:admin` only (UX; Integration enforces it).
 *
 * A key's secret is shown ONCE, in the answer that issued it: Integration keeps only its hash. The
 * panel says so, offers a copy, and forgets the secret when dismissed or when the tab closes — it is
 * never written anywhere Studio keeps state. Rotation is issue a new key, hand it over, revoke the
 * old; a revoked key stays listed (its audit and receipts name it).
 */
@Component({
  selector: 'atlas-outbound-feed-editor',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [FormsModule],
  template: `
    @if (loadError()) {
      <p class="error" role="alert">{{ loadError() }}</p>
    } @else if (!feed()) {
      <p class="muted">{{ locale.t('admin.loading') }}</p>
    } @else {
      <header class="head">
        <h2>{{ feed()!.name }}</h2>
        <span class="state">v{{ feed()!.version }}</span>
      </header>
      <p class="muted">
        {{ locale.t('outbound.pullAt') }} <code dir="ltr">{{ pullUrl() }}</code>
      </p>
      @if (conflict()) {
        <p class="error" role="alert">
          {{ locale.t('outbound.conflict') }}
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
              <span>{{ locale.t('outbound.name') }}</span>
              <input name="name" [ngModel]="d().name" (ngModelChange)="set('name', $event)" />
            </label>
            <label>
              <span>{{ locale.t('outbound.slug') }}</span>
              <input name="slug" dir="ltr" [value]="feed()!.slug" disabled />
              <small class="muted">{{ locale.t('outbound.slugFixed') }}</small>
            </label>
            <label>
              <span>{{ locale.t('outbound.kind') }}</span>
              <select name="kind" [ngModel]="d().kind" (ngModelChange)="set('kind', $event)">
                @for (k of kinds; track k) {
                  <option [value]="k">{{ locale.t('outbound.kinds.' + k) }}</option>
                }
              </select>
            </label>
            <label>
              <span>{{ locale.t('outbound.description') }}</span>
              <input
                name="description"
                [ngModel]="d().description"
                (ngModelChange)="set('description', $event)"
              />
            </label>
            <label class="check">
              <input
                type="checkbox"
                name="enabled"
                [ngModel]="d().enabled"
                (ngModelChange)="set('enabled', $event)"
              />
              <span>{{ locale.t('outbound.enabled') }}</span>
            </label>
          </div>
          @if (!readOnly()) {
            <div class="row actions">
              <button type="submit" [disabled]="busy() || !dirty()">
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
        <section class="keys">
          <h3>{{ locale.t('outbound.keys') }}</h3>
          <p class="muted">{{ locale.t('outbound.keysWhy') }}</p>

          @if (secret(); as s) {
            <div class="secret" role="alert">
              <p>
                <strong>{{ locale.t('outbound.secretOnce') }}</strong>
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

          <form class="row" (ngSubmit)="issue()">
            <input
              name="label"
              [(ngModel)]="label"
              maxlength="120"
              [placeholder]="locale.t('outbound.labelHint')"
              autocomplete="off"
            />
            <button type="submit" [disabled]="busy() || liveKeys() >= 5">
              {{ locale.t('outbound.issue') }}
            </button>
            @if (liveKeys() >= 5) {
              <span class="muted">{{ locale.t('outbound.keyCap') }}</span>
            }
          </form>

          @if (keys().length === 0) {
            <p class="muted">{{ locale.t('outbound.noKeys') }}</p>
          } @else {
            <table>
              <thead>
                <tr>
                  <th>{{ locale.t('outbound.prefix') }}</th>
                  <th>{{ locale.t('outbound.label') }}</th>
                  <th>{{ locale.t('outbound.issued') }}</th>
                  <th></th>
                </tr>
              </thead>
              <tbody>
                @for (k of keys(); track k.id) {
                  <tr [class.revoked]="k.revokedAt">
                    <td dir="ltr">
                      <code>afk_{{ k.prefix }}…</code>
                    </td>
                    <td>{{ k.label ?? '' }}</td>
                    <td>{{ when(k.createdAt) }} · {{ k.createdBy }}</td>
                    <td>
                      @if (k.revokedAt) {
                        <span class="state" data-state="disabled"
                          >{{ locale.t('outbound.revoked') }} {{ when(k.revokedAt) }}</span
                        >
                      } @else {
                        <button
                          type="button"
                          class="danger"
                          [disabled]="busy()"
                          (click)="revoke(k)"
                        >
                          {{ locale.t('outbound.revoke') }}
                        </button>
                      }
                    </td>
                  </tr>
                }
              </tbody>
            </table>
          }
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
      gap: var(--space-2);
      margin-block-end: var(--space-2);
    }
    .fields label {
      display: grid;
      gap: 2px;
      align-content: start;
      font-size: 0.75rem;
      color: var(--color-fg-muted);
    }
    .fields label.check {
      display: flex;
      align-items: center;
      gap: var(--space-1);
    }
    .keys {
      margin-block-start: var(--space-4);
    }
    .secret {
      border: 1px solid var(--color-border);
      padding: var(--space-2);
      margin-block-end: var(--space-2);
    }
    .secret .value {
      display: block;
      word-break: break-all;
      margin-block: var(--space-1);
    }
    table {
      inline-size: 100%;
      border-collapse: collapse;
      font-size: 0.8125rem;
    }
    th,
    td {
      text-align: start;
      padding: 2px var(--space-1);
    }
    tr.revoked td {
      color: var(--color-fg-muted);
    }
  `,
})
export class OutboundFeedEditor implements OnInit {
  readonly feedId = input.required<string>();
  readonly tabId = input.required<string>();

  private readonly api = inject(OutboundFeedsService);
  private readonly editors = inject(EditorStore);
  private readonly permissions = inject(PermissionService);
  protected readonly locale = inject(LocaleService);

  protected readonly kinds = OUTBOUND_KINDS;
  protected readonly feed = signal<OutboundFeed | null>(null);
  private readonly draft = signal<OutboundDraft | null>(null);
  protected readonly keys = signal<FeedKey[]>([]);
  /** The secret of the key just issued — held only until dismissed; never stored. */
  protected readonly secret = signal<string | null>(null);
  protected readonly copied = signal(false);
  protected readonly loadError = signal<string | null>(null);
  protected readonly error = signal<string | null>(null);
  protected readonly conflict = signal(false);
  protected readonly busy = signal(false);
  protected label = '';

  protected readonly d = computed(() => this.draft()!);
  /** UX only — Integration enforces `feed:admin` on writes and on every key route. */
  protected readonly readOnly = computed(() => !this.permissions.can('feed:admin'));
  protected readonly dirty = computed(() => {
    const f = this.feed();
    const d = this.draft();
    return !!f && !!d && JSON.stringify(inputOf(f, d)) !== JSON.stringify(inputOf(f, draftOf(f)));
  });
  protected readonly liveKeys = computed(() => this.keys().filter((k) => !k.revokedAt).length);
  protected readonly pullUrl = computed(
    () => `${globalThis.location?.origin ?? ''}/pub/${this.feed()?.slug ?? ''}`,
  );

  ngOnInit(): void {
    this.reload();
  }

  protected reload(): void {
    this.conflict.set(false);
    this.error.set(null);
    this.api.get(this.feedId()).subscribe({
      next: (f) => {
        this.adopt(f);
        if (!this.readOnly()) this.loadKeys();
      },
      error: () => this.loadError.set(this.locale.t('admin.loadError')),
    });
  }

  protected set<K extends keyof OutboundDraft>(key: K, value: OutboundDraft[K]): void {
    this.draft.update((d) => (d ? { ...d, [key]: value } : d));
    this.editors.setDirty(this.tabId(), this.dirty());
  }

  protected revert(): void {
    const f = this.feed();
    if (f) this.adopt(f);
  }

  protected save(): void {
    const f = this.feed();
    const d = this.draft();
    if (!f || !d || !this.dirty() || this.busy() || this.readOnly()) return;
    this.begin();
    this.api.replace(f.id, inputOf(f, d), f.version).subscribe({
      next: (saved) => {
        this.busy.set(false);
        this.adopt(saved);
      },
      error: (err: { status?: number; error?: { message?: string } }) => this.fail(err),
    });
  }

  protected issue(): void {
    const f = this.feed();
    if (!f || this.busy() || this.readOnly()) return;
    this.begin();
    const label = this.label.trim();
    this.api.issueKey(f.id, label === '' ? undefined : label).subscribe({
      next: ({ key, secret }) => {
        this.busy.set(false);
        this.label = '';
        this.copied.set(false);
        this.secret.set(secret);
        this.keys.update((ks) => [key, ...ks]);
      },
      error: (err: { status?: number; error?: { message?: string } }) => this.fail(err),
    });
  }

  protected revoke(key: FeedKey): void {
    const f = this.feed();
    if (!f || this.busy() || this.readOnly()) return;
    if (!globalThis.confirm?.(this.locale.t('outbound.revokeConfirm'))) return;
    this.begin();
    this.api.revokeKey(f.id, key.id).subscribe({
      next: (revoked) => {
        this.busy.set(false);
        this.keys.update((ks) => ks.map((k) => (k.id === revoked.id ? revoked : k)));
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

  protected when(iso: string): string {
    return new Date(iso).toLocaleString(this.locale.locale());
  }

  private loadKeys(): void {
    this.api.keys(this.feedId()).subscribe({
      next: (ks) => this.keys.set(ks),
      error: () => this.error.set(this.locale.t('admin.loadError')),
    });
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

  private adopt(f: OutboundFeed): void {
    this.feed.set(f);
    this.draft.set(draftOf(f));
    this.editors.setDirty(this.tabId(), false);
  }
}

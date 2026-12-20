import {
  ChangeDetectionStrategy,
  Component,
  computed,
  inject,
  signal,
  type OnInit,
} from '@angular/core';
import { FormsModule } from '@angular/forms';
import { FeedsService } from '../core/feeds.service.ts';
import type { InboundFeed, OutboundFeed } from '../core/generated/integration.types.ts';
import { LocaleService } from '../core/locale.service.ts';
import { PermissionService } from '../core/permission.service.ts';
import { openFeed } from '../editors/feed-editor.ts';
import {
  OUTBOUND_KINDS,
  openOutboundFeed,
  type OutboundKind,
} from '../editors/outbound-feed-editor.ts';
import { OutboundFeedsService } from '../core/outbound-feeds.service.ts';
import { EditorStore } from '../workbench/editor.store.ts';

/**
 * The Feeds panel (EP-32.7; integration-feeds.md §13): the channel's inbound feeds, and a new one.
 * A feed opens as an EDITOR TAB (feed-editor.ts) — its mapping, its preview, its runs and delivery
 * log. Shown to `feed:read`; "New feed" to `feed:admin` (UX only — Integration enforces both).
 *
 * A new feed is created DISABLED: it has no mapping yet, and a feed is never run before someone
 * has said what its items become.
 */
@Component({
  selector: 'atlas-feeds-panel',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [FormsModule],
  template: `
    <h2 class="panel-title">{{ locale.t('workbench.panels.feeds') }}</h2>

    @if (canAdmin()) {
      <details class="new" [open]="creating()">
        <summary (click)="creating.set(!creating()); $event.preventDefault()">
          {{ locale.t('feeds.new') }}
        </summary>
        <form (ngSubmit)="create()">
          <label>
            <span>{{ locale.t('feeds.name') }}</span>
            <input name="name" [(ngModel)]="name" autocomplete="off" required />
          </label>
          <label>
            <span>{{ locale.t('feeds.format') }}</span>
            <select name="format" [(ngModel)]="format">
              <option value="xml">XML</option>
              <option value="json">JSON</option>
            </select>
          </label>
          <label>
            <span>{{ locale.t('feeds.url') }}</span>
            <input
              name="url"
              type="url"
              dir="ltr"
              [(ngModel)]="url"
              autocomplete="off"
              placeholder="https://"
            />
          </label>
          @if (createError()) {
            <p class="error" role="alert">{{ createError() }}</p>
          }
          <button type="submit" [disabled]="busy() || !name.trim() || !url.trim()">
            {{ locale.t('admin.create') }}
          </button>
        </form>
      </details>
    }

    @if (error()) {
      <p class="error" role="alert">{{ error() }}</p>
    } @else if (loaded() && feeds().length === 0) {
      <p class="muted">{{ locale.t('feeds.none') }}</p>
    } @else {
      <ul class="items">
        @for (f of feeds(); track f.id) {
          <li>
            <button type="button" (click)="open(f)">
              <span class="title">{{ f.name }}</span>
              <span class="muted">{{ f.format.toUpperCase() }} · {{ host(f) }}</span>
              @if (!f.enabled) {
                <span class="state" data-state="disabled">{{ locale.t('feeds.disabled') }}</span>
              } @else if (f.schedule) {
                <span class="state"
                  >{{ locale.t('feeds.every') }} {{ f.schedule.everyMinutes }}
                  {{ locale.t('feeds.minutes') }}</span
                >
              } @else {
                <span class="state">{{ locale.t('feeds.manualOnly') }}</span>
              }
            </button>
          </li>
        }
      </ul>
    }

    <!-- EP-37.12: what partners PULL — outbound feeds, each opened as its own tab (definition, keys). -->
    <h3 class="panel-title outbound-title">{{ locale.t('outbound.title') }}</h3>
    @if (canAdmin()) {
      <details class="new" [open]="creatingOut()">
        <summary (click)="creatingOut.set(!creatingOut()); $event.preventDefault()">
          {{ locale.t('outbound.new') }}
        </summary>
        <form (ngSubmit)="createOut()">
          <label>
            <span>{{ locale.t('outbound.name') }}</span>
            <input name="outName" [(ngModel)]="outName" autocomplete="off" required />
          </label>
          <label>
            <span>{{ locale.t('outbound.slug') }}</span>
            <input
              name="outSlug"
              dir="ltr"
              [(ngModel)]="outSlug"
              autocomplete="off"
              pattern="[a-z0-9][a-z0-9-]{1,62}[a-z0-9]"
            />
            <small class="muted">{{ locale.t('outbound.slugHint') }}</small>
          </label>
          <label>
            <span>{{ locale.t('outbound.kind') }}</span>
            <select name="outKind" [(ngModel)]="outKind">
              @for (k of kinds; track k) {
                <option [value]="k">{{ locale.t('outbound.kinds.' + k) }}</option>
              }
            </select>
          </label>
          @if (createOutError()) {
            <p class="error" role="alert">{{ createOutError() }}</p>
          }
          <button type="submit" [disabled]="busy() || !outName.trim() || !outSlug.trim()">
            {{ locale.t('admin.create') }}
          </button>
        </form>
      </details>
    }
    @if (outError()) {
      <p class="error" role="alert">{{ outError() }}</p>
    } @else if (outLoaded() && outbound().length === 0) {
      <p class="muted">{{ locale.t('outbound.none') }}</p>
    } @else {
      <ul class="items">
        @for (f of outbound(); track f.id) {
          <li>
            <button type="button" (click)="openOut(f)">
              <span class="title">{{ f.name }}</span>
              <span class="muted" dir="ltr">/pub/{{ f.slug }}</span>
              <span class="state" [attr.data-state]="f.enabled ? null : 'disabled'">{{
                f.enabled ? locale.t('outbound.kinds.' + f.kind) : locale.t('feeds.disabled')
              }}</span>
            </button>
          </li>
        }
      </ul>
    }
  `,
  styleUrl: './admin/admin-view.scss',
  styles: `
    .outbound-title {
      margin-block-start: var(--space-4);
    }
  `,
})
export class FeedsPanel implements OnInit {
  private readonly api = inject(FeedsService);
  private readonly outApi = inject(OutboundFeedsService);
  private readonly editors = inject(EditorStore);
  private readonly permissions = inject(PermissionService);
  protected readonly locale = inject(LocaleService);

  protected readonly feeds = signal<InboundFeed[]>([]);
  protected readonly loaded = signal(false);
  protected readonly error = signal<string | null>(null);
  protected readonly creating = signal(false);
  protected readonly busy = signal(false);
  protected readonly createError = signal<string | null>(null);
  protected name = '';
  protected format: 'json' | 'xml' = 'xml';
  protected url = '';

  protected readonly canAdmin = computed(() => this.permissions.can('feed:admin'));

  // EP-37.12: the outbound feeds.
  protected readonly kinds = OUTBOUND_KINDS;
  protected readonly outbound = signal<OutboundFeed[]>([]);
  protected readonly outLoaded = signal(false);
  protected readonly outError = signal<string | null>(null);
  protected readonly creatingOut = signal(false);
  protected readonly createOutError = signal<string | null>(null);
  protected outName = '';
  protected outSlug = '';
  protected outKind: OutboundKind = 'epg-xmltv';

  ngOnInit(): void {
    this.api.list().subscribe({
      next: (feeds) => {
        this.feeds.set(feeds);
        this.loaded.set(true);
      },
      error: () => this.error.set(this.locale.t('feeds.loadError')),
    });
    this.outApi.list().subscribe({
      next: (feeds) => {
        this.outbound.set(feeds);
        this.outLoaded.set(true);
      },
      error: () => this.outError.set(this.locale.t('outbound.loadError')),
    });
  }

  /**
   * A new outbound feed is created ENABLED: it opens to no one until a key is issued, which is the
   * next thing its tab offers.
   */
  protected createOut(): void {
    const name = this.outName.trim();
    const slug = this.outSlug.trim();
    if (!name || !slug || this.busy()) return;
    this.busy.set(true);
    this.createOutError.set(null);
    // A custom feed's definition is required (EP-37.5): it starts as the schedule's titles, which the
    // tab then edits — any other starting point would need a category picked here.
    const starter =
      this.outKind === 'custom'
        ? {
            custom: {
              source: { type: 'schedule' as const },
              format: 'json' as const,
              fields: [
                { from: 'start', as: 'start' },
                { from: 'title', as: 'title' },
              ],
            },
          }
        : {};
    this.outApi.create({ name, slug, kind: this.outKind, enabled: true, ...starter }).subscribe({
      next: (feed) => {
        this.outName = '';
        this.outSlug = '';
        this.busy.set(false);
        this.creatingOut.set(false);
        this.outbound.update((fs) =>
          [...fs, feed].sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0)),
        );
        this.openOut(feed);
      },
      error: (err: { error?: { message?: string } }) => {
        this.createOutError.set(err.error?.message ?? this.locale.t('admin.createError'));
        this.busy.set(false);
      },
    });
  }

  protected openOut(feed: OutboundFeed): void {
    openOutboundFeed(this.editors, feed);
  }

  /** Where it is fetched from, for telling feeds apart — the host, not the whole URL. */
  protected host(feed: InboundFeed): string {
    try {
      return new URL(feed.source.url).host;
    } catch {
      return feed.source.url;
    }
  }

  protected create(): void {
    const name = this.name.trim();
    const url = this.url.trim();
    if (!name || !url || this.busy()) return;
    this.busy.set(true);
    this.createError.set(null);
    this.api.create({ name, format: this.format, source: { url }, enabled: false }).subscribe({
      next: (feed) => {
        this.name = '';
        this.url = '';
        this.busy.set(false);
        this.creating.set(false);
        this.feeds.update((fs) =>
          [...fs, feed].sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0)),
        );
        this.open(feed);
      },
      error: (err: { error?: { message?: string } }) => {
        this.createError.set(err.error?.message ?? this.locale.t('admin.createError'));
        this.busy.set(false);
      },
    });
  }

  protected open(feed: InboundFeed): void {
    openFeed(this.editors, feed);
  }
}

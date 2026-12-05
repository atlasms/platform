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
import type { InboundFeed } from '../core/generated/integration.types.ts';
import { LocaleService } from '../core/locale.service.ts';
import { PermissionService } from '../core/permission.service.ts';
import { openFeed } from '../editors/feed-editor.ts';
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
  `,
  styleUrl: './admin/admin-view.scss',
})
export class FeedsPanel implements OnInit {
  private readonly api = inject(FeedsService);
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

  ngOnInit(): void {
    this.api.list().subscribe({
      next: (feeds) => {
        this.feeds.set(feeds);
        this.loaded.set(true);
      },
      error: () => this.error.set(this.locale.t('feeds.loadError')),
    });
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

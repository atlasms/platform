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
import type { WebPublication } from '../core/generated/integration.types.ts';
import { LocaleService } from '../core/locale.service.ts';
import { EditorHeader } from './editor-header.ts';
import { PermissionService } from '../core/permission.service.ts';
import { WebConnectorService } from '../core/web-connector.service.ts';
import { formatWhen } from '../core/format.ts';
import { ServiceWords } from '../core/service-words.component.ts';

export const PUBLICATION_STATES: readonly WebPublication['state'][] = [
  'queued',
  'published',
  'withdrawn',
  'failed',
  'skipped',
];

/**
 * What the web connector made of approvals, airings and requests (EP-37.10; integration-feeds.md
 * §13.19), as one tab: newest first, filtered by state. To `feed:admin` (UX; Integration enforces
 * it): publish an approved asset to its category's site, and withdraw a published record at once.
 * A publication's own state moves on Integration's ticks, so the list is read again on demand.
 */
@Component({
  selector: 'atlas-web-publications-editor',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [FormsModule, EditorHeader, ServiceWords],
  template: `
    <atlas-editor-header [heading]="locale.t('webPublications.title')" />
    <p class="muted">{{ locale.t('webPublications.why') }}</p>
    @if (error()) {
      <p class="error" role="alert">{{ error() }}</p>
    }

    @if (!readOnly()) {
      <form class="row" data-part="publish" (ngSubmit)="publish()">
        <input
          name="assetId"
          [attr.aria-label]="locale.t('webPublications.asset')"
          dir="ltr"
          [(ngModel)]="assetId"
          maxlength="26"
          autocomplete="off"
          [placeholder]="locale.t('webPublications.assetHint')"
        />
        <button type="submit" [disabled]="busy() || assetId.trim().length !== 26">
          {{ locale.t('webPublications.publish') }}
        </button>
      </form>
    }

    <div class="row">
      <select
        name="state"
        [attr.aria-label]="locale.t('webPublications.state')"
        [ngModel]="state()"
        (ngModelChange)="filter($event)"
      >
        <option value="">{{ locale.t('webPublications.allStates') }}</option>
        @for (s of states; track s) {
          <option [value]="s">{{ locale.t('webPublications.states.' + s) }}</option>
        }
      </select>
      <button type="button" class="link" (click)="load()">
        {{ locale.t('webPublications.refresh') }}
      </button>
    </div>

    @if (loaded() && items().length === 0) {
      <p class="muted">{{ locale.t('webPublications.none') }}</p>
    } @else {
      <div class="table-scroll">
        <table>
          <thead>
            <tr>
              <th>{{ locale.t('webPublications.asset') }}</th>
              <th>{{ locale.t('webPublications.site') }}</th>
              <th>{{ locale.t('webPublications.source') }}</th>
              <th>{{ locale.t('webPublications.state') }}</th>
              <th>{{ locale.t('webPublications.when') }}</th>
              <th></th>
            </tr>
          </thead>
          <tbody>
            @for (p of items(); track p.id) {
              <tr [attr.data-state]="p.state">
                <td dir="ltr">
                  <code>{{ p.assetId }}</code>
                </td>
                <td dir="ltr">{{ p.targetKey }}</td>
                <td>
                  {{ locale.t('webPublications.sources.' + p.source) }}
                  @if (p.airing) {
                    <small class="muted"> · {{ when(p.airing.start) }}</small>
                  }
                </td>
                <td>
                  {{ locale.t('webPublications.states.' + p.state) }}
                  @if (p.lastError) {
                    <small class="muted"> · <span [atlasWords]="p.lastError"></span></small>
                  }
                </td>
                <td>{{ moment(p) }}</td>
                <td>
                  @if (p.state === 'published' && !readOnly() && !p.withdrawRequested) {
                    <button type="button" class="danger" [disabled]="busy()" (click)="withdraw(p)">
                      {{ locale.t('webPublications.withdraw') }}
                    </button>
                  }
                </td>
              </tr>
            }
          </tbody>
        </table>
      </div>
    }
  `,
  styleUrls: ['./admin-editor.scss'],
  styles: `
    table {
      inline-size: 100%;
      border-collapse: collapse;
      font-size: var(--font-size-label1);
      margin-block-start: var(--spacing-size80);
    }
    th,
    td {
      text-align: start;
      padding: 2px var(--spacing-size40);
    }
    tr[data-state='failed'] td,
    tr[data-state='skipped'] td {
      color: var(--color-danger-text);
    }
    tr[data-state='withdrawn'] td {
      color: var(--color-fg-muted);
    }
  `,
})
export class WebPublicationsEditor implements OnInit {
  readonly tabId = input.required<string>();

  private readonly api = inject(WebConnectorService);
  private readonly permissions = inject(PermissionService);
  protected readonly locale = inject(LocaleService);

  protected readonly states = PUBLICATION_STATES;
  protected readonly items = signal<WebPublication[]>([]);
  protected readonly state = signal<'' | WebPublication['state']>('');
  protected readonly loaded = signal(false);
  protected readonly error = signal<string | null>(null);
  protected readonly busy = signal(false);
  protected assetId = '';

  /** UX only — Integration enforces `feed:admin` on publishing and withdrawing. */
  protected readonly readOnly = computed(() => !this.permissions.can('feed:admin'));

  ngOnInit(): void {
    this.load();
  }

  protected load(): void {
    const state = this.state();
    this.api.publications(state !== '' ? { state } : {}).subscribe({
      next: (ps) => {
        this.items.set(ps);
        this.loaded.set(true);
      },
      error: () => this.error.set(this.locale.t('admin.loadError')),
    });
  }

  protected filter(state: '' | WebPublication['state']): void {
    this.state.set(state);
    this.load();
  }

  protected publish(): void {
    const id = this.assetId.trim();
    if (id.length !== 26 || this.busy() || this.readOnly()) return;
    this.busy.set(true);
    this.error.set(null);
    this.api.publish(id).subscribe({
      next: (p) => {
        this.busy.set(false);
        this.assetId = '';
        this.items.update((ps) => [p, ...ps.filter((x) => x.id !== p.id)]);
      },
      error: (err: { error?: { message?: string } }) => this.fail(err),
    });
  }

  protected withdraw(p: WebPublication): void {
    if (this.busy() || this.readOnly()) return;
    if (!globalThis.confirm?.(this.locale.t('webPublications.withdrawConfirm'))) return;
    this.busy.set(true);
    this.error.set(null);
    this.api.withdraw(p.id).subscribe({
      next: (next) => {
        this.busy.set(false);
        this.items.update((ps) => ps.map((x) => (x.id === next.id ? next : x)));
      },
      error: (err: { error?: { message?: string } }) => this.fail(err),
    });
  }

  /** The moment that matters in its state: when it went up, came down, or is next due. */
  protected moment(p: WebPublication): string {
    const at =
      p.state === 'withdrawn'
        ? p.withdrawnAt
        : p.state === 'published'
          ? (p.dueAt ?? p.publishedAt)
          : (p.dueAt ?? p.createdAt);
    return at ? this.when(at) : '—';
  }

  protected when(iso: string): string {
    return formatWhen(this.locale.locale(), iso);
  }

  private fail(err: { error?: { message?: string } }): void {
    this.busy.set(false);
    this.error.set(err.error?.message ?? this.locale.t('admin.writeError'));
  }
}

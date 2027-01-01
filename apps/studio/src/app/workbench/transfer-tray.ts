import { ChangeDetectionStrategy, Component, inject } from '@angular/core';
import { LocaleService } from '../core/locale.service.ts';
import { TransferStore, type Transfer } from '../core/transfer.store.ts';
import { UploadService } from '../core/upload.service.ts';
import { Num } from '../core/format.pipes.ts';
import { ServiceWords } from '../core/service-words.component.ts';

/**
 * The transfer tray (EP-20.8; FR-UI-9; studio-frontend.md §1.1 "grouped transfer tray"):
 * bottom-corner, minimizable, one row per transfer with its own progress and actions. It shows
 * only when there is something to show, and it lives in the workbench frame rather than a panel
 * so an upload started from Ingest stays visible wherever the user goes next.
 */
@Component({
  selector: 'atlas-transfer-tray',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [Num, ServiceWords],
  template: `
    @if (transfers.transfers().length > 0) {
      <section class="tray" [class.minimized]="transfers.minimized()" aria-live="polite">
        <header>
          <button
            type="button"
            class="toggle"
            (click)="transfers.minimized.set(!transfers.minimized())"
            [attr.aria-expanded]="!transfers.minimized()"
            [attr.aria-label]="
              locale.t(transfers.minimized() ? 'transfers.expand' : 'transfers.minimize')
            "
          >
            <span class="title">{{ locale.t('transfers.title') }}</span>
            @if (transfers.active().length > 0) {
              <span class="summary"
                >{{ transfers.active().length | num }} {{ locale.t('transfers.active') }} ·
                {{ transfers.overallPercent() | num: 'percent' }}</span
              >
            } @else {
              <span class="summary">{{ locale.t('transfers.idle') }}</span>
            }
            <span
              class="codicon chevron"
              [class.codicon-chevron-up]="transfers.minimized()"
              [class.codicon-chevron-down]="!transfers.minimized()"
              aria-hidden="true"
            ></span>
          </button>
          @if (transfers.finished().length > 0) {
            <button type="button" class="link" (click)="transfers.clearFinished()">
              {{ locale.t('transfers.clear') }}
            </button>
          }
        </header>

        @if (!transfers.minimized()) {
          <ul>
            @for (t of transfers.transfers(); track t.id) {
              <li [class]="'state-' + t.state">
                <div class="row">
                  <span class="name" [title]="t.name">{{ t.name }}</span>
                  <span class="state">{{ stateOf(t) }}</span>
                </div>
                <progress
                  [value]="t.sentBytes"
                  [max]="t.sizeBytes || 1"
                  [attr.aria-label]="t.name"
                ></progress>
                <div class="row">
                  <span class="muted"
                    >{{ formatSize(t.sentBytes) }} / {{ formatSize(t.sizeBytes) }}</span
                  >
                  <span class="actions">
                    @if (isActive(t)) {
                      <button type="button" class="link" (click)="uploads.cancel(t.id)">
                        {{ locale.t('common.cancel') }}
                      </button>
                    } @else if (t.state === 'failed') {
                      <button type="button" class="link" (click)="uploads.retry(t.id)">
                        {{ locale.t('common.retry') }}
                      </button>
                    } @else {
                      <button type="button" class="link" (click)="transfers.remove(t.id)">
                        {{ locale.t('transfers.dismiss') }}
                      </button>
                    }
                  </span>
                </div>
                @if (t.error) {
                  <p class="error">{{ t.error }}</p>
                }
                @if (t.state === 'done' && t.job?.reason; as reason) {
                  <p class="muted" [atlasWords]="reason" orPerson></p>
                }
              </li>
            }
          </ul>
        }
      </section>
    }
  `,
  styles: `
    /* Over the frame, in the corner above the status bar, however many lines that takes: its place
       in the workbench's grid, over every column. */
    :host {
      grid-row: 1;
      grid-column: 1 / -1;
      place-self: end;
      inline-size: min(24rem, 100% - 2rem);
      z-index: 10;
      margin-inline-end: 1rem;
      margin-block-end: 0.75rem;
    }
    .tray {
      max-block-size: 60vh;
      display: grid;
      grid-template-rows: auto 1fr;
      border: var(--size-stroke) solid var(--color-border-widget);
      border-radius: var(--radius-small);
      background: var(--color-bg-notification);
      color: var(--color-fg);
      box-shadow: var(--shadow-lg);
    }
    header {
      display: flex;
      align-items: center;
      gap: 0.5rem;
      padding: 0.25rem 0.5rem;
      border-block-end: 1px solid var(--color-border);
    }
    .minimized header {
      border-block-end: none;
    }
    .toggle {
      flex: 1;
      display: flex;
      align-items: center;
      gap: 0.5rem;
      background: none;
      border: none;
      color: inherit;
      font: inherit;
      text-align: start;
      cursor: pointer;
    }
    .title {
      font-weight: 600;
    }
    .summary,
    .muted {
      color: var(--color-fg-muted);
      font-size: var(--font-size-label1);
    }
    .chevron {
      margin-inline-start: auto;
    }
    ul {
      list-style: none;
      margin: 0;
      padding: 0;
      overflow-y: auto;
    }
    li {
      display: grid;
      gap: 0.25rem;
      padding: 0.5rem;
      border-block-end: 1px solid var(--color-border);
    }
    li:last-child {
      border-block-end: none;
    }
    .row {
      display: flex;
      justify-content: space-between;
      gap: 0.5rem;
      font-size: var(--font-size-label1);
    }
    .name {
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
    }
    .state {
      flex-shrink: 0;
    }
    .state-done .state {
      color: var(--color-success-text);
    }
    .state-failed .state,
    .error {
      color: var(--color-danger-text);
    }
    .error,
    li .muted {
      margin: 0;
      font-size: var(--font-size-label1);
    }
    progress {
      inline-size: 100%;
      block-size: 0.35rem;
      accent-color: var(--color-accent);
    }
    .link {
      background: none;
      border: none;
      padding: 0;
      color: var(--color-fg-link);
      font: inherit;
      font-size: var(--font-size-label1);
      cursor: pointer;
    }
    .link:focus-visible,
    .toggle:focus-visible {
      outline: var(--size-stroke) solid var(--color-focus);
      outline-offset: 2px;
    }
  `,
})
export class TransferTray {
  protected readonly transfers = inject(TransferStore);
  protected readonly uploads = inject(UploadService);
  protected readonly locale = inject(LocaleService);

  protected isActive(t: Transfer): boolean {
    return (
      t.state === 'queued' ||
      t.state === 'uploading' ||
      t.state === 'completing' ||
      t.state === 'validating'
    );
  }

  /** The transfer's state — and once done, the JOB's verdict, which is what the person waited for. */
  protected stateOf(t: Transfer): string {
    if (t.state === 'done' && t.job) return this.locale.t('ingest.state.' + t.job.state);
    return this.locale.t('transfers.state.' + t.state);
  }

  protected formatSize(bytes: number): string {
    if (bytes < 1024) return `${bytes} B`;
    if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
    if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
    return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
  }
}

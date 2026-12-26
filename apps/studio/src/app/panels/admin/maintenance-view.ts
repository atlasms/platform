import { ChangeDetectionStrategy, Component, inject, signal } from '@angular/core';
import { AssetsService } from '../../core/assets.service.ts';
import { announce } from '../../core/announcer.ts';
import { LocaleService } from '../../core/locale.service.ts';

/**
 * The Admin panel's Maintenance view (`taxonomy:admin`): operator actions with no other home.
 * Today, one — rebuilding the channel's search index from its assets (mam.yaml `reindexSearch`),
 * which a tokenizer change or an upgrade calls for ("run /search/reindex once after upgrading").
 * It is expensive on a large channel, so it asks to be pressed twice.
 */
@Component({
  selector: 'atlas-maintenance-view',
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    <section class="action">
      <h3>{{ locale.t('maintenance.reindex') }}</h3>
      <p class="muted">{{ locale.t('maintenance.reindexWhy') }}</p>
      <button
        type="button"
        class="reindex"
        [class.danger]="armed()"
        [disabled]="busy()"
        (click)="reindex()"
      >
        {{
          locale.t(
            busy()
              ? 'maintenance.reindexing'
              : armed()
                ? 'maintenance.confirm'
                : 'maintenance.reindex'
          )
        }}
      </button>
      @if (indexed() !== null) {
        <p>{{ indexed() }} {{ locale.t('maintenance.indexed') }}</p>
      }
      @if (error()) {
        <p class="error" role="alert">{{ error() }}</p>
      }
    </section>
  `,
  styleUrl: './admin-view.scss',
})
export class MaintenanceView {
  private readonly assets = inject(AssetsService);
  protected readonly locale = inject(LocaleService);

  protected readonly armed = signal(false);
  protected readonly busy = signal(false);
  protected readonly indexed = signal<number | null>(null);
  /** Spoken through the workbench's live region (EP-45.4): inserted with its text, it would not be. */
  protected readonly announced = announce(() =>
    this.indexed() !== null ? `${this.indexed()} ${this.locale.t('maintenance.indexed')}` : null,
  );
  protected readonly error = signal<string | null>(null);

  protected reindex(): void {
    if (this.busy()) return;
    if (!this.armed()) {
      this.armed.set(true);
      return;
    }
    this.armed.set(false);
    this.busy.set(true);
    this.error.set(null);
    this.indexed.set(null);
    this.assets.reindexSearch().subscribe({
      next: (r) => {
        this.busy.set(false);
        this.indexed.set(r.indexed);
      },
      error: (err: { error?: { message?: string } }) => {
        this.busy.set(false);
        this.error.set(err.error?.message ?? this.locale.t('admin.writeError'));
      },
    });
  }
}

import { ChangeDetectionStrategy, Component, inject, signal } from '@angular/core';
import { FormsModule } from '@angular/forms';
import type { RetentionPolicy } from '../../core/generated/logging.types.ts';
import { announce } from '../../core/announcer.ts';
import { LocaleService } from '../../core/locale.service.ts';
import { LogsService } from '../../core/logs.service.ts';
import { EditorStore } from '../../workbench/editor.store.ts';
import { openHistory } from './log.model.ts';
import { When } from '../../core/format.pipes.ts';

/**
 * The channel's audit-log retention (EP-19.4; `compliance:admin`): how long a record stays in the
 * search index (hot), how long it is kept after (cold; 0 is forever), and a legal hold that pauses
 * every move. Until an operator sets one, the deployment's defaults are in force and say so. The
 * write replaces the policy whole and is audited into the log it governs.
 */
@Component({
  selector: 'atlas-retention-view',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [When, FormsModule],
  template: `
    @if (error()) {
      <p class="error" role="alert">{{ error() }}</p>
    }
    @if (policy(); as p) {
      <p class="muted">
        @if (p.defaults) {
          {{ locale.t('retention.defaults') }}
        } @else {
          {{ locale.t('retention.setBy') }} <code>{{ p.updatedBy }}</code> ·
          {{ p.updatedAt | when }} · v{{ p.version }}
        }
      </p>
      <form class="policy" (ngSubmit)="save()">
        <label>
          <span>{{ locale.t('retention.hotDays') }}</span>
          <input name="hotDays" type="number" min="1" max="36500" [(ngModel)]="hotDays" />
          <small class="muted">{{ locale.t('retention.hotHint') }}</small>
        </label>
        <label>
          <span>{{ locale.t('retention.coldDays') }}</span>
          <input name="coldDays" type="number" min="0" max="36500" [(ngModel)]="coldDays" />
          <small class="muted">{{ locale.t('retention.coldHint') }}</small>
        </label>
        <label class="check">
          <input name="legalHold" type="checkbox" [(ngModel)]="legalHold" />
          <span>{{ locale.t('retention.legalHold') }}</span>
        </label>
        <small class="muted">{{ locale.t('retention.legalHoldHint') }}</small>
        <div class="row">
          <button class="primary" type="submit" [disabled]="busy() || !valid()">
            {{ locale.t('admin.save') }}
          </button>
          @if (!p.defaults) {
            <button type="button" class="link" (click)="history(p.channelId)">
              {{ locale.t('logs.openHistory') }}
            </button>
          }
          @if (saved()) {
            <span class="muted">{{ locale.t('retention.saved') }}</span>
          }
        </div>
      </form>
    } @else if (!error()) {
      <p class="muted">{{ locale.t('admin.loading') }}</p>
    }
  `,
  styles: `
    .policy {
      display: grid;
      gap: var(--spacing-size80);
      font-size: var(--font-size-label1);
    }
    .policy label {
      display: grid;
      gap: 2px;
    }
    .check {
      display: flex !important;
      gap: var(--spacing-size40);
      align-items: center;
    }
    .row {
      display: flex;
      gap: var(--spacing-size40);
      align-items: center;
    }
  `,
})
export class RetentionView {
  private readonly api = inject(LogsService);
  private readonly editors = inject(EditorStore);
  protected readonly locale = inject(LocaleService);

  protected readonly policy = signal<RetentionPolicy | null>(null);
  protected readonly error = signal<string | null>(null);
  protected readonly busy = signal(false);
  protected readonly saved = signal(false);
  /** Spoken through the workbench's live region (EP-45.4): inserted with its text, it would not be. */
  protected readonly announced = announce(() =>
    this.saved() ? this.locale.t('retention.saved') : null,
  );

  protected hotDays = 0;
  protected coldDays = 0;
  protected legalHold = false;

  constructor() {
    this.api.retention().subscribe({
      next: (p) => this.show(p),
      error: () => this.error.set(this.locale.t('admin.loadError')),
    });
  }

  protected valid(): boolean {
    const whole = (n: number, min: number) => Number.isInteger(n) && n >= min && n <= 36500;
    return whole(Number(this.hotDays), 1) && whole(Number(this.coldDays), 0);
  }

  protected save(): void {
    if (this.busy() || !this.valid()) return;
    this.busy.set(true);
    this.error.set(null);
    this.saved.set(false);
    this.api
      .putRetention({
        hotDays: Number(this.hotDays),
        coldDays: Number(this.coldDays),
        legalHold: this.legalHold,
      })
      .subscribe({
        next: (p) => {
          this.busy.set(false);
          this.saved.set(true);
          this.show(p);
        },
        error: (err: { error?: { message?: string } }) => {
          this.busy.set(false);
          this.error.set(err.error?.message ?? this.locale.t('admin.writeError'));
        },
      });
  }

  protected history(channelId: string): void {
    openHistory(this.editors, 'retention-policy', channelId);
  }

  private show(p: RetentionPolicy): void {
    this.policy.set(p);
    this.hotDays = p.hotDays;
    this.coldDays = p.coldDays;
    this.legalHold = p.legalHold;
  }
}

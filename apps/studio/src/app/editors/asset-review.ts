import { HttpErrorResponse } from '@angular/common/http';
import {
  ChangeDetectionStrategy,
  Component,
  computed,
  effect,
  inject,
  input,
  output,
  signal,
} from '@angular/core';
import { ContentText } from '../core/content-text.directive.ts';
import { Announcer } from '../core/announcer.ts';
import { AssetsService } from '../core/assets.service.ts';
import type { Asset, Verdict } from '../core/generated/mam.types.ts';
import { LocaleService } from '../core/locale.service.ts';
import { ReviewContextStore } from '../core/review-context.store.ts';
import {
  approvalBody,
  awaitsVerdict,
  badgeOf,
  retentionOf,
  type ExpiryChoice,
} from './review.model.ts';
import { When } from '../core/format.pipes.ts';

/**
 * The asset editor's Review section (EP-24.9; review plan WS-H): where the asset stands for air,
 * the verdict to give it, and every verdict it was given.
 *
 * - A verdict is offered on a `ready` asset, and again on an `expired` one (re-review), to a holder
 *   of `asset:approve` — UX only: MAM enforces it, and judges whether the move is legal.
 * - An approval's expiry is the category's default (shown, when the chain sets one — MAM snapshots
 *   it), a date, or permanent. A rejection states its reason (MAM refuses one without) and may set
 *   until when the rejected media is kept, else MAM's policy.
 * - The history is MAM's retained record (EP-24.4), newest first, read again after each verdict.
 */
@Component({
  selector: 'atlas-asset-review',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [ContentText, When],
  template: `
    <section class="review">
      @if (badge(); as b) {
        <p class="badge" [attr.data-tone]="b.tone">
          {{ locale.t(b.key) }}
          @if (b.days !== undefined) {
            {{ b.days }}{{ locale.t('review.days') }}
          }
        </p>
      }

      @if (offered()) {
        <div class="verdict">
          <h3>{{ locale.t('review.giveVerdict') }}</h3>
          @if (point(); as p) {
            <p class="point" [attr.data-approving]="p.approving">
              {{ locale.t('review.atPoint') }} “{{ p.reviewPointId }}” —
              {{ locale.t(p.approving ? 'review.pointApproves' : 'review.pointPasses') }}
            </p>
          }
          <div class="fields">
            @if (point()?.approving !== false) {
              <div class="field">
                <span>{{ locale.t('review.expiry') }}</span>
                <fieldset class="choices">
                  <legend class="sr-only">{{ locale.t('review.expiry') }}</legend>
                  <label class="check">
                    <input
                      type="radio"
                      name="expiry"
                      [checked]="choice() === 'inherit'"
                      (change)="choice.set('inherit')"
                    />
                    {{ locale.t('review.inherit') }}
                    @if (defaultExpiry(); as d) {
                      <span class="muted">({{ d }})</span>
                    } @else {
                      <span class="muted">({{ locale.t('review.noDefault') }})</span>
                    }
                  </label>
                  <label class="check">
                    <input
                      type="radio"
                      name="expiry"
                      [checked]="choice() === 'date'"
                      (change)="choice.set('date')"
                    />
                    {{ locale.t('review.onDate') }}
                    <input
                      type="date"
                      class="date"
                      [attr.aria-label]="locale.t('review.onDate')"
                      [value]="date()"
                      (input)="date.set($any($event.target).value); choice.set('date')"
                    />
                  </label>
                  <label class="check">
                    <input
                      type="radio"
                      name="expiry"
                      [checked]="choice() === 'permanent'"
                      (change)="choice.set('permanent')"
                    />
                    {{ locale.t('review.permanent') }}
                  </label>
                </fieldset>
              </div>
            }
            <button type="button" class="primary approve" [disabled]="busy()" (click)="approve()">
              {{ locale.t(point()?.approving === false ? 'review.pass' : 'review.approve') }}
            </button>
          </div>

          <div class="fields">
            <label class="reason">
              <span>{{ locale.t('review.reason') }}</span>
              <textarea
                atlasText
                rows="2"
                [value]="reason()"
                (input)="reason.set($any($event.target).value)"
              ></textarea>
            </label>
            <label>
              <span>{{ locale.t('review.retainUntil') }}</span>
              <input
                type="date"
                class="date"
                [value]="retainUntil()"
                (input)="retainUntil.set($any($event.target).value)"
              />
            </label>
            <button
              type="button"
              class="danger reject"
              [disabled]="busy() || reason().trim() === ''"
              (click)="reject()"
            >
              {{ locale.t('review.reject') }}
            </button>
          </div>
        </div>
      }

      @if (error()) {
        <p class="error" role="alert">{{ error() }}</p>
      }

      <h3>{{ locale.t('review.history') }}</h3>
      @if (verdicts() === null) {
        <p class="muted">{{ locale.t('editor.loading') }}</p>
      } @else if (verdicts()!.length === 0) {
        <p class="muted">{{ locale.t('review.noVerdicts') }}</p>
      }
      <ol class="history">
        @for (v of verdicts() ?? []; track v.id) {
          <li [attr.data-verdict]="v.verdict">
            <strong>{{
              locale.t(v.final === false ? 'review.verdict.passed' : 'review.verdict.' + v.verdict)
            }}</strong>
            · {{ v.automatic ? locale.t('review.automatic') : v.decidedBy }} ·
            {{ v.decidedAt | when }}
            @if (v.reviewPointId) {
              · {{ locale.t('review.at') }} {{ v.reviewPointId }}
            }
            @if (v.reason) {
              <p class="why" atlasText>{{ v.reason }}</p>
            }
            @if (v.expiresAt) {
              <p class="muted">
                {{ locale.t('review.expiresAt') }} {{ v.expiresAt | when: 'date' }}
                @if (v.expirySource === 'category') {
                  ({{ locale.t('review.fromCategory') }})
                }
              </p>
            }
            @if (v.retainUntil) {
              <p class="muted">
                {{ locale.t('review.keptUntil') }} {{ v.retainUntil | when: 'date' }}
              </p>
            }
          </li>
        }
      </ol>
    </section>
  `,
  styles: `
    .review {
      display: flex;
      flex-direction: column;
      gap: var(--spacing-size80);
      padding: var(--spacing-size80) 0;
    }
    /* A section header, as the asset editor's groups (paneview.css). */
    h3 {
      margin: var(--spacing-size80) 0 0;
      font-size: var(--font-size-body2);
      font-weight: 700;
      line-height: var(--size-pane-header);
      text-transform: uppercase;
    }
    /* The verdict as a state: outlined in its colour, never filled (studio-frontend §5) — a
       sentence, so not the kit's count badge, whose shape it overrides. */
    .badge {
      align-self: flex-start;
      min-inline-size: 0;
      min-block-size: 0;
      margin: 0;
      padding: 2px var(--spacing-size80);
      border: var(--size-stroke) solid currentColor;
      border-radius: var(--radius-small);
      font-size: var(--font-size-label1);
      line-height: var(--line-height-label1);
      text-align: start;
      color: var(--color-fg-muted);
      background: none;
    }
    .badge[data-tone='ok'] {
      color: var(--color-success-text);
    }
    .badge[data-tone='warning'] {
      color: var(--color-warning-text);
    }
    .badge[data-tone='danger'] {
      color: var(--color-danger-text);
    }
    .badge[data-tone='info'] {
      color: var(--color-info);
    }
    .choices {
      display: flex;
      flex-direction: column;
      gap: var(--spacing-size40);
      padding-block: calc(var(--spacing-size40) + var(--size-stroke));
    }
    .choices label.check {
      flex-wrap: wrap;
    }
    .point {
      margin: 0;
      font-size: var(--font-size-label1);
    }
    .history {
      margin: 0;
      padding-inline-start: var(--spacing-size120);
      font-size: var(--font-size-label1);
    }
    .history p {
      margin: 0;
    }
    .why {
      white-space: pre-wrap;
    }
    .muted {
      color: var(--color-fg-muted);
    }
    .error {
      margin: 0;
      color: var(--color-danger-text);
    }
  `,
})
export class AssetReview {
  readonly asset = input.required<Asset>();
  /** The category chain's default expiry, when it sets one — what "inherit" will snapshot. */
  readonly defaultExpiry = input<string | null>(null);
  /** UX only: the caller holds `asset:approve` for this asset. */
  readonly canApprove = input(false);
  /** The asset as MAM returned it after a verdict — the editor shows it. */
  readonly changed = output<Asset>();

  private readonly api = inject(AssetsService);
  private readonly reviews = inject(ReviewContextStore);
  private readonly announcer = inject(Announcer);
  protected readonly locale = inject(LocaleService);
  /** Injectable for tests: the badge counts days from now. */
  now: () => Date = () => new Date();

  protected readonly verdicts = signal<Verdict[] | null>(null);
  protected readonly choice = signal<ExpiryChoice>('inherit');
  protected readonly date = signal('');
  protected readonly reason = signal('');
  protected readonly retainUntil = signal('');
  protected readonly busy = signal(false);
  protected readonly error = signal<string | null>(null);

  protected readonly badge = computed(() => badgeOf(this.asset(), this.now()));
  /** The review point this asset was opened for, from the Inbox's task (EP-24.7). */
  protected readonly point = computed(() => this.reviews.for(this.asset().id));
  protected readonly offered = computed(
    () => this.canApprove() && awaitsVerdict(this.asset().state),
  );

  // The history is read for the asset shown, and again whenever its version moves — a verdict
  // here, or one given elsewhere that the editor reloaded.
  private readonly history = effect(() => {
    const { id, version } = this.asset();
    void version;
    this.api.verdicts(id).subscribe({
      next: (page) => this.verdicts.set(page.items),
      error: () => this.verdicts.set([]),
    });
  });

  approve(): void {
    const point = this.point();
    // A pass (EP-24.7) sets no expiry: only the approving point's approval approves the asset.
    if (point && !point.approving) {
      this.give(
        this.api.approve(this.asset().id, { reviewPointId: point.reviewPointId, final: false }),
        'passed',
      );
      return;
    }
    const body = approvalBody(this.choice(), this.date(), this.now());
    if (body === null) {
      this.error.set(this.locale.t('review.badDate'));
      return;
    }
    this.give(
      this.api.approve(this.asset().id, {
        ...body,
        ...(point ? { reviewPointId: point.reviewPointId } : {}),
      }),
      'approved',
    );
  }

  reject(): void {
    const reason = this.reason().trim();
    const retainUntil = retentionOf(this.retainUntil());
    if (reason === '') return;
    if (retainUntil === null) {
      this.error.set(this.locale.t('review.badDate'));
      return;
    }
    this.give(
      this.api.reject(this.asset().id, {
        reason,
        ...(retainUntil !== undefined ? { retainUntil } : {}),
        ...(this.point() ? { reviewPointId: this.point()!.reviewPointId } : {}),
      }),
      'rejected',
    );
  }

  /** A verdict, spoken once MAM takes it (WCAG 4.1.3): the form it was given in goes away. */
  private give(
    request: ReturnType<AssetsService['approve']>,
    done: 'approved' | 'passed' | 'rejected',
  ): void {
    this.busy.set(true);
    this.error.set(null);
    request.subscribe({
      next: (asset) => {
        this.busy.set(false);
        this.reason.set('');
        this.announcer.say(this.locale.t('review.done.' + done));
        // The task in hand is answered: the verdict closes it through BMS.
        this.reviews.done(asset.id);
        this.changed.emit(asset);
      },
      error: (err: unknown) => {
        this.busy.set(false);
        // MAM's own words: an illegal move (409), a missing reason (422), no grant (403).
        const body =
          err instanceof HttpErrorResponse ? (err.error as { detail?: unknown } | null) : null;
        this.error.set(
          typeof body?.detail === 'string' ? body.detail : this.locale.t('review.verdictError'),
        );
      },
    });
  }
}

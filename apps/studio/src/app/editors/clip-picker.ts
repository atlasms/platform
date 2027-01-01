import {
  afterNextRender,
  ChangeDetectionStrategy,
  Component,
  inject,
  output,
  signal,
  viewChild,
  type ElementRef,
} from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { catchError, debounceTime, map, of, startWith, Subject, switchMap } from 'rxjs';
import { ContentText } from '../core/content-text.directive.ts';
import { AssetsService } from '../core/assets.service.ts';
import type { Asset } from '../core/generated/mam.types.ts';
import { LocaleService } from '../core/locale.service.ts';
import { lengthText } from './rundown.model.ts';

/** As many as are worth looking through: a longer list wants more words. */
const MOST = 20;
const TYPING_MS = 250;
/** What can become a clip that airs: everything that is still there. */
const USABLE = ['approved', 'ready', 'processing', 'created', 'expired'];

/**
 * Choosing the media of a clip (EP-38.9): the media browser's own search, over what can be played.
 * Approved media is offered first, because nothing else airs; a clip may be written around media
 * that is still waiting for its review, and the story then says so until it has passed.
 */
@Component({
  selector: 'atlas-clip-picker',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [ContentText],
  template: `
    <div
      class="picker"
      role="group"
      [attr.aria-label]="locale.t('clip.find')"
      (keydown.escape)="closed.emit()"
    >
      <div class="ask">
        <label>
          <span>{{ locale.t('clip.find') }}</span>
          <input
            #search
            type="search"
            name="q"
            autocomplete="off"
            [value]="q()"
            (input)="q.set($any($event.target).value); ask()"
          />
        </label>
        <label class="check">
          <input
            type="checkbox"
            name="approved"
            [checked]="approvedOnly()"
            (change)="approvedOnly.set($any($event.target).checked); ask()"
          />
          {{ locale.t('clip.approvedOnly') }}
        </label>
        <button type="button" class="close" (click)="closed.emit()">
          {{ locale.t('common.cancel') }}
        </button>
      </div>
      <div aria-live="polite">
        @switch (state()) {
          @case ('reading') {
            <p class="muted">{{ locale.t('admin.loading') }}</p>
          }
          @case ('failed') {
            <p class="error">{{ locale.t('clip.findError') }}</p>
          }
          @default {
            @if (found().length === 0) {
              <p class="muted none">{{ locale.t('clip.noneFound') }}</p>
            }
          }
        }
      </div>
      <ul>
        @for (a of found(); track a.id) {
          <li>
            <button type="button" class="result" (click)="chosen.emit(a)">
              <bdi class="title" [atlasText]="a">{{ a.title }}</bdi>
              <span class="muted">{{ locale.t('mediaBrowser.mediaType.' + a.mediaType) }}</span>
              @if (a.durationSec !== undefined) {
                <span class="muted ltr">{{ length(a.durationSec) }}</span>
              }
              <span class="tag" [class.success]="a.state === 'approved'">{{
                locale.t('dashboard.state.' + a.state)
              }}</span>
            </button>
          </li>
        }
      </ul>
    </div>
  `,
  styles: `
    .picker {
      display: grid;
      gap: var(--spacing-size80);
      padding: var(--spacing-size80) var(--spacing-size120);
      border: var(--size-stroke) solid var(--color-border);
      border-radius: var(--radius-small);
    }
    .ask {
      display: flex;
      flex-wrap: wrap;
      align-items: end;
      gap: var(--spacing-size80) var(--spacing-size120);
    }
    .ask label:not(.check) {
      display: grid;
      flex: 1 1 14rem;
      gap: var(--spacing-size40);
      font-size: var(--font-size-body2);
      color: var(--color-fg-muted);
    }
    p {
      margin: 0;
    }
    .muted {
      color: var(--color-fg-muted);
      font-size: var(--font-size-body2);
    }
    ul {
      max-block-size: 16rem;
      margin: 0;
      padding: 0;
      overflow-y: auto;
      list-style: none;
    }
    .result {
      display: flex;
      align-items: baseline;
      gap: var(--spacing-size80);
      inline-size: 100%;
      border-color: transparent;
      background: none;
      text-align: start;
    }
    .title {
      flex: 1;
      min-inline-size: 0;
      overflow-wrap: anywhere;
    }
  `,
})
export class ClipPicker {
  readonly chosen = output<Asset>();
  readonly closed = output<void>();

  private readonly assets = inject(AssetsService);
  protected readonly locale = inject(LocaleService);
  protected readonly length = lengthText;
  private readonly search = viewChild.required<ElementRef<HTMLInputElement>>('search');

  protected readonly q = signal('');
  protected readonly approvedOnly = signal(true);
  protected readonly state = signal<'reading' | 'read' | 'failed'>('reading');
  protected readonly found = signal<readonly Asset[]>([]);
  private readonly asked = new Subject<void>();

  constructor() {
    afterNextRender(() => this.search().nativeElement.focus());
    this.asked
      .pipe(
        debounceTime(TYPING_MS),
        startWith(undefined),
        // The answer to an earlier question never replaces a later one's.
        switchMap(() => this.find()),
        takeUntilDestroyed(),
      )
      .subscribe((found) => {
        this.state.set(found === null ? 'failed' : 'read');
        this.found.set(found ?? []);
      });
  }

  protected ask(): void {
    this.state.set('reading');
    this.asked.next();
  }

  private find() {
    const q = this.q().trim();
    const state = this.approvedOnly() ? ['approved'] : USABLE;
    return this.assets
      .advancedSearch({
        ...(q ? { q } : {}),
        facets: { mediaType: ['video', 'audio'], state },
        limit: MOST,
      })
      .pipe(
        map((page): readonly Asset[] | null => page.items),
        catchError(() => of(null)),
      );
  }
}

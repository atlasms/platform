import {
  ChangeDetectionStrategy,
  Component,
  computed,
  effect,
  inject,
  input,
  signal,
  untracked,
  type OnInit,
} from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { debounceTime, Subject } from 'rxjs';
import { Announcer } from '../core/announcer.ts';
import type { WireItem } from '../core/generated/newsroom.types.ts';
import { LocaleService } from '../core/locale.service.ts';
import { NewsroomService } from '../core/newsroom.service.ts';
import { SessionStore } from '../core/session.store.ts';
import { WebSocketService } from '../core/websocket.service.ts';
import { WireText } from './wire-text.ts';

const SETTLE_MS = 500;

/**
 * The wire a story was made from (EP-38.10; newsroom.md §13e): its text, to check the script
 * against. An agency corrects an item by sending it again, and that changes no story, so whoever
 * writes this one is told, also while it is open.
 */
@Component({
  selector: 'atlas-story-wire',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [WireText],
  template: `
    @if (made()?.newerId) {
      <p class="warning-text corrected">
        <span class="codicon codicon-warning" aria-hidden="true"></span>
        {{ locale.t('story.wire.corrected') }}
      </p>
    }
    <details [open]="open()">
      <summary (click)="open.set(!open()); $event.preventDefault()">
        {{ locale.t('story.wire.title') }}
      </summary>
      @if (shown(); as w) {
        @if (made()?.newerId) {
          <div class="which">
            <button
              type="button"
              class="made"
              [attr.aria-pressed]="!latest()"
              (click)="latest.set(false)"
            >
              {{ locale.t('story.wire.made') }}
            </button>
            <button
              type="button"
              class="latest"
              [attr.aria-pressed]="latest()"
              (click)="latest.set(true)"
            >
              {{ locale.t('story.wire.latest') }}
            </button>
          </div>
        }
        <atlas-wire-text [wire]="w" />
      } @else if (failed()) {
        <p class="error" role="alert">
          {{ locale.t('admin.loadError') }}
          <button type="button" class="link" (click)="read()">
            {{ locale.t('common.retry') }}
          </button>
        </p>
      } @else {
        <p class="muted">{{ locale.t('admin.loading') }}</p>
      }
    </details>
  `,
  styles: `
    :host {
      display: block;
    }
    p {
      margin-block: 0 var(--spacing-size80);
    }
    .corrected {
      display: flex;
      gap: var(--spacing-size60);
      align-items: center;
    }
    summary {
      cursor: pointer;
      font-weight: 600;
    }
    atlas-wire-text {
      margin-block: var(--spacing-size80);
    }
    .which {
      display: flex;
      flex-wrap: wrap;
      gap: var(--spacing-size80);
      margin-block: var(--spacing-size80);
    }
    .which [aria-pressed='true'] {
      border-color: var(--color-input-option-border);
      background: var(--color-input-option-bg);
      color: var(--color-input-option-fg);
    }
  `,
})
export class StoryWire implements OnInit {
  /** A story is made from one wire, and keeps it. */
  readonly wireId = input.required<string>();

  private readonly api = inject(NewsroomService);
  private readonly session = inject(SessionStore);
  private readonly ws = inject(WebSocketService);
  private readonly announcer = inject(Announcer);
  protected readonly locale = inject(LocaleService);

  protected readonly open = signal(false);
  /** The one the story was made from, and the last one the agency sent since. */
  protected readonly made = signal<WireItem | null>(null);
  private readonly newest = signal<WireItem | null>(null);
  protected readonly latest = signal(false);
  protected readonly failed = signal(false);
  protected readonly shown = computed(() => (this.latest() ? this.newest() : this.made()));

  private readonly heard = new Subject<void>();

  constructor() {
    effect(() => {
      const channelId = this.session.channelId();
      if (channelId) void this.ws.subscribe(`atlas.${channelId}.wire.>`);
    });
    // Its latest version is read when someone asks for it, and again when there is a later one.
    effect((onCleanup) => {
      const id = this.latest() ? this.made()?.newerId : undefined;
      if (id === undefined || id === untracked(this.newest)?.id) return;
      const reading = untracked(() => {
        this.newest.set(null);
        this.failed.set(false);
        return this.api.wire(id).subscribe({
          next: (w) => this.newest.set(w),
          error: () => this.failed.set(true),
        });
      });
      onCleanup(() => reading.unsubscribe());
    });
    this.ws.events$.pipe(takeUntilDestroyed()).subscribe(({ subject, payload }) => {
      if (!/^atlas\.[^.]+\.wire\.received$/.test(subject)) return;
      const event = payload as {
        channelId?: string;
        payload?: { source?: string; itemId?: string };
      };
      const mine = this.made();
      if (event.channelId !== this.session.channelId() || mine?.itemId === undefined) return;
      if (event.payload?.itemId === mine.itemId && event.payload.source === mine.source) {
        this.heard.next();
      }
    });
    this.heard.pipe(debounceTime(SETTLE_MS), takeUntilDestroyed()).subscribe(() => this.read());
    this.ws.resync$.pipe(takeUntilDestroyed()).subscribe(() => this.read());
  }

  ngOnInit(): void {
    this.read();
  }

  protected read(): void {
    this.failed.set(false);
    this.api.wire(this.wireId()).subscribe({
      next: (w) => {
        const shown = this.made();
        this.made.set(w);
        if (shown !== null && shown.newerId !== w.newerId) {
          this.announcer.say(this.locale.t('story.wire.corrected'));
        }
      },
      error: () => this.failed.set(true),
    });
  }
}

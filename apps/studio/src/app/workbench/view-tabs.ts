import {
  afterRenderEffect,
  ChangeDetectionStrategy,
  Component,
  computed,
  DestroyRef,
  ElementRef,
  inject,
  input,
  output,
  signal,
  viewChild,
} from '@angular/core';
import { LocaleService } from '../core/locale.service.ts';

/** One view of a panel: its id, its label (already translated) and an optional count. */
export interface ViewTab {
  readonly id: string;
  readonly label: string;
  readonly badge?: number | null;
  /** Read instead of the bare number by a screen reader ("163 unread"). */
  readonly badgeLabel?: string;
}

/**
 * A panel's views as ONE row of tabs (#768, decided 2026-12-25): the tabs that do not fit move,
 * in order, into a … menu at the end of the row, and the chosen tab is always on the row — when it
 * would not fit it takes the place of the last one that does. studio-frontend.md §5.3.
 *
 * Every tab is rendered; the ones in the menu are laid out out of the flow and hidden, so each
 * keeps a measurable width and the row is refitted on every resize without a second render.
 */
@Component({
  selector: 'atlas-view-tabs',
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: { '(document:click)': 'closeOutside($event)', '(keydown.escape)': 'menuOpen.set(false)' },
  template: `
    <div #row class="section-tabs view-tabs">
      <div class="strip" role="tablist" [attr.aria-label]="label()">
        @for (t of tabs(); track t.id) {
          <button
            type="button"
            role="tab"
            [attr.data-view]="t.id"
            [attr.aria-selected]="current() === t.id"
            [class.active]="current() === t.id"
            [class.overflowed]="!shown().has(t.id)"
            [attr.aria-hidden]="shown().has(t.id) ? null : 'true'"
            [attr.tabindex]="shown().has(t.id) ? null : -1"
            (click)="choose(t.id)"
          >
            {{ t.label }}
            @if (t.badge) {
              <span class="badge" [attr.aria-label]="t.badgeLabel ?? null">{{ t.badge }}</span>
            }
          </button>
        }
      </div>
      @if (hidden().length > 0) {
        <span class="more">
          <button
            #more
            type="button"
            class="action codicon codicon-ellipsis"
            aria-haspopup="menu"
            [attr.aria-expanded]="menuOpen()"
            [attr.aria-label]="locale.t('workbench.moreViews')"
            [title]="locale.t('workbench.moreViews')"
            (click)="menuOpen.set(!menuOpen())"
          ></button>
          @if (menuOpen()) {
            <ul class="menu" role="menu">
              @for (t of hidden(); track t.id) {
                <li role="none">
                  <button type="button" class="menu-item" role="menuitem" (click)="choose(t.id)">
                    {{ t.label }}
                    @if (t.badge) {
                      <span class="badge" [attr.aria-label]="t.badgeLabel ?? null">{{
                        t.badge
                      }}</span>
                    }
                  </button>
                </li>
              }
            </ul>
          }
        </span>
      }
    </div>
  `,
  styles: `
    :host {
      display: block;
    }
    .view-tabs {
      flex-wrap: nowrap;
    }
    /* The tabs' own box clips the ones laid aside, so they never widen the side bar. */
    .strip {
      position: relative;
      display: flex;
      flex: 1 1 auto;
      min-inline-size: 0;
      overflow: hidden;
    }
    .strip > button {
      flex: none;
      white-space: nowrap;
    }
    .strip > button.overflowed {
      position: absolute;
      inset-block-start: 0;
      inset-inline-start: 0;
      visibility: hidden;
      pointer-events: none;
    }
    .badge {
      margin-inline-start: var(--spacing-size40);
    }
    .more {
      position: relative;
      display: flex;
      flex: none;
      align-items: center;
    }
    .menu {
      position: absolute;
      z-index: 10;
      inset-block-start: 100%;
      inset-inline-end: 0;
    }
    .menu-item {
      gap: var(--spacing-size80);
      white-space: nowrap;
    }
  `,
})
export class ViewTabs {
  protected readonly locale = inject(LocaleService);
  private readonly host = inject<ElementRef<HTMLElement>>(ElementRef);

  readonly tabs = input.required<readonly ViewTab[]>();
  readonly current = input<string | null | undefined>(null);
  /** The tablist's accessible name — the panel's title. */
  readonly label = input<string>('');
  readonly chosen = output<string>();

  private readonly row = viewChild.required<ElementRef<HTMLElement>>('row');
  protected readonly menuOpen = signal(false);
  /** Each tab's measured width, by id; a tab never measured counts as zero (it fits). */
  private readonly widths = signal<ReadonlyMap<string, number>>(new Map());
  private readonly available = signal(Number.POSITIVE_INFINITY);
  /** The … button's width, kept from the last time it was on the row. */
  private moreWidth = 28;

  /** The ids on the row: every tab when they all fit, else as many as fit, the chosen one kept. */
  protected readonly shown = computed<ReadonlySet<string>>(() => {
    const tabs = this.tabs();
    const widths = this.widths();
    const width = (id: string): number => widths.get(id) ?? 0;
    const room = this.available();
    const total = tabs.reduce((sum, t) => sum + width(t.id), 0);
    if (total <= room) return new Set(tabs.map((t) => t.id));
    const current = tabs.find((t) => t.id === this.current());
    let used = current ? width(current.id) : 0;
    const fit = new Set<string>(current ? [current.id] : []);
    for (const t of tabs) {
      if (fit.has(t.id)) continue;
      if (used + width(t.id) > room - this.moreWidth) break;
      used += width(t.id);
      fit.add(t.id);
    }
    return fit;
  });
  protected readonly hidden = computed(() => this.tabs().filter((t) => !this.shown().has(t.id)));

  constructor() {
    const observer =
      typeof ResizeObserver === 'undefined' ? undefined : new ResizeObserver(() => this.measure());
    observer?.observe(this.host.nativeElement);
    inject(DestroyRef).onDestroy(() => observer?.disconnect());
    // A label or a badge changes a tab's width: measure again after every render of the tabs.
    afterRenderEffect(() => {
      this.tabs();
      this.measure();
    });
  }

  protected choose(id: string): void {
    this.menuOpen.set(false);
    this.chosen.emit(id);
  }

  protected closeOutside(event: Event): void {
    if (!this.menuOpen()) return;
    const more = this.host.nativeElement.querySelector('.more');
    if (more && event.target instanceof Node && more.contains(event.target)) return;
    this.menuOpen.set(false);
  }

  private measure(): void {
    const row = this.row().nativeElement;
    const next = new Map<string, number>();
    for (const button of row.querySelectorAll<HTMLElement>('button[role="tab"]')) {
      const id = button.dataset['view'];
      if (id !== undefined) next.set(id, button.offsetWidth);
    }
    const more = row.querySelector<HTMLElement>('.more');
    if (more && more.offsetWidth > 0) this.moreWidth = more.offsetWidth;
    const room = row.clientWidth;
    const previous = this.widths();
    const changed =
      previous.size !== next.size || [...next].some(([id, w]) => previous.get(id) !== w);
    if (changed) this.widths.set(next);
    // A row not laid out (a hidden panel, a test's DOM) has no width: show every tab.
    this.available.set(room > 0 ? room : Number.POSITIVE_INFINITY);
  }
}

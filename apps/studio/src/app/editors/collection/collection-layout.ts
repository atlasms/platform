import {
  afterNextRender,
  ChangeDetectionStrategy,
  Component,
  computed,
  DestroyRef,
  effect,
  ElementRef,
  inject,
  Injectable,
  Injector,
  input,
  model,
  output,
  signal,
  SkipSelf,
  viewChild,
} from '@angular/core';
import { LocaleService } from '../../core/locale.service.ts';
import { EditorStore } from '../../workbench/editor.store.ts';
import { Num } from '../../core/format.pipes.ts';

const PANE_WIDTH_KEY = 'atlas.collectionPane';
const PANE_MIN = 320;

/**
 * A collection tab (#768, decided 2026-12-25): a toolbar — the view's name, how many, a filter,
 * Refresh and New — over a grid of its items, and beside the grid a PANE where the chosen item is
 * edited (or a new one made). The pane is as wide as the person last dragged it, kept on this
 * device. studio-frontend.md §2.
 *
 * Projected: `[grid]` — the grid; `[detail]` — what the pane shows (an `atlas-collection-pane`);
 * `[tools]` — a view's own toolbar controls (a "show deprecated" switch), before Refresh;
 * `[filters]` — a view's own query, a row under the toolbar (the log's); `[below]` — under the
 * grid (a "more" for a paged view).
 */
@Component({
  selector: 'atlas-collection-layout',
  host: { '(keydown.enter)': 'openRow($event)' },
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [Num],
  template: `
    <header class="bar">
      <h2 class="title">
        <span [class]="'codicon ' + icon()" aria-hidden="true"></span>
        {{ heading() }}
        @if (count() !== null) {
          <span class="badge">{{ count() | num }}</span>
        }
      </h2>
      <input
        type="search"
        class="filter"
        [placeholder]="locale.t('grid.filter')"
        [attr.aria-label]="locale.t('grid.filter')"
        [value]="filter()"
        (input)="filter.set($any($event.target).value)"
      />
      <span class="toolbar">
        <ng-content select="[tools]" />
        <button
          type="button"
          class="action codicon codicon-refresh"
          [title]="locale.t('grid.refresh')"
          [attr.aria-label]="locale.t('grid.refresh')"
          [disabled]="busy()"
          (click)="refresh.emit()"
        ></button>
        @if (canCreate()) {
          <button type="button" class="primary new" (click)="startCreate()">
            <span class="codicon codicon-add" aria-hidden="true"></span>
            {{ createLabel() }}
          </button>
        }
      </span>
    </header>
    <div class="filters"><ng-content select="[filters]" /></div>
    @if (error()) {
      <p class="error" role="alert">{{ error() }}</p>
    }
    <div #body class="body" [class.with-pane]="paneOpen()" [style.--pane-width.px]="paneWidth()">
      <div class="grid-area">
        @if (busy() && !loaded()) {
          <p class="muted">{{ locale.t('admin.loading') }}</p>
        } @else {
          <ng-content select="[grid]" />
        }
        <ng-content select="[below]" />
      </div>
      @if (paneOpen()) {
        <div
          class="sash"
          role="separator"
          aria-orientation="vertical"
          [attr.aria-label]="locale.t('grid.resizePane')"
          tabindex="0"
          [attr.aria-valuenow]="shownWidth()"
          [attr.aria-valuemin]="paneMin"
          [attr.aria-valuemax]="paneMax()"
          (pointerdown)="startDrag($event)"
          (keydown)="onSashKey($event)"
        ></div>
        <aside
          class="pane"
          tabindex="-1"
          [attr.aria-label]="paneTitle()"
          (keydown.escape)="close($event)"
        >
          <header class="pane-bar">
            <span class="pane-title">{{ paneTitle() }}</span>
            <button
              type="button"
              class="action codicon codicon-close"
              [title]="locale.t('grid.closePane')"
              [attr.aria-label]="locale.t('grid.closePane')"
              (click)="close($event)"
            ></button>
          </header>
          <div class="pane-body">
            <ng-content select="[detail]" />
          </div>
        </aside>
      }
    </div>
  `,
  styles: `
    :host {
      display: grid;
      grid-template-rows: auto auto auto minmax(0, 1fr);
      block-size: 100%;
      min-block-size: 0;
    }
    .bar {
      display: flex;
      align-items: center;
      gap: var(--spacing-size80);
      min-block-size: var(--size-tab-height);
      padding-inline: var(--spacing-size200) var(--spacing-size120);
      border-block-end: var(--size-stroke) solid var(--color-border);
    }
    .title {
      display: flex;
      align-items: center;
      gap: var(--spacing-size60);
      margin: 0;
      font-size: var(--font-size-body1);
      font-weight: 600;
      white-space: nowrap;
    }
    .filter {
      flex: 0 1 18rem;
      min-inline-size: 8rem;
      margin-inline-start: auto;
    }
    .toolbar {
      display: flex;
      align-items: center;
      gap: var(--spacing-size40);
    }
    .new {
      display: inline-flex;
      align-items: center;
      gap: var(--spacing-size40);
    }
    .error,
    .muted {
      margin: var(--spacing-size80) var(--spacing-size200);
    }
    /* A view's own query (the log's filters): a row under the toolbar, gone when there is none. */
    .filters {
      padding: var(--spacing-size80) var(--spacing-size200);
      border-block-end: var(--size-stroke) solid var(--color-border);
    }
    .filters:empty {
      display: none;
    }
    .body {
      /* Always the row that fills the tab: an error above it, or none, would move it. */
      grid-row: 4;
      display: grid;
      grid-template-columns: minmax(0, 1fr);
      min-block-size: 0;
    }
    .body.with-pane {
      grid-template-columns: minmax(0, 1fr) 4px minmax(${PANE_MIN}px, min(var(--pane-width), 70%));
    }
    .grid-area {
      display: grid;
      grid-template-rows: minmax(0, 1fr);
      grid-auto-rows: auto;
      min-block-size: 0;
      overflow: hidden;
    }
    .sash {
      cursor: ew-resize;
      border-inline-start: var(--size-stroke) solid var(--color-border);
      touch-action: none;
    }
    .sash:hover,
    .sash:active,
    .sash:focus-visible {
      background: var(--color-focus);
      outline: none;
    }
    .pane {
      display: grid;
      grid-template-rows: auto minmax(0, 1fr);
      min-block-size: 0;
      background: var(--color-bg);
    }
    .pane-bar {
      display: flex;
      align-items: center;
      gap: var(--spacing-size40);
      min-block-size: var(--size-pane-header);
      padding-inline: var(--spacing-size120) var(--spacing-size40);
      border-block-end: var(--size-stroke) solid var(--color-border);
      font-size: var(--font-size-body2);
      font-weight: 700;
      text-transform: uppercase;
    }
    .pane-title {
      flex: 1;
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
    }
    .pane-body {
      min-block-size: 0;
      overflow: auto;
    }
  `,
})
export class CollectionLayout {
  protected readonly locale = inject(LocaleService);

  readonly heading = input.required<string>();
  readonly icon = input<string>('codicon-list-flat');
  readonly count = input<number | null>(null);
  readonly busy = input(false);
  readonly loaded = input(true);
  readonly error = input<string | null>(null);
  readonly canCreate = input(false);
  readonly createLabel = input<string>('');
  readonly paneOpen = input(false);
  readonly paneTitle = input<string>('');
  readonly filter = model<string>('');
  readonly create = output<void>();
  readonly refresh = output<void>();
  readonly closePane = output<void>();

  protected readonly paneWidth = signal(readWidth());
  private readonly destroyRef = inject(DestroyRef);
  private readonly host = inject<ElementRef<HTMLElement>>(ElementRef);
  private readonly injector = inject(Injector);

  /*
   * Master-detail by keyboard (EP-45.3). The arrows choose rows and keep the focus in the grid
   * (the pane follows, as a preview); Enter on a row opens it, so the focus moves into the pane.
   * New puts the focus on the create form's first field. Escape in the pane, or its close button,
   * closes it (the view asks first when it holds edits) and gives the focus back to the row it
   * came from, or to New. Focus is never left on something that has gone.
   */

  /** Enter on a grid row: the row is chosen (the grid did it), and the pane takes the focus. */
  protected openRow(event: Event): void {
    if (!(event.target as HTMLElement).closest('tr[data-row]')) return;
    this.afterRender(() => this.pane()?.focus());
  }

  protected startCreate(): void {
    this.create.emit();
    this.afterRender(() => {
      const pane = this.pane();
      const first = pane?.querySelector<HTMLElement>(
        '.pane-body input:not([type=hidden]):not(:disabled), .pane-body select:not(:disabled), .pane-body textarea:not(:disabled)',
      );
      (first ?? pane)?.focus();
    });
  }

  protected close(event: Event): void {
    event.stopPropagation();
    const host = this.host.nativeElement;
    const row = host.querySelector<HTMLElement>('tr[data-row][aria-selected="true"]')?.dataset[
      'row'
    ];
    this.closePane.emit();
    this.afterRender(() => {
      if (this.pane()) return; // the view kept it open (unsaved edits, and the person said stay)
      const back =
        (row !== undefined
          ? host.querySelector<HTMLElement>(`tr[data-row="${CSS.escape(row)}"]`)
          : null) ??
        host.querySelector<HTMLElement>('tr[data-row][tabindex="0"]') ??
        host.querySelector<HTMLElement>('button.new');
      back?.focus();
    });
  }

  private pane(): HTMLElement | null {
    return this.host.nativeElement.querySelector<HTMLElement>('aside.pane');
  }

  private afterRender(then: () => void): void {
    afterNextRender({ read: then }, { injector: this.injector });
  }

  protected readonly paneMin = PANE_MIN;
  /** The widest the pane may be, for the divider's `aria-valuemax`: it follows the body's width. */
  protected readonly paneMax = signal(PANE_MIN);
  /**
   * The width the pane is drawn at: the one the person chose, unless the body has less room (a
   * narrower window than it was chosen in). Keys and drags start from this, not from the stored
   * width, or the first press to widen a pane drawn narrower than its width would narrow it.
   */
  protected readonly shownWidth = computed(() => Math.min(this.paneWidth(), this.paneMax()));
  private readonly bodyRef = viewChild<ElementRef<HTMLElement>>('body');
  private readonly watchBody = effect((onCleanup) => {
    const body = this.bodyRef()?.nativeElement;
    if (!body || typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(() => this.paneMax.set(widestPane(body)));
    observer.observe(body);
    onCleanup(() => observer.disconnect());
  });

  /**
   * The divider by keyboard (EP-45.8, WCAG 2.1.1), as the side bar's: the arrows move it on screen
   * (ArrowLeft moves it left in either direction, which is what a separator's arrows mean), 10px
   * a press, 50px with Shift. The pane is at the inline end, so in LTR left widens it and in RTL
   * left narrows it.
   */
  protected onSashKey(event: KeyboardEvent): void {
    if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return;
    event.preventDefault();
    const body = (event.currentTarget as HTMLElement).parentElement as HTMLElement;
    const max = widestPane(body);
    this.paneMax.set(max);
    const sign = document.documentElement.dir === 'rtl' ? 1 : -1;
    const dx = (event.shiftKey ? 50 : 10) * (event.key === 'ArrowLeft' ? -1 : 1);
    const from = Math.min(this.paneWidth(), max);
    this.paneWidth.set(Math.round(Math.min(max, Math.max(PANE_MIN, from + sign * dx))));
    this.saveWidth();
  }

  private saveWidth(): void {
    try {
      localStorage.setItem(PANE_WIDTH_KEY, String(this.paneWidth()));
    } catch {
      /* storage refused: the width lasts this session */
    }
  }

  protected startDrag(event: PointerEvent): void {
    const sash = event.currentTarget as HTMLElement;
    sash.setPointerCapture(event.pointerId);
    const start = event.clientX;
    const body = sash.parentElement as HTMLElement;
    const from = Math.min(this.paneWidth(), widestPane(body));
    // The pane sits at the inline END: dragging toward the start widens it — leftwards in LTR,
    // rightwards in RTL (studio-frontend.md §5: a physical delta flips with the direction).
    const sign = document.documentElement.dir === 'rtl' ? 1 : -1;
    const move = (e: PointerEvent): void => {
      this.paneWidth.set(
        Math.round(
          Math.min(widestPane(body), Math.max(PANE_MIN, from + sign * (e.clientX - start))),
        ),
      );
    };
    const up = (): void => {
      sash.removeEventListener('pointermove', move);
      sash.removeEventListener('pointerup', up);
      this.saveWidth();
    };
    sash.addEventListener('pointermove', move);
    sash.addEventListener('pointerup', up);
    this.destroyRef.onDestroy(up);
  }
}

/** The pane may take at most 70% of the collection's body, and never less than its least. */
function widestPane(body: HTMLElement): number {
  return Math.round(Math.max(PANE_MIN, body.clientWidth * 0.7));
}

function readWidth(): number {
  try {
    const stored = Number(localStorage.getItem(PANE_WIDTH_KEY));
    return Number.isFinite(stored) && stored >= PANE_MIN ? stored : 460;
  } catch {
    return 460;
  }
}

/**
 * What the pane's editor tells its tab, through a scoped {@link EditorStore}. The editors were
 * written for a tab of their own: they mark it dirty, rename it after a save and close it after a
 * delete. In a pane those same calls, made with the pane's id, mean "the item changed", "the item
 * is gone" and "the pane has unsaved edits" — so the editors are reused unchanged, and every other
 * call (open the history, open an asset) still reaches the workbench.
 */
@Injectable()
export class PaneBridge {
  paneIdOf: () => string = () => '';
  onSaved: () => void = () => undefined;
  onClosed: () => void = () => undefined;
  onDirty: (dirty: boolean) => void = () => undefined;
  private dirty = false;

  store(root: EditorStore): EditorStore {
    return new Proxy(root, {
      get: (target, prop, receiver) => {
        if (prop === 'closeTab') {
          return (id: string) => (id === this.paneIdOf() ? this.onClosed() : target.closeTab(id));
        }
        if (prop === 'close') {
          return (groupId: string, id: string) =>
            id === this.paneIdOf() ? this.onClosed() : target.close(groupId, id);
        }
        if (prop === 'setDirty') {
          return (id: string, dirty: boolean) => {
            if (id !== this.paneIdOf()) return target.setDirty(id, dirty);
            const was = this.dirty;
            this.dirty = dirty;
            this.onDirty(dirty);
            if (was && !dirty) this.onSaved();
          };
        }
        if (prop === 'setTitle') {
          return (id: string, title: string) =>
            id === this.paneIdOf() ? this.onSaved() : target.setTitle(id, title);
        }
        const value: unknown = Reflect.get(target, prop, receiver);
        return typeof value === 'function' ? value.bind(target) : value;
      },
    });
  }
}

/**
 * The pane's content: an item's editor (or a "new" form), given the scoped store above. Content
 * children see this element's providers, so an editor placed inside reads the bridge's store.
 */
@Component({
  selector: 'atlas-collection-pane',
  changeDetection: ChangeDetectionStrategy.OnPush,
  providers: [
    PaneBridge,
    {
      provide: EditorStore,
      useFactory: (root: EditorStore, bridge: PaneBridge) => bridge.store(root),
      deps: [[new SkipSelf(), EditorStore], PaneBridge],
    },
  ],
  template: `<ng-content />`,
  styles: `
    :host {
      display: block;
    }
  `,
})
export class CollectionPane {
  private readonly bridge = inject(PaneBridge);

  /** The id the editor inside is given as its tab id. */
  readonly paneId = input.required<string>();
  readonly saved = output<void>();
  readonly closed = output<void>();
  readonly dirtyChange = output<boolean>();

  constructor() {
    this.bridge.onSaved = () => this.saved.emit();
    this.bridge.onClosed = () => this.closed.emit();
    this.bridge.onDirty = (dirty) => this.dirtyChange.emit(dirty);
    this.bridge.paneIdOf = () => this.paneId();
  }
}

import {
  ChangeDetectionStrategy,
  Component,
  computed,
  effect,
  inject,
  signal,
  untracked,
} from '@angular/core';
import { takeUntilDestroyed, toObservable } from '@angular/core/rxjs-interop';
import {
  auditTime,
  catchError,
  debounceTime,
  filter,
  map,
  of,
  skip,
  Subject,
  switchMap,
  tap,
  type Observable,
} from 'rxjs';
import { ContentText } from '../../../core/content-text.directive.ts';
import { formatNumber } from '../../../core/format.ts';
import type { Rundown, WireItem } from '../../../core/generated/newsroom.types.ts';
import { newsroomRefusal } from '../../../core/newsroom-refusal.ts';
import { NewsroomService } from '../../../core/newsroom.service.ts';
import { PermissionService } from '../../../core/permission.service.ts';
import { SessionStore } from '../../../core/session.store.ts';
import { WebSocketService } from '../../../core/websocket.service.ts';
import { rundownTitle } from '../../rundown.model.ts';
import { openStory } from '../../story.model.ts';
import { WireText } from '../../wire-text.ts';
import { CollectionBase } from '../collection-base.ts';
import { CollectionLayout } from '../collection-layout.ts';
import { DataGrid, type GridColumn } from '../data-grid.ts';

const PAGE = 100;
/** The most one reading may ask Newsroom for. */
const MOST = 200;
const TYPING_MS = 300;
/** A busy agency sends several a second: the list is read again this often at most. */
const SETTLE_MS = 2000;

/** When it counts from: what the agency says, or when it came. */
const atOf = (w: WireItem): string => w.publishedAt ?? w.receivedAt;

/**
 * Newsroom › Wires (EP-38.10; newsroom.md §6.3): what the agencies sent, the newest first. The pane
 * shows one whole, and makes a story from it. The box in the toolbar searches every wire, headline
 * and text, and not only those on screen.
 */
@Component({
  selector: 'atlas-wires-collection',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [ContentText, CollectionLayout, DataGrid, WireText],
  template: `
    <atlas-collection-layout
      [heading]="locale.t('newsroomPanel.view.wires')"
      icon="codicon-radio-tower"
      [count]="rows().length"
      [busy]="loading()"
      [loaded]="loaded()"
      [error]="error()"
      [paneOpen]="paneOpen()"
      [paneTitle]="locale.t('wires.one')"
      [(filter)]="filter"
      (refresh)="load()"
      (closePane)="closePane()"
    >
      @if (feeds().length > 1) {
        <select
          tools
          name="source"
          [attr.aria-label]="locale.t('wires.feed')"
          (change)="narrow({ source: $any($event.target).value })"
        >
          <option value="" [selected]="source() === ''">{{ locale.t('wires.everyFeed') }}</option>
          @for (f of feeds(); track f.id) {
            <option [value]="f.id" [selected]="f.id === source()">{{ f.name }}</option>
          }
        </select>
      }
      <label tools class="check">
        <input
          type="checkbox"
          name="unused"
          [checked]="unused()"
          (change)="narrow({ unused: $any($event.target).checked })"
        />
        {{ locale.t('wires.unused') }}
      </label>

      <atlas-data-grid
        grid
        [columns]="columns()"
        [rows]="rows()"
        [rowId]="rowId"
        [selected]="selected()"
        [empty]="locale.t(narrowed() ? 'grid.noMatch' : 'wires.none')"
        (chosen)="choose($event)"
      />
      @if (next()) {
        <button below type="button" class="link more" [disabled]="loading()" (click)="more()">
          {{ locale.t('admin.more') }}
        </button>
      }

      @if (chosen(); as w) {
        <div detail class="wire">
          @if (w.newerId; as newer) {
            <p class="warning-text newer">
              {{ locale.t('wires.newer') }}
              <button type="button" class="link" (click)="follow(newer)">
                {{ locale.t('wires.showNewer') }}
              </button>
            </p>
          }
          @if (promoteError(); as message) {
            <p class="error" role="alert">
              <bdi>{{ message }}</bdi>
            </p>
          }
          @if (w.usedInStoryId; as storyId) {
            <div class="buttons">
              <span class="muted">{{ locale.t('wires.used') }}</span>
              <button type="button" class="open-story" (click)="open(storyId, w)">
                {{ locale.t('stories.open') }}
              </button>
            </div>
          } @else if (mayWrite()) {
            <form class="promote" novalidate (submit)="$event.preventDefault(); promote(w)">
              <label>
                <span>{{ locale.t('story.slug') }}</span>
                <input
                  name="slug"
                  atlasText
                  maxlength="120"
                  autocomplete="off"
                  [placeholder]="w.headline"
                  [value]="slug()"
                  (input)="slug.set($any($event.target).value)"
                />
              </label>
              @if (rundowns().length > 0) {
                <label>
                  <span>{{ locale.t('wires.into') }}</span>
                  <select name="rundown" (change)="into.set($any($event.target).value)">
                    <option value="" [selected]="into() === ''">
                      {{ locale.t('story.inNone') }}
                    </option>
                    @for (r of rundowns(); track r.id) {
                      <option atlasText [value]="r.id" [selected]="r.id === into()">
                        {{ titleOf(r) }}
                      </option>
                    }
                  </select>
                </label>
              }
              <button type="submit" class="primary" [disabled]="busy()">
                {{ locale.t('wires.promote') }}
              </button>
            </form>
          }
          <atlas-wire-text [wire]="w" />
        </div>
      }
    </atlas-collection-layout>
  `,
  styleUrl: '../collection.scss',
  styles: `
    .more {
      margin: var(--spacing-size80) var(--spacing-size120);
    }
    .wire {
      display: grid;
      gap: var(--spacing-size120);
      padding: var(--spacing-size120);
    }
    .wire > p {
      margin: 0;
    }
    .buttons {
      align-items: baseline;
    }
    .promote {
      display: flex;
      flex-wrap: wrap;
      align-items: end;
      gap: var(--spacing-size80);
    }
    .promote label {
      display: grid;
      flex: 1 1 10rem;
      gap: var(--spacing-size40);
      min-inline-size: 0;
      font-size: var(--font-size-label1);
    }
  `,
})
export class WiresCollection extends CollectionBase<WireItem> {
  private readonly api = inject(NewsroomService);
  private readonly permissions = inject(PermissionService);
  private readonly session = inject(SessionStore);
  private readonly ws = inject(WebSocketService);
  readonly rowId = (w: WireItem): string => w.id;

  /** UX only: Newsroom enforces `news:write`. */
  protected readonly mayWrite = computed(() => this.permissions.can('news:write'));
  protected readonly unused = signal(false);
  protected readonly source = signal('');
  protected readonly narrowed = computed(
    () => this.unused() || this.source() !== '' || this.filter().trim() !== '',
  );
  protected readonly next = signal<string | undefined>(undefined);
  protected readonly chosen = computed(() => this.rows().find((w) => w.id === this.selected()));

  /** The feeds the wires read so far came by: their own list is for who administers them. */
  private readonly seen = signal<ReadonlyMap<string, string>>(new Map());
  protected readonly feeds = computed(() =>
    [...this.seen()]
      .map(([id, name]) => ({ id, name }))
      .sort((a, b) => a.name.localeCompare(b.name)),
  );

  /** The rundowns that still take stories. */
  protected readonly rundowns = signal<readonly Rundown[]>([]);
  protected readonly slug = signal('');
  /** Kept from one wire to the next: a bulletin is filled from several. */
  protected readonly into = signal('');
  protected readonly promoteError = signal<string | null>(null);

  protected readonly columns = computed<readonly GridColumn<WireItem>[]>(() => {
    const t = (key: string) => this.locale.t(key);
    return [
      {
        key: 'at',
        label: t('wires.time'),
        value: (w) => this.when(atOf(w)),
        sortValue: atOf,
        width: '9rem',
      },
      {
        key: 'urgency',
        label: t('wires.urgency'),
        value: (w) =>
          w.urgency === undefined ? '' : formatNumber(this.locale.locale(), w.urgency),
        sortValue: (w) => String(w.urgency ?? 10),
        tone: (w) => (w.urgency !== undefined && w.urgency <= 2 ? 'danger' : null),
        width: '4rem',
        align: 'end',
      },
      {
        key: 'headline',
        label: t('wires.headline'),
        value: (w) => w.headline,
        text: (w) => w.language ?? false,
      },
      {
        key: 'feed',
        label: t('wires.feed'),
        value: (w) => w.sourceName ?? w.source,
        width: '7rem',
      },
      { key: 'state', label: t('grid.state'), value: (w) => this.stateOf(w), width: '7rem' },
    ];
  });

  private readonly heard = new Subject<void>();
  /** Counts readings, so that the answer to an earlier question never replaces a later one's. */
  private asked = 0;

  constructor() {
    super();
    effect(() => {
      const channelId = this.session.channelId();
      if (!channelId) return;
      void this.ws.subscribe(`atlas.${channelId}.wire.>`);
      void this.ws.subscribe(`atlas.${channelId}.story.>`);
      void this.ws.subscribe(`atlas.${channelId}.rundown.>`);
      untracked(() => this.readRundowns());
    });
    this.ws.events$
      .pipe(takeUntilDestroyed())
      .subscribe(({ subject, payload }) => this.onEvent(subject, payload));
    this.heard.pipe(auditTime(SETTLE_MS), takeUntilDestroyed()).subscribe(() => this.load());
    this.ws.resync$.pipe(takeUntilDestroyed()).subscribe(() => {
      this.readRundowns();
      this.load();
    });
    toObservable(this.filter)
      .pipe(skip(1), debounceTime(TYPING_MS), takeUntilDestroyed())
      .subscribe(() => this.narrow({}));
    effect(() => {
      this.selected();
      untracked(() => {
        this.slug.set('');
        this.promoteError.set(null);
      });
    });
  }

  private onEvent(subject: string, payload: unknown): void {
    const about = /^atlas\.[^.]+\.(wire|story|rundown)\./.exec(subject)?.[1];
    if (about === undefined) return;
    const event = payload as { channelId?: string; payload?: { wireId?: string } };
    if (event.channelId !== this.session.channelId()) return;
    if (about === 'rundown') return this.readRundowns();
    // A story is news here when it was made from a wire: that one is used now, or free again.
    if (about === 'wire' || this.rows().some((w) => w.id === event.payload?.wireId)) {
      this.heard.next();
    }
  }

  private readRundowns(): void {
    if (!this.mayWrite()) return;
    this.api.rundowns({ state: 'draft', limit: 50 }).subscribe({
      next: (page) => this.rundowns.set(page.items),
      // A story can be made in none.
      error: () => undefined,
    });
  }

  /** As many as are on screen, so that reading again never shortens the list. */
  protected override fetch(): Observable<readonly WireItem[]> {
    const limit = Math.min(MOST, Math.max(PAGE, this.rows().length));
    return this.read({ limit }).pipe(
      switchMap((items) => {
        const question = this.asked;
        return this.withChosen(items).pipe(filter(() => question === this.asked));
      }),
    );
  }

  private read(options: { limit: number; after?: string }): Observable<readonly WireItem[]> {
    const question = ++this.asked;
    const [q, source] = [this.filter().trim(), this.source()];
    return this.api
      .wires({
        ...options,
        ...(q ? { q } : {}),
        ...(source ? { source } : {}),
        ...(this.unused() ? { unused: true } : {}),
      })
      .pipe(
        filter(() => question === this.asked),
        tap((page) => {
          this.next.set(page.nextCursor);
          this.remember(page.items);
        }),
        map((page) => page.items),
      );
  }

  private remember(items: readonly WireItem[]): void {
    const unknown = items.filter((w) => !this.seen().has(w.source));
    if (unknown.length === 0) return;
    this.seen.update(
      (seen) =>
        new Map([...seen, ...unknown.map((w) => [w.source, w.sourceName ?? w.source] as const)]),
    );
  }

  /** The one being read stays in the list, whether or not it still fits the question. */
  private withChosen(items: readonly WireItem[]): Observable<readonly WireItem[]> {
    const id = this.selected();
    if (id === null || items.some((w) => w.id === id)) return of(items);
    return this.api.wire(id).pipe(
      map((w) => placed(items, w)),
      catchError(() => of(items)),
    );
  }

  protected more(): void {
    const after = this.next();
    if (after === undefined || this.loading()) return;
    this.loading.set(true);
    this.read({ limit: PAGE, after }).subscribe({
      next: (items) => {
        this.loading.set(false);
        const known = new Set(this.rows().map((w) => w.id));
        this.rows.update((rows) => [...rows, ...items.filter((w) => !known.has(w.id))]);
      },
      error: () => {
        this.loading.set(false);
        this.error.set(this.locale.t('admin.loadError'));
      },
    });
  }

  protected narrow(to: { unused?: boolean; source?: string }): void {
    if (to.unused !== undefined) this.unused.set(to.unused);
    if (to.source !== undefined) this.source.set(to.source);
    this.load();
  }

  /** The latest version of the one that is shown. */
  protected follow(id: string): void {
    const here = this.rows().find((w) => w.id === id);
    if (here) return this.choose(here);
    this.api.wire(id).subscribe({
      next: (w) => {
        this.rows.update((rows) => placed(rows, w));
        this.choose(w);
      },
      error: () => this.promoteError.set(this.locale.t('admin.loadError')),
    });
  }

  private stateOf(w: WireItem): string {
    const held = w.embargoUntil !== undefined && Date.parse(w.embargoUntil) > Date.now();
    return [
      ...(w.usedInStoryId !== undefined ? ['wires.state.used'] : []),
      ...(w.newerId !== undefined ? ['wires.state.older'] : []),
      ...(held ? ['wires.state.held'] : []),
    ]
      .map((key) => this.locale.t(key))
      .join(' · ');
  }

  protected titleOf(r: Rundown): string {
    return rundownTitle(r, this.locale.locale());
  }

  // --- a story from it ----------------------------------------------------------------------------

  protected promote(w: WireItem): void {
    if (this.busy() || !this.mayWrite() || w.usedInStoryId !== undefined) return;
    const slug = this.slug().trim();
    const rundownId = this.rundowns().find((r) => r.id === this.into())?.id;
    this.busy.set(true);
    this.promoteError.set(null);
    this.api
      .promoteWire(w.id, { ...(slug ? { slug } : {}), ...(rundownId ? { rundownId } : {}) })
      .subscribe({
        next: (story) => {
          this.busy.set(false);
          this.usedIn(w.id, story.id);
          openStory(this.editors, story);
        },
        error: (err: unknown) => {
          this.busy.set(false);
          const refusal = newsroomRefusal(err);
          if (refusal.kind === 'used') {
            this.usedIn(w.id, refusal.storyId);
            this.promoteError.set(this.locale.t('wires.usedMeanwhile'));
            return;
          }
          this.promoteError.set(
            (refusal.kind === 'message' ? refusal.message : null) ??
              this.locale.t('wires.promoteError'),
          );
          if (refusal.kind === 'gone') this.readRundowns();
        },
      });
  }

  private usedIn(id: string, storyId: string): void {
    this.rows.update((rows) =>
      rows.map((w) => (w.id === id ? { ...w, usedInStoryId: storyId } : w)),
    );
  }

  protected open(storyId: string, w: WireItem): void {
    openStory(this.editors, { id: storyId, slug: w.headline });
  }
}

/** Where it belongs among the others, the newest first. */
function placed(items: readonly WireItem[], w: WireItem): readonly WireItem[] {
  const at = items.findIndex((i) => atOf(i) < atOf(w));
  return at === -1 ? [...items, w] : [...items.slice(0, at), w, ...items.slice(at)];
}

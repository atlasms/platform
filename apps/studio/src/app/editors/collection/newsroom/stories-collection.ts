import {
  ChangeDetectionStrategy,
  Component,
  computed,
  effect,
  inject,
  input,
  signal,
  untracked,
} from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { debounceTime, filter, map, Subject, tap, type Observable } from 'rxjs';
import { ContentText } from '../../../core/content-text.directive.ts';
import { When } from '../../../core/format.pipes.ts';
import type {
  Rundown,
  Script,
  Story,
  StoryStatus,
} from '../../../core/generated/newsroom.types.ts';
import { NamesStore } from '../../../core/names.store.ts';
import { newsroomRefusal } from '../../../core/newsroom-refusal.ts';
import { NewsroomService } from '../../../core/newsroom.service.ts';
import { PermissionService } from '../../../core/permission.service.ts';
import { Problem } from '../../../core/problem.directive.ts';
import { SessionStore } from '../../../core/session.store.ts';
import { WebSocketService } from '../../../core/websocket.service.ts';
import { MediaTitle } from '../../media-title.ts';
import { PersonName } from '../../person-name.ts';
import { issueKinds, lengthText, parseLength, rundownTitle } from '../../rundown.model.ts';
import { openStory } from '../../story.model.ts';
import { CollectionBase } from '../collection-base.ts';
import { CollectionLayout } from '../collection-layout.ts';
import { DataGrid, type GridColumn, type Tone } from '../data-grid.ts';

const PAGE = 100;
/** The most one reading may ask Newsroom for. */
const MOST = 200;
const SETTLE_MS = 500;
const STATUSES: readonly StoryStatus[] = ['assigned', 'writing', 'review', 'ready', 'onair'];
const TONE: Readonly<Partial<Record<StoryStatus, Tone>>> = { review: 'warning', ready: 'success' };

/**
 * Newsroom › Stories (EP-38.9): every story of the channel, the newest first, wherever it is. The
 * pane reads one through without opening it; writing in it is its own tab. Kept current as others
 * work on them. `mine` is the same for the person's own ones (EP-38.10).
 */
@Component({
  selector: 'atlas-stories-collection',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [ContentText, CollectionLayout, DataGrid, MediaTitle, PersonName, Problem, When],
  template: `
    <atlas-collection-layout
      [heading]="locale.t(mine() ? 'newsroomPanel.view.mine' : 'newsroomPanel.view.stories')"
      [icon]="mine() ? 'codicon-person' : 'codicon-note'"
      [count]="rows().length"
      [busy]="loading()"
      [loaded]="loaded()"
      [error]="error()"
      [canCreate]="mayWrite()"
      [createLabel]="locale.t('rundown.newStory')"
      [paneOpen]="paneOpen()"
      [paneTitle]="creating() ? locale.t('rundown.newStory') : (chosen()?.slug ?? '')"
      [paneText]="creating() ? false : ''"
      [(filter)]="filter"
      (refresh)="load()"
      (create)="startNew()"
      (closePane)="closePane()"
    >
      <select
        tools
        name="status"
        [attr.aria-label]="locale.t('rundown.column.status')"
        (change)="narrow({ status: $any($event.target).value })"
      >
        <option value="" [selected]="status() === ''">{{ locale.t('stories.anyStatus') }}</option>
        @for (s of statuses; track s) {
          <option [value]="s" [selected]="s === status()">
            {{ locale.t('story.status.' + s) }}
          </option>
        }
      </select>
      <label tools class="check">
        <input
          type="checkbox"
          name="loose"
          [checked]="loose()"
          (change)="narrow({ loose: $any($event.target).checked })"
        />
        {{ locale.t('story.inNone') }}
      </label>

      <atlas-data-grid
        grid
        [columns]="columns()"
        [rows]="rows()"
        [rowId]="rowId"
        [selected]="selected()"
        [filter]="filter()"
        [empty]="locale.t(mine() ? 'stories.noneMine' : 'stories.none')"
        (chosen)="pick($event)"
      />
      @if (next()) {
        <button below type="button" class="link more" [disabled]="loading()" (click)="more()">
          {{ locale.t('admin.more') }}
        </button>
      }

      @if (creating()) {
        <form detail class="create-form" novalidate (submit)="$event.preventDefault(); create()">
          <label>
            <span>{{ locale.t('story.slug') }}</span>
            <input
              name="slug"
              atlasText
              required
              maxlength="120"
              autocomplete="off"
              [placeholder]="locale.t('rundown.slugExample')"
              [value]="slug()"
              (input)="slug.set($any($event.target).value)"
            />
            @if (missing().includes('slug')) {
              <small class="error" atlasProblem>{{ locale.t('story.invalid.slug') }}</small>
            }
          </label>
          <label>
            <span>{{ locale.t('story.title') }}</span>
            <input
              name="title"
              atlasText
              maxlength="300"
              dir="auto"
              autocomplete="off"
              [value]="title()"
              (input)="title.set($any($event.target).value)"
            />
          </label>
          <label>
            <span>{{ locale.t('story.estimate') }}</span>
            <input
              name="estimate"
              dir="ltr"
              placeholder="1:30"
              autocomplete="off"
              [value]="estimate()"
              (input)="estimate.set($any($event.target).value)"
            />
            @if (missing().includes('estimate')) {
              <small class="error" atlasProblem>{{ locale.t('story.invalid.estimate') }}</small>
            }
          </label>
          @if (createError(); as message) {
            <p class="error" role="alert">
              <bdi>{{ message }}</bdi>
            </p>
          }
          <button class="primary" type="submit" [disabled]="busy()">
            {{ locale.t('admin.create') }}
          </button>
        </form>
      } @else if (chosen(); as s) {
        <div detail class="story">
          <div class="buttons">
            <button type="button" class="primary open-story" (click)="open(s)">
              {{ locale.t('stories.open') }}
            </button>
          </div>
          <dl class="facts">
            <dt>{{ locale.t('rundown.column.status') }}</dt>
            <dd>{{ locale.t('story.status.' + s.status) }}</dd>
            @if (s.statusReason; as reason) {
              <dt>{{ locale.t('story.sentBack') }}</dt>
              <dd>
                <bdi atlasText>{{ reason }}</bdi>
              </dd>
            }
            <dt>{{ locale.t('story.assignee') }}</dt>
            <dd>
              @if (s.assignee; as who) {
                <atlas-person [userId]="who" /> <bdi>{{ s.assignedRole }}</bdi>
              } @else {
                {{ locale.t('story.nobody') }}
              }
            </dd>
            @if (s.embargoUntil; as until) {
              <dt>{{ locale.t('story.embargo') }}</dt>
              <dd>{{ until | when }}</dd>
            }
          </dl>
          @for (kind of issues(s); track kind) {
            <p class="error">{{ locale.t('story.issue.' + kind) }}</p>
          }
          @if (script(); as read) {
            @for (p of read.paragraphs; track p.id) {
              @if (p.mediaRef; as ref) {
                <p class="clip">
                  <span class="codicon codicon-file-media" aria-hidden="true"></span>
                  <atlas-media-title [assetId]="ref.assetId" />
                </p>
              }
              @if (p.text) {
                <p class="text" dir="auto" atlasText [class.note]="p.kind === 'note'">
                  {{ p.text }}
                </p>
              }
            } @empty {
              <p class="muted">{{ locale.t('script.empty') }}</p>
            }
          }
        </div>
      }
    </atlas-collection-layout>
  `,
  styleUrl: '../collection.scss',
  styles: `
    .more {
      margin: var(--spacing-size80) var(--spacing-size120);
    }
    .story {
      display: grid;
      gap: var(--spacing-size80);
      padding: var(--spacing-size120);
    }
    .story p {
      margin: 0;
    }
    .facts {
      display: grid;
      grid-template-columns: auto 1fr;
      gap: 2px var(--spacing-size120);
      margin: 0;
    }
    .facts dt {
      color: var(--color-fg-muted);
    }
    .facts dd {
      margin: 0;
      overflow-wrap: anywhere;
    }
    .text {
      line-height: 1.6;
      white-space: pre-wrap;
      overflow-wrap: anywhere;
    }
    .note {
      color: var(--color-fg-muted);
      font-style: italic;
    }
  `,
})
export class StoriesCollection extends CollectionBase<Story> {
  private readonly api = inject(NewsroomService);
  private readonly permissions = inject(PermissionService);
  private readonly session = inject(SessionStore);
  private readonly ws = inject(WebSocketService);
  private readonly names = inject(NamesStore);
  /** Only those this person has. */
  readonly mine = input(false);
  readonly rowId = (s: Story): string => s.id;
  protected readonly statuses = STATUSES;
  protected readonly issues = issueKinds;

  /** UX only: Newsroom enforces `news:write`. */
  protected readonly mayWrite = computed(() => this.permissions.can('news:write'));
  protected readonly status = signal<StoryStatus | ''>('');
  /** Only those in no rundown. */
  protected readonly loose = signal(false);
  protected readonly next = signal<string | undefined>(undefined);
  protected readonly chosen = computed(() => this.rows().find((s) => s.id === this.selected()));
  /** The chosen one's, to read through in the pane. */
  protected readonly script = signal<Script | null>(null);
  /** What the rundowns are called, by id: a story names its rundown by that. */
  private readonly rundowns = signal<ReadonlyMap<string, Rundown>>(new Map());

  protected readonly slug = signal('');
  protected readonly title = signal('');
  protected readonly estimate = signal('');
  protected readonly missing = signal<readonly ('slug' | 'estimate')[]>([]);

  protected readonly columns = computed<readonly GridColumn<Story>[]>(() => {
    const t = (key: string) => this.locale.t(key);
    return [
      { key: 'slug', label: t('story.slug'), value: (s) => s.slug, text: () => '', width: '8rem' },
      { key: 'title', label: t('story.title'), value: (s) => s.title ?? '', text: () => '' },
      {
        key: 'status',
        label: t('rundown.column.status'),
        value: (s) => t('story.status.' + s.status),
        sortValue: (s) => String(STATUSES.indexOf(s.status)),
        tone: (s) => TONE[s.status] ?? null,
        width: '6rem',
      },
      {
        key: 'rundown',
        label: t('stories.rundown'),
        value: (s) => this.rundownOf(s),
        text: () => '',
        sortValue: (s) => this.rundowns().get(s.rundownId ?? '')?.slotStart ?? '',
        width: '8rem',
      },
      ...(this.mine()
        ? []
        : [{ key: 'assignee', label: t('story.assignee'), value: (s: Story) => this.who(s) }]),
      {
        key: 'length',
        label: t('rundown.length'),
        value: (s) => (s.durationSec === undefined ? '' : lengthText(s.durationSec)),
        sortValue: (s) => String(s.durationSec ?? -1),
        width: '5rem',
        align: 'end',
      },
      {
        key: 'due',
        label: t('story.due'),
        value: (s) => (s.dueAt ? this.when(s.dueAt) : ''),
        sortValue: (s) => s.dueAt ?? '',
        width: '9rem',
      },
      {
        key: 'updated',
        label: t('grid.updated'),
        value: (s) => this.when(s.updatedAt),
        sortValue: (s) => s.updatedAt,
        width: '9rem',
      },
    ];
  });

  private readonly heard = new Subject<void>();
  /** Counts readings, so that the answer to an earlier question never replaces a later one's. */
  private asked = 0;

  constructor() {
    super();
    this.names.load();
    effect(() => {
      const channelId = this.session.channelId();
      if (!channelId) return;
      void this.ws.subscribe(`atlas.${channelId}.story.>`);
      void this.ws.subscribe(`atlas.${channelId}.rundown.>`);
      untracked(() => this.nameRundowns());
    });
    this.ws.events$.pipe(takeUntilDestroyed()).subscribe(({ subject, payload }) => {
      const about = /^atlas\.[^.]+\.(story|rundown)\.updated$/.exec(subject)?.[1];
      if (about === undefined) return;
      if ((payload as { channelId?: string }).channelId !== this.session.channelId()) return;
      if (about === 'rundown') this.nameRundowns();
      this.heard.next();
    });
    this.heard.pipe(debounceTime(SETTLE_MS), takeUntilDestroyed()).subscribe(() => this.load());
    this.ws.resync$.pipe(takeUntilDestroyed()).subscribe(() => {
      this.nameRundowns();
      this.load();
    });
    // The pane reads the chosen one's script again as it is written.
    effect((onCleanup) => {
      const s = this.chosen();
      if (s === undefined) return untracked(() => this.script.set(null));
      const reading = untracked(() =>
        this.api.script(s.id).subscribe({
          next: (script) => this.script.set(script),
          error: () => this.script.set(null),
        }),
      );
      onCleanup(() => reading.unsubscribe());
    });
  }

  /** As many as are on screen, so that reading again never shortens the list. */
  protected override fetch(): Observable<readonly Story[]> {
    const limit = Math.min(MOST, Math.max(PAGE, this.rows().length));
    return this.read({ limit }).pipe(map((page) => page.items));
  }

  private read(options: { limit: number; after?: string }) {
    const question = ++this.asked;
    const status = this.status();
    return this.api
      .stories({
        ...options,
        ...(status ? { status } : {}),
        ...(this.loose() ? { rundownId: 'none' } : {}),
        ...(this.mine() ? { assignee: 'me' } : {}),
      })
      .pipe(
        filter(() => question === this.asked),
        tap((page) => this.next.set(page.nextCursor)),
      );
  }

  protected more(): void {
    const after = this.next();
    if (after === undefined || this.loading()) return;
    this.loading.set(true);
    this.read({ limit: PAGE, after }).subscribe({
      next: (page) => {
        this.loading.set(false);
        const known = new Set(this.rows().map((s) => s.id));
        this.rows.update((rows) => [...rows, ...page.items.filter((s) => !known.has(s.id))]);
      },
      error: () => {
        this.loading.set(false);
        this.error.set(this.locale.t('admin.loadError'));
      },
    });
  }

  protected narrow(to: { status?: StoryStatus | ''; loose?: boolean }): void {
    if (to.status !== undefined) this.status.set(to.status);
    if (to.loose !== undefined) this.loose.set(to.loose);
    this.rows.set([]);
    this.load();
  }

  private nameRundowns(): void {
    this.api.rundowns({ limit: MOST }).subscribe({
      next: (page) => this.rundowns.set(new Map(page.items.map((r) => [r.id, r]))),
      // Their names only.
      error: () => undefined,
    });
  }

  private rundownOf(s: Story): string {
    if (s.rundownId === undefined) return '';
    const r = this.rundowns().get(s.rundownId);
    return r ? rundownTitle(r, this.locale.locale()) : s.rundownId;
  }

  private who(s: Story): string {
    if (s.assignee === undefined) return '';
    if (this.names.isMe(s.assignee)) return this.locale.t('story.you');
    return this.names.nameOf(s.assignee) ?? s.assignee;
  }

  protected pick(s: Story): void {
    this.choose(s);
  }

  protected open(s: Story): void {
    openStory(this.editors, s);
  }

  // --- a new one ------------------------------------------------------------------------------------

  protected startNew(): void {
    this.startCreate();
    if (!this.creating()) return;
    this.slug.set('');
    this.title.set('');
    this.estimate.set('');
    this.missing.set([]);
  }

  protected create(): void {
    if (this.busy() || !this.mayWrite()) return;
    const slug = this.slug().trim();
    const title = this.title().trim();
    const typed = this.estimate().trim();
    const estDurationSec = typed === '' ? undefined : parseLength(typed);
    this.missing.set([
      ...(slug === '' ? (['slug'] as const) : []),
      ...(estDurationSec === null ? (['estimate'] as const) : []),
    ]);
    if (slug === '' || estDurationSec === null) return;
    // One made among one's own is one's own.
    const assignee = this.mine() ? this.session.userId() : null;
    this.busy.set(true);
    this.createError.set(null);
    this.api
      .createStory({
        slug,
        ...(assignee ? { assignee } : {}),
        ...(title ? { title } : {}),
        ...(estDurationSec !== undefined ? { estDurationSec } : {}),
      })
      .subscribe({
        next: (story) => {
          this.created(story);
          this.open(story);
        },
        error: (err: unknown) => {
          const refusal = newsroomRefusal(err);
          this.createFailed(
            (refusal.kind === 'message' ? refusal.message : null) ??
              this.locale.t('rundown.addError'),
          );
        },
      });
  }
}

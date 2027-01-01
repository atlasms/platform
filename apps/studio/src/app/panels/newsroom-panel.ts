import {
  ChangeDetectionStrategy,
  Component,
  computed,
  effect,
  inject,
  signal,
  type OnInit,
} from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { debounceTime, Subject } from 'rxjs';
import { ContentText } from '../core/content-text.directive.ts';
import { fill, formatWhen } from '../core/format.ts';
import type { CreateRundown, Rundown, RundownTemplate } from '../core/generated/newsroom.types.ts';
import { LocaleService } from '../core/locale.service.ts';
import { newsroomRefusal } from '../core/newsroom-refusal.ts';
import { NewsroomService } from '../core/newsroom.service.ts';
import { PermissionService } from '../core/permission.service.ts';
import { Problem } from '../core/problem.directive.ts';
import { SessionStore } from '../core/session.store.ts';
import { WebSocketService } from '../core/websocket.service.ts';
import { browserZone, wallClock } from '../core/zoned.ts';
import {
  detailsOf,
  lengthText,
  openRundown,
  type DraftField,
  type RundownDraft,
} from '../editors/rundown.model.ts';
import { EditorStore } from '../workbench/editor.store.ts';
import { NavTree, type NavNode } from '../workbench/nav-tree.ts';
import { collectionLeaf, openCollection } from './collection-leaf.ts';

/** The views that are a grid of their own, above the days. */
const VIEWS = [
  { id: 'mine', icon: 'codicon-person' },
  { id: 'stories', icon: 'codicon-note' },
  { id: 'wires', icon: 'codicon-radio-tower' },
] as const;

const PAGE = 50;
/** The most one reading may ask Newsroom for. */
const MOST = 200;
const SETTLE_MS = 300;

const today = (): string =>
  wallClock(new Date().toISOString(), browserZone())?.date ?? new Date().toISOString().slice(0, 10);

/**
 * The Newsroom panel (EP-38.8; studio-frontend.md §2): the channel's rundowns by broadcast day, the
 * latest first, each opening as an editor tab, and a new one, from a template or from nothing. Above
 * them, this person's own stories, every story of the channel (EP-38.9) and the wires (EP-38.10).
 *
 * It is kept current: a bulletin somebody else makes, hands over or takes off the day shows here
 * without a refresh.
 */
@Component({
  selector: 'atlas-newsroom-panel',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [ContentText, NavTree, Problem],
  template: `
    <h2 class="panel-title">{{ locale.t('workbench.panels.newsroom') }}</h2>

    @if (mayWrite()) {
      <details class="create" [open]="creating()">
        <summary (click)="startCreate(); $event.preventDefault()">
          {{ locale.t('newsroomPanel.new') }}
        </summary>
        <form novalidate (submit)="$event.preventDefault(); create()">
          @if (templates().length > 0) {
            <label>
              <span>{{ locale.t('newsroomPanel.template') }}</span>
              <select name="template" (change)="templateId.set($any($event.target).value)">
                <option value="" [selected]="templateId() === ''">
                  {{ locale.t('newsroomPanel.noTemplate') }}
                </option>
                @for (t of templates(); track t.id) {
                  <option [value]="t.id" [selected]="t.id === templateId()">{{ t.name }}</option>
                }
              </select>
            </label>
          }
          <label>
            <span>{{ locale.t('rundown.date') }}</span>
            <input
              name="date"
              type="date"
              required
              [value]="draft().date"
              (input)="set('date', $any($event.target).value)"
            />
            @if (missing().includes('date')) {
              <small class="error" atlasProblem>{{ locale.t('rundown.invalid.date') }}</small>
            }
          </label>
          @if (template(); as t) {
            <p class="muted from-template">
              <span class="ltr">{{ t.slotTime }}</span>
              @if (t.nextDay) {
                ({{ locale.t('rundown.nextDay') }})
              }
              · <span class="ltr">{{ length(t.plannedSec) }}</span> ·
              {{ storyCount(t) }}
            </p>
          } @else {
            <label>
              <span>{{ locale.t('rundown.title') }}</span>
              <input
                name="title"
                atlasText
                required
                maxlength="200"
                autocomplete="off"
                [value]="draft().title"
                (input)="set('title', $any($event.target).value)"
              />
              @if (missing().includes('title')) {
                <small class="error" atlasProblem>{{ locale.t('rundown.invalid.title') }}</small>
              }
            </label>
            <label>
              <span>{{ locale.t('rundown.time') }}</span>
              <input
                name="time"
                type="time"
                required
                [value]="draft().time"
                (input)="set('time', $any($event.target).value)"
              />
              @if (missing().includes('time')) {
                <small class="error" atlasProblem>{{ locale.t('rundown.invalid.time') }}</small>
              }
            </label>
            <label class="check">
              <input
                name="nextDay"
                type="checkbox"
                [checked]="draft().days === 1"
                (change)="set('days', $any($event.target).checked ? 1 : 0)"
              />
              {{ locale.t('rundown.nextDay') }}
            </label>
            <label>
              <span>{{ locale.t('rundown.length') }}</span>
              <input
                name="length"
                dir="ltr"
                required
                autocomplete="off"
                [value]="draft().length"
                (input)="set('length', $any($event.target).value)"
              />
              @if (missing().includes('length')) {
                <small class="error" atlasProblem>{{ locale.t('rundown.invalid.length') }}</small>
              }
              <small class="muted">{{ locale.t('rundown.lengthHint') }}</small>
            </label>
          }
          @if (createError(); as message) {
            <p class="error" role="alert">
              <bdi>{{ message }}</bdi>
            </p>
          }
          <button class="primary" type="submit" [disabled]="busy()">
            {{ locale.t('admin.create') }}
          </button>
        </form>
      </details>
    }

    <div class="day">
      <label>
        <span>{{ locale.t('newsroomPanel.day') }}</span>
        <input
          name="day"
          type="date"
          [value]="day()"
          (change)="showDay($any($event.target).value)"
        />
      </label>
      @if (day()) {
        <button type="button" class="link all-days" (click)="showDay('')">
          {{ locale.t('newsroomPanel.allDays') }}
        </button>
      }
    </div>

    <atlas-nav-tree
      [nodes]="tree()"
      [active]="active()"
      [label]="locale.t('workbench.panels.newsroom')"
      (opened)="openNode($event)"
    />
    @if (failed()) {
      <p class="error" role="alert">
        {{ locale.t('newsroomPanel.loadError') }}
        <button type="button" class="link" (click)="load()">{{ locale.t('common.retry') }}</button>
      </p>
    } @else if (!loaded()) {
      <p class="muted">{{ locale.t('admin.loading') }}</p>
    } @else if (rundowns().length === 0) {
      <p class="muted none">
        {{ locale.t(day() ? 'newsroomPanel.noneThatDay' : 'newsroomPanel.none') }}
      </p>
    }
    @if (next()) {
      <button type="button" class="link more" [disabled]="reading()" (click)="more()">
        {{ locale.t('admin.more') }}
      </button>
    }
  `,
  styleUrl: './admin/admin-view.scss',
  styles: `
    .day {
      display: flex;
      align-items: end;
      gap: var(--spacing-size80);
      margin-block: var(--spacing-size80);
    }
    .day label {
      display: grid;
      flex: 1;
      gap: var(--spacing-size40);
      font-size: var(--font-size-body2);
      color: var(--color-fg-muted);
    }
    .more {
      margin-block-start: var(--spacing-size80);
    }
  `,
})
export class NewsroomPanel implements OnInit {
  private readonly api = inject(NewsroomService);
  private readonly editors = inject(EditorStore);
  private readonly permissions = inject(PermissionService);
  private readonly session = inject(SessionStore);
  private readonly ws = inject(WebSocketService);
  protected readonly locale = inject(LocaleService);
  protected readonly length = lengthText;

  /** UX only: Newsroom enforces `news:write`. */
  protected readonly mayWrite = computed(() => this.permissions.can('news:write'));

  protected readonly rundowns = signal<readonly Rundown[]>([]);
  protected readonly next = signal<string | undefined>(undefined);
  protected readonly loaded = signal(false);
  protected readonly failed = signal(false);
  protected readonly reading = signal(false);
  /** One broadcast day, or '' for all of them. */
  protected readonly day = signal('');

  protected readonly tree = computed<readonly NavNode[]>(() => {
    const locale = this.locale.locale();
    const days = new Map<string, NavNode[]>();
    // The list is by slot, and a slot after midnight belongs to the day before: a day's bulletins
    // are gathered under it wherever they are in the list, in the order they air.
    for (const r of this.rundowns()) {
      const row: NavNode = {
        id: 'rundown:' + r.id,
        label: `${formatWhen(locale, r.slotStart, 'time')} ${r.title}`,
        text: '',
        icon: 'codicon-list-ordered',
        decoration: this.locale.t('rundown.state.' + r.state),
      };
      days.set(r.date, [row, ...(days.get(r.date) ?? [])]);
    }
    return [
      ...VIEWS.map((v) => ({
        id: 'view:' + v.id,
        label: this.locale.t('newsroomPanel.view.' + v.id),
        icon: v.icon,
      })),
      ...[...days]
        .sort(([a], [b]) => (a < b ? 1 : -1))
        .map(([date, children]) => ({
          id: 'day:' + date,
          label: formatWhen(locale, date, 'date'),
          children,
        })),
    ];
  });
  protected readonly active = computed(() => {
    const tab = this.editors.activeTab();
    if (tab?.type === 'rundown') return 'rundown:' + tab.resourceId;
    const view = collectionLeaf(this.editors, 'newsroom/');
    return view === null ? null : 'view:' + view;
  });

  // --- a new one ------------------------------------------------------------------------------------

  protected readonly creating = signal(false);
  protected readonly busy = signal(false);
  protected readonly createError = signal<string | null>(null);
  protected readonly templates = signal<readonly RundownTemplate[]>([]);
  protected readonly templateId = signal('');
  protected readonly template = computed(() =>
    this.templates().find((t) => t.id === this.templateId()),
  );
  protected readonly draft = signal<RundownDraft>({
    title: '',
    date: today(),
    time: '',
    days: 0,
    length: '30:00',
  });
  protected readonly missing = signal<readonly DraftField[]>([]);

  private readonly heard = new Subject<void>();
  /** Counts readings, so that the answer to an earlier question never replaces a later one's. */
  private asked = 0;

  constructor() {
    effect(() => {
      const channelId = this.session.channelId();
      if (channelId) void this.ws.subscribe(`atlas.${channelId}.rundown.>`);
    });
    this.ws.events$.pipe(takeUntilDestroyed()).subscribe(({ subject, payload }) => {
      if (!/^atlas\.[^.]+\.rundown\.updated$/.test(subject)) return;
      if ((payload as { channelId?: string }).channelId !== this.session.channelId()) return;
      this.heard.next();
    });
    this.heard.pipe(debounceTime(SETTLE_MS), takeUntilDestroyed()).subscribe(() => this.load());
    this.ws.resync$.pipe(takeUntilDestroyed()).subscribe(() => this.load());
  }

  ngOnInit(): void {
    this.load();
  }

  /** As many as are on screen, so that reading again never shortens the list. */
  protected load(): void {
    const limit = Math.min(MOST, Math.max(PAGE, this.rundowns().length));
    this.read({ limit }, (items) => items);
  }

  protected more(): void {
    const after = this.next();
    if (after === undefined || this.reading()) return;
    this.read({ limit: PAGE, after }, (items) => {
      const known = new Set(this.rundowns().map((r) => r.id));
      return [...this.rundowns(), ...items.filter((r) => !known.has(r.id))];
    });
  }

  private read(
    options: { limit: number; after?: string },
    list: (items: readonly Rundown[]) => readonly Rundown[],
  ): void {
    const question = ++this.asked;
    const date = this.day();
    this.reading.set(true);
    this.api.rundowns({ ...options, ...(date ? { date } : {}) }).subscribe({
      next: (page) => {
        if (question !== this.asked) return;
        this.reading.set(false);
        this.failed.set(false);
        this.loaded.set(true);
        this.rundowns.set(list(page.items));
        this.next.set(page.nextCursor);
      },
      error: () => {
        if (question !== this.asked) return;
        this.reading.set(false);
        this.failed.set(true);
      },
    });
  }

  protected showDay(day: string): void {
    this.day.set(day);
    this.rundowns.set([]);
    this.next.set(undefined);
    this.loaded.set(false);
    this.load();
  }

  protected openNode(id: string): void {
    const view = VIEWS.find((v) => 'view:' + v.id === id);
    if (view) {
      const title = this.locale.t('newsroomPanel.view.' + view.id);
      return openCollection(this.editors, 'newsroom/' + view.id, title, view.icon);
    }
    const rundown = this.rundowns().find((r) => 'rundown:' + r.id === id);
    if (rundown) openRundown(this.editors, rundown, this.locale.locale());
  }

  protected storyCount(template: RundownTemplate): string {
    const n = template.stories.length;
    return fill(this.locale.t('rundown.stories'), { n }, this.locale.locale());
  }

  protected startCreate(): void {
    this.creating.update((open) => !open);
    if (!this.creating()) return;
    this.createError.set(null);
    // Without them the form still makes one from nothing.
    this.api.templates().subscribe({
      next: (templates) => this.templates.set(templates),
      error: () => this.templates.set([]),
    });
  }

  protected set<K extends keyof RundownDraft>(field: K, value: RundownDraft[K]): void {
    this.draft.update((d) => ({ ...d, [field]: value }));
    this.missing.update((list) => list.filter((f) => f !== field));
  }

  protected create(): void {
    if (this.busy() || !this.mayWrite()) return;
    const body = this.body();
    if (body === null) return;
    this.busy.set(true);
    this.createError.set(null);
    this.api.createRundown(body).subscribe({
      next: (rundown) => {
        this.busy.set(false);
        this.creating.set(false);
        this.draft.update((d) => ({ ...d, title: '' }));
        this.load();
        openRundown(this.editors, rundown, this.locale.locale());
      },
      error: (err: unknown) => {
        this.busy.set(false);
        const refusal = newsroomRefusal(err);
        this.createError.set(
          (refusal.kind === 'message' ? refusal.message : null) ??
            this.locale.t('newsroomPanel.createError'),
        );
      },
    });
  }

  /** What the form asks for, or null when it cannot be read, which the form then says. */
  private body(): CreateRundown | null {
    const draft = this.draft();
    const template = this.template();
    if (template) {
      if (draft.date) return { templateId: template.id, date: draft.date };
      this.missing.set(['date']);
      return null;
    }
    const read = detailsOf(draft, browserZone());
    if ('missing' in read) {
      this.missing.set(read.missing);
      return null;
    }
    return { ...read.details };
  }
}

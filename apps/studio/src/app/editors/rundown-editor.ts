import {
  CdkDrag,
  CdkDragHandle,
  CdkDragPreview,
  CdkDropList,
  CdkDropListGroup,
  type CdkDragDrop,
} from '@angular/cdk/drag-drop';
import {
  afterNextRender,
  ChangeDetectionStrategy,
  Component,
  computed,
  DestroyRef,
  effect,
  inject,
  Injector,
  input,
  signal,
  viewChild,
  type ElementRef,
  type OnInit,
} from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { debounceTime, Subject } from 'rxjs';
import { ContentText } from '../core/content-text.directive.ts';
import { Announcer } from '../core/announcer.ts';
import { Num, When } from '../core/format.pipes.ts';
import { fill, formatWhen, joinReasons } from '../core/format.ts';
import type { Rundown, RundownDetail, Story } from '../core/generated/newsroom.types.ts';
import { LocaleService } from '../core/locale.service.ts';
import { newsroomRefusal } from '../core/newsroom-refusal.ts';
import { NewsroomService } from '../core/newsroom.service.ts';
import { PermissionService } from '../core/permission.service.ts';
import { Problem } from '../core/problem.directive.ts';
import { NO_PROBLEMS, placeProblems, type Problems } from '../core/problems.ts';
import { rulesOf } from '../core/refusals.ts';
import { SessionStore } from '../core/session.store.ts';
import { WebSocketService } from '../core/websocket.service.ts';
import { browserZone } from '../core/zoned.ts';
import { openHistory } from '../panels/logs/log.model.ts';
import { EditorStore } from '../workbench/editor.store.ts';
import { EditorHeader, formId } from './editor-header.ts';
import { PersonName } from './person-name.ts';
import { RundownHandoff } from './rundown-handoff.ts';
import {
  changedDetails,
  detailsOf,
  draftOf,
  FIELD_OF,
  inOrder,
  issueKinds,
  lengthText,
  moveWithin,
  parseLength,
  putLast,
  rundownTitle,
  sameDetails,
  sameOrder,
  slotOf,
  startsOf,
  takeOut,
  type DraftField,
  type OrderChange,
  type RundownDraft,
} from './rundown.model.ts';
import { openStory } from './story.model.ts';

/** A write that lost the race is done again over what is there now, this many times at most. */
const ATTEMPTS = 4;
/** A script being written announces every paragraph: the rundown is read once for a burst of them. */
const SETTLE_MS = 300;
/** Newsroom hears of an approval when this does, and needs a moment to have taken it in. */
const MEDIA_SETTLE_MS = 1500;

/**
 * A rundown, as an editor tab (EP-38.8; newsroom.md §13h): the running order, its timing against
 * the slot, where each story stands, and the hand-off to the schedule.
 *
 * Several people work on one rundown at once, so nothing here waits for a Save that would collide.
 * The running order is saved as it is changed, one change after another; when somebody else changed
 * it first, the change is put to the new order and sent again. Only the details (title, day, slot,
 * length) are a form with a Save, over the version they were read at: a reorder by somebody else
 * does not stand in its way, and a change of the same details by somebody else is shown, never
 * written over.
 */
@Component({
  selector: 'atlas-rundown-editor',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [
    ContentText,
    CdkDrag,
    CdkDragHandle,
    CdkDragPreview,
    CdkDropList,
    CdkDropListGroup,
    EditorHeader,
    Num,
    PersonName,
    Problem,
    RundownHandoff,
    When,
  ],
  template: `
    @if (gone()) {
      <p class="state" role="alert">{{ locale.t('rundown.gone') }}</p>
    } @else if (loadError()) {
      <div class="state" role="alert">
        <p>{{ locale.t('rundown.loadError') }}</p>
        <button type="button" (click)="refresh()">{{ locale.t('common.retry') }}</button>
      </div>
    } @else if (rundown(); as r) {
      <atlas-editor-header [heading]="r.title" headingText="" [version]="r.version">
        <span
          class="tag"
          [class.success]="r.state === 'ready'"
          [class.info]="r.state === 'onair'"
          >{{ locale.t('rundown.state.' + r.state) }}</span
        >
        <span class="muted when"
          >{{ r.slotStart | when }} · <span class="ltr">{{ text(r.plannedSec) }}</span></span
        >
        @if (mayEdit()) {
          <button
            class="primary"
            type="submit"
            [attr.form]="formId"
            [disabled]="saving() || !dirty() || theirs()"
          >
            {{ saving() ? locale.t('rundown.saving') : locale.t('admin.save') }}
          </button>
          @if (dirty()) {
            <button type="button" class="discard" [disabled]="saving()" (click)="discard()">
              {{ locale.t('admin.revert') }}
            </button>
          }
        }
        @if (maySeeHistory()) {
          <button type="button" class="history" (click)="history()">
            <span class="codicon codicon-history" aria-hidden="true"></span>
            {{ locale.t('rundown.history') }}
          </button>
        }
        @if (mayDelete()) {
          <button
            type="button"
            class="danger delete"
            [disabled]="saving()"
            (click)="deleteRundown()"
          >
            {{ locale.t('rundown.delete') }}
          </button>
        }
      </atlas-editor-header>

      @if (dirty() && theirs()) {
        <p class="message warning-text theirs" role="alert">
          {{
            filled('rundown.theirs', {
              title: r.title,
              date: day(r.date),
              time: clock(r.slotStart, 'time'),
              length: text(r.plannedSec),
            })
          }}
          <button type="button" class="link" (click)="discard()">
            {{ locale.t('rundown.takeTheirs') }}
          </button>
        </p>
      }
      @if (error(); as message) {
        <p class="message error" role="alert">
          <bdi>{{ message }}</bdi>
        </p>
      }

      <details class="details" [open]="detailsOpen()">
        <summary (click)="detailsOpen.set(!detailsOpen()); $event.preventDefault()">
          {{ locale.t('rundown.details') }}
        </summary>
        <form [id]="formId" novalidate (submit)="$event.preventDefault(); save()">
          <fieldset [disabled]="!mayEdit() || saving()">
            <div class="fields">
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
                @for (m of problemsFor('title'); track m) {
                  <small class="error" atlasProblem>{{ m }}</small>
                }
              </label>
              <label>
                <span>{{ locale.t('rundown.date') }}</span>
                <input
                  name="date"
                  type="date"
                  required
                  [value]="draft().date"
                  (input)="set('date', $any($event.target).value)"
                />
                @for (m of problemsFor('date'); track m) {
                  <small class="error" atlasProblem>{{ m }}</small>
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
                @for (m of problemsFor('time'); track m) {
                  <small class="error" atlasProblem>{{ m }}</small>
                }
                <small class="muted slot">
                  @if (slot(); as at) {
                    {{ at | when }}
                  }
                  ({{ zone }})
                </small>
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
                  class="length"
                  dir="ltr"
                  required
                  autocomplete="off"
                  [value]="draft().length"
                  (input)="set('length', $any($event.target).value)"
                />
                @for (m of problemsFor('length'); track m) {
                  <small class="error" atlasProblem>{{ m }}</small>
                }
                <small class="muted">{{ locale.t('rundown.lengthHint') }}</small>
              </label>
            </div>
          </fieldset>
        </form>
      </details>

      <atlas-rundown-handoff
        [rundown]="r"
        [unsaved]="dirty() || ordering()"
        (moved)="handedOver($event)"
      />

      <section class="order" [attr.aria-label]="locale.t('rundown.order')">
        <h3>{{ locale.t('rundown.order') }}</h3>
        <p class="timing" [attr.data-fit]="fit()">
          {{ filled('rundown.stories', { n: stories().length }) }} ·
          <span class="ltr">{{ text(r.timing.totalSec) }}</span>
          {{ locale.t('rundown.of') }}
          <span class="ltr">{{ text(r.timing.plannedSec) }}</span> ·
          <strong
            [class.error]="fit() === 'over'"
            [class.warning-text]="fit() === 'under'"
            [class.success-text]="fit() === 'exact'"
            >{{ fitText() }}</strong
          >
          @if (r.timing.untimedStories > 0) {
            <span class="muted untimed">{{
              ' · ' + filled('rundown.untimed', { n: r.timing.untimedStories })
            }}</span>
          }
        </p>

        <div cdkDropListGroup class="scroll">
          <table class="running" [attr.aria-busy]="ordering()">
            <caption class="sr-only">
              {{
                locale.t('rundown.order')
              }}
            </caption>
            <thead>
              <tr>
                <th scope="col">#</th>
                <th scope="col">{{ locale.t('rundown.column.start') }}</th>
                <th scope="col">{{ locale.t('rundown.column.story') }}</th>
                <th scope="col">{{ locale.t('rundown.column.status') }}</th>
                <th scope="col">{{ locale.t('rundown.column.assignee') }}</th>
                <th scope="col">{{ locale.t('rundown.column.length') }}</th>
                <th scope="col">
                  <span class="sr-only">{{ locale.t('rundown.column.actions') }}</span>
                </th>
              </tr>
            </thead>
            <tbody
              #rows
              cdkDropList
              cdkDropListLockAxis="y"
              [cdkDropListDisabled]="!mayEdit()"
              (cdkDropListDropped)="dropped($event)"
            >
              @for (
                s of stories();
                track s.id;
                let i = $index;
                let first = $first;
                let last = $last
              ) {
                <tr
                  cdkDrag
                  [cdkDragDisabled]="!mayEdit()"
                  [attr.data-story]="s.id"
                  [class.blocked]="blocked().has(s.id)"
                >
                  <td class="seq">
                    @if (mayEdit()) {
                      <span
                        class="grip codicon codicon-gripper"
                        cdkDragHandle
                        aria-hidden="true"
                        [title]="locale.t('rundown.drag')"
                      ></span>
                    }
                    {{ i + 1 | num }}
                  </td>
                  <td class="time">
                    @if (!starts()[i]?.sure) {
                      <span class="muted" [title]="locale.t('rundown.startGuess')">≈</span>
                    }
                    {{ clock(starts()[i]?.at) }}
                  </td>
                  <td class="story">
                    <button
                      type="button"
                      class="link slug"
                      atlasText
                      [title]="named('rundown.openStory', s)"
                      (click)="open(s)"
                    >
                      {{ s.slug }}
                    </button>
                    @if (s.title) {
                      <span class="muted story-title" atlasText>{{ s.title }}</span>
                    }
                    @if (s.embargoUntil; as until) {
                      <span class="flag warning-text embargo"
                        >{{ locale.t('story.embargo') }} {{ until | when }}</span
                      >
                    }
                    @for (kind of issues(s); track kind) {
                      <span class="flag error issue">{{ locale.t('story.issue.' + kind) }}</span>
                    }
                    @if (blocked().has(s.id)) {
                      <span class="flag error stops">{{ locale.t('rundown.stops') }}</span>
                    }
                  </td>
                  <td>
                    <span
                      class="tag"
                      [class.info]="s.status === 'review' || s.status === 'onair'"
                      [class.success]="s.status === 'ready'"
                      >{{ locale.t('story.status.' + s.status) }}</span
                    >
                  </td>
                  <td class="assignee">
                    @if (s.assignee) {
                      <atlas-person [userId]="s.assignee" />
                    } @else {
                      <span class="muted">{{ locale.t('story.nobody') }}</span>
                    }
                  </td>
                  <td class="dur">
                    @if (s.durationSec !== undefined) {
                      <span class="ltr">{{ text(s.durationSec) }}</span>
                    } @else {
                      <span class="muted">{{ locale.t('story.noLength') }}</span>
                    }
                  </td>
                  <td class="row-actions">
                    @if (mayEdit()) {
                      <button
                        class="action up"
                        type="button"
                        aria-keyshortcuts="ArrowUp ArrowDown Home End"
                        [disabled]="first"
                        [title]="named('rundown.moveUp', s)"
                        [attr.aria-label]="named('rundown.moveUp', s)"
                        (click)="moveTo(s, i - 1, 'up')"
                        (keydown)="onMoveKey($event, s, i, 'up')"
                      >
                        <span class="codicon codicon-arrow-up" aria-hidden="true"></span>
                      </button>
                      <button
                        class="action down"
                        type="button"
                        aria-keyshortcuts="ArrowUp ArrowDown Home End"
                        [disabled]="last"
                        [title]="named('rundown.moveDown', s)"
                        [attr.aria-label]="named('rundown.moveDown', s)"
                        (click)="moveTo(s, i + 1, 'down')"
                        (keydown)="onMoveKey($event, s, i, 'down')"
                      >
                        <span class="codicon codicon-arrow-down" aria-hidden="true"></span>
                      </button>
                      <button
                        class="action out"
                        type="button"
                        [title]="named('rundown.takeOut', s)"
                        [attr.aria-label]="named('rundown.takeOut', s)"
                        (click)="remove(s, i)"
                      >
                        <span class="codicon codicon-close" aria-hidden="true"></span>
                      </button>
                    }
                    <span *cdkDragPreview class="drag-preview" atlasText>{{ s.slug }}</span>
                  </td>
                </tr>
              } @empty {
                <tr>
                  <td colspan="7" class="muted empty">{{ locale.t('rundown.empty') }}</td>
                </tr>
              }
            </tbody>
          </table>
        </div>

        @if (mayEdit()) {
          <form class="row new-story" (submit)="$event.preventDefault(); addNew()">
            <label>
              <span>{{ locale.t('rundown.newStory') }}</span>
              <input
                name="slug"
                atlasText
                maxlength="120"
                autocomplete="off"
                [placeholder]="locale.t('rundown.slugExample')"
                [value]="newSlug()"
                (input)="newSlug.set($any($event.target).value)"
              />
            </label>
            <label>
              <span>{{ locale.t('rundown.estimate') }}</span>
              <input
                name="estimate"
                class="length"
                dir="ltr"
                placeholder="1:30"
                autocomplete="off"
                [value]="newLength()"
                (input)="newLength.set($any($event.target).value)"
              />
              @if (newProblem(); as m) {
                <small class="error" atlasProblem>{{ m }}</small>
              }
            </label>
            <button type="submit" [disabled]="adding() || !newSlug().trim()">
              {{ locale.t('rundown.addStory') }}
            </button>
          </form>

          <details class="bring" (toggle)="bringing($any($event.target).open)">
            <summary>{{ locale.t('rundown.bringIn') }}</summary>
            @if (loose(); as list) {
              @if (list.length === 0) {
                <p class="muted">{{ locale.t('rundown.noLoose') }}</p>
              } @else {
                <ul class="list">
                  @for (s of list; track s.id) {
                    <li>
                      <span class="slug" atlasText>{{ s.slug }}</span>
                      <span class="muted">{{ locale.t('story.status.' + s.status) }}</span>
                      <button
                        type="button"
                        class="small"
                        [attr.aria-label]="named('rundown.bringOne', s)"
                        (click)="bring(s)"
                      >
                        {{ locale.t('admin.add') }}
                      </button>
                    </li>
                  }
                </ul>
              }
            } @else {
              <p class="muted">{{ locale.t('admin.loading') }}</p>
            }
          </details>
        }
      </section>
    } @else {
      <p class="state">{{ locale.t('admin.loading') }}</p>
    }
  `,
  styleUrl: './rundown-editor.scss',
})
export class RundownEditor implements OnInit {
  readonly rundownId = input.required<string>();
  readonly tabId = input.required<string>();

  private readonly api = inject(NewsroomService);
  private readonly editors = inject(EditorStore);
  private readonly permissions = inject(PermissionService);
  private readonly session = inject(SessionStore);
  private readonly ws = inject(WebSocketService);
  private readonly announcer = inject(Announcer);
  private readonly injector = inject(Injector);
  private readonly destroyRef = inject(DestroyRef);
  protected readonly locale = inject(LocaleService);
  protected readonly formId = formId();
  /** The slot is typed in this browser's zone, which is where the channel is (v0). */
  protected readonly zone = browserZone();

  /** The rundown as last read: the order, the stories and the timing on screen. */
  protected readonly rundown = signal<RundownDetail | null>(null);
  protected readonly loadError = signal(false);
  protected readonly gone = signal(false);
  protected readonly error = signal<string | null>(null);

  private readonly running = computed(() =>
    ['draft', 'ready'].includes(this.rundown()?.state ?? ''),
  );
  /** UX only: Newsroom enforces `news:write`. A rundown on air or done is nobody's to change. */
  protected readonly mayEdit = computed(() => this.running() && this.permissions.can('news:write'));
  protected readonly mayDelete = computed(
    () => this.rundown()?.state === 'draft' && this.permissions.can('news:write'),
  );
  protected readonly maySeeHistory = computed(() => this.permissions.can('logs:read'));

  // --- the details ------------------------------------------------------------------------------

  /** The rundown the form was filled from: what Save is over, and what its changes are against. */
  private readonly base = signal<Rundown | null>(null);
  protected readonly draft = signal<RundownDraft>({
    title: '',
    date: '',
    time: '',
    days: 0,
    length: '',
  });
  protected readonly dirty = computed(() => {
    const base = this.base();
    return (
      base !== null && JSON.stringify(draftOf(base, this.zone)) !== JSON.stringify(this.draft())
    );
  });
  /** Somebody else changed the same details since the form was filled. */
  protected readonly theirs = computed(() => {
    const base = this.base();
    const now = this.rundown();
    return base !== null && now !== null && !sameDetails(base, now);
  });
  protected readonly slot = computed(() => slotOf(this.draft(), this.zone));
  protected readonly saving = signal(false);
  protected readonly detailsOpen = signal(false);
  protected readonly problems = signal<Problems>(NO_PROBLEMS);

  // --- the running order --------------------------------------------------------------------------

  /** Changes of the order that Newsroom has not answered yet, oldest first. */
  private readonly changes = signal<readonly OrderChange[]>([]);
  protected readonly ordering = computed(() => this.changes().length > 0);
  private sendingOrder = false;
  /** The order on screen: the stored one with the changes on their way put to it. */
  private readonly order = computed(() =>
    this.changes().reduce<readonly string[]>(
      (ids, change) => change(ids),
      this.rundown()?.orderedStoryIds ?? [],
    ),
  );
  /** A story being brought in is not among the rundown's yet; this is where its row comes from. */
  private readonly brought = signal<readonly Story[]>([]);
  protected readonly stories = computed(() =>
    inOrder([...this.brought(), ...(this.rundown()?.stories ?? [])], this.order()),
  );
  protected readonly starts = computed(() =>
    startsOf(this.stories(), this.rundown()?.slotStart ?? ''),
  );
  protected readonly issues = issueKinds;
  protected readonly text = lengthText;

  protected readonly fit = computed<'over' | 'under' | 'exact'>(() => {
    const off = Math.round(this.rundown()?.timing.differenceSec ?? 0);
    return off === 0 ? 'exact' : off > 0 ? 'over' : 'under';
  });
  protected readonly fitText = computed(() => {
    const length = lengthText(Math.abs(this.rundown()?.timing.differenceSec ?? 0));
    return this.filled('rundown.fit.' + this.fit(), { length });
  });

  private readonly handoff = viewChild(RundownHandoff);
  protected readonly blocked = computed<ReadonlySet<string>>(
    () => this.handoff()?.blocked() ?? new Set(),
  );
  private readonly rows = viewChild<ElementRef<HTMLElement>>('rows');

  protected readonly newSlug = signal('');
  protected readonly newLength = signal('');
  protected readonly newProblem = signal<string | null>(null);
  protected readonly adding = signal(false);
  /** The stories in no rundown, read when the list is opened; null until then. */
  protected readonly loose = signal<readonly Story[] | null>(null);
  private looseOpen = false;

  // --- live -----------------------------------------------------------------------------------------

  private readonly heard = new Subject<void>();
  private readonly heardMedia = new Subject<void>();

  constructor() {
    effect(() => {
      const channelId = this.session.channelId();
      if (!channelId) return;
      void this.ws.subscribe(`atlas.${channelId}.rundown.>`);
      void this.ws.subscribe(`atlas.${channelId}.story.>`);
      void this.ws.subscribe(`atlas.${channelId}.asset.>`);
    });
    this.ws.events$
      .pipe(takeUntilDestroyed())
      .subscribe(({ subject, payload }) => this.onEvent(subject, payload));
    // A reconnect after a gap, or the poll while the socket is down.
    this.ws.resync$.pipe(takeUntilDestroyed()).subscribe(() => this.refresh());
    this.heard.pipe(debounceTime(SETTLE_MS), takeUntilDestroyed()).subscribe(() => this.refresh());
    this.heardMedia
      .pipe(debounceTime(MEDIA_SETTLE_MS), takeUntilDestroyed())
      .subscribe(() => this.refresh());
  }

  ngOnInit(): void {
    this.refresh();
  }

  private onEvent(subject: string, payload: unknown): void {
    const about = /^atlas\.[^.]+\.(rundown\.updated|story\.updated|asset)/.exec(subject)?.[1];
    if (about === undefined) return;
    const event = payload as {
      channelId?: string;
      payload?: { rundownId?: string; storyId?: string; assetId?: string };
    };
    if (event.channelId !== this.session.channelId()) return;
    const { rundownId, storyId, assetId } = event.payload ?? {};
    if (about === 'asset') {
      // Only what is in the way is known by its media: an approval takes it out of it.
      const stuck = this.stories().some((s) => s.issues?.some((i) => i.assetId === assetId));
      if (assetId !== undefined && stuck) this.heardMedia.next();
      return;
    }
    // A story that left this rundown names the one it is in now, or none: it is known by its id.
    const ours =
      rundownId === this.rundownId() ||
      (about === 'story.updated' &&
        (this.rundown()?.orderedStoryIds ?? []).includes(storyId ?? ''));
    if (ours) this.heard.next();
    if (about === 'story.updated' && this.looseOpen) this.readLoose();
  }

  // --- reading --------------------------------------------------------------------------------------

  private reading = false;
  private readAgain = false;

  /**
   * Read the rundown again, under what is on screen: an order on its way is put to whatever comes
   * back, and a reading that left before its answer is older than it, and dropped.
   */
  protected refresh(): void {
    if (this.gone()) return;
    if (this.reading) {
      this.readAgain = true;
      return;
    }
    this.reading = true;
    this.loadError.set(false);
    this.api.rundown(this.rundownId()).subscribe({
      next: (rundown) => {
        this.reading = false;
        this.adopt(rundown);
        if (!this.readAgain) return;
        this.readAgain = false;
        this.refresh();
      },
      error: (err: unknown) => {
        this.reading = false;
        if (newsroomRefusal(err).kind === 'gone') this.disappear();
        // What is on screen stays: the next event, or the poll, asks again.
        else if (this.rundown() === null) this.loadError.set(true);
      },
    });
  }

  /** A newer reading. An older one that arrives late changes nothing. */
  private adopt(rundown: RundownDetail): void {
    const shown = this.rundown();
    if (shown !== null && rundown.version < shown.version) return;
    this.rundown.set(rundown);
    this.brought.update((list) => list.filter((s) => !rundown.orderedStoryIds.includes(s.id)));
    this.editors.setTitle(this.tabId(), rundownTitle(rundown, this.locale.locale()));
    const base = this.base();
    if (base === null || !this.dirty()) this.fillForm(rundown);
    // Only the order moved: the form's changes are as good over this version.
    else if (sameDetails(base, rundown)) this.base.set(rundown);
  }

  private disappear(): void {
    this.gone.set(true);
    this.editors.setDirty(this.tabId(), false);
  }

  // --- the details ------------------------------------------------------------------------------

  private fillForm(rundown: Rundown): void {
    this.base.set(rundown);
    this.draft.set(draftOf(rundown, this.zone));
    this.problems.set(NO_PROBLEMS);
    this.editors.setDirty(this.tabId(), false);
  }

  protected set<K extends keyof RundownDraft>(field: K, value: RundownDraft[K]): void {
    this.draft.update((d) => ({ ...d, [field]: value }));
    this.editors.setDirty(this.tabId(), this.dirty());
  }

  /** The details as they are now, in place of what was typed. */
  protected discard(): void {
    const now = this.rundown();
    if (now) this.fillForm(now);
    this.error.set(null);
  }

  protected problemsFor(field: DraftField): readonly string[] {
    return this.problems().fields[field] ?? [];
  }

  protected save(): void {
    const base = this.base();
    if (!base || this.saving() || !this.mayEdit() || !this.dirty() || this.theirs()) return;
    const read = detailsOf(this.draft(), this.zone, base);
    if ('missing' in read) {
      const fields = Object.fromEntries(
        read.missing.map((f) => [f, [this.locale.t('rundown.invalid.' + f)]]),
      );
      this.problems.set({ fields, general: [] });
      this.detailsOpen.set(true);
      return;
    }
    const changes = changedDetails(base, read.details);
    // Typed another way and meaning the same ("30" for "30:00").
    if (Object.keys(changes).length === 0) return this.fillForm(base);
    this.saving.set(true);
    this.error.set(null);
    this.problems.set(NO_PROBLEMS);
    this.sendDetails(changes, base.version, 1);
  }

  private sendDetails(
    changes: ReturnType<typeof changedDetails>,
    version: number,
    attempt: number,
  ): void {
    this.api.updateRundown(this.rundownId(), { version, ...changes }).subscribe({
      next: (saved) => {
        this.saving.set(false);
        this.announcer.say(this.locale.t('editor.saved'));
        this.rundown.update((shown) => (shown ? { ...shown, ...saved } : shown));
        this.editors.setTitle(this.tabId(), rundownTitle(saved, this.locale.locale()));
        this.fillForm(saved);
        this.refresh();
      },
      error: (err: unknown) => {
        const refusal = newsroomRefusal(err);
        if (refusal.kind === 'stale' && attempt < ATTEMPTS) {
          // Newer: a reorder does not stand in the way of a new title. The same details changed by
          // somebody else do, and are then shown beside the form.
          this.api.rundown(this.rundownId()).subscribe({
            next: (now) => {
              const base = this.base();
              this.adopt(now);
              if (base && sameDetails(base, now)) {
                this.sendDetails(changes, now.version, attempt + 1);
              } else this.saving.set(false);
            },
            error: () => this.saveFailed(null),
          });
          return;
        }
        if (refusal.kind === 'gone') {
          this.saving.set(false);
          return this.disappear();
        }
        this.saveFailed(refusal.kind === 'message' ? err : null);
      },
    });
  }

  /** A reason about one field goes under it, and any other above the form. */
  private saveFailed(err: unknown): void {
    this.saving.set(false);
    const placed = placeProblems(rulesOf(err, this.locale.t('rundown.saveError')), (path) =>
      Object.hasOwn(FIELD_OF, path),
    );
    const fields: Record<string, readonly string[]> = {};
    for (const [name, reasons] of Object.entries(placed.fields)) {
      const control = FIELD_OF[name];
      if (control) fields[control] = [...(fields[control] ?? []), ...reasons];
    }
    this.problems.set({ fields, general: [] });
    if (Object.keys(fields).length > 0) this.detailsOpen.set(true);
    if (placed.general.length > 0) {
      this.error.set(joinReasons(this.locale.locale(), placed.general));
    }
    this.refresh(); // it may have gone on air meanwhile
  }

  protected deleteRundown(): void {
    const r = this.rundown();
    if (!r || this.saving() || !this.mayDelete()) return;
    if (!window.confirm(this.filled('rundown.confirmDelete', { title: r.title }))) return;
    this.saving.set(true);
    this.error.set(null);
    this.api.deleteRundown(r.id, r.version).subscribe({
      next: () => {
        this.saving.set(false);
        this.editors.setDirty(this.tabId(), false);
        this.editors.closeTab(this.tabId());
      },
      error: (err: unknown) => {
        this.saving.set(false);
        const refusal = newsroomRefusal(err);
        if (refusal.kind === 'gone') return this.disappear();
        this.error.set(
          refusal.kind === 'stale'
            ? this.locale.t('rundown.movedOn')
            : ((refusal.kind === 'message' ? refusal.message : null) ??
                this.locale.t('rundown.deleteError')),
        );
        this.refresh();
      },
    });
  }

  protected history(): void {
    openHistory(this.editors, 'rundown', this.rundownId());
  }

  protected open(story: Story): void {
    openStory(this.editors, story);
  }

  // --- the running order --------------------------------------------------------------------------

  protected dropped(event: CdkDragDrop<unknown>): void {
    const story = this.stories()[event.previousIndex];
    if (story) this.moveTo(story, event.currentIndex);
  }

  /** `button` is the one that was pressed: it keeps the focus as its row moves. */
  protected moveTo(story: Story, to: number, button?: 'up' | 'down'): void {
    if (!this.mayEdit()) return;
    const ids = this.stories().map((s) => s.id);
    const change = moveWithin(ids, story.id, to);
    if (change === null) return;
    this.changeOrder(change);
    const at = this.stories().findIndex((s) => s.id === story.id);
    this.announcer.say(
      this.filled('rundown.movedTo', { story: story.slug, n: at + 1, of: ids.length }),
    );
    if (button) this.focusRow(story.id, button);
  }

  /** On either arrow button, the arrow keys move the story too, and Home and End to the ends. */
  protected onMoveKey(event: KeyboardEvent, story: Story, at: number, button: 'up' | 'down'): void {
    const to = {
      ArrowUp: at - 1,
      ArrowDown: at + 1,
      Home: 0,
      End: this.stories().length - 1,
    }[event.key];
    if (to === undefined || event.ctrlKey || event.altKey || event.metaKey) return;
    event.preventDefault();
    this.moveTo(story, to, button);
  }

  /** Out of the rundown, and in none: the story itself stays. */
  protected remove(story: Story, at: number): void {
    if (!this.mayEdit()) return;
    this.changeOrder(takeOut(story.id));
    this.announcer.say(this.named('rundown.tookOut', story));
    const next = this.stories()[at] ?? this.stories()[at - 1];
    if (next) this.focusRow(next.id, 'out');
  }

  private changeOrder(change: OrderChange): void {
    this.error.set(null);
    this.changes.update((list) => [...list, change]);
    this.sendOrder(1);
  }

  /** One at a time: the changes made while one is on its way go together in the next. */
  private sendOrder(attempt: number): void {
    const r = this.rundown();
    const count = this.changes().length;
    if (!r || this.sendingOrder || count === 0) return;
    const ids = this.order();
    if (sameOrder(ids, r.orderedStoryIds)) {
      this.changes.set([]);
      return;
    }
    this.sendingOrder = true;
    this.api.order(r.id, r.version, ids).subscribe({
      next: (now) => {
        this.sendingOrder = false;
        this.adopt(now);
        this.changes.update((list) => list.slice(count));
        this.sendOrder(1);
      },
      error: (err: unknown) => {
        const refusal = newsroomRefusal(err);
        if (refusal.kind !== 'stale' || attempt >= ATTEMPTS) return this.orderFailed(err);
        this.api.rundown(r.id).subscribe({
          next: (now) => {
            this.sendingOrder = false;
            this.adopt(now);
            // It went on air while the story was being moved.
            if (!this.mayEdit()) this.orderFailed(err);
            else this.sendOrder(attempt + 1);
          },
          error: (e: unknown) => this.orderFailed(e),
        });
      },
    });
  }

  /** The order on screen goes back to the stored one, and the reason is said. */
  private orderFailed(err: unknown): void {
    this.sendingOrder = false;
    this.changes.set([]);
    const refusal = newsroomRefusal(err);
    if (refusal.kind === 'gone') return this.disappear();
    if (refusal.kind === 'elsewhere') {
      const story = this.brought().find((s) => s.id === refusal.storyId)?.slug ?? refusal.storyId;
      this.error.set(this.filled('rundown.elsewhere', { story }));
    } else {
      this.error.set(
        (refusal.kind === 'message' ? refusal.message : null) ??
          this.locale.t('rundown.orderError'),
      );
    }
    this.brought.set([]);
    this.refresh();
  }

  /** A moved row takes the focus with it: the browser drops it when a row changes its place. */
  private focusRow(id: string, button: 'up' | 'down' | 'out'): void {
    afterNextRender(
      {
        read: () => {
          const row = this.rows()?.nativeElement.querySelector(`tr[data-story="${id}"]`);
          const target =
            row?.querySelector<HTMLElement>(`button.${button}:not(:disabled)`) ??
            row?.querySelector<HTMLElement>('.row-actions button:not(:disabled)');
          target?.focus();
        },
      },
      { injector: this.injector },
    );
  }

  // --- stories into it ----------------------------------------------------------------------------

  protected addNew(): void {
    const r = this.rundown();
    const slug = this.newSlug().trim();
    if (!r || !slug || this.adding() || !this.mayEdit()) return;
    const typed = this.newLength().trim();
    const estDurationSec = typed === '' ? undefined : parseLength(typed);
    if (estDurationSec === null) {
      this.newProblem.set(this.locale.t('rundown.invalid.length'));
      return;
    }
    this.newProblem.set(null);
    this.adding.set(true);
    this.error.set(null);
    this.api
      .createStory({
        slug,
        rundownId: r.id,
        ...(estDurationSec !== undefined ? { estDurationSec } : {}),
      })
      .subscribe({
        next: (story) => {
          this.adding.set(false);
          this.newSlug.set('');
          this.newLength.set('');
          this.announcer.say(this.named('rundown.added', story));
          this.refresh();
        },
        error: (err: unknown) => {
          this.adding.set(false);
          const refusal = newsroomRefusal(err);
          this.error.set(
            (refusal.kind === 'message' ? refusal.message : null) ??
              this.locale.t('rundown.addError'),
          );
          this.refresh();
        },
      });
  }

  protected bringing(open: boolean): void {
    this.looseOpen = open;
    if (open) this.readLoose();
  }

  private readLoose(): void {
    this.api.stories({ rundownId: 'none', limit: 200 }).subscribe({
      next: (page) => this.loose.set(page.items.filter((s) => s.status !== 'onair')),
      error: () => {
        this.loose.set([]);
        this.error.set(this.locale.t('rundown.looseError'));
      },
    });
  }

  protected bring(story: Story): void {
    if (!this.mayEdit()) return;
    this.brought.update((list) => [...list, story]);
    this.loose.update((list) => list?.filter((s) => s.id !== story.id) ?? null);
    this.changeOrder(putLast(story.id));
    this.announcer.say(this.named('rundown.added', story));
  }

  // --- the hand-off ---------------------------------------------------------------------------------

  /** Handed over, or refused because it had moved on: either way there is a newer one. */
  protected handedOver(now: Rundown | null): void {
    if (now) this.rundown.update((shown) => (shown ? { ...shown, ...now } : shown));
    this.refresh();
  }

  // --- words ------------------------------------------------------------------------------------------

  protected filled(key: string, values: Record<string, string | number>): string {
    return fill(this.locale.t(key), values, this.locale.locale());
  }

  protected named(key: string, story: Story): string {
    return this.filled(key, { story: story.slug });
  }

  /** To the second: two short stories start within one minute. */
  protected clock(iso: string | undefined, style: 'time' | 'timeSeconds' = 'timeSeconds'): string {
    return formatWhen(this.locale.locale(), iso, style);
  }

  protected day(date: string): string {
    return formatWhen(this.locale.locale(), date, 'date');
  }
}

import {
  ChangeDetectionStrategy,
  Component,
  computed,
  effect,
  inject,
  input,
  signal,
  untracked,
  viewChild,
  type OnInit,
} from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { debounceTime, Subject } from 'rxjs';
import { ContentText } from '../core/content-text.directive.ts';
import { Announcer } from '../core/announcer.ts';
import { When } from '../core/format.pipes.ts';
import { fill } from '../core/format.ts';
import type { Presence, Rundown, Story } from '../core/generated/newsroom.types.ts';
import { LocaleService } from '../core/locale.service.ts';
import { newsroomRefusal } from '../core/newsroom-refusal.ts';
import { NewsroomService } from '../core/newsroom.service.ts';
import { PermissionService } from '../core/permission.service.ts';
import { SessionStore } from '../core/session.store.ts';
import { WebSocketService } from '../core/websocket.service.ts';
import { openHistory } from '../panels/logs/log.model.ts';
import { EditorStore } from '../workbench/editor.store.ts';
import { EditorHeader } from './editor-header.ts';
import { PersonName } from './person-name.ts';
import { openRundown, rundownTitle } from './rundown.model.ts';
import { ScriptStore } from './script.store.ts';
import { StoryDetails } from './story-details.ts';
import { StoryScript } from './story-script.ts';
import { StoryWire } from './story-wire.ts';
import { movesOf, type Move } from './story.model.ts';

/** A script being written announces every paragraph: it is read once for a burst of them. */
const SETTLE_MS = 300;
/** Newsroom hears of an approval when this does, and needs a moment to have taken it in. */
const MEDIA_SETTLE_MS = 1500;

/**
 * A story, as an editor tab (EP-38.9; newsroom.md §13i): where it stands and the next step, its
 * details, and its script.
 */
@Component({
  selector: 'atlas-story-editor',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [ContentText, EditorHeader, PersonName, StoryDetails, StoryScript, StoryWire, When],
  providers: [ScriptStore],
  template: `
    @if (gone()) {
      <p class="state" role="alert">{{ locale.t('story.gone') }}</p>
      @if (lost().length > 0) {
        <section class="lost">
          <h3>{{ locale.t('story.lost') }}</h3>
          @for (text of lost(); track $index) {
            <blockquote dir="auto" atlasText>{{ text }}</blockquote>
          }
        </section>
      }
    } @else if (loadError()) {
      <div class="state" role="alert">
        <p>{{ locale.t('story.loadError') }}</p>
        <button type="button" (click)="refresh()">{{ locale.t('common.retry') }}</button>
      </div>
    } @else if (story(); as s) {
      <atlas-editor-header [heading]="s.slug" headingText="" [version]="s.version">
        <span
          class="tag"
          [class.info]="s.status === 'review' || s.status === 'onair'"
          [class.success]="s.status === 'ready'"
          >{{ locale.t('story.status.' + s.status) }}</span
        >
        @if (rundown(); as r) {
          <button type="button" class="link in-rundown" atlasText (click)="openIt(r)">
            {{ titleOf(r) }}
          </button>
        } @else if (!s.rundownId) {
          <span class="muted">{{ locale.t('story.inNone') }}</span>
        }
        @if (mayEdit()) {
          <button
            class="primary save"
            type="submit"
            [attr.form]="details()?.formId"
            [disabled]="!detailsDirty() || details()!.saving() || details()!.theirs()"
          >
            {{ locale.t('admin.save') }}
          </button>
          @if (detailsDirty()) {
            <button type="button" class="discard" (click)="details()!.discard()">
              {{ locale.t('admin.revert') }}
            </button>
          }
        }
        @if (maySeeHistory()) {
          <button type="button" class="history" (click)="history('story')">
            <span class="codicon codicon-history" aria-hidden="true"></span>
            {{ locale.t('rundown.history') }}
          </button>
          <button type="button" class="script-history" (click)="history('script')">
            {{ locale.t('script.history') }}
          </button>
        }
        @if (mayDelete()) {
          <button type="button" class="danger delete" [disabled]="busy()" (click)="deleteStory()">
            {{ locale.t('rundown.delete') }}
          </button>
        }
      </atlas-editor-header>

      @if (error(); as message) {
        <p class="message error" role="alert">
          <bdi>{{ message }}</bdi>
        </p>
      }

      <section class="standing" [attr.aria-label]="locale.t('story.next')">
        @if (s.statusReason; as reason) {
          <p class="sent-back warning-text">
            <span class="codicon codicon-warning" aria-hidden="true"></span>
            <span
              >{{ locale.t('story.sentBack') }} <bdi atlasText>{{ reason }}</bdi></span
            >
          </p>
        }
        <div class="row facts">
          <span>
            <span class="muted">{{ locale.t('story.assignee') }}</span>
            @if (s.assignee; as who) {
              <atlas-person [userId]="who" />
              @if (s.assignedRole; as role) {
                <bdi class="muted">{{ role }}</bdi>
              }
            } @else {
              {{ locale.t('story.nobody') }}
            }
          </span>
          @if (s.dueAt; as at) {
            <span
              ><span class="muted">{{ locale.t('story.due') }}</span> {{ at | when }}</span
            >
          }
          @if (s.embargoUntil; as until) {
            <span class="warning-text embargo"
              >{{ locale.t('story.embargo') }} {{ until | when }}</span
            >
          }
        </div>
        @if (moves().length > 0) {
          <div class="row moves">
            @for (m of moves(); track m.to) {
              @if (m.back) {
                <button
                  type="button"
                  class="back"
                  [attr.aria-expanded]="goingBack()"
                  (click)="goingBack.set(!goingBack())"
                >
                  {{ locale.t('story.move.back') }}
                </button>
              } @else {
                <button
                  type="button"
                  class="primary move"
                  [attr.data-to]="m.to"
                  [disabled]="busy() || script.unsaved()"
                  [attr.aria-describedby]="script.unsaved() ? waitId : null"
                  (click)="move(m)"
                >
                  {{ locale.t('story.move.' + m.to) }}
                </button>
              }
            }
            @if (script.unsaved()) {
              <span class="muted" [id]="waitId">{{
                locale.t(script.stuck() ? 'story.settle' : 'story.wait')
              }}</span>
            }
          </div>
          @if (goingBack() && backMove(); as m) {
            <form class="reason" (submit)="$event.preventDefault(); move(m)">
              <label>
                <span>{{ locale.t('story.reason') }}</span>
                <textarea
                  name="reason"
                  atlasText
                  rows="2"
                  dir="auto"
                  maxlength="1000"
                  [value]="reason()"
                  (input)="reason.set($any($event.target).value)"
                ></textarea>
              </label>
              <button type="submit" class="confirm-back" [disabled]="busy() || !reason().trim()">
                {{ locale.t('story.confirmBack') }}
              </button>
            </form>
          }
        }
      </section>

      <details class="details" [open]="detailsOpen()">
        <summary (click)="detailsOpen.set(!detailsOpen()); $event.preventDefault()">
          {{ locale.t('story.details') }}
        </summary>
        <atlas-story-details
          [story]="s"
          [editable]="mayEdit()"
          (saved)="adopt($event)"
          (outdated)="refresh()"
        />
      </details>

      @if (s.wireId; as wireId) {
        <atlas-story-wire class="from-wire" [wireId]="wireId" />
      }

      <atlas-story-script [mayWrite]="mayWrite()" [estimateSec]="s.estDurationSec" />
    } @else {
      <p class="state">{{ locale.t('admin.loading') }}</p>
    }
  `,
  styleUrl: './story-editor.scss',
})
export class StoryEditor implements OnInit {
  readonly storyId = input.required<string>();
  readonly tabId = input.required<string>();

  private readonly api = inject(NewsroomService);
  private readonly editors = inject(EditorStore);
  private readonly permissions = inject(PermissionService);
  private readonly session = inject(SessionStore);
  private readonly ws = inject(WebSocketService);
  private readonly announcer = inject(Announcer);
  protected readonly script = inject(ScriptStore);
  protected readonly locale = inject(LocaleService);

  protected readonly story = signal<Story | null>(null);
  /** The rundown it is in, for its name. */
  protected readonly rundown = signal<Rundown | null>(null);
  protected readonly loadError = signal(false);
  private readonly deleted = signal(false);
  protected readonly gone = computed(() => this.deleted() || this.script.gone());
  /** What was typed in a story that somebody deleted: it is still here to be copied. */
  protected readonly lost = computed(() =>
    this.script
      .rows()
      .filter((r) => r.state !== 'saved' && r.draft.text.trim() !== '')
      .map((r) => r.draft.text),
  );
  protected readonly error = signal<string | null>(null);
  protected readonly busy = signal(false);

  /** UX only: Newsroom enforces `news:write` and `news:approve`. */
  protected readonly mayWrite = computed(() => this.permissions.can('news:write'));
  protected readonly mayEdit = computed(
    () => this.mayWrite() && this.story()?.status !== 'onair' && this.story() !== null,
  );
  protected readonly mayDelete = this.mayEdit;
  protected readonly maySeeHistory = computed(() => this.permissions.can('logs:read'));

  protected readonly moves = computed(() =>
    movesOf(this.story()?.status ?? 'onair', {
      write: this.mayWrite(),
      approve: this.permissions.can('news:approve'),
    }),
  );
  protected readonly backMove = computed(() => this.moves().find((m) => m.back));
  protected readonly goingBack = signal(false);
  protected readonly reason = signal('');
  private static waits = 0;
  protected readonly waitId = `atlas-story-wait-${++StoryEditor.waits}`;

  protected readonly details = viewChild(StoryDetails);
  protected readonly detailsOpen = signal(false);
  protected readonly detailsDirty = computed(() => this.details()?.dirty() ?? false);

  private readonly heard = new Subject<void>();
  private readonly heardMedia = new Subject<void>();

  constructor() {
    effect(() => {
      const channelId = this.session.channelId();
      if (!channelId) return;
      void this.ws.subscribe(`atlas.${channelId}.story.>`);
      void this.ws.subscribe(`live.${channelId}.story.presence`);
      void this.ws.subscribe(`atlas.${channelId}.asset.>`);
    });
    // What closing the tab would lose: the form, what the script cannot save by itself, and what was
    // typed in a story that is deleted by now.
    effect(() => {
      const dirty = this.gone()
        ? this.lost().length > 0
        : this.detailsDirty() || this.script.stuck();
      untracked(() => this.editors.setDirty(this.tabId(), dirty));
    });
    this.ws.events$
      .pipe(takeUntilDestroyed())
      .subscribe(({ subject, payload }) => this.onEvent(subject, payload));
    this.ws.resync$.pipe(takeUntilDestroyed()).subscribe(() => this.refreshAll());
    this.heard.pipe(debounceTime(SETTLE_MS), takeUntilDestroyed()).subscribe(() => {
      this.refreshAll();
    });
    this.heardMedia.pipe(debounceTime(MEDIA_SETTLE_MS), takeUntilDestroyed()).subscribe(() => {
      this.refreshAll();
    });
  }

  ngOnInit(): void {
    this.refresh();
    this.script.open(this.storyId());
  }

  private onEvent(subject: string, payload: unknown): void {
    const about = /^(atlas|live)\.[^.]+\.(story|asset)\.([a-z-]+)$/.exec(subject);
    if (about === null) return;
    const event = payload as {
      channelId?: string;
      payload?: { storyId?: string; assetId?: string; present?: Presence[] };
    };
    if (event.channelId !== this.session.channelId()) return;
    const said = event.payload ?? {};
    if (about[2] === 'asset') {
      const ours = this.script.rows().some((r) => r.draft.assetId === said.assetId);
      if (said.assetId !== undefined && ours) this.heardMedia.next();
    } else if (said.storyId !== this.storyId()) return;
    else if (about[3] === 'presence') this.script.hear(said.present ?? []);
    else this.heard.next();
  }

  // --- reading ------------------------------------------------------------------------------------

  private refreshAll(): void {
    this.refresh();
    this.script.load();
  }

  protected refresh(): void {
    if (this.gone()) return;
    this.loadError.set(false);
    this.api.story(this.storyId()).subscribe({
      next: (story) => this.adopt(story),
      error: (err: unknown) => {
        if (newsroomRefusal(err).kind === 'gone') this.deleted.set(true);
        // What is on screen stays: the next event, or the poll, asks again.
        else if (this.story() === null) this.loadError.set(true);
      },
    });
  }

  /** A newer reading. An older one that arrives late changes nothing. */
  protected adopt(story: Story): void {
    const shown = this.story();
    if (shown !== null && story.version < shown.version) return;
    if (shown?.status !== story.status) this.goingBack.set(false);
    this.story.set(story);
    this.editors.setTitle(this.tabId(), story.slug);
    this.nameRundown(story.rundownId);
  }

  private nameRundown(id: string | undefined): void {
    if (id === undefined) return this.rundown.set(null);
    if (id === this.rundown()?.id) return;
    this.rundown.set(null);
    this.api.rundown(id).subscribe({
      next: (rundown) => {
        if (this.story()?.rundownId === rundown.id) this.rundown.set(rundown);
      },
      // Its name only.
      error: () => undefined,
    });
  }

  // --- where it stands ----------------------------------------------------------------------------

  protected move(m: Move): void {
    const s = this.story();
    const reason = this.reason().trim();
    if (!s || this.busy() || (m.back ? reason === '' : this.script.unsaved())) return;
    const read = this.script.script()?.version ?? 0;
    this.busy.set(true);
    this.error.set(null);
    this.api
      .moveStory(s.id, {
        version: s.version,
        to: m.to,
        ...(m.back ? { reason } : {}),
        ...(m.to === 'ready' && read > 0 ? { scriptVersion: read } : {}),
      })
      .subscribe({
        next: (story) => {
          this.busy.set(false);
          this.reason.set('');
          this.adopt(story);
          this.script.load(); // closed now, or open again
          const status = this.locale.t('story.status.' + story.status);
          this.announcer.say(this.filled('story.movedTo', { story: story.slug, status }));
        },
        error: (err: unknown) => {
          this.busy.set(false);
          const refusal = newsroomRefusal(err);
          if (refusal.kind === 'gone') return this.deleted.set(true);
          this.error.set(
            refusal.kind === 'script'
              ? this.locale.t('story.scriptMoved')
              : refusal.kind === 'stale'
                ? this.locale.t('story.stale')
                : ((refusal.kind === 'message' ? refusal.message : null) ??
                  this.locale.t('story.moveError')),
          );
          this.refreshAll();
        },
      });
  }

  // --- and the rest -------------------------------------------------------------------------------

  protected deleteStory(): void {
    const s = this.story();
    if (!s || this.busy() || !this.mayDelete()) return;
    if (!window.confirm(this.filled('story.confirmDelete', { story: s.slug }))) return;
    this.busy.set(true);
    this.error.set(null);
    this.api.deleteStory(s.id, s.version).subscribe({
      next: () => {
        this.busy.set(false);
        this.deleted.set(true);
        this.editors.setDirty(this.tabId(), false);
        this.editors.closeTab(this.tabId());
      },
      error: (err: unknown) => {
        this.busy.set(false);
        const refusal = newsroomRefusal(err);
        if (refusal.kind === 'gone') return this.deleted.set(true);
        this.error.set(
          refusal.kind === 'stale'
            ? this.locale.t('story.notDeleted')
            : ((refusal.kind === 'message' ? refusal.message : null) ??
                this.locale.t('story.deleteError')),
        );
        this.refresh();
      },
    });
  }

  protected history(of: 'story' | 'script'): void {
    openHistory(this.editors, of, this.storyId());
  }

  protected titleOf(r: Rundown): string {
    return rundownTitle(r, this.locale.locale());
  }

  protected openIt(r: Rundown): void {
    openRundown(this.editors, r, this.locale.locale());
  }

  protected filled(key: string, values: Record<string, string | number>): string {
    return fill(this.locale.t(key), values, this.locale.locale());
  }
}

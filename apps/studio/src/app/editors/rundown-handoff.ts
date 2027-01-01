import {
  ChangeDetectionStrategy,
  Component,
  computed,
  effect,
  inject,
  input,
  output,
  signal,
  untracked,
} from '@angular/core';
import { Announcer } from '../core/announcer.ts';
import { When } from '../core/format.pipes.ts';
import { fill, formatWhen } from '../core/format.ts';
import type { HandoffProblem, Rundown, RundownDetail } from '../core/generated/newsroom.types.ts';
import { LocaleService } from '../core/locale.service.ts';
import { newsroomRefusal } from '../core/newsroom-refusal.ts';
import { NewsroomService } from '../core/newsroom.service.ts';
import { PermissionService } from '../core/permission.service.ts';
import { EditorStore } from '../workbench/editor.store.ts';
import { PersonName } from './person-name.ts';
import { stillStands } from './rundown.model.ts';

/**
 * Handing a bulletin to the schedule, in the rundown editor (EP-38.8; newsroom.md §6.1).
 *
 * It hands over what is STORED, at the version on screen, so not while there are unsaved details.
 * Newsroom refuses with everything in the way at once: each is a line here, and `blocked` lets the
 * running order mark the stories.
 *
 * The answer to a hand-off says only that it is on its way. Scheduling's own answer arrives as a new
 * version of the rundown, which is how this component hears that it was placed, or why not. What
 * was placed stays in the schedule while a later hand-off waits or is refused, and both are shown.
 *
 * Whoever reads the rundown sees where it stands; the button is for whoever holds `news:send`.
 */
@Component({
  selector: 'atlas-rundown-handoff',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [PersonName, When],
  template: `
    <section class="handoff" [attr.aria-label]="locale.t('handoff.title')">
      <h3>{{ locale.t('handoff.title') }}</h3>

      @if (handoff(); as h) {
        <p class="line standing" [attr.data-state]="h.state">
          <span
            class="tag"
            [class.info]="h.state === 'sent'"
            [class.success]="h.state === 'placed'"
            [class.danger]="h.state === 'refused'"
            [class.warning]="h.state === 'removed'"
            >{{ locale.t('handoff.state.' + h.state) }}</span
          >
          <span>{{ standing() }}</span>
          <span class="muted">
            {{ h.at | when }} · {{ locale.t('history.by') }} <atlas-person [userId]="h.by" />
          </span>
        </p>
        @if (h.placed; as p) {
          <p class="line placed">
            {{
              filled(h.state === 'placed' ? 'handoff.placedAt' : 'handoff.stillPlaced', {
                start: clock(p.start),
                end: clock(p.end),
              })
            }}
            @if (maySeeSchedule()) {
              <button type="button" class="link open-schedule" (click)="openSchedule(p.scheduleId)">
                {{ locale.t('handoff.openSchedule') }}
              </button>
            }
          </p>
        }
        @if (h.changed) {
          <p class="line warning-text changed">
            <span class="codicon codicon-warning" aria-hidden="true"></span>
            {{ locale.t('handoff.changed') }}
          </p>
        }
      } @else {
        <p class="line muted none">{{ locale.t('handoff.none') }}</p>
      }

      @if (maySend() && open()) {
        <p class="line">
          <button
            type="button"
            class="hand-over"
            [disabled]="busy() || waitingFor() !== null"
            [attr.aria-describedby]="waitingFor() ? hintId : null"
            (click)="handOver()"
          >
            {{
              locale.t(
                busy() ? 'handoff.sending' : handoff() ? 'handoff.sendAgain' : 'handoff.send'
              )
            }}
          </button>
          @if (waitingFor(); as why) {
            <span class="muted hint" [id]="hintId">{{ locale.t(why) }}</span>
          }
        </p>
      }

      @if (shownProblems(); as list) {
        <div class="refusal" role="alert">
          <p>{{ locale.t('handoff.refused') }}</p>
          <ul>
            @for (line of lines(list); track $index) {
              <li>{{ line }}</li>
            }
          </ul>
        </div>
      }
      @if (error(); as message) {
        <p class="line error" role="alert">
          <bdi>{{ message }}</bdi>
        </p>
      }
    </section>
  `,
  styles: `
    .handoff {
      margin-block: var(--spacing-size120);
      padding: var(--spacing-size80) var(--spacing-size120);
      border: var(--size-stroke) solid var(--color-border);
      border-radius: var(--radius-small);
    }
    h3 {
      margin: 0 0 var(--spacing-size80);
    }
    .line {
      display: flex;
      flex-wrap: wrap;
      align-items: baseline;
      gap: var(--spacing-size40) var(--spacing-size80);
      margin: var(--spacing-size80) 0 0;
    }
    .changed {
      flex-wrap: nowrap;
    }
    .muted {
      color: var(--color-fg-muted);
      font-size: var(--font-size-body2);
    }
    .refusal {
      margin-block-start: var(--spacing-size80);
      padding: var(--spacing-size80) var(--spacing-size120);
      border: var(--size-stroke) solid var(--color-danger-border);
      border-radius: var(--radius-small);
      background: var(--color-danger-bg);
    }
    .refusal p {
      margin: 0;
      font-weight: 600;
    }
    .refusal ul {
      margin: var(--spacing-size80) 0 0;
      padding-inline-start: var(--spacing-size160);
      overflow-wrap: anywhere;
    }
  `,
})
export class RundownHandoff {
  /** The rundown as stored: its version is the one that is handed over. */
  readonly rundown = input.required<RundownDetail>();
  /** There is something on screen that is not in it yet. */
  readonly unsaved = input(false);
  /** It was handed over, or found to have changed: the rundown is to be read again. */
  readonly moved = output<Rundown | null>();

  private readonly api = inject(NewsroomService);
  private readonly permissions = inject(PermissionService);
  private readonly editors = inject(EditorStore);
  private readonly announcer = inject(Announcer);
  protected readonly locale = inject(LocaleService);

  /** UX only: Newsroom enforces `news:send`, for this channel. */
  protected readonly maySend = computed(() => this.permissions.can('news:send'));
  protected readonly maySeeSchedule = computed(() => this.permissions.can('schedule:read'));
  protected readonly handoff = computed(() => this.rundown().handoff);
  /** Once it is on air there is nothing to hand over. */
  protected readonly open = computed(() => ['draft', 'ready'].includes(this.rundown().state));

  protected readonly busy = signal(false);
  protected readonly error = signal<string | null>(null);
  /** What was in the way, and the version it was about: it says nothing of a later one. */
  private readonly refusal = signal<{
    version: number;
    problems: readonly HandoffProblem[];
  } | null>(null);
  protected readonly shownProblems = computed(() => {
    const r = this.refusal();
    const { version, stories } = this.rundown();
    if (r === null || r.version !== version) return null;
    const left = r.problems.filter((p) => stillStands(p, stories));
    return left.length > 0 ? left : null;
  });
  /** The stories that keep the bulletin out of the schedule, as the last answer named them. */
  readonly blocked = computed<ReadonlySet<string>>(
    () => new Set((this.shownProblems() ?? []).flatMap((p) => p.storyId ?? [])),
  );

  private static hints = 0;
  protected readonly hintId = `atlas-handoff-hint-${++RundownHandoff.hints}`;

  protected readonly waitingFor = computed(() => {
    if (this.unsaved()) return 'handoff.saveFirst';
    if (this.rundown().orderedStoryIds.length === 0) return 'handoff.noStories';
    return null;
  });

  /** One line on where the last hand-off stands. */
  protected readonly standing = computed(() => {
    const h = this.handoff();
    if (!h) return '';
    const date = this.day(h.date ?? this.rundown().date);
    if (h.state === 'refused') {
      return this.filled('handoff.reason.' + (h.reason ?? 'unknown'), { date });
    }
    return this.filled('handoff.standing.' + h.state, { date });
  });

  /** The answer came while the rundown was open: said, since nothing moves the focus. */
  private heard: { id: string; state: string | undefined } | null = null;
  private readonly said = effect(() => {
    const { id, handoff } = this.rundown();
    const text = this.standing();
    untracked(() => {
      const before = this.heard;
      this.heard = { id, state: handoff?.state };
      const answered = before?.id === id && before.state === 'sent' && handoff?.state !== 'sent';
      if (answered && handoff) this.announcer.say(text);
    });
  });

  protected handOver(): void {
    if (this.busy() || this.waitingFor() !== null || !this.maySend()) return;
    const { id, version } = this.rundown();
    this.busy.set(true);
    this.error.set(null);
    this.refusal.set(null);
    this.api.handOff(id, version).subscribe({
      next: (rundown) => {
        this.busy.set(false);
        this.announcer.say(this.locale.t('handoff.standing.sent'));
        this.moved.emit(rundown);
      },
      error: (err: unknown) => {
        this.busy.set(false);
        const refusal = newsroomRefusal(err);
        if (refusal.kind === 'problems') {
          this.refusal.set({ version, problems: refusal.problems });
          return;
        }
        if (refusal.kind === 'stale') this.error.set(this.locale.t('handoff.stale'));
        else if (refusal.kind === 'message' && refusal.message) this.error.set(refusal.message);
        else this.error.set(this.locale.t('handoff.error'));
        this.moved.emit(null);
      },
    });
  }

  protected openSchedule(scheduleId: string): void {
    this.editors.open({
      type: 'schedule',
      resourceId: scheduleId,
      title: `${this.locale.t('schedulePanel.tabPrefix')} ${this.day(this.rundown().date)}`,
    });
  }

  /** Each problem as a sentence that names its story. */
  protected lines(problems: readonly HandoffProblem[]): string[] {
    return problems.map((p) => {
      const about = this.rundown().stories.find((s) => s.id === p.storyId);
      const story = about?.slug ?? p.storyId ?? '';
      switch (p.kind) {
        case 'not-ready':
          return this.filled('handoff.problem.notReady', {
            story,
            status: this.locale.t('story.status.' + (about?.status ?? p.status ?? 'writing')),
          });
        case 'embargoed':
          return this.filled('handoff.problem.embargoed', {
            story,
            until: p.embargoUntil ? formatWhen(this.locale.locale(), p.embargoUntil) : '',
          });
        case 'clip':
          return this.filled('handoff.problem.clip', {
            story,
            issue: this.locale.t('story.issue.' + (p.issue?.kind ?? 'not-approved')),
          });
        case 'past-slot':
          return this.filled('handoff.problem.pastSlot', { story });
        case 'too-many-clips':
          return this.filled('handoff.problem.tooManyClips', { most: p.most ?? 0 });
        case 'no-stories':
          return this.locale.t('handoff.noStories');
      }
    });
  }

  protected filled(key: string, values: Record<string, string | number>): string {
    return fill(this.locale.t(key), values, this.locale.locale());
  }

  protected clock(iso: string): string {
    return formatWhen(this.locale.locale(), iso, 'time');
  }

  private day(date: string): string {
    return formatWhen(this.locale.locale(), date, 'date');
  }
}

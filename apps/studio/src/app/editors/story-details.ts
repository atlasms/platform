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
import { ContentText } from '../core/content-text.directive.ts';
import { Announcer } from '../core/announcer.ts';
import { When } from '../core/format.pipes.ts';
import { joinReasons } from '../core/format.ts';
import type { Story, UpdateStory } from '../core/generated/newsroom.types.ts';
import { LocaleService } from '../core/locale.service.ts';
import { NamesStore } from '../core/names.store.ts';
import { newsroomRefusal } from '../core/newsroom-refusal.ts';
import { NewsroomService } from '../core/newsroom.service.ts';
import { Problem } from '../core/problem.directive.ts';
import { NO_PROBLEMS, placeProblems, type Problems } from '../core/problems.ts';
import { rulesOf } from '../core/refusals.ts';
import { SessionStore } from '../core/session.store.ts';
import { browserZone } from '../core/zoned.ts';
import { formId } from './editor-header.ts';
import { PersonName } from './person-name.ts';
import { lengthText } from './rundown.model.ts';
import {
  sameStoryDetails,
  sameStoryDraft,
  STORY_FIELD_OF,
  storyChanges,
  storyDraftOf,
  type StoryDraft,
  type StoryField,
} from './story.model.ts';

/** A save that lost the race is done again over what is there now, this many times at most. */
const ATTEMPTS = 4;
const EMPTY: StoryDraft = {
  slug: '',
  title: '',
  estimate: '',
  assignee: '',
  role: '',
  dueAt: '',
  embargoUntil: '',
};

/**
 * What a story is called, who has it, when it is due and what holds it back (EP-38.9): a form over
 * the story it was filled from. A change of something else (its status, its rundown) does not stand
 * in its way; the same details changed by somebody else are shown, and never written over.
 *
 * A person is chosen by name where names may be read, and by id where they may not.
 */
@Component({
  selector: 'atlas-story-details',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [ContentText, PersonName, Problem, When],
  template: `
    @if (dirty() && theirs()) {
      <div class="theirs warning-text" role="alert">
        <p>{{ locale.t('story.theirs') }}</p>
        <dl>
          <dt>{{ locale.t('story.slug') }}</dt>
          <dd atlasText>{{ story().slug }}</dd>
          @if (story().title; as title) {
            <dt>{{ locale.t('story.title') }}</dt>
            <dd atlasText>{{ title }}</dd>
          }
          @if (story().estDurationSec; as sec) {
            <dt>{{ locale.t('story.estimate') }}</dt>
            <dd class="ltr">{{ length(sec) }}</dd>
          }
          <dt>{{ locale.t('story.assignee') }}</dt>
          <dd>
            @if (story().assignee; as who) {
              <atlas-person [userId]="who" /> <bdi>{{ story().assignedRole }}</bdi>
            } @else {
              {{ locale.t('story.nobody') }}
            }
          </dd>
          @if (story().dueAt; as at) {
            <dt>{{ locale.t('story.due') }}</dt>
            <dd>{{ at | when }}</dd>
          }
          @if (story().embargoUntil; as at) {
            <dt>{{ locale.t('story.embargo') }}</dt>
            <dd>{{ at | when }}</dd>
          }
        </dl>
        <button type="button" class="link take" (click)="discard()">
          {{ locale.t('rundown.takeTheirs') }}
        </button>
      </div>
    }
    @if (error(); as message) {
      <p class="error" role="alert">
        <bdi>{{ message }}</bdi>
      </p>
    }
    <form [id]="formId" novalidate (submit)="$event.preventDefault(); save()">
      <fieldset [disabled]="!editable() || saving()">
        <div class="fields">
          <label>
            <span>{{ locale.t('story.slug') }}</span>
            <input
              name="slug"
              atlasText
              required
              maxlength="120"
              autocomplete="off"
              [value]="draft().slug"
              (input)="set('slug', $any($event.target).value)"
            />
            @for (m of problemsFor('slug'); track m) {
              <small class="error" atlasProblem>{{ m }}</small>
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
              [value]="draft().title"
              (input)="set('title', $any($event.target).value)"
            />
            @for (m of problemsFor('title'); track m) {
              <small class="error" atlasProblem>{{ m }}</small>
            }
          </label>
          <label>
            <span>{{ locale.t('story.estimate') }}</span>
            <input
              name="estimate"
              class="length"
              dir="ltr"
              placeholder="1:30"
              autocomplete="off"
              [value]="draft().estimate"
              (input)="set('estimate', $any($event.target).value)"
            />
            @for (m of problemsFor('estimate'); track m) {
              <small class="error" atlasProblem>{{ m }}</small>
            }
          </label>
          <div class="field">
            <label [attr.for]="assigneeId">{{ locale.t('story.assignee') }}</label>
            @if (names.people().length > 0) {
              <select
                name="assignee"
                [id]="assigneeId"
                (change)="set('assignee', $any($event.target).value)"
              >
                <option value="" [selected]="draft().assignee === ''">
                  {{ locale.t('story.nobody') }}
                </option>
                @if (draft().assignee && names.nameOf(draft().assignee) === null) {
                  <option [value]="draft().assignee" selected>{{ draft().assignee }}</option>
                }
                @for (p of names.people(); track p.id) {
                  <option [value]="p.id" [selected]="p.id === draft().assignee">
                    {{ p.name }}
                  </option>
                }
              </select>
            } @else {
              <input
                name="assignee"
                dir="ltr"
                autocomplete="off"
                [id]="assigneeId"
                [placeholder]="locale.t('story.nobody')"
                [value]="draft().assignee"
                (input)="set('assignee', $any($event.target).value)"
              />
            }
            @for (m of problemsFor('assignee'); track m) {
              <small class="error" atlasProblem>{{ m }}</small>
            }
            @if (!names.isMe(draft().assignee)) {
              <button type="button" class="small mine" (click)="takeIt()">
                {{ locale.t('story.takeIt') }}
              </button>
            } @else {
              <small class="muted">{{ locale.t('story.withYou') }}</small>
            }
          </div>
          <label>
            <span>{{ locale.t('story.role') }}</span>
            <input
              name="role"
              maxlength="60"
              autocomplete="off"
              [placeholder]="locale.t('story.roleExample')"
              [disabled]="draft().assignee.trim() === ''"
              [value]="draft().role"
              (input)="set('role', $any($event.target).value)"
            />
            @for (m of problemsFor('role'); track m) {
              <small class="error" atlasProblem>{{ m }}</small>
            }
          </label>
          <label>
            <span>{{ locale.t('story.due') }}</span>
            <input
              name="dueAt"
              type="datetime-local"
              [value]="draft().dueAt"
              (input)="set('dueAt', $any($event.target).value)"
            />
            @for (m of problemsFor('dueAt'); track m) {
              <small class="error" atlasProblem>{{ m }}</small>
            }
          </label>
          <label>
            <span>{{ locale.t('story.embargo') }}</span>
            <input
              name="embargoUntil"
              type="datetime-local"
              [value]="draft().embargoUntil"
              (input)="set('embargoUntil', $any($event.target).value)"
            />
            @for (m of problemsFor('embargoUntil'); track m) {
              <small class="error" atlasProblem>{{ m }}</small>
            }
            <small class="muted">{{ locale.t('story.embargoHint') }}</small>
          </label>
        </div>
      </fieldset>
    </form>
  `,
  styles: `
    :host {
      display: block;
      max-inline-size: 40rem;
      padding-block-start: var(--spacing-size80);
    }
    fieldset {
      min-inline-size: 0;
      margin: 0;
      padding: 0;
      border: 0;
    }
    .length {
      inline-size: 7rem;
    }
    .mine {
      justify-self: start;
    }
    .muted {
      color: var(--color-fg-muted);
      font-size: var(--font-size-body2);
    }
    .theirs p {
      margin: 0;
    }
    dl {
      display: grid;
      grid-template-columns: auto 1fr;
      gap: 2px var(--spacing-size120);
      margin: var(--spacing-size80) 0;
    }
    dd {
      margin: 0;
      overflow-wrap: anywhere;
    }
  `,
})
export class StoryDetails {
  /** The story as stored. */
  readonly story = input.required<Story>();
  /** UX only: Newsroom enforces `news:write`. */
  readonly editable = input(false);
  /** It was saved: the story as it is now. */
  readonly saved = output<Story>();
  /** A save was refused: what is on screen may be out of date. */
  readonly outdated = output<void>();

  private readonly api = inject(NewsroomService);
  private readonly session = inject(SessionStore);
  private readonly announcer = inject(Announcer);
  protected readonly names = inject(NamesStore);
  protected readonly locale = inject(LocaleService);
  readonly formId = formId();
  protected readonly assigneeId = `${this.formId}-assignee`;
  private readonly zone = browserZone();
  protected readonly length = lengthText;

  /** The story the form was filled from: what Save is over, and what its changes are against. */
  private readonly base = signal<Story | null>(null);
  protected readonly draft = signal<StoryDraft>(EMPTY);
  readonly dirty = computed(() => {
    const base = this.base();
    return base !== null && !sameStoryDraft(storyDraftOf(base, this.zone), this.draft());
  });
  /** Somebody else changed the same details since the form was filled. */
  readonly theirs = computed(() => {
    const base = this.base();
    return base !== null && !sameStoryDetails(base, this.story());
  });
  readonly saving = signal(false);
  protected readonly error = signal<string | null>(null);
  protected readonly problems = signal<Problems>(NO_PROBLEMS);

  constructor() {
    this.names.load();
    effect(() => {
      const story = this.story();
      untracked(() => {
        const base = this.base();
        if (base === null || base.id !== story.id || !this.dirty()) this.fill(story);
        // Something else of it moved: what was typed is as good over this version.
        else if (sameStoryDetails(base, story)) this.base.set(story);
      });
    });
  }

  private fill(story: Story): void {
    this.base.set(story);
    this.draft.set(storyDraftOf(story, this.zone));
    this.problems.set(NO_PROBLEMS);
  }

  protected set(field: StoryField, value: string): void {
    this.draft.update((d) => ({ ...d, [field]: value }));
  }

  protected takeIt(): void {
    this.set('assignee', this.session.userId() ?? '');
  }

  protected problemsFor(field: StoryField): readonly string[] {
    return this.problems().fields[field] ?? [];
  }

  /** The details as they are now, in place of what was typed. */
  discard(): void {
    this.fill(this.story());
    this.error.set(null);
  }

  save(): void {
    const base = this.base();
    if (!base || this.saving() || !this.editable() || !this.dirty() || this.theirs()) return;
    const read = storyChanges(base, this.draft(), this.zone);
    if ('invalid' in read) {
      const fields = Object.fromEntries(
        read.invalid.map((f) => [f, [this.locale.t('story.invalid.' + f)]]),
      );
      this.problems.set({ fields, general: [] });
      return;
    }
    // Typed another way and meaning the same.
    if (Object.keys(read.changes).length === 0) return this.fill(base);
    this.saving.set(true);
    this.error.set(null);
    this.problems.set(NO_PROBLEMS);
    this.send(read.changes, base, 1);
  }

  private send(changes: Omit<UpdateStory, 'version'>, over: Story, attempt: number): void {
    this.api.updateStory(over.id, { version: over.version, ...changes }).subscribe({
      next: (story) => {
        this.saving.set(false);
        this.announcer.say(this.locale.t('editor.saved'));
        this.fill(story);
        this.saved.emit(story);
      },
      error: (err: unknown) => {
        const refusal = newsroomRefusal(err);
        if (refusal.kind === 'stale' && attempt < ATTEMPTS)
          return this.again(changes, over, attempt);
        this.refused(refusal.kind === 'message' ? err : null);
      },
    });
  }

  /** Newer: over that one, unless somebody else changed these very details. Those are shown. */
  private again(changes: Omit<UpdateStory, 'version'>, over: Story, attempt: number): void {
    this.api.story(over.id).subscribe({
      next: (now) => {
        if (sameStoryDetails(over, now)) return this.send(changes, now, attempt + 1);
        this.saving.set(false);
        this.outdated.emit();
      },
      error: () => this.refused(null),
    });
  }

  /** A reason about one field goes under it, and any other above the form. */
  private refused(err: unknown): void {
    this.saving.set(false);
    const placed = placeProblems(rulesOf(err, this.locale.t('story.saveError')), (path) =>
      Object.hasOwn(STORY_FIELD_OF, path),
    );
    const fields: Record<string, readonly string[]> = {};
    for (const [name, reasons] of Object.entries(placed.fields)) {
      const control = STORY_FIELD_OF[name];
      if (control) fields[control] = [...(fields[control] ?? []), ...reasons];
    }
    this.problems.set({ fields, general: [] });
    if (placed.general.length > 0) {
      this.error.set(joinReasons(this.locale.locale(), placed.general));
    }
    this.outdated.emit();
  }
}

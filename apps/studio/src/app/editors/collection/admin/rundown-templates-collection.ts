import {
  afterNextRender,
  ChangeDetectionStrategy,
  Component,
  computed,
  type ElementRef,
  inject,
  Injector,
  signal,
  viewChild,
} from '@angular/core';
import type { Observable } from 'rxjs';
import { ContentText } from '../../../core/content-text.directive.ts';
import { Announcer } from '../../../core/announcer.ts';
import { fill } from '../../../core/format.ts';
import type {
  RundownTemplate,
  RundownTemplateInput,
} from '../../../core/generated/newsroom.types.ts';
import { newsroomRefusal } from '../../../core/newsroom-refusal.ts';
import { NewsroomService } from '../../../core/newsroom.service.ts';
import { PermissionService } from '../../../core/permission.service.ts';
import { Problem } from '../../../core/problem.directive.ts';
import { browserZone } from '../../../core/zoned.ts';
import { lengthText } from '../../rundown.model.ts';
import {
  emptyTemplate,
  MAX_STANDING,
  newStanding,
  templateDraftOf,
  templateOf,
  type StandingDraft,
  type TemplateDraft,
  type TemplateProblem,
} from '../../rundown-template.model.ts';
import { CollectionBase } from '../collection-base.ts';
import { CollectionLayout } from '../collection-layout.ts';
import { DataGrid, type GridColumn } from '../data-grid.ts';

/**
 * Admin › Configuration › Rundown templates (EP-38.10; newsroom.md §13g): what a bulletin is made
 * from — its slot, its length and the stories every one of them begins with. A rundown that was made
 * from one is its own, and no change here reaches it.
 */
@Component({
  selector: 'atlas-rundown-templates-collection',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [ContentText, CollectionLayout, DataGrid, Problem],
  template: `
    <atlas-collection-layout
      [heading]="locale.t('admin.rundownTemplates')"
      icon="codicon-list-ordered"
      [count]="rows().length"
      [busy]="loading()"
      [loaded]="loaded()"
      [error]="error()"
      [canCreate]="mayWrite()"
      [createLabel]="locale.t('templates.new')"
      [paneOpen]="paneOpen()"
      [paneTitle]="creating() ? locale.t('templates.new') : (formRow()?.name ?? '')"
      [(filter)]="filter"
      (refresh)="load()"
      (create)="startNew()"
      (closePane)="closePane()"
    >
      <atlas-data-grid
        grid
        [columns]="columns()"
        [rows]="rows()"
        [rowId]="rowId"
        [selected]="selected()"
        [filter]="filter()"
        [empty]="locale.t('templates.none')"
        (chosen)="choose($event)"
      />
      @if (paneOpen()) {
        <form
          #form
          detail
          class="create-form"
          novalidate
          (submit)="$event.preventDefault(); save()"
        >
          <label>
            <span>{{ locale.t('templates.name') }}</span>
            <input
              name="name"
              required
              maxlength="120"
              autocomplete="off"
              [disabled]="!mayWrite()"
              [value]="draft().name"
              (input)="set('name', $any($event.target).value)"
            />
            @if (wrong('name')) {
              <small class="error" atlasProblem>{{ locale.t('templates.invalid.name') }}</small>
            }
          </label>
          <label>
            <span>{{ locale.t('rundown.time') }}</span>
            <input
              name="time"
              type="time"
              required
              [disabled]="!mayWrite()"
              [value]="draft().time"
              (input)="set('time', $any($event.target).value)"
            />
            @if (wrong('time')) {
              <small class="error" atlasProblem>{{ locale.t('rundown.invalid.time') }}</small>
            }
          </label>
          <label class="check">
            <input
              name="nextDay"
              type="checkbox"
              [disabled]="!mayWrite()"
              [checked]="draft().nextDay"
              (change)="set('nextDay', $any($event.target).checked)"
            />
            <span>{{ locale.t('rundown.nextDay') }}</span>
            @if (wrong('nextDay')) {
              <small class="error" atlasProblem>{{ locale.t('templates.invalid.nextDay') }}</small>
            }
          </label>
          <label>
            <span>{{ locale.t('templates.timezone') }}</span>
            <input
              name="timezone"
              list="template-zones"
              dir="ltr"
              required
              autocomplete="off"
              [disabled]="!mayWrite()"
              [value]="draft().timezone"
              (input)="set('timezone', $any($event.target).value)"
            />
            <datalist id="template-zones">
              @for (z of zones; track z) {
                <option [value]="z"></option>
              }
            </datalist>
            @if (wrong('timezone')) {
              <small class="error" atlasProblem>{{ locale.t('templates.invalid.timezone') }}</small>
            }
          </label>
          <label>
            <span>{{ locale.t('rundown.length') }}</span>
            <input
              name="length"
              dir="ltr"
              required
              autocomplete="off"
              [disabled]="!mayWrite()"
              [value]="draft().length"
              (input)="set('length', $any($event.target).value)"
            />
            @if (wrong('length')) {
              <small class="error" atlasProblem>{{ locale.t('rundown.invalid.length') }}</small>
            }
            <small class="muted">{{ locale.t('rundown.lengthHint') }}</small>
          </label>

          <fieldset class="standing">
            <legend>{{ locale.t('templates.standing') }}</legend>
            <p class="muted">{{ locale.t('templates.standingHint') }}</p>
            <ol>
              @for (s of draft().stories; track s.key; let i = $index) {
                <li [attr.data-key]="s.key">
                  <label class="slug">
                    <span>{{ locale.t('story.slug') }}</span>
                    <input
                      name="slug"
                      atlasText
                      required
                      maxlength="120"
                      autocomplete="off"
                      [disabled]="!mayWrite()"
                      [value]="s.slug"
                      (input)="setStory(s, { slug: $any($event.target).value })"
                    />
                    @if (wrong('slug:' + s.key)) {
                      <small class="error" atlasProblem>{{ locale.t('story.invalid.slug') }}</small>
                    }
                  </label>
                  <label class="estimate">
                    <span>{{ locale.t('story.estimate') }}</span>
                    <input
                      name="estimate"
                      dir="ltr"
                      placeholder="1:30"
                      autocomplete="off"
                      [disabled]="!mayWrite()"
                      [value]="s.estimate"
                      (input)="setStory(s, { estimate: $any($event.target).value })"
                    />
                    @if (wrong('estimate:' + s.key)) {
                      <small class="error" atlasProblem>{{
                        locale.t('story.invalid.estimate')
                      }}</small>
                    }
                  </label>
                  <label class="title">
                    <span>{{ locale.t('story.title') }}</span>
                    <input
                      name="title"
                      atlasText
                      dir="auto"
                      maxlength="300"
                      autocomplete="off"
                      [disabled]="!mayWrite()"
                      [value]="s.title"
                      (input)="setStory(s, { title: $any($event.target).value })"
                    />
                  </label>
                  @if (mayWrite()) {
                    <span class="row-actions">
                      <button
                        type="button"
                        class="action up codicon codicon-arrow-up"
                        [title]="named('templates.moveUp', s, i)"
                        [attr.aria-label]="named('templates.moveUp', s, i)"
                        [disabled]="i === 0"
                        (click)="move(i, i - 1, $event)"
                      ></button>
                      <button
                        type="button"
                        class="action down codicon codicon-arrow-down"
                        [title]="named('templates.moveDown', s, i)"
                        [attr.aria-label]="named('templates.moveDown', s, i)"
                        [disabled]="i === draft().stories.length - 1"
                        (click)="move(i, i + 1, $event)"
                      ></button>
                      <button
                        type="button"
                        class="action out codicon codicon-close"
                        [title]="named('templates.takeOut', s, i)"
                        [attr.aria-label]="named('templates.takeOut', s, i)"
                        (click)="takeOut(i, $event)"
                      ></button>
                    </span>
                  }
                </li>
              }
            </ol>
            @if (mayWrite() && draft().stories.length < most) {
              <button type="button" class="link add" (click)="add($event)">
                {{ locale.t('templates.addStory') }}
              </button>
            }
          </fieldset>

          @if (creating() ? createError() : writeError(); as message) {
            <p class="error" role="alert">
              <bdi>{{ message }}</bdi>
            </p>
          }
          @if (mayWrite()) {
            <div class="buttons">
              <button class="primary" type="submit" [disabled]="busy()">
                {{ locale.t(creating() ? 'admin.create' : 'admin.save') }}
              </button>
              @if (!creating() && formRow(); as t) {
                <button type="button" class="danger delete" [disabled]="busy()" (click)="remove(t)">
                  {{ locale.t('templates.delete') }}
                </button>
              }
            </div>
          }
        </form>
      }
    </atlas-collection-layout>
  `,
  styleUrl: '../collection.scss',
  styles: `
    .standing {
      min-inline-size: 0;
      margin: 0;
      padding: 0;
      border: 0;
    }
    .standing legend {
      padding: 0;
      font-weight: 600;
    }
    .standing ol {
      display: grid;
      gap: var(--spacing-size120);
      margin: var(--spacing-size80) 0;
      padding: 0;
      list-style: none;
    }
    .standing li {
      display: grid;
      grid-template-columns: minmax(0, 1fr) 5rem auto;
      gap: var(--spacing-size40) var(--spacing-size80);
      align-items: start;
      padding-block-end: var(--spacing-size120);
      border-block-end: var(--size-stroke) solid var(--color-border);
    }
    .standing li input {
      inline-size: 100%;
      min-inline-size: 0;
    }
    .standing .title {
      grid-column: 1 / 3;
      grid-row: 2;
    }
    .row-actions {
      display: flex;
      grid-row: 2;
      grid-column: 3;
      align-self: end;
    }
  `,
})
export class RundownTemplatesCollection extends CollectionBase<RundownTemplate> {
  private readonly api = inject(NewsroomService);
  private readonly permissions = inject(PermissionService);
  private readonly announcer = inject(Announcer);
  private readonly injector = inject(Injector);
  private readonly form = viewChild<ElementRef<HTMLFormElement>>('form');
  readonly rowId = (t: RundownTemplate): string => t.id;
  protected readonly most = MAX_STANDING;

  /** UX only: Newsroom enforces `config:admin`. */
  protected readonly mayWrite = computed(() => this.permissions.can('config:admin'));
  /** The zones the browser knows, for the field's suggestions; Newsroom is the judge of the value. */
  protected readonly zones: readonly string[] =
    typeof Intl.supportedValuesOf === 'function' ? Intl.supportedValuesOf('timeZone') : [];

  protected readonly draft = signal<TemplateDraft>(emptyTemplate(browserZone()));
  private readonly problems = signal<readonly TemplateProblem[]>([]);

  protected readonly columns = computed<readonly GridColumn<RundownTemplate>[]>(() => {
    const t = (key: string) => this.locale.t(key);
    return [
      { key: 'name', label: t('templates.name'), value: (r) => r.name },
      {
        key: 'time',
        label: t('rundown.time'),
        value: (r) => (r.nextDay ? `${r.slotTime} (+1)` : r.slotTime),
        sortValue: (r) => (r.nextDay ? '1' : '0') + r.slotTime,
        width: '7rem',
        mono: true,
      },
      { key: 'timezone', label: t('templates.timezone'), value: (r) => r.timezone, width: '10rem' },
      {
        key: 'length',
        label: t('rundown.length'),
        value: (r) => lengthText(r.plannedSec),
        sortValue: (r) => String(r.plannedSec),
        width: '5rem',
        align: 'end',
      },
      {
        key: 'stories',
        label: t('templates.standing'),
        value: (r) => r.stories.map((s) => s.slug).join(' · '),
      },
      {
        key: 'updated',
        label: t('grid.updated'),
        value: (r) => this.when(r.updatedAt),
        sortValue: (r) => r.updatedAt,
        width: '9rem',
      },
    ];
  });

  protected fetch(): Observable<readonly RundownTemplate[]> {
    return this.api.templates();
  }

  // --- the form -------------------------------------------------------------------------------------

  protected override fillForm(t: RundownTemplate): void {
    this.draft.set(templateDraftOf(t));
    this.problems.set([]);
  }

  protected startNew(): void {
    this.startCreate();
    if (!this.creating()) return;
    this.draft.set(emptyTemplate(browserZone()));
    this.problems.set([]);
  }

  protected wrong(problem: string): boolean {
    return this.problems().some((p) => p === problem);
  }

  protected set<K extends keyof TemplateDraft>(field: K, value: TemplateDraft[K]): void {
    this.draft.update((d) => ({ ...d, [field]: value }));
    // A time that was moved may be right for the next day now.
    const settled = field === 'time' ? ['time', 'nextDay'] : [field];
    this.problems.update((list) => list.filter((p) => !settled.includes(p)));
  }

  protected setStory(s: StandingDraft, change: Partial<Omit<StandingDraft, 'key'>>): void {
    this.setStories((all) => all.map((x) => (x.key === s.key ? { ...x, ...change } : x)));
    const settled = Object.keys(change).map((field) => `${field}:${s.key}`);
    this.problems.update((list) => list.filter((p) => !settled.includes(p)));
  }

  protected named(key: string, s: StandingDraft, index: number): string {
    const story = s.slug.trim() || String(index + 1);
    return fill(this.locale.t(key), { story }, this.locale.locale());
  }

  // The buttons change the form as typing does, and the base is told as it is of that.

  protected add(event: Event): void {
    const s = newStanding();
    this.setStories((all) => [...all, s]);
    this.onFormInput(event);
    this.focus(`li[data-key="${s.key}"] [name=slug]`);
  }

  protected move(from: number, to: number, event: Event): void {
    const s = this.draft().stories[from];
    if (s === undefined) return;
    this.setStories((all) => {
      const rest = all.filter((x) => x.key !== s.key);
      return [...rest.slice(0, to), s, ...rest.slice(to)];
    });
    this.onFormInput(event);
    const button = to < from ? 'up' : 'down';
    const row = `li[data-key="${s.key}"]`;
    this.focus(`${row} .${button}:not(:disabled)`, `${row} .row-actions button:not(:disabled)`);
  }

  protected takeOut(index: number, event: Event): void {
    const s = this.draft().stories[index];
    if (s === undefined) return;
    this.onFormInput(event); // while its button is still in the form
    this.setStories((all) => all.filter((x) => x.key !== s.key));
    this.problems.update((list) => list.filter((p) => !p.endsWith(`:${s.key}`)));
    const next = this.draft().stories[index] ?? this.draft().stories[index - 1];
    this.focus(...(next ? [`li[data-key="${next.key}"] .out`] : []), '.add');
  }

  private setStories(change: (all: readonly StandingDraft[]) => readonly StandingDraft[]): void {
    this.draft.update((d) => ({ ...d, stories: change(d.stories) }));
  }

  /** The first of these there is, once the change is on screen. */
  private focus(...selectors: readonly string[]): void {
    afterNextRender(
      {
        read: () => {
          const form = this.form()?.nativeElement;
          for (const selector of selectors) {
            const target = form?.querySelector<HTMLElement>(selector);
            if (target) return target.focus();
          }
        },
      },
      { injector: this.injector },
    );
  }

  // --- and what is done with it --------------------------------------------------------------------

  protected save(): void {
    if (this.busy() || !this.mayWrite()) return;
    const read = templateOf(this.draft());
    if ('problems' in read) {
      this.problems.set(read.problems);
      return this.focus('[aria-invalid=true]');
    }
    if (this.creating()) this.create(read.template);
    else this.replace(read.template);
  }

  private create(template: RundownTemplateInput): void {
    this.busy.set(true);
    this.createError.set(null);
    this.api.createTemplate(template).subscribe({
      next: (made) => {
        this.created(made);
        this.announcer.say(this.locale.t('editor.saved'));
      },
      error: (err: unknown) => this.createFailed(this.reasonOf(err)),
    });
  }

  private replace(template: RundownTemplateInput): void {
    const over = this.formRow();
    if (over === null) return;
    this.busy.set(true);
    this.writeError.set(null);
    this.api.replaceTemplate(over.id, { ...template, version: over.version }).subscribe({
      next: (saved) => {
        this.busy.set(false);
        this.formSaved(saved);
        this.announcer.say(this.locale.t('editor.saved'));
      },
      error: (err: unknown) => this.refused(err),
    });
  }

  protected remove(t: RundownTemplate): void {
    if (this.busy() || !this.mayWrite()) return;
    const question = fill(
      this.locale.t('templates.confirmDelete'),
      { name: t.name },
      this.locale.locale(),
    );
    if (!window.confirm(question)) return;
    this.busy.set(true);
    this.writeError.set(null);
    this.api.deleteTemplate(t.id, t.version).subscribe({
      next: () => {
        this.busy.set(false);
        this.paneClosed();
      },
      error: (err: unknown) => this.refused(err),
    });
  }

  private refused(err: unknown): void {
    this.busy.set(false);
    const refusal = newsroomRefusal(err);
    if (refusal.kind === 'stale') this.formConflict(this.locale.t('templates.stale'));
    else if (refusal.kind === 'gone') this.paneClosed();
    else this.writeError.set(this.reasonOf(err));
  }

  private reasonOf(err: unknown): string {
    const refusal = newsroomRefusal(err);
    return (
      (refusal.kind === 'message' ? refusal.message : null) ?? this.locale.t('admin.writeError')
    );
  }
}

import {
  afterNextRender,
  ChangeDetectionStrategy,
  Component,
  computed,
  effect,
  ElementRef,
  inject,
  Injector,
  input,
  signal,
  untracked,
} from '@angular/core';
import { ContentText } from '../core/content-text.directive.ts';
import { Announcer } from '../core/announcer.ts';
import { Num, When } from '../core/format.pipes.ts';
import { fill } from '../core/format.ts';
import type { Person } from '../core/generated/mam.types.ts';
import type { ClipIssue, ParagraphKind } from '../core/generated/newsroom.types.ts';
import { LocaleService } from '../core/locale.service.ts';
import { PeopleService } from '../core/people.service.ts';
import { PermissionService } from '../core/permission.service.ts';
import { MediaTitle } from './media-title.ts';
import { PersonName } from './person-name.ts';
import { lengthText } from './rundown.model.ts';
import { ScriptStore, type Row } from './script.store.ts';
import { StoryClip } from './story-clip.ts';
import { secondsOf } from './story.model.ts';

const KINDS: readonly ParagraphKind[] = ['read', 'clip', 'note'];

/**
 * A story's script (EP-38.9; newsroom.md §6.2): its paragraphs, each written and saved on its own,
 * so two people write one script. Nobody presses Save: a paragraph is saved shortly after the last
 * key, and when it is left. Where somebody else changed the same thing meanwhile, both texts are
 * shown and the person decides.
 *
 * Who else has it open is shown above, and beside the paragraph they are in. That is a courtesy and
 * not a lock.
 */
@Component({
  selector: 'atlas-story-script',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [ContentText, MediaTitle, Num, PersonName, StoryClip, When],
  host: {
    '(window:beforeunload)': 'onBeforeUnload($event)',
    '(document:visibilitychange)': 'store.saveTyped()',
  },
  template: `
    <section class="script" [attr.aria-label]="locale.t('script.title')">
      <div class="bar">
        <h3>{{ locale.t('script.title') }}</h3>
        <span class="length">
          <span class="ltr">{{ text(store.lengthSec()) }}</span>
          @if (estimateSec(); as planned) {
            {{ locale.t('rundown.of') }} <span class="ltr">{{ text(planned) }}</span>
          }
        </span>
        @if (store.script(); as s) {
          <span class="muted speed">{{ filled('script.speed', { n: s.readingSpeed }) }}</span>
        }
        @if (mayWrite() && !store.closed()) {
          <span class="muted kept">{{
            locale.t(store.unsaved() ? 'script.notSaved' : 'script.allSaved')
          }}</span>
        }
        @if (others().length > 0) {
          <span class="others">
            <span class="codicon codicon-account" aria-hidden="true"></span>
            {{ locale.t('script.alsoHere') }}
            @for (id of others(); track id) {
              <atlas-person [userId]="id" />
            }
          </span>
        }
      </div>

      @if (store.closed()) {
        <p class="muted closed">{{ locale.t('script.closed') }}</p>
      }
      @if (problem(); as message) {
        <p class="error refused" role="alert">
          <bdi>{{ message }}</bdi>
        </p>
      }

      @if (store.loadError()) {
        <p class="error" role="alert">
          {{ locale.t('script.loadError') }}
          <button type="button" class="link" (click)="store.load()">
            {{ locale.t('common.retry') }}
          </button>
        </p>
      } @else if (!store.script()) {
        <p class="muted">{{ locale.t('admin.loading') }}</p>
      }

      <ol class="paragraphs">
        @for (r of store.rows(); track r.id; let i = $index; let first = $first; let last = $last) {
          <li
            class="paragraph"
            [attr.data-paragraph]="r.id"
            [attr.data-state]="r.state"
            (focusin)="store.enter(r.id)"
            (focusout)="left($event, r.id)"
          >
            <div class="head">
              <span class="muted number">{{ i + 1 | num }}</span>
              @if (open(r)) {
                <select
                  name="kind"
                  [attr.aria-label]="locale.t('script.kindOf')"
                  (change)="store.type(r.id, { kind: $any($event.target).value })"
                >
                  @for (k of kinds; track k) {
                    <option [value]="k" [selected]="k === r.draft.kind">
                      {{ locale.t('script.kind.' + k) }}
                    </option>
                  }
                </select>
                @if (r.draft.kind === 'read' && presenters().length > 0) {
                  <select
                    name="presenter"
                    [attr.aria-label]="locale.t('script.presenter')"
                    (change)="store.type(r.id, { presenterId: $any($event.target).value })"
                  >
                    <option value="" [selected]="r.draft.presenterId === ''">
                      {{ locale.t('script.noPresenter') }}
                    </option>
                    @for (p of presentersFor(r); track p.id) {
                      <option [value]="p.id" [selected]="p.id === r.draft.presenterId">
                        {{ p.name }}
                      </option>
                    }
                  </select>
                }
              } @else {
                <span class="tag">{{ locale.t('script.kind.' + r.draft.kind) }}</span>
                @if (r.draft.kind === 'read' && r.draft.presenterId) {
                  <bdi class="muted presenter">{{ presenterName(r.draft.presenterId) }}</bdi>
                }
              }
              @if (seconds(r); as sec) {
                <span class="muted ltr dur">{{ text(sec) }}</span>
              }
              @if (inside(r.id); as here) {
                @if (here.length > 0) {
                  <span class="here">
                    <span class="codicon codicon-edit" aria-hidden="true"></span>
                    {{ locale.t('script.writingHere') }}
                    @for (id of here; track id) {
                      <atlas-person [userId]="id" />
                    }
                  </span>
                }
              }
              @if (r.state === 'saving') {
                <span class="muted">{{ locale.t('script.saving') }}</span>
              }
              @if (open(r)) {
                <span class="actions">
                  <button
                    type="button"
                    class="action add-after"
                    [title]="locale.t('script.addAfter')"
                    [attr.aria-label]="locale.t('script.addAfter')"
                    (click)="store.add('read', r.id)"
                  >
                    <span class="codicon codicon-add" aria-hidden="true"></span>
                  </button>
                  <button
                    type="button"
                    class="action up"
                    [disabled]="first"
                    [title]="locale.t('script.moveUp')"
                    [attr.aria-label]="locale.t('script.moveUp')"
                    (click)="move(r.id, -1, 'up')"
                  >
                    <span class="codicon codicon-arrow-up" aria-hidden="true"></span>
                  </button>
                  <button
                    type="button"
                    class="action down"
                    [disabled]="last"
                    [title]="locale.t('script.moveDown')"
                    [attr.aria-label]="locale.t('script.moveDown')"
                    (click)="move(r.id, 1, 'down')"
                  >
                    <span class="codicon codicon-arrow-down" aria-hidden="true"></span>
                  </button>
                  <button
                    type="button"
                    class="action remove"
                    [title]="locale.t('script.remove')"
                    [attr.aria-label]="locale.t('script.remove')"
                    (click)="remove(r)"
                  >
                    <span class="codicon codicon-close" aria-hidden="true"></span>
                  </button>
                </span>
              }
            </div>

            @if (r.draft.kind === 'clip') {
              <atlas-story-clip
                [draft]="r.draft"
                [editable]="open(r)"
                [issues]="issuesOf(r.id)"
                [lacks]="r.lacks"
                (changed)="store.type(r.id, $event)"
              />
            }
            @if (open(r)) {
              <textarea
                name="text"
                atlasText
                dir="auto"
                rows="2"
                maxlength="20000"
                aria-keyshortcuts="Control+Enter Alt+ArrowUp Alt+ArrowDown"
                [attr.aria-label]="filled('script.textOf', { n: i + 1 })"
                [attr.placeholder]="locale.t('script.hint.' + r.draft.kind)"
                [value]="r.draft.text"
                (input)="store.type(r.id, { text: $any($event.target).value })"
                (keydown)="onKey($event, r.id)"
              ></textarea>
            } @else if (r.draft.text) {
              <p class="text" dir="auto" atlasText>{{ r.draft.text }}</p>
            }

            @switch (r.state) {
              @case ('conflict') {
                @if (r.theirs; as theirs) {
                  <div class="decide conflict" role="alert">
                    <p>
                      {{ locale.t('script.conflict') }}
                      <span class="muted">
                        <atlas-person [userId]="theirs.updatedBy" /> · {{ theirs.updatedAt | when }}
                      </span>
                    </p>
                    <blockquote>
                      @if (theirs.kind !== r.draft.kind) {
                        <span class="tag">{{ locale.t('script.kind.' + theirs.kind) }}</span>
                      }
                      @if (theirs.mediaRef; as ref) {
                        <p>
                          <atlas-media-title [assetId]="ref.assetId" />&ngsp;
                          <span class="muted ltr">{{ span(ref.inSec, ref.outSec) }}</span>
                        </p>
                      }
                      <p class="text" dir="auto" atlasText>{{ theirs.text }}</p>
                    </blockquote>
                    <button type="button" class="mine" (click)="store.keepMine(r.id)">
                      {{ locale.t('script.keepMine') }}
                    </button>
                    <button type="button" class="theirs" (click)="store.takeTheirs(r.id)">
                      {{ locale.t('script.takeTheirs') }}
                    </button>
                  </div>
                }
              }
              @case ('removed') {
                <div class="decide removed" role="alert">
                  <p>{{ locale.t('script.removed') }}</p>
                  <button type="button" class="put-back" (click)="store.putBack(r.id)">
                    {{ locale.t('script.putBack') }}
                  </button>
                  <button type="button" class="let-go" (click)="store.drop(r.id)">
                    {{ locale.t('script.letGo') }}
                  </button>
                </div>
              }
              @case ('failed') {
                <div class="decide failed" role="alert">
                  <p>
                    {{ locale.t('script.failed') }}
                    @if (r.message) {
                      <bdi>{{ r.message }}</bdi>
                    }
                  </p>
                  <button type="button" class="again" (click)="store.save(r.id)">
                    {{ locale.t('common.retry') }}
                  </button>
                  <button type="button" class="let-go" (click)="store.drop(r.id)">
                    {{ locale.t('script.letGo') }}
                  </button>
                </div>
              }
            }
          </li>
        }
      </ol>
      @if (store.script() && store.rows().length === 0) {
        <p class="muted empty">{{ locale.t('script.empty') }}</p>
      }

      @if (mayWrite() && store.script() && !store.closed()) {
        <div class="add" role="group" [attr.aria-label]="locale.t('script.add')">
          <span class="muted">{{ locale.t('script.add') }}</span>
          @for (k of kinds; track k) {
            <button
              type="button"
              class="small"
              [attr.data-add]="k"
              (click)="store.add(k, lastId())"
            >
              {{ locale.t('script.kind.' + k) }}
            </button>
          }
        </div>
      }
    </section>
  `,
  styleUrl: './story-script.scss',
})
export class StoryScript {
  /** UX only: Newsroom enforces `news:write`. */
  readonly mayWrite = input(false);
  /** What the story is meant to take, in seconds. */
  readonly estimateSec = input<number | undefined>(undefined);

  protected readonly store = inject(ScriptStore);
  private readonly peopleApi = inject(PeopleService);
  private readonly permissions = inject(PermissionService);
  private readonly announcer = inject(Announcer);
  private readonly injector = inject(Injector);
  private readonly host = inject<ElementRef<HTMLElement>>(ElementRef);
  protected readonly locale = inject(LocaleService);
  protected readonly kinds = KINDS;
  protected readonly text = lengthText;

  /** The people register, where this person may read it: who can be chosen to read a paragraph. */
  protected readonly presenters = signal<readonly Person[]>([]);

  /** Everybody else, each once, whatever number of windows they have open. */
  protected readonly others = computed(() => [
    ...new Set(this.store.others().map((p) => p.userId)),
  ]);

  protected readonly problem = computed(() => {
    const refusal = this.store.error();
    if (refusal === null) return null;
    if (refusal.kind === 'changed') return this.locale.t('script.changedMeanwhile');
    if (refusal.kind === 'gone') return this.locale.t('script.placeGone');
    return (
      (refusal.kind === 'message' ? refusal.message : null) ?? this.locale.t('script.writeError')
    );
  });

  constructor() {
    if (this.permissions.can('people:read')) {
      this.peopleApi.list(true).subscribe({
        next: (people) => this.presenters.set(people),
        // Without them a paragraph still has its text.
        error: () => undefined,
      });
    }
    // A new paragraph is there to be written in.
    effect(() => {
      const id = this.store.added();
      if (id === null) return;
      untracked(() => {
        this.store.added.set(null);
        this.focus(id, 'textarea');
      });
    });
  }

  /** It can be typed in. One with something unsaved in it can, whatever happened to the script. */
  protected open(r: Row): boolean {
    return this.mayWrite() && (!this.store.closed() || r.state !== 'saved');
  }

  protected seconds(r: Row): number {
    const speed = this.store.script()?.readingSpeed;
    return speed === undefined ? 0 : secondsOf(r.draft, speed);
  }

  protected issuesOf(id: string): readonly ClipIssue[] {
    return (this.store.script()?.issues ?? []).filter((i) => i.paragraphId === id);
  }

  /** Who else is writing in this paragraph. Nobody is, in a closed script. */
  protected inside(id: string): readonly string[] {
    if (this.store.closed()) return [];
    return [
      ...new Set(
        this.store
          .others()
          .filter((p) => p.paragraphId === id)
          .map((p) => p.userId),
      ),
    ];
  }

  /** Those still on the register, and the one it has, whoever that is. */
  protected presentersFor(r: Row): readonly Person[] {
    return this.presenters().filter((p) => !p.deprecatedAt || p.id === r.draft.presenterId);
  }

  protected presenterName(id: string): string {
    return this.presenters().find((p) => p.id === id)?.name ?? id;
  }

  protected lastId(): string | null {
    return this.store.rows().at(-1)?.id ?? null;
  }

  protected span(inSec: number, outSec: number): string {
    return `${lengthText(inSec)}–${lengthText(outSec)}`;
  }

  protected left(event: FocusEvent, id: string): void {
    const row = event.currentTarget as HTMLElement;
    if (event.relatedTarget instanceof Node && row.contains(event.relatedTarget)) return;
    this.store.save(id);
    const next = (event.relatedTarget as Element | null)?.closest?.('[data-paragraph]');
    if (!next || !this.host.nativeElement.contains(next)) this.store.enter(undefined);
  }

  protected onKey(event: KeyboardEvent, id: string): void {
    if (event.ctrlKey && event.key === 'Enter') this.store.add('read', id);
    else if (event.altKey && event.key === 'ArrowUp') this.move(id, -1, 'text');
    else if (event.altKey && event.key === 'ArrowDown') this.move(id, 1, 'text');
    else return;
    event.preventDefault();
  }

  protected move(id: string, by: -1 | 1, from: 'up' | 'down' | 'text'): void {
    const place = () => this.store.rows().findIndex((r) => r.id === id) + 1;
    const was = place();
    this.store.move(id, by);
    if (place() === was) return;
    this.announcer.say(this.filled('script.movedTo', { n: place(), of: this.store.rows().length }));
    this.focus(id, from === 'text' ? 'textarea' : `button.${from}`);
  }

  protected remove(r: Row): void {
    const empty = r.draft.text.trim() === '' && r.draft.assetId === '';
    if (!empty && !window.confirm(this.locale.t('script.confirmRemove'))) return;
    const at = this.store.rows().findIndex((x) => x.id === r.id);
    const next = this.store.rows()[at + 1] ?? this.store.rows()[at - 1];
    this.store.remove(r.id);
    if (next) this.focus(next.id, 'textarea');
  }

  /** The row moved or is new: the browser has dropped the focus, or never had it there. */
  private focus(id: string, target: string): void {
    afterNextRender(
      {
        read: () => {
          const row = this.host.nativeElement.querySelector(`[data-paragraph="${id}"]`);
          // At either end the button that got it there is off: the way back is beside it.
          for (const choice of [target, 'button.up', 'button.down', 'textarea']) {
            const control = row?.querySelector<HTMLElement>(`${choice}:not(:disabled)`);
            if (control) return control.focus();
          }
        },
      },
      { injector: this.injector },
    );
  }

  /** What was typed a moment ago is on its way: the page waits for the person to say so. */
  protected onBeforeUnload(event: BeforeUnloadEvent): void {
    if (!this.store.unsaved()) return;
    this.store.saveTyped();
    event.preventDefault();
  }

  protected filled(key: string, values: Record<string, string | number>): string {
    return fill(this.locale.t(key), values, this.locale.locale());
  }
}

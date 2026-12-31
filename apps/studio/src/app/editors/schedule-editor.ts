import {
  ChangeDetectionStrategy,
  Component,
  DestroyRef,
  computed,
  effect,
  inject,
  input,
  signal,
  viewChild,
  type OnInit,
} from '@angular/core';
import { HttpErrorResponse } from '@angular/common/http';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { of, switchMap } from 'rxjs';
import type {
  IssueKind,
  ItemType,
  Schedule,
  ValidationIssue,
  ValidationReport,
} from '../core/generated/scheduling.types.ts';
import { announce } from '../core/announcer.ts';
import { LocaleService } from '../core/locale.service.ts';
import { PermissionService } from '../core/permission.service.ts';
import { SchedulesService } from '../core/schedules.service.ts';
import { SessionStore } from '../core/session.store.ts';
import { WebSocketService } from '../core/websocket.service.ts';
import { EditorStore } from '../workbench/editor.store.ts';
import { EditorHeader } from './editor-header.ts';
import { ScheduleSend } from './schedule-send.ts';
import {
  append,
  childrenOf,
  endOf,
  fromItems,
  move,
  newRow,
  patch,
  problems,
  remove,
  span,
  toInputs,
  topLevel,
  WEB_OVERRIDES,
  type ReelRow,
  type WebOverride,
} from './reel.model.ts';
import { Num, When } from '../core/format.pipes.ts';
import { fill, formatWhen } from '../core/format.ts';

/**
 * Every item type, with its label key. A `Record<ItemType, …>` rather than a list: add a type to
 * the contract, regenerate, and this stops compiling until the label exists.
 */
const ITEM_TYPE_LABEL: Readonly<Record<ItemType, string>> = {
  media: 'scheduleEditor.type.media',
  live: 'scheduleEditor.type.live',
  title: 'scheduleEditor.type.title',
  filler: 'scheduleEditor.type.filler',
  break: 'scheduleEditor.type.break',
};

/** Every validation issue kind (Tier 0), with its label key — same rule as the item types. */
const ISSUE_KIND_LABEL: Readonly<Record<IssueKind, string>> = {
  gap: 'scheduleEditor.issue.gap',
  overlap: 'scheduleEditor.issue.overlap',
  anchor: 'scheduleEditor.issue.anchor',
  approval: 'scheduleEditor.issue.approval',
  expiry: 'scheduleEditor.issue.expiry',
  rights: 'scheduleEditor.issue.rights',
  availability: 'scheduleEditor.issue.availability',
  superseded: 'scheduleEditor.issue.superseded',
};

interface NewItemForm {
  itemType: ItemType;
  /** `HH:mm` in the broadcast day — used only when `fixed`. */
  time: string;
  /** Minutes, as typed; parsed on add. */
  minutes: string;
  mediaId: string;
  title: string;
  fixed: boolean;
}

/** The copy-a-range form (EP-31, data-model §3.7): wall-clock times in the schedule's zone. */
interface CopyForm {
  /** `HH:mm`, both or neither — neither is the whole reel. */
  from: string;
  to: string;
  /** The target broadcast day, `YYYY-MM-DD`; its schedule is made when there is none. */
  date: string;
  /** `HH:mm` on the target day: where the range's start lands. */
  at: string;
  mode: 'merge' | 'overwrite';
}

const EMPTY_FORM: NewItemForm = {
  itemType: 'media',
  time: '',
  minutes: '30',
  mediaId: '',
  title: '',
  fixed: false,
};

/**
 * The schedule editor v0 (EP-20.5): the reel, with add, move, resize and remove.
 *
 * The rules — reflow, overlaps refused at save, gaps flagged — are `reel.model.ts`; this component
 * holds the rows and renders what the model says. The save is ONE request, `PUT …/items` with the
 * whole reel: the service stores it as given, so what this component sends is exactly what the
 * next reader gets, ids kept for rows that had them and minted for rows that did not.
 *
 * Sub-schedules are rendered under their live item and travel with it; editing inside one is v1.
 */
@Component({
  selector: 'atlas-schedule-editor',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [Num, When, EditorHeader, ScheduleSend],
  template: `
    @if (loading()) {
      <div class="state">
        <p>{{ locale.t('scheduleEditor.loading') }}</p>
      </div>
    } @else if (loadError()) {
      <div class="state" role="alert">
        <p>{{ loadError() }}</p>
        <button type="button" (click)="reload()">{{ locale.t('common.retry') }}</button>
      </div>
    } @else if (schedule(); as current) {
      <atlas-editor-header
        [heading]="current.broadcastDate | when: 'date'"
        [path]="current.timezone"
        [version]="current.version"
      >
        <span class="tag" [class.success]="current.state === 'validated'">{{
          locale.t('schedulePanel.state.' + current.state)
        }}</span>
        <span class="muted count"
          >{{ top().length | num }} {{ locale.t('scheduleEditor.items') }} ·
          <span class="ltr">{{ runtime() }}</span></span
        >
        @if (mayEdit()) {
          <button
            class="primary"
            type="button"
            (click)="save()"
            [disabled]="saving() || !dirty() || overlapCount() > 0"
          >
            {{ saving() ? locale.t('scheduleEditor.saving') : locale.t('scheduleEditor.saveReel') }}
          </button>
          @if (dirty()) {
            <button type="button" (click)="reload()">
              {{ locale.t('scheduleEditor.discard') }}
            </button>
          }
          <button
            type="button"
            (click)="validate()"
            [disabled]="validating() || dirty()"
            [title]="dirty() ? locale.t('scheduleEditor.validateSaveFirst') : ''"
          >
            {{
              validating()
                ? locale.t('scheduleEditor.validating')
                : locale.t('scheduleEditor.validate')
            }}
          </button>
        }
      </atlas-editor-header>

      @if (overlapCount() > 0) {
        <p class="message error" role="alert">
          {{ overlapCount() | num }} {{ locale.t('scheduleEditor.overlapsBlockSave') }}
        </p>
      } @else if (saveError()) {
        <p class="message error" role="alert">{{ saveError() }}</p>
      } @else if (saved()) {
        <p class="message success">{{ locale.t('scheduleEditor.saved') }}</p>
      }

      @if (validateError()) {
        <p class="message error" role="alert">{{ validateError() }}</p>
      }
      @if (report(); as r) {
        <section
          class="report"
          [class.valid]="r.valid"
          [attr.aria-label]="locale.t('scheduleEditor.report')"
          role="status"
        >
          <p class="summary">
            @if (r.valid) {
              <span class="codicon codicon-pass" aria-hidden="true"></span>
              {{ locale.t('scheduleEditor.reportValid') }}
            } @else {
              {{ criticalCount() | num }} {{ locale.t('scheduleEditor.reportInvalid') }}
            }
            @if (r.unchecked.length > 0) {
              <span class="muted">
                · {{ locale.t('scheduleEditor.unchecked') }}
                @for (kind of r.unchecked; track kind; let lastKind = $last) {
                  {{ locale.t(issueLabel(kind)) }}{{ lastKind ? '' : ', ' }}
                }
              </span>
            }
          </p>
          @if (r.issues.length > 0) {
            <ul class="issues">
              @for (issue of r.issues; track $index) {
                <li [attr.data-severity]="issue.severity">
                  <span class="kind">{{ locale.t(issueLabel(issue.kind)) }}</span>
                  {{ issue.message }}
                </li>
              }
            </ul>
          }
        </section>
      }

      <atlas-schedule-send
        [schedule]="current"
        [dirty]="dirty()"
        [itemCount]="top().length"
        [titleOf]="titleOf"
        (moved)="refresh()"
      />

      <table class="reel" [attr.aria-label]="locale.t('scheduleEditor.reel')">
        <thead>
          <tr>
            <th scope="col">#</th>
            <th scope="col">{{ locale.t('scheduleEditor.start') }}</th>
            <th scope="col">{{ locale.t('scheduleEditor.end') }}</th>
            <th scope="col">{{ locale.t('scheduleEditor.duration') }}</th>
            <th scope="col">{{ locale.t('scheduleEditor.typeHeading') }}</th>
            <th scope="col">{{ locale.t('scheduleEditor.title') }}</th>
            <th scope="col">{{ locale.t('scheduleEditor.fixed') }}</th>
            <th scope="col">
              <span class="sr-only">{{ locale.t('scheduleEditor.actions') }}</span>
            </th>
          </tr>
        </thead>
        <tbody>
          @for (row of top(); track row.key; let i = $index; let first = $first; let last = $last) {
            @if (gapBefore(row.key); as gap) {
              <tr class="gap" role="note">
                <td colspan="8">{{ locale.t('scheduleEditor.gap') }} {{ minutes(gap) }}</td>
              </tr>
            }
            <tr
              [class.overlap]="isOverlap(row.key)"
              [class.unsaved]="!row.id"
              [class.flagged]="issuesOf(row.id).length > 0 || airFault(row.id) !== null"
            >
              <td class="seq">{{ i + 1 }}</td>
              <td class="time">{{ clock(row.start) }}</td>
              <td class="time">{{ clock(endOf(row.start, row.durationSec)) }}</td>
              <td class="dur">
                @if (mayEdit()) {
                  <input
                    type="number"
                    min="0"
                    step="0.5"
                    class="minutes"
                    [attr.aria-label]="locale.t('scheduleEditor.minutes')"
                    [value]="row.durationSec / 60"
                    (change)="setDuration(row.key, $any($event.target).value)"
                  />
                } @else {
                  {{ minutes(row.durationSec) }}
                }
              </td>
              <td>{{ locale.t(typeLabel(row.itemType)) }}</td>
              <td class="title">
                {{ row.mediaTitle || row.description || row.mediaId || '—' }}
                @if (row.itemType === 'media' || row.itemType === 'live') {
                  <details class="web" [attr.data-row]="row.key">
                    <summary [class.set]="hasWeb(row)">
                      {{ locale.t('scheduleEditor.web') }}
                    </summary>
                    <p class="muted">{{ locale.t('scheduleEditor.webWhy') }}</p>
                    @for (field of webFields; track field) {
                      @if (mayEdit() && field === 'webDescription') {
                        <label>
                          <span>{{ locale.t('scheduleEditor.' + field) }}</span>
                          <textarea
                            rows="2"
                            maxlength="5000"
                            [attr.data-field]="field"
                            [value]="row[field] ?? ''"
                            (change)="setWeb(row.key, field, $any($event.target).value)"
                          ></textarea>
                        </label>
                      } @else if (mayEdit()) {
                        <label>
                          <span>{{ locale.t('scheduleEditor.' + field) }}</span>
                          <input
                            [attr.maxlength]="field === 'webTitle' ? 200 : 500"
                            [attr.data-field]="field"
                            [value]="row[field] ?? ''"
                            (change)="setWeb(row.key, field, $any($event.target).value)"
                          />
                        </label>
                      } @else {
                        <div class="read">
                          <span class="muted">{{ locale.t('scheduleEditor.' + field) }}</span>
                          <span>{{ row[field] ?? '—' }}</span>
                        </div>
                      }
                    }
                  </details>
                }
                @if (isOverlap(row.key)) {
                  <span class="flag">{{ locale.t('scheduleEditor.overlap') }}</span>
                }
                @for (issue of issuesOf(row.id); track $index) {
                  <span class="flag" [attr.data-severity]="issue.severity">{{
                    locale.t(issueLabel(issue.kind))
                  }}</span>
                }
                @if (airFault(row.id); as why) {
                  <span class="flag air-fault" [title]="why">{{
                    locale.t('sendToAir.rowFault')
                  }}</span>
                }
              </td>
              <td>
                <input
                  type="checkbox"
                  [attr.aria-label]="locale.t('scheduleEditor.fixed')"
                  [checked]="row.fixed"
                  [disabled]="!mayEdit()"
                  (change)="toggleFixed(row.key, $any($event.target).checked)"
                />
              </td>
              <td class="row-actions">
                @if (mayEdit()) {
                  <button
                    class="action"
                    type="button"
                    [disabled]="first"
                    [title]="locale.t('scheduleEditor.moveUp')"
                    (click)="moveRow(row.key, 'up')"
                  >
                    <span class="codicon codicon-arrow-up" aria-hidden="true"></span>
                  </button>
                  <button
                    class="action"
                    type="button"
                    [disabled]="last"
                    [title]="locale.t('scheduleEditor.moveDown')"
                    (click)="moveRow(row.key, 'down')"
                  >
                    <span class="codicon codicon-arrow-down" aria-hidden="true"></span>
                  </button>
                  <button
                    type="button"
                    class="action"
                    [title]="locale.t('scheduleEditor.remove')"
                    (click)="removeRow(row.key)"
                  >
                    <span class="codicon codicon-close" aria-hidden="true"></span>
                  </button>
                }
              </td>
            </tr>
            @for (child of childrenOf(row.key); track child.key; let j = $index) {
              <tr class="child">
                <td class="seq">{{ i + 1 }}.{{ j + 1 }}</td>
                <td class="time">{{ clock(child.start) }}</td>
                <td class="time">{{ clock(endOf(child.start, child.durationSec)) }}</td>
                <td class="dur">{{ minutes(child.durationSec) }}</td>
                <td>{{ locale.t(typeLabel(child.itemType)) }}</td>
                <td class="title">
                  {{ child.mediaTitle || child.description || child.mediaId || '—' }}
                  @for (issue of issuesOf(child.id); track $index) {
                    <span class="flag" [attr.data-severity]="issue.severity">{{
                      locale.t(issueLabel(issue.kind))
                    }}</span>
                  }
                  @if (airFault(child.id); as why) {
                    <span class="flag air-fault" [title]="why">{{
                      locale.t('sendToAir.rowFault')
                    }}</span>
                  }
                </td>
                <td></td>
                <td></td>
              </tr>
            }
          } @empty {
            <tr>
              <td colspan="8" class="muted">{{ locale.t('scheduleEditor.emptyReel') }}</td>
            </tr>
          }
        </tbody>
      </table>

      @if (mayEdit()) {
        <form
          class="add"
          (submit)="add($event)"
          [attr.aria-label]="locale.t('scheduleEditor.addItem')"
        >
          <label>
            {{ locale.t('scheduleEditor.typeHeading') }}
            <select
              name="itemType"
              [value]="form().itemType"
              (change)="setForm('itemType', $any($event.target).value)"
            >
              @for (type of itemTypes; track type) {
                <option [value]="type">{{ locale.t(typeLabel(type)) }}</option>
              }
            </select>
          </label>
          <label>
            {{ locale.t('scheduleEditor.minutes') }}
            <input
              name="minutes"
              type="number"
              min="0"
              step="0.5"
              [value]="form().minutes"
              (input)="setForm('minutes', $any($event.target).value)"
            />
          </label>
          @if (form().itemType === 'media') {
            <label>
              {{ locale.t('scheduleEditor.mediaId') }}
              <input
                name="mediaId"
                [value]="form().mediaId"
                (input)="setForm('mediaId', $any($event.target).value)"
              />
            </label>
          }
          <label>
            {{ locale.t('scheduleEditor.title') }}
            <input
              name="title"
              [value]="form().title"
              (input)="setForm('title', $any($event.target).value)"
            />
          </label>
          <label class="check">
            <input
              name="fixed"
              type="checkbox"
              [checked]="form().fixed"
              (change)="setForm('fixed', $any($event.target).checked)"
            />
            {{ locale.t('scheduleEditor.fixedAt') }}
          </label>
          @if (form().fixed) {
            <label>
              {{ locale.t('scheduleEditor.time') }}
              <input
                name="time"
                type="time"
                step="1"
                [value]="form().time"
                (input)="setForm('time', $any($event.target).value)"
              />
            </label>
          }
          <button type="submit">{{ locale.t('scheduleEditor.addItem') }}</button>
          @if (formError()) {
            <span class="error" role="alert">{{ formError() }}</span>
          }
        </form>

        <details class="copy">
          <summary>{{ locale.t('scheduleEditor.copy.title') }}</summary>
          <form class="add-item" (submit)="copy($event)">
            <label>
              <span>{{ locale.t('scheduleEditor.copy.from') }}</span>
              <input
                name="copyFrom"
                type="time"
                [value]="copyForm().from"
                (input)="setCopy('from', $any($event.target).value)"
              />
            </label>
            <label>
              <span>{{ locale.t('scheduleEditor.copy.to') }}</span>
              <input
                name="copyTo"
                type="time"
                [value]="copyForm().to"
                (input)="setCopy('to', $any($event.target).value)"
              />
            </label>
            <label>
              <span>{{ locale.t('scheduleEditor.copy.date') }}</span>
              <input
                name="copyDate"
                type="date"
                required
                [value]="copyForm().date"
                (input)="setCopy('date', $any($event.target).value)"
              />
            </label>
            <label>
              <span>{{ locale.t('scheduleEditor.copy.at') }}</span>
              <input
                name="copyAt"
                type="time"
                required
                [value]="copyForm().at"
                (input)="setCopy('at', $any($event.target).value)"
              />
            </label>
            <label>
              {{ locale.t('scheduleEditor.copy.mode') }}
              <select
                name="copyMode"
                [value]="copyForm().mode"
                (change)="setCopy('mode', $any($event.target).value)"
              >
                <option value="merge">{{ locale.t('scheduleEditor.copy.merge') }}</option>
                <option value="overwrite">{{ locale.t('scheduleEditor.copy.overwrite') }}</option>
              </select>
            </label>
            <button
              type="submit"
              [disabled]="copying() || dirty()"
              [title]="dirty() ? locale.t('scheduleEditor.validateSaveFirst') : ''"
            >
              {{
                copying()
                  ? locale.t('scheduleEditor.copy.copying')
                  : locale.t('scheduleEditor.copy.submit')
              }}
            </button>
          </form>
          <p class="hint">{{ locale.t('scheduleEditor.copy.hint') }}</p>
          @if (copyError()) {
            <p class="message error" role="alert">{{ copyError() }}</p>
          } @else if (copyDone()) {
            <p class="message success">{{ copyDone() }}</p>
          }
        </details>
      }
    }
  `,
  styleUrl: './schedule-editor.scss',
})
export class ScheduleEditor implements OnInit {
  readonly scheduleId = input.required<string>();
  readonly tabId = input.required<string>();

  private readonly schedulesApi = inject(SchedulesService);
  private readonly editors = inject(EditorStore);
  private readonly permissions = inject(PermissionService);
  protected readonly locale = inject(LocaleService);
  private readonly session = inject(SessionStore);
  private readonly ws = inject(WebSocketService);
  private readonly destroyRef = inject(DestroyRef);

  protected readonly schedule = signal<Schedule | null>(null);
  protected readonly rows = signal<readonly ReelRow[]>([]);
  protected readonly loading = signal(true);
  protected readonly saving = signal(false);
  protected readonly dirty = signal(false);
  protected readonly loadError = signal<string | null>(null);
  protected readonly saveError = signal<string | null>(null);
  protected readonly saved = signal(false);
  protected readonly form = signal<NewItemForm>(EMPTY_FORM);
  protected readonly webFields = WEB_OVERRIDES;
  protected readonly formError = signal<string | null>(null);
  protected readonly validating = signal(false);
  protected readonly copyForm = signal<CopyForm>({
    from: '',
    to: '',
    date: '',
    at: '06:00',
    mode: 'merge',
  });
  protected readonly copying = signal(false);
  protected readonly copyError = signal<string | null>(null);
  protected readonly copyDone = signal<string | null>(null);
  /** Spoken through the workbench's live region (EP-45.4): inserted with its text, it would not be. */
  protected readonly announced = announce(() =>
    this.saved() ? this.locale.t('scheduleEditor.saved') : this.copyDone(),
  );
  protected readonly validateError = signal<string | null>(null);
  /** The last run's report — shown only while it describes the version on screen. */
  private readonly lastReport = signal<ValidationReport | null>(null);
  protected readonly report = computed(() => {
    const r = this.lastReport();
    return r !== null && !this.dirty() && r.version === this.schedule()?.version ? r : null;
  });
  protected readonly criticalCount = computed(
    () => this.report()?.issues.filter((i) => i.severity === 'critical').length ?? 0,
  );

  private readonly air = viewChild(ScheduleSend);
  /** What an item is called, by its id or its media's: the reel's own words for it. */
  protected readonly titleOf = (id: string): string => {
    const row = this.rows().find((r) => r.id === id || r.mediaId === id);
    return row?.mediaTitle || row?.description || row?.mediaId || id;
  };

  protected readonly itemTypes = Object.keys(ITEM_TYPE_LABEL) as ItemType[];
  protected readonly top = computed(() => topLevel(this.rows()));
  protected readonly problems = computed(() => problems(this.rows()));
  protected readonly overlapCount = computed(() => this.problems().overlaps.size);
  protected readonly runtime = computed(() => this.minutes(span(this.rows())));
  /** UX only: the service re-checks with `canEnforce` and the full resource context. */
  protected readonly mayEdit = computed(() => this.permissions.can('schedule:write'));

  protected readonly endOf = endOf;

  // Scheduling publishes atlas.<channel>.schedule.<action>; the payload's scheduleId filters.
  private readonly wsSubscription = effect(() => {
    const channelId = this.session.channelId();
    if (channelId) void this.ws.subscribe(`atlas.${channelId}.schedule.>`);
  });

  private readonly wsEvents = this.ws.events$
    .pipe(takeUntilDestroyed(this.destroyRef))
    .subscribe(({ subject, payload }) => this.handleScheduleEvent(subject, payload));

  // A reconnect after a gap, or the polling cadence while the socket is down (EP-09.4). Never
  // over unsaved edits, as with a live event.
  private readonly wsResync = this.ws.resync$
    .pipe(takeUntilDestroyed(this.destroyRef))
    .subscribe(() => this.refresh());

  ngOnInit(): void {
    this.reload();
  }

  protected reload(): void {
    this.loading.set(true);
    this.loadError.set(null);
    this.schedulesApi.get(this.scheduleId()).subscribe({
      next: ({ items, ...header }) => {
        this.schedule.set(header);
        this.rows.set(fromItems(items));
        this.setDirty(false);
        this.loading.set(false);
        // The usual copy is onto the next day; the form keeps whatever was typed after that.
        if (this.copyForm().date === '') {
          const next = new Date(Date.parse(`${header.broadcastDate}T00:00:00Z`) + 86_400_000);
          this.copyForm.update((f) => ({ ...f, date: next.toISOString().slice(0, 10) }));
        }
      },
      error: () => {
        this.loadError.set(this.locale.t('scheduleEditor.loadError'));
        this.loading.set(false);
      },
    });
  }

  /**
   * Read the schedule again under the one on screen, which stays there meanwhile: what a live event
   * asks for. `reload()` takes the editor away until the answer comes, and a schedule being sent
   * moves twice in a minute. Never over unsaved edits, those made while the answer was on its way
   * included; nor over a newer version, which a save in between leaves on screen.
   */
  protected refresh(): void {
    if (this.dirty()) return;
    if (this.schedule() === null) return this.reload();
    this.schedulesApi.get(this.scheduleId()).subscribe({
      next: ({ items, ...header }) => {
        const shown = this.schedule();
        if (this.dirty() || this.saving() || (shown && header.version < shown.version)) return;
        this.schedule.set(header);
        this.rows.set(fromItems(items));
      },
      // What is on screen stays: the next event, or the poll while the socket is down, asks again.
      error: () => undefined,
    });
  }

  // --- the edits ------------------------------------------------------------------------------------

  protected setForm<K extends keyof NewItemForm>(field: K, value: NewItemForm[K]): void {
    this.form.update((f) => ({ ...f, [field]: value }));
    this.formError.set(null);
  }

  protected add(event: Event): void {
    event.preventDefault();
    const f = this.form();
    const durationSec = Math.round(Number(f.minutes) * 60);
    if (!Number.isFinite(durationSec) || durationSec <= 0) {
      this.formError.set(this.locale.t('scheduleEditor.invalidDuration'));
      return;
    }
    if (f.itemType === 'media' && f.mediaId.trim() === '') {
      this.formError.set(this.locale.t('scheduleEditor.mediaRequired'));
      return;
    }
    const start = f.fixed ? this.startFromTime(f.time) : this.reelEnd();
    if (start === null) {
      this.formError.set(this.locale.t('scheduleEditor.invalidTime'));
      return;
    }
    const row = newRow({
      start,
      durationSec,
      fixed: f.fixed,
      itemType: f.itemType,
      ...(f.itemType === 'media' ? { mediaId: f.mediaId.trim() } : {}),
      ...(f.title.trim() !== '' ? { mediaTitle: f.title.trim() } : {}),
    });
    this.rows.set(append(this.rows(), row));
    this.form.set({ ...EMPTY_FORM, itemType: f.itemType, minutes: f.minutes });
    this.setDirty(true);
  }

  protected moveRow(key: string, direction: 'up' | 'down'): void {
    this.rows.set(move(this.rows(), key, direction));
    this.setDirty(true);
  }

  protected removeRow(key: string): void {
    this.rows.set(remove(this.rows(), key));
    this.setDirty(true);
  }

  /** Resize: everything after the row re-times (rule 1), and an anchor inside it is an overlap. */
  protected setDuration(key: string, minutesText: string): void {
    const durationSec = Math.round(Number(minutesText) * 60);
    if (!Number.isFinite(durationSec) || durationSec <= 0) return;
    this.rows.set(patch(this.rows(), key, { durationSec }));
    this.setDirty(true);
  }

  /** EP-37.10: an airing's web override — trimmed; emptied, it is not this item's any more. */
  protected setWeb(key: string, field: WebOverride, value: string): void {
    const v = value.trim();
    const row = this.rows().find((r) => r.key === key);
    if (!row || (row[field] ?? '') === v) return;
    const next = this.rows().map((r) => {
      if (r.key !== key) return r;
      const copy = { ...r } as Record<string, unknown>;
      if (v === '') delete copy[field];
      else copy[field] = v;
      return copy as unknown as ReelRow;
    });
    this.rows.set(next);
    this.setDirty(true);
  }

  protected hasWeb(row: ReelRow): boolean {
    return WEB_OVERRIDES.some((f) => row[f] !== undefined);
  }

  protected toggleFixed(key: string, fixed: boolean): void {
    this.rows.set(patch(this.rows(), key, { fixed }));
    this.setDirty(true);
  }

  protected save(): void {
    if (this.saving() || !this.dirty() || this.overlapCount() > 0) return;
    this.saving.set(true);
    this.saveError.set(null);
    this.schedulesApi.replaceItems(this.scheduleId(), toInputs(this.rows())).subscribe({
      next: (items) => {
        // The stored reel, ids and all — the version moved, so the header is refetched too.
        this.rows.set(fromItems(items));
        this.setDirty(false);
        this.saving.set(false);
        this.saved.set(true);
        this.schedulesApi.get(this.scheduleId()).subscribe({
          next: ({ items: _items, ...header }) => {
            void _items;
            this.schedule.set(header);
          },
        });
      },
      error: (err: unknown) => {
        // The edits stay; nothing was stored. A 409 is someone else's save, a moment before this
        // one (EP-31.7): Discard shows theirs.
        this.saveError.set(
          this.locale.t(
            err instanceof HttpErrorResponse && err.status === 409
              ? 'scheduleEditor.saveConflict'
              : 'scheduleEditor.saveError',
          ),
        );
        this.saving.set(false);
      },
    });
  }

  /**
   * Validate the reel AS STORED (EP-31) — so only with nothing unsaved. The report is the service's;
   * a clean run moved the schedule to `validated`, and the header takes that state and version.
   */
  protected validate(): void {
    if (this.validating() || this.dirty()) return;
    this.validating.set(true);
    this.validateError.set(null);
    this.schedulesApi.validate(this.scheduleId()).subscribe({
      next: (report) => {
        this.lastReport.set(report);
        this.schedule.update((s) =>
          s ? { ...s, state: report.state, version: report.version } : s,
        );
        this.validating.set(false);
      },
      error: (err: unknown) => {
        this.validateError.set(
          this.locale.t(
            err instanceof HttpErrorResponse && err.status === 409
              ? 'scheduleEditor.validateConflict'
              : 'scheduleEditor.validateError',
          ),
        );
        this.validating.set(false);
      },
    });
  }

  protected setCopy<K extends keyof CopyForm>(field: K, value: CopyForm[K]): void {
    this.copyForm.update((f) => ({ ...f, [field]: value }));
    this.copyError.set(null);
    this.copyDone.set(null);
  }

  /**
   * Copy a range of the reel AS STORED onto a day (EP-31, data-model §3.7) — the service does it, in
   * one audited write over the target version read here. The target day's schedule is found, or
   * made in this schedule's zone. A range ending at or before its start runs past midnight: the
   * broadcast day need not end at 00:00 (§3.1).
   */
  protected copy(event: Event): void {
    event.preventDefault();
    const schedule = this.schedule();
    if (!schedule || this.copying() || this.dirty()) return;
    const f = this.copyForm();
    const fail = (key: string): void => this.copyError.set(this.locale.t(key));
    if ((f.from === '') !== (f.to === '')) return fail('scheduleEditor.copy.rangeBoth');
    if (!/^\d{4}-\d{2}-\d{2}$/.test(f.date)) return fail('scheduleEditor.copy.dateRequired');
    const at = instantAt(f.date, f.at, schedule.timezone);
    if (at === null) return fail('scheduleEditor.invalidTime');
    let range: { from: string; to: string } | undefined;
    if (f.from !== '') {
      const from = instantAt(schedule.broadcastDate, f.from, schedule.timezone);
      let to = instantAt(schedule.broadcastDate, f.to, schedule.timezone);
      if (from === null || to === null) return fail('scheduleEditor.invalidTime');
      if (Date.parse(to) <= Date.parse(from)) {
        to = new Date(Date.parse(to) + 86_400_000).toISOString();
      }
      range = { from, to };
    }
    this.copying.set(true);
    this.copyError.set(null);
    this.copyDone.set(null);
    this.schedulesApi
      .list({ broadcastDate: f.date, limit: 1 })
      .pipe(
        switchMap((page) =>
          page.items[0]
            ? of(page.items[0])
            : this.schedulesApi.create({ broadcastDate: f.date, timezone: schedule.timezone }),
        ),
        switchMap((target) =>
          this.schedulesApi.copy(schedule.id, {
            ...range,
            targetScheduleId: target.id,
            targetVersion: target.version,
            at,
            mode: f.mode,
          }),
        ),
      )
      .subscribe({
        next: (result) => {
          this.copying.set(false);
          this.copyDone.set(
            fill(
              this.locale.t('scheduleEditor.copy.done'),
              {
                copied: result.copied,
                removed: result.removed,
                date: formatWhen(this.locale.locale(), result.schedule.broadcastDate, 'date'),
              },
              this.locale.locale(),
            ),
          );
          if (result.schedule.id === schedule.id) this.reload();
        },
        error: (err: unknown) => {
          this.copying.set(false);
          if (err instanceof HttpErrorResponse && err.status === 409) {
            return fail('scheduleEditor.copy.conflict');
          }
          const problem =
            err instanceof HttpErrorResponse && err.status === 422
              ? (err.error as { detail?: string; message?: string } | null)
              : null;
          this.copyError.set(
            problem?.detail ?? problem?.message ?? this.locale.t('scheduleEditor.copy.error'),
          );
        },
      });
  }

  // --- rendering helpers -------------------------------------------------------------------------------

  /** What the current report says about one saved row. An unsaved row has no id, and no report. */
  protected issuesOf(id: string | undefined): ValidationIssue[] {
    if (id === undefined) return [];
    return this.report()?.issues.filter((i) => i.itemId === id) ?? [];
  }

  /** Why this row kept the schedule off air when it was last sent (EP-31.11), or null. */
  protected airFault(id: string | undefined): string | null {
    return this.air()?.faultOf(id) ?? null;
  }

  protected issueLabel(kind: IssueKind): string {
    return ISSUE_KIND_LABEL[kind];
  }

  protected childrenOf(key: string): ReelRow[] {
    return childrenOf(this.rows(), key);
  }

  protected isOverlap(key: string): boolean {
    return this.problems().overlaps.has(key);
  }

  protected gapBefore(key: string): number | undefined {
    return this.problems().gaps.get(key);
  }

  protected typeLabel(type: ItemType): string {
    return ITEM_TYPE_LABEL[type];
  }

  /** `HH:mm:ss` in the schedule's own zone — the control room reads wall-clock time. */
  protected clock(iso: string): string {
    const zone = this.schedule()?.timezone;
    try {
      return new Intl.DateTimeFormat('en-GB', {
        hour: '2-digit',
        minute: '2-digit',
        second: '2-digit',
        hour12: false,
        ...(zone ? { timeZone: zone } : {}),
      }).format(new Date(iso));
    } catch {
      return iso.slice(11, 19);
    }
  }

  protected minutes(seconds: number): string {
    const m = Math.floor(seconds / 60);
    const s = Math.round(seconds % 60);
    return s === 0 ? `${m}′` : `${m}′${String(s).padStart(2, '0')}″`;
  }

  private setDirty(dirty: boolean): void {
    this.dirty.set(dirty);
    if (dirty) this.saved.set(false);
    this.editors.setDirty(this.tabId(), dirty);
  }

  /** Where the reel currently ends; the broadcast day's 06:00 in its zone when it is empty. */
  private reelEnd(): string {
    const last = this.top()[this.top().length - 1];
    if (last) return endOf(last.start, last.durationSec);
    return this.startFromTime('06:00') ?? new Date().toISOString();
  }

  /**
   * A wall-clock time on the broadcast day, in the schedule's zone, as an instant.
   *
   * The browser has no zone arithmetic without a library, so the offset is MEASURED: take the
   * wall clock as if it were UTC, read the zone's offset at that instant, subtract, and read the
   * offset once more at the result — the second read is what gets a DST boundary right. Wrong
   * only for the one wall-clock hour a year that does not exist, which is not a scheduling hour.
   */
  private startFromTime(time: string): string | null {
    const schedule = this.schedule();
    return schedule ? instantAt(schedule.broadcastDate, time, schedule.timezone) : null;
  }

  private handleScheduleEvent(subject: string, payload: unknown): void {
    // The socket carries every tab's subjects: `playout.export.*` names a schedule too, and is
    // `ScheduleSend`'s to read.
    if (!/^atlas\.[^.]+\.schedule\./.test(subject)) return;
    const envelope = payload as { channelId?: string; payload?: { scheduleId?: string } };
    if (envelope.channelId !== this.session.channelId()) return;
    if (envelope.payload?.scheduleId !== this.scheduleId()) return;
    // A run that changed the state also sent schedule.updated, which is the one that reloads.
    if (subject.endsWith('.schedule.validated')) return;
    this.refresh();
  }
}

/**
 * A wall-clock `HH:mm[:ss]` on `date` in `zone`, as an instant. The offset is MEASURED (see
 * `startFromTime`): read at the wall clock taken as UTC, then once more at the result.
 */
export function instantAt(date: string, time: string, zone: string): string | null {
  if (!/^\d{2}:\d{2}(:\d{2})?$/.test(time)) return null;
  const wall = Date.parse(`${date}T${time.length === 5 ? `${time}:00` : time}Z`);
  if (!Number.isFinite(wall)) return null;
  const first = wall - zoneOffsetMs(zone, wall);
  return new Date(wall - zoneOffsetMs(zone, first)).toISOString();
}

/** The zone's UTC offset at `atMs`, in milliseconds (positive east of UTC). */
function zoneOffsetMs(zone: string, atMs: number): number {
  try {
    const parts = new Intl.DateTimeFormat('en-GB', {
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hour12: false,
      timeZone: zone,
    }).formatToParts(new Date(atMs));
    const get = (type: string) => Number(parts.find((p) => p.type === type)?.value ?? NaN);
    const asUtc = Date.UTC(
      get('year'),
      get('month') - 1,
      get('day'),
      get('hour') % 24,
      get('minute'),
      get('second'),
    );
    return asUtc - Math.floor(atMs / 1000) * 1000;
  } catch {
    return 0;
  }
}

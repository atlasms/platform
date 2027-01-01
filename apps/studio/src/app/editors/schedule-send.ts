import {
  ChangeDetectionStrategy,
  Component,
  computed,
  DestroyRef,
  effect,
  inject,
  input,
  output,
  signal,
  untracked,
} from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import type { Subscription } from 'rxjs';
import { Announcer } from '../core/announcer.ts';
import { ExportProfilesService } from '../core/export-profiles.service.ts';
import { Num, When } from '../core/format.pipes.ts';
import { fill, formatWhen } from '../core/format.ts';
import type { ExportProfile, ExportRecord, Schedule } from '../core/generated/scheduling.types.ts';
import { LocaleService } from '../core/locale.service.ts';
import { PermissionService } from '../core/permission.service.ts';
import { SchedulesService } from '../core/schedules.service.ts';
import { ServiceWords } from '../core/service-words.component.ts';
import { SessionStore } from '../core/session.store.ts';
import { WebSocketService } from '../core/websocket.service.ts';
import { openExportProfiles } from '../panels/collection-leaf.ts';
import { EditorStore } from '../workbench/editor.store.ts';
import {
  outdatedDelivery,
  refusalOf,
  withEndings,
  type Blocked,
  type Ending,
  type Refusal,
} from './schedule-send.model.ts';

const ULID = /\b[0-7][0-9A-HJKMNP-TV-Z]{25}\b/g;

/** What the air gate stops an item for (scheduling.md §13d), with its label key. */
const BLOCKED_LABEL: Readonly<Record<string, string>> = {
  'not-approved': 'sendToAir.blocked.notApproved',
  'expires-before-end': 'sendToAir.blocked.expiresBeforeEnd',
  'expiry-unreadable': 'sendToAir.blocked.expiryUnreadable',
};

/**
 * Sending a schedule to air, in the schedule editor (EP-31.11; scheduling.md §13f).
 *
 * It sends what is STORED, at the version on screen, to the control room an export profile names —
 * so not while there are unsaved edits, and not a draft; the section says which. The service decides:
 * a refusal is shown whole, one line per item at fault, and `faultOf` lets the reel mark the rows.
 *
 * The answer to a send is only that it has begun. The end arrives live twice: HSM's
 * `playout.export.*` names the sending, and Scheduling's `schedule.updated` moves the schedule,
 * which reaches this component as a new version. The first is needed because a schedule edited after
 * it was sent does not move when that sending ends.
 *
 * The list of sendings is for whoever reads schedules; the form is for whoever holds
 * `schedule:send`, a permission the scheduler's own role leaves out.
 */
@Component({
  selector: 'atlas-schedule-send',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [Num, When, ServiceWords],
  template: `
    @if (maySend() || sendings().length > 0 || sendingsFailed()) {
      <section class="air" [attr.aria-label]="locale.t('sendToAir.title')">
        <h3>{{ locale.t('sendToAir.title') }}</h3>

        @if (maySend()) {
          @if (profilesFailed()) {
            <p class="line error" role="alert">
              {{ locale.t('sendToAir.profilesError') }}
              <button type="button" class="link retry" (click)="loadProfiles()">
                {{ locale.t('common.retry') }}
              </button>
            </p>
          } @else if (profiles(); as list) {
            @if (list.length === 0) {
              <p class="line muted no-profiles">
                @if (mayAddProfile()) {
                  {{ locale.t('sendToAir.noneYet') }}
                  <button type="button" class="link add-profile" (click)="openProfiles()">
                    {{ locale.t('sendToAir.addProfile') }}
                  </button>
                } @else {
                  {{ locale.t('sendToAir.noProfiles') }}
                }
              </p>
            } @else {
              <div class="send">
                <label>
                  <span>{{ locale.t('sendToAir.profile') }}</span>
                  <select
                    name="exportProfile"
                    [disabled]="busy()"
                    (change)="choose($any($event.target).value)"
                  >
                    @if (!profile()) {
                      <option value="" selected>{{ locale.t('sendToAir.choose') }}</option>
                    }
                    @for (p of list; track p.id) {
                      <option [value]="p.id" [selected]="p.id === profile()?.id">
                        {{ p.name }}
                      </option>
                    }
                  </select>
                </label>
                <button
                  type="button"
                  class="send-now"
                  [disabled]="busy() || waitingFor() !== null"
                  [attr.aria-describedby]="waitingFor() ? hintId : null"
                  (click)="send()"
                >
                  {{ locale.t(buttonLabel()) }}
                </button>
              </div>
              @if (profile(); as p) {
                <p class="line muted where">
                  {{ locale.t('sendToAir.to') }} <strong>{{ p.destination }}</strong> ·
                  {{ locale.t('sendToAir.playoutRoot') }}
                  <code dir="ltr">{{ p.pathRewrite.playoutRoot }}</code>
                </p>
              }
              @if (waitingFor(); as why) {
                <p class="line muted hint" [id]="hintId">{{ locale.t(why) }}</p>
              }
            }
          }

          @if (shownRefusal(); as r) {
            <div class="refusal" role="alert">
              @switch (r.kind) {
                @case ('stale') {
                  <p>{{ locale.t('sendToAir.stale') }}</p>
                }
                @case ('faults') {
                  <p>{{ locale.t('sendToAir.refused') }}</p>
                  <ul>
                    @for (f of r.faults; track $index) {
                      <li>
                        @if (f.translated) {
                          {{ f.text }}
                        } @else {
                          <bdi>{{ f.text }}</bdi>
                        }
                      </li>
                    }
                  </ul>
                }
                @case ('message') {
                  <p>
                    <bdi>{{ r.message ? named(r.message) : locale.t('sendToAir.error') }}</bdi>
                  </p>
                }
              }
            </div>
          }
        }

        @if (outdated(); as last) {
          <p class="line warning-text outdated">
            <span class="codicon codicon-warning" aria-hidden="true"></span>
            {{ outdatedText(last) }}
          </p>
        }

        @if (sendingsFailed()) {
          <p class="line error" role="alert">
            {{ locale.t('sendToAir.sendingsError') }}
            <button type="button" class="link retry" (click)="load()">
              {{ locale.t('common.retry') }}
            </button>
          </p>
        } @else if (sendings().length > 0) {
          <h4>{{ locale.t('sendToAir.sendings') }}</h4>
          <ul class="sendings">
            @for (s of shownSendings(); track s.id) {
              <li [attr.data-state]="s.state">
                <span
                  class="tag"
                  [class.info]="s.state === 'sending'"
                  [class.success]="s.state === 'sent'"
                  [class.danger]="s.state === 'failed'"
                  >{{ locale.t('sendToAir.state.' + s.state) }}</span
                >
                <span>{{ s.createdAt | when: 'dateTimeSeconds' }}</span>
                <span>{{ s.profileName }} · {{ s.destination }}</span>
                <code dir="ltr">{{ s.playlist }}</code>
                <span class="muted">
                  {{ s.itemCount | num }} {{ locale.t('scheduleEditor.items') }} ·
                  {{ s.fileCount | num }} {{ locale.t('sendToAir.files') }}
                </span>
                <span class="muted">
                  {{ locale.t('history.by') }} <code>{{ s.requestedBy }}</code>
                </span>
                @if (s.state === 'sending') {
                  <span class="muted progress-note">{{
                    locale.t(s.acceptedAt ? 'sendToAir.copying' : 'sendToAir.waiting')
                  }}</span>
                } @else if (s.state === 'sent' && s.completedAt) {
                  <span class="muted">
                    {{ locale.t('sendToAir.deliveredAt') }}
                    {{ s.completedAt | when: 'dateTimeSeconds' }}
                  </span>
                }
                @if (s.state === 'failed') {
                  <p class="why error">
                    @if (s.error) {
                      <bdi [atlasWords]="s.error" [naming]="naming"></bdi>
                    } @else {
                      {{ locale.t('sendToAir.noReason') }}
                    }
                  </p>
                }
              </li>
            }
          </ul>
          @if (sendings().length > 1) {
            <button
              type="button"
              class="link earlier"
              [attr.aria-expanded]="all()"
              (click)="all.set(!all())"
            >
              {{ locale.t(all() ? 'sendToAir.hideEarlier' : 'sendToAir.showEarlier') }}
              ({{ sendings().length - 1 | num }})
            </button>
          }
        }
      </section>
    }
  `,
  styles: `
    .air {
      margin-block: var(--spacing-size120);
      padding: var(--spacing-size80) var(--spacing-size120);
      border: var(--size-stroke) solid var(--color-border);
      border-radius: var(--radius-small);
    }
    h3,
    h4 {
      margin: 0 0 var(--spacing-size80);
    }
    h4 {
      margin-block-start: var(--spacing-size120);
    }
    .line {
      margin: var(--spacing-size80) 0 0;
    }
    .muted {
      color: var(--color-fg-muted);
      font-size: var(--font-size-body2);
    }
    .send {
      display: flex;
      flex-wrap: wrap;
      align-items: flex-end;
      gap: var(--spacing-size80);
    }
    .send label {
      display: grid;
      gap: var(--spacing-size40);
      font-size: var(--font-size-body2);
      color: var(--color-fg-muted);
    }
    .send select {
      min-inline-size: 16rem;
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
      overflow-wrap: anywhere;
    }
    .refusal ul {
      margin: var(--spacing-size80) 0 0;
      padding-inline-start: var(--spacing-size160);
      overflow-wrap: anywhere;
    }
    .sendings {
      display: grid;
      gap: var(--spacing-size80);
      margin: 0;
      padding: 0;
      list-style: none;
    }
    .sendings li {
      display: flex;
      flex-wrap: wrap;
      align-items: baseline;
      gap: var(--spacing-size40) var(--spacing-size120);
    }
    .sendings code {
      overflow-wrap: anywhere;
    }
    .why {
      flex-basis: 100%;
      margin: 0;
      overflow-wrap: anywhere;
    }
    .earlier {
      margin-block-start: var(--spacing-size80);
    }
  `,
})
export class ScheduleSend {
  /** The schedule as stored: its version is the one that is sent. */
  readonly schedule = input.required<Schedule>();
  /** Edits on screen that are not in it. */
  readonly dirty = input(false);
  /** Items at the top of the reel, for the question asked before sending. */
  readonly itemCount = input(0);
  /** What an item, or its media, is called: the services' reasons name them by id. */
  readonly titleOf = input<(id: string) => string>((id) => id);
  /** The schedule is not what is on screen any more: a send moved it, or found that it had moved. */
  readonly moved = output<void>();

  private readonly api = inject(SchedulesService);
  private readonly profilesApi = inject(ExportProfilesService);
  private readonly editors = inject(EditorStore);
  private readonly permissions = inject(PermissionService);
  private readonly session = inject(SessionStore);
  private readonly ws = inject(WebSocketService);
  private readonly announcer = inject(Announcer);
  protected readonly locale = inject(LocaleService);

  /** UX only: Scheduling enforces `schedule:send`, for this channel. */
  protected readonly maySend = computed(() => this.permissions.can('schedule:send'));
  protected readonly mayAddProfile = computed(() => this.permissions.can('schedule:admin'));

  protected readonly profiles = signal<readonly ExportProfile[] | null>(null);
  protected readonly profilesFailed = signal(false);
  private readonly chosen = signal<string | null>(null);

  private readonly stored = signal<readonly ExportRecord[]>([]);
  private readonly endings = signal<ReadonlyMap<string, Ending>>(new Map());
  protected readonly sendings = computed(() => withEndings(this.stored(), this.endings()));
  protected readonly sendingsFailed = signal(false);
  protected readonly all = signal(false);
  protected readonly shownSendings = computed(() =>
    this.all() ? this.sendings() : this.sendings().slice(0, 1),
  );
  protected readonly outdated = computed(() => outdatedDelivery(this.schedule(), this.sendings()));

  protected readonly busy = signal(false);
  /** The last refusal, and the version it was about: its items are at fault only in that reel. */
  private readonly refusal = signal<{ version: number; refusal: Refusal } | null>(null);
  protected readonly shownRefusal = computed(() => {
    const r = this.refusal();
    if (r === null) return null;
    const current = !this.dirty() && r.version === this.schedule().version;
    return r.refusal.kind === 'faults' && !current ? null : r.refusal;
  });

  /**
   * The profile to send with: the one picked, else the one used last, else the only one there is.
   * Of several never used, none: which control room is not a thing to guess.
   */
  protected readonly profile = computed(() => {
    const list = this.profiles() ?? [];
    const byId = (id: string | null | undefined) => list.find((p) => p.id === id);
    return (
      byId(this.chosen()) ??
      byId(this.sendings()[0]?.profileId) ??
      (list.length === 1 ? list[0] : undefined)
    );
  });

  /** Why it cannot be sent as it is, as a label key; null when it can be asked for. */
  protected readonly waitingFor = computed(() => {
    if (this.schedule().state === 'sending') return 'sendToAir.beingSent';
    if (this.dirty()) return 'sendToAir.saveFirst';
    if (this.schedule().state === 'draft') return 'sendToAir.validateFirst';
    if (!this.profile()) return 'sendToAir.chooseFirst';
    return null;
  });
  protected readonly buttonLabel = computed(() => {
    if (this.busy()) return 'sendToAir.sending';
    return this.sendings().length > 0 ? 'sendToAir.sendAgain' : 'sendToAir.send';
  });

  private static hints = 0;
  protected readonly hintId = `atlas-send-hint-${++ScheduleSend.hints}`;

  private reading: Subscription | undefined;
  /** Each version of the schedule once: a send and its end both move it. */
  private readonly shown = computed(() => `${this.schedule().id}@${this.schedule().version}`);

  constructor() {
    const destroyRef = inject(DestroyRef);
    destroyRef.onDestroy(() => this.reading?.unsubscribe());
    effect(() => {
      this.shown();
      untracked(() => this.load());
    });
    effect(() => {
      this.profilesApi.revision(); // one was added, changed or removed in another tab here
      if (this.maySend()) untracked(() => this.loadProfiles());
    });
    // Not unsubscribed on destroy: every open schedule tab of the channel shares it, as the asset
    // tabs share theirs, and an ending of another schedule is ignored below.
    effect(() => {
      const channelId = this.session.channelId();
      if (channelId) void this.ws.subscribe(`atlas.${channelId}.playout.>`);
    });
    this.ws.events$
      .pipe(takeUntilDestroyed(destroyRef))
      .subscribe(({ subject, payload }) => this.onPlayout(subject, payload));
    this.ws.resync$.pipe(takeUntilDestroyed(destroyRef)).subscribe(() => this.load());
  }

  /** What the last refusal said about one item of the reel on screen. */
  faultOf(itemId: string | undefined): string | null {
    const r = this.shownRefusal();
    if (itemId === undefined || r?.kind !== 'faults') return null;
    const own = r.faults.filter((f) => f.itemId === itemId).map((f) => f.text);
    return own.length > 0 ? own.join('\n') : null;
  }

  protected choose(id: string): void {
    this.chosen.set(id === '' ? null : id);
    this.refusal.set(null);
  }

  protected loadProfiles(): void {
    this.profilesFailed.set(false);
    this.profilesApi.list().subscribe({
      next: (list) => this.profiles.set(list),
      error: () => this.profilesFailed.set(true),
    });
  }

  protected openProfiles(): void {
    openExportProfiles(this.editors, this.locale.t('schedulePanel.view.exportProfiles'));
  }

  protected load(): void {
    this.reading?.unsubscribe();
    this.reading = this.api.sendings(this.schedule().id).subscribe({
      next: (list) => {
        this.stored.set(list);
        this.sendingsFailed.set(false);
      },
      // A list already on screen stays: a later read brings it up to date.
      error: () => this.sendingsFailed.set(this.stored().length === 0),
    });
  }

  protected send(): void {
    const profile = this.profile();
    const schedule = this.schedule();
    if (!profile || this.busy() || this.waitingFor() !== null) return;
    if (!window.confirm(this.question(schedule, profile))) return;
    this.busy.set(true);
    this.refusal.set(null);
    this.api
      .sendToAir(schedule.id, { profileId: profile.id, version: schedule.version })
      .subscribe({
        next: (record) => {
          this.busy.set(false);
          this.reading?.unsubscribe();
          this.stored.update((list) => [record, ...list.filter((s) => s.id !== record.id)]);
          // Refused by HSM on the spot: it has ended already, and nothing live will say so.
          if (record.state !== 'sending') this.say(record);
          this.moved.emit();
        },
        error: (err: unknown) => {
          this.busy.set(false);
          const refusal = refusalOf(err, (b) => this.blockedText(b));
          this.refusal.set({ version: schedule.version, refusal });
          if (refusal.kind === 'stale') this.moved.emit();
        },
      });
  }

  /** What is about to happen, asked once: it puts a playlist in front of a control room. */
  private question(schedule: Schedule, profile: ExportProfile): string {
    const before = this.sendings().some(
      (s) => s.state === 'sent' && s.destination === profile.destination,
    );
    return fill(
      this.locale.t(before ? 'sendToAir.confirmAgain' : 'sendToAir.confirm'),
      {
        date: formatWhen(this.locale.locale(), schedule.broadcastDate, 'date'),
        destination: profile.destination,
        count: this.itemCount(),
      },
      this.locale.locale(),
    );
  }

  /** HSM's reason with every film the reel knows named by its title, any other left as its id. */
  protected named(reason: string): string {
    return reason.replace(ULID, (id) => {
      const title = this.titleOf()(id);
      return title === id ? id : `“${title}”`;
    });
  }

  protected readonly naming = (text: string): string => this.named(text);

  private blockedText(blocked: Blocked): string {
    const key = BLOCKED_LABEL[blocked.reason] ?? 'sendToAir.blocked.other';
    return fill(
      this.locale.t(key),
      { title: this.titleOf()(blocked.itemId), reason: blocked.reason },
      this.locale.locale(),
    );
  }

  protected outdatedText(last: ExportRecord): string {
    return fill(
      this.locale.t('sendToAir.outdated'),
      {
        destination: last.destination,
        when: formatWhen(this.locale.locale(), last.createdAt, 'dateTime'),
      },
      this.locale.locale(),
    );
  }

  /** HSM says how a sending of this schedule ended. */
  private onPlayout(subject: string, payload: unknown): void {
    const state = subject.endsWith('.playout.export.completed')
      ? 'sent'
      : subject.endsWith('.playout.export.failed')
        ? 'failed'
        : null;
    if (state === null) return;
    const envelope = payload as {
      channelId?: string;
      payload?: { scheduleId?: string; exportId?: string; reason?: string };
    };
    if (envelope.channelId !== this.session.channelId()) return;
    const { scheduleId, exportId, reason } = envelope.payload ?? {};
    if (scheduleId !== this.schedule().id || exportId === undefined) return;
    const record = this.sendings().find((s) => s.id === exportId);
    if (record && record.state !== 'sending') return; // told already
    const ending: Ending = { state, ...(reason === undefined ? {} : { error: reason }) };
    this.endings.update((m) => new Map(m).set(exportId, ending));
    if (record) this.say({ ...record, ...ending });
    // One this list has not heard of, sent from elsewhere: the list is behind.
    else this.load();
  }

  /** Spoken when a sending ends, wherever the focus is; the list shows the same. */
  private say(record: ExportRecord): void {
    this.announcer.say(
      fill(
        this.locale.t(record.state === 'sent' ? 'sendToAir.saidSent' : 'sendToAir.saidFailed'),
        { destination: record.destination },
        this.locale.locale(),
      ),
    );
  }
}

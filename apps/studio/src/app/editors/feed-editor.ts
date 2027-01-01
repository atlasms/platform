import {
  ChangeDetectionStrategy,
  Component,
  computed,
  inject,
  input,
  signal,
  type OnInit,
} from '@angular/core';
import { FormsModule } from '@angular/forms';
import { ContentText } from '../core/content-text.directive.ts';
import { FeedsService } from '../core/feeds.service.ts';
import type {
  FeedTemplate,
  InboundFeed,
  MappingPreview,
} from '../core/generated/integration.types.ts';
import { Announcer } from '../core/announcer.ts';
import { LocaleService } from '../core/locale.service.ts';
import { PermissionService } from '../core/permission.service.ts';
import { EditorStore } from '../workbench/editor.store.ts';
import { EditorHeader, formId } from './editor-header.ts';
import { FeedActivity } from './feed-activity.ts';
import {
  DATE_FORMATS,
  draftOf,
  emptyRow,
  inputOf,
  KNOWN_TARGETS,
  mappingOf,
  missingTargets,
  NO_FEED_PROBLEMS,
  placeFeedProblems,
  starterRows,
  TARGET_TYPES,
  TRANSFORM_KINDS,
  type FeedDraft,
  type FeedProblems,
  type RowDraft,
  type TransformDraft,
  withTemplate,
} from './feed.model.ts';
import { Problem } from '../core/problem.directive.ts';
import { Num } from '../core/format.pipes.ts';
import { rulesOf } from '../core/refusals.ts';

/** The schedule presets a person picks from; any whole number from 5 to 10080 is accepted. */
const EVERY = [5, 15, 30, 60, 360, 1440];

/** A sample a person pastes is at most what Integration takes (512 KiB). */
const SAMPLE_MAX = 524_288;

/**
 * An inbound feed, as an editor tab (EP-32.7; integration-feeds.md §13): its definition, what its
 * items become (media, or wires for the newsroom: EP-38.5), its mapping table — from nothing or from
 * a ready-made one — a preview of the mapping on a pasted sample, and — below — its runs and delivery
 * log (feed-activity.ts).
 *
 * Integration decides every rule. Its 422 lands under the control or the mapping row it names; its
 * 409 (someone saved in between) above the form. The page says what a setting MEANS where it is
 * not obvious: that a source is fetched only from a host the deployment allows, that items are
 * taken once by their key, that a row with no source and a default is a constant.
 *
 * Read-only without `feed:admin` (UX only — Integration enforces it); "Run now" with `feed:run`.
 */
@Component({
  selector: 'atlas-feed-editor',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [ContentText, Num, Problem, FormsModule, FeedActivity, EditorHeader],
  template: `
    @if (loadError()) {
      <p class="error" role="alert">{{ loadError() }}</p>
    } @else if (!feed()) {
      <p class="muted">{{ locale.t('admin.loading') }}</p>
    } @else {
      <atlas-editor-header [heading]="feed()!.name" [version]="feed()!.version">
        <span class="tag">{{ feed()!.format.toUpperCase() }}</span>
        @if (!feed()!.enabled) {
          <span class="tag warning">{{ locale.t('feeds.disabled') }}</span>
        }
        @if (!readOnly()) {
          <button
            class="primary"
            type="submit"
            [attr.form]="formId"
            [disabled]="busy() || !dirty()"
          >
            {{ locale.t('admin.save') }}
          </button>
          <button type="button" [disabled]="busy() || !dirty()" (click)="revert()">
            {{ locale.t('admin.revert') }}
          </button>
        }
      </atlas-editor-header>
      @if (error()) {
        <p class="error" role="alert">{{ error() }}</p>
      }
      @if (problems().general.length > 0) {
        <ul class="problems" role="alert">
          @for (rule of problems().general; track rule) {
            <li class="error">{{ rule }}</li>
          }
        </ul>
      }

      <form [id]="formId" (ngSubmit)="save()">
        <fieldset [disabled]="readOnly() || busy()">
          <h3>{{ locale.t('feeds.definition') }}</h3>
          <div class="fields">
            <label>
              <span>{{ locale.t('feeds.name') }}</span>
              <input name="name" [ngModel]="d().name" (ngModelChange)="set('name', $event)" />
              @for (m of problemsFor('name'); track m) {
                <small class="error" atlasProblem>{{ m }}</small>
              }
            </label>
            <label>
              <span>{{ locale.t('feeds.format') }}</span>
              <select name="format" [ngModel]="d().format" (ngModelChange)="set('format', $event)">
                <option value="json">JSON</option>
                <option value="xml">XML</option>
              </select>
              @for (m of problemsFor('format'); track m) {
                <small class="error" atlasProblem>{{ m }}</small>
              }
            </label>
            <label>
              <span>{{ locale.t('feeds.targetType') }}</span>
              <select
                name="targetType"
                [ngModel]="d().targetType"
                (ngModelChange)="set('targetType', $event)"
              >
                @for (t of targetTypes; track t) {
                  <option [value]="t">{{ locale.t('feeds.targetTypes.' + t) }}</option>
                }
              </select>
              @for (m of problemsFor('targetType'); track m) {
                <small class="error" atlasProblem>{{ m }}</small>
              }
            </label>
            <label class="wide">
              <span>{{ locale.t('feeds.url') }}</span>
              <input
                name="url"
                type="url"
                dir="ltr"
                [ngModel]="d().url"
                (ngModelChange)="set('url', $event)"
              />
              <small class="muted">{{ locale.t('feeds.urlHint') }}</small>
              @for (m of problemsFor('source.url'); track m) {
                <small class="error" atlasProblem>{{ m }}</small>
              }
            </label>
            <label class="wide">
              <span>{{ locale.t('feeds.description') }}</span>
              <textarea
                name="description"
                atlasText
                rows="2"
                [ngModel]="d().description"
                (ngModelChange)="set('description', $event)"
              ></textarea>
              @for (m of problemsFor('description'); track m) {
                <small class="error" atlasProblem>{{ m }}</small>
              }
            </label>
            <label>
              <span>{{ locale.t('feeds.schedule') }}</span>
              <select
                name="every"
                [ngModel]="d().everyMinutes"
                (ngModelChange)="set('everyMinutes', $event)"
              >
                <option [ngValue]="null">{{ locale.t('feeds.manualOnly') }}</option>
                @for (m of everyOptions(); track m) {
                  <option [ngValue]="m">{{ everyLabel(m) }}</option>
                }
              </select>
              @for (m of problemsFor('schedule.everyMinutes'); track m) {
                <small class="error" atlasProblem>{{ m }}</small>
              }
            </label>
            <label class="check">
              <input
                type="checkbox"
                name="enabled"
                [ngModel]="d().enabled"
                (ngModelChange)="set('enabled', $event)"
              />
              <span>{{ locale.t('feeds.enabled') }}</span>
            </label>
          </div>

          <h3>{{ locale.t('feeds.mapping') }}</h3>
          @if (d().rows.length === 0 && d().items === '') {
            <p class="muted">{{ locale.t('feeds.noMapping') }}</p>
            @if (!readOnly()) {
              @if (templates().length > 0) {
                <div class="fields">
                  <label>
                    <span>{{ locale.t('feeds.startFrom') }}</span>
                    <select
                      name="template"
                      [ngModel]="templateId()"
                      (ngModelChange)="templateId.set($event)"
                    >
                      <option value="">{{ locale.t('feeds.blank') }}</option>
                      @for (t of templates(); track t.id) {
                        <option [value]="t.id">{{ t.name }}</option>
                      }
                    </select>
                    <small class="muted">{{ locale.t('feeds.startFromHint') }}</small>
                  </label>
                </div>
              }
              <button type="button" (click)="startMapping()">
                {{ locale.t('feeds.startMapping') }}
              </button>
            }
          } @else {
            <p class="muted">{{ locale.t('feeds.pathsHint.' + d().format) }}</p>
            <div class="fields">
              <label>
                <span>{{ locale.t('feeds.items') }}</span>
                <input
                  name="items"
                  dir="ltr"
                  [placeholder]="d().format === 'json' ? '$.items[*]' : '/rss/channel/item'"
                  [ngModel]="d().items"
                  (ngModelChange)="set('items', $event)"
                />
                @for (m of problemsFor('mapping.items'); track m) {
                  <small class="error" atlasProblem>{{ m }}</small>
                }
              </label>
              <label>
                <span>{{ locale.t('feeds.key') }}</span>
                <input
                  name="key"
                  dir="ltr"
                  [placeholder]="d().format === 'json' ? '$.id' : 'guid'"
                  [ngModel]="d().key"
                  (ngModelChange)="set('key', $event)"
                />
                <small class="muted">{{ locale.t('feeds.keyHint') }}</small>
                @for (m of problemsFor('mapping.key'); track m) {
                  <small class="error" atlasProblem>{{ m }}</small>
                }
              </label>
            </div>

            <datalist id="feed-targets">
              @for (t of targets(); track t) {
                <option [value]="t"></option>
              }
            </datalist>
            <div class="table-scroll">
              <table class="rows">
                <thead>
                  <tr>
                    <th>{{ locale.t('feeds.source') }}</th>
                    <th>{{ locale.t('feeds.target') }}</th>
                    <th>{{ locale.t('feeds.transform') }}</th>
                    <th></th>
                  </tr>
                </thead>
                <tbody>
                  @for (row of d().rows; track $index; let i = $index) {
                    <tr>
                      <td>
                        <input
                          [name]="'source' + i"
                          dir="ltr"
                          [attr.aria-label]="locale.t('feeds.source')"
                          [placeholder]="
                            row.transform.kind === 'default' ? locale.t('feeds.constant') : ''
                          "
                          [ngModel]="row.source"
                          (ngModelChange)="setRow(i, { source: $event })"
                        />
                      </td>
                      <td>
                        <input
                          [name]="'target' + i"
                          dir="ltr"
                          list="feed-targets"
                          [attr.aria-label]="locale.t('feeds.target')"
                          [ngModel]="row.target"
                          (ngModelChange)="setRow(i, { target: $event })"
                        />
                      </td>
                      <td>
                        <div class="transform">
                          <select
                            [name]="'kind' + i"
                            [attr.aria-label]="locale.t('feeds.transform')"
                            [ngModel]="row.transform.kind"
                            (ngModelChange)="setTransform(i, { kind: $event })"
                          >
                            <option value="">{{ locale.t('feeds.kinds.none') }}</option>
                            @for (k of kinds; track k) {
                              <option [value]="k">{{ locale.t('feeds.kinds.' + k) }}</option>
                            }
                          </select>
                          @switch (row.transform.kind) {
                            @case ('case') {
                              <select
                                [name]="'to' + i"
                                [attr.aria-label]="locale.t('feeds.kinds.case')"
                                [ngModel]="row.transform.to"
                                (ngModelChange)="setTransform(i, { to: $event })"
                              >
                                <option value="upper">{{ locale.t('feeds.upper') }}</option>
                                <option value="lower">{{ locale.t('feeds.lower') }}</option>
                              </select>
                            }
                            @case ('date') {
                              <input
                                [name]="'format' + i"
                                dir="ltr"
                                list="feed-date-formats"
                                [attr.aria-label]="locale.t('feeds.dateFormat')"
                                [ngModel]="row.transform.format"
                                (ngModelChange)="setTransform(i, { format: $event })"
                              />
                              <input
                                [name]="'zone' + i"
                                dir="ltr"
                                class="short"
                                placeholder="Z"
                                [attr.aria-label]="locale.t('feeds.zone')"
                                [ngModel]="row.transform.zone"
                                (ngModelChange)="setTransform(i, { zone: $event })"
                              />
                            }
                            @case ('split') {
                              <input
                                [name]="'sep' + i"
                                class="short"
                                [attr.aria-label]="locale.t('feeds.separator')"
                                [ngModel]="row.transform.separator"
                                (ngModelChange)="setTransform(i, { separator: $event })"
                              />
                            }
                            @case ('join') {
                              <input
                                [name]="'sep' + i"
                                class="short"
                                [attr.aria-label]="locale.t('feeds.separator')"
                                [ngModel]="row.transform.separator"
                                (ngModelChange)="setTransform(i, { separator: $event })"
                              />
                            }
                            @case ('default') {
                              <input
                                [name]="'value' + i"
                                [attr.aria-label]="locale.t('feeds.defaultValue')"
                                [ngModel]="row.transform.value"
                                (ngModelChange)="setTransform(i, { value: $event })"
                              />
                            }
                          }
                        </div>
                      </td>
                      <td>
                        @if (!readOnly()) {
                          <button
                            type="button"
                            class="action"
                            [attr.aria-label]="locale.t('feeds.removeRow')"
                            (click)="removeRow(i)"
                          >
                            <span class="codicon codicon-close" aria-hidden="true"></span>
                          </button>
                        }
                      </td>
                    </tr>
                    @for (m of rowProblems(i); track m) {
                      <tr class="row-problem">
                        <td colspan="4">
                          <small class="error" atlasProblem>{{ m }}</small>
                        </td>
                      </tr>
                    }
                  }
                </tbody>
              </table>
            </div>
            <datalist id="feed-date-formats">
              @for (f of dateFormats; track f) {
                <option [value]="f"></option>
              }
            </datalist>
            @if (!readOnly()) {
              <button type="button" class="link" (click)="addRow()">
                {{ locale.t('feeds.addRow') }}
              </button>
            }
            @if (missing().length > 0) {
              <p class="hint">{{ locale.t('feeds.missing') }} {{ missing().join(', ') }}</p>
            }
            <p class="muted">{{ locale.t('feeds.constantHint') }}</p>
          }
        </fieldset>
      </form>

      @if (!readOnly() && d().rows.length > 0) {
        <h3>{{ locale.t('feeds.preview') }}</h3>
        <p class="muted">{{ locale.t('feeds.previewHint') }}</p>
        <textarea
          class="sample"
          rows="6"
          dir="ltr"
          [attr.aria-label]="locale.t('feeds.sample')"
          [maxLength]="sampleMax"
          [value]="sample()"
          (input)="sample.set($any($event.target).value)"
        ></textarea>
        @for (m of previewProblems().general; track m) {
          <small class="error" atlasProblem>{{ m }}</small>
        }
        @for (m of previewProblems().fields['sample'] ?? []; track m) {
          <small class="error" atlasProblem>{{ m }}</small>
        }
        <div class="row actions">
          <button
            type="button"
            [disabled]="previewing() || sample().trim() === ''"
            (click)="runPreview()"
          >
            {{ locale.t('feeds.runPreview') }}
          </button>
        </div>
        @if (preview(); as p) {
          <p class="muted">
            {{ locale.t('feeds.previewCount') }} {{ p.itemCount | num }} ·
            {{ locale.t('feeds.shown') }}
            {{ p.shown }}
          </p>
          <ol class="preview">
            @for (item of p.items; track item.index) {
              <li [attr.data-problems]="item.problems.length > 0 ? 'yes' : null">
                <dl>
                  @for (f of entries(item.fields); track f[0]) {
                    <dt>{{ f[0] }}</dt>
                    <dd dir="auto">{{ shown(f[1]) }}</dd>
                  }
                </dl>
                @for (m of item.problems; track m) {
                  <small class="error" atlasProblem>{{ m }}</small>
                }
              </li>
            }
          </ol>
        }
      }

      <atlas-feed-activity [feed]="feed()!" />
    }
  `,
  styleUrls: ['./admin-editor.scss'],
  styles: `
    :host {
      max-inline-size: 64rem;
    }
    .rows {
      inline-size: 100%;
      border-collapse: collapse;
      font-size: var(--font-size-label1);
    }
    .rows th {
      text-align: start;
      font-weight: normal;
      color: var(--color-fg-muted);
      font-size: var(--font-size-body2);
    }
    .rows td {
      padding-block: 2px;
      padding-inline-end: var(--spacing-size40);
      vertical-align: top;
    }
    .rows input,
    .rows select {
      inline-size: 100%;
    }
    .rows .transform {
      display: flex;
      gap: var(--spacing-size40);
    }
    .rows input.short {
      inline-size: 4rem;
    }
    .hint {
      color: var(--color-warning-text);
      font-size: var(--font-size-label1);
    }
    .sample {
      inline-size: 100%;
      font-family: monospace;
      font-size: var(--font-size-body2);
    }
    .preview {
      padding-inline-start: var(--spacing-size160);
      font-size: var(--font-size-label1);
    }
    .preview li[data-problems] {
      border-inline-start: 2px solid var(--color-danger);
      padding-inline-start: var(--spacing-size80);
    }
    .preview dl {
      display: grid;
      grid-template-columns: max-content 1fr;
      gap: 0 var(--spacing-size80);
      margin: 0 0 var(--spacing-size40);
    }
    .preview dt {
      color: var(--color-fg-muted);
    }
    .preview dd {
      margin: 0;
      overflow-wrap: anywhere;
    }
  `,
})
export class FeedEditor implements OnInit {
  readonly feedId = input.required<string>();
  readonly tabId = input.required<string>();
  /** The form the header's Save submits. */
  protected readonly formId = formId();

  private readonly api = inject(FeedsService);
  private readonly editors = inject(EditorStore);
  private readonly permissions = inject(PermissionService);
  protected readonly locale = inject(LocaleService);
  private readonly announcer = inject(Announcer);

  protected readonly targetTypes = TARGET_TYPES;
  protected readonly kinds = TRANSFORM_KINDS;
  protected readonly dateFormats = DATE_FORMATS;
  protected readonly sampleMax = SAMPLE_MAX;

  protected readonly feed = signal<InboundFeed | null>(null);
  private readonly draft = signal<FeedDraft | null>(null);
  protected readonly loadError = signal<string | null>(null);
  protected readonly error = signal<string | null>(null);
  protected readonly problems = signal<FeedProblems>(NO_FEED_PROBLEMS);
  protected readonly busy = signal(false);

  protected readonly sample = signal('');
  protected readonly preview = signal<MappingPreview | null>(null);
  protected readonly previewProblems = signal<FeedProblems>(NO_FEED_PROBLEMS);
  protected readonly previewing = signal(false);

  /** The ready-made mappings, and the one picked to start from (`''` — none of them). */
  protected readonly templates = signal<readonly FeedTemplate[]>([]);
  protected readonly templateId = signal('');

  /** Only read once `feed` is set, which is when the template reads it. */
  protected readonly d = computed(() => this.draft()!);
  /** UX only — Integration enforces `feed:admin` in the channel. */
  protected readonly readOnly = computed(() => !this.permissions.can('feed:admin'));
  /** Compared as the body Integration would be sent, so retyping a value is not an edit. */
  protected readonly dirty = computed(() => {
    const f = this.feed();
    const d = this.draft();
    return !!f && !!d && JSON.stringify(inputOf(d)) !== JSON.stringify(inputOf(draftOf(f)));
  });
  protected readonly targets = computed(() => KNOWN_TARGETS[this.d().targetType]);
  protected readonly missing = computed(() => {
    const d = this.draft();
    return d ? missingTargets(d) : [];
  });
  /** The presets, plus the feed's own interval when it is none of them. */
  protected readonly everyOptions = computed(() => {
    const own = this.draft()?.everyMinutes;
    return own != null && !EVERY.includes(own) ? [...EVERY, own].sort((a, b) => a - b) : EVERY;
  });

  ngOnInit(): void {
    this.api.get(this.feedId()).subscribe({
      next: (f) => this.adopt(f),
      error: () => this.loadError.set(this.locale.t('admin.loadError')),
    });
    // For whoever can write a mapping. Without them a mapping still starts from nothing.
    if (!this.readOnly()) {
      this.api
        .templates()
        .subscribe({ next: (t) => this.templates.set(t), error: () => undefined });
    }
  }

  protected everyLabel(minutes: number): string {
    if (minutes % 1440 === 0) return `${minutes / 1440} ${this.locale.t('feeds.days')}`;
    if (minutes % 60 === 0) return `${minutes / 60} ${this.locale.t('feeds.hours')}`;
    return `${minutes} ${this.locale.t('feeds.minutes')}`;
  }

  protected problemsFor(path: string): readonly string[] {
    return this.problems().fields[path] ?? [];
  }

  protected rowProblems(i: number): readonly string[] {
    return this.problems().rows[i] ?? [];
  }

  protected set<K extends keyof FeedDraft>(key: K, value: FeedDraft[K]): void {
    this.change((d) => ({ ...d, [key]: value }));
  }

  protected setRow(i: number, patch: Partial<RowDraft>): void {
    this.change((d) => ({ ...d, rows: d.rows.map((r, j) => (j === i ? { ...r, ...patch } : r)) }));
  }

  protected setTransform(i: number, patch: Partial<TransformDraft>): void {
    this.change((d) => ({
      ...d,
      rows: d.rows.map((r, j) => (j === i ? { ...r, transform: { ...r.transform, ...patch } } : r)),
    }));
  }

  protected addRow(): void {
    this.change((d) => ({ ...d, rows: [...d.rows, emptyRow()] }));
  }

  protected removeRow(i: number): void {
    this.change((d) => ({ ...d, rows: d.rows.filter((_, j) => j !== i) }));
  }

  protected startMapping(): void {
    const template = this.templates().find((t) => t.id === this.templateId());
    this.change((d) =>
      template ? withTemplate(d, template) : { ...d, rows: starterRows(d.targetType) },
    );
  }

  protected revert(): void {
    const f = this.feed();
    if (f) this.adopt(f);
  }

  protected save(): void {
    const f = this.feed();
    const d = this.draft();
    if (!f || !d || !this.dirty() || this.busy() || this.readOnly()) return;
    this.busy.set(true);
    this.error.set(null);
    this.problems.set(NO_FEED_PROBLEMS);
    this.api.replace(f.id, inputOf(d), f.version).subscribe({
      next: (saved) => {
        this.announcer.say(this.locale.t('editor.saved'));
        this.busy.set(false);
        this.adopt(saved);
      },
      error: (err: { status?: number; error?: { message?: string } }) => {
        this.busy.set(false);
        const message = err.error?.message;
        if (err.status === 422 && message) {
          this.problems.set(placeFeedProblems(rulesOf(err, message)));
        } else if (err.status === 409) {
          this.error.set(this.locale.t('feeds.stale'));
        } else {
          this.error.set(message ?? this.locale.t('admin.writeError'));
        }
      },
    });
  }

  /** The mapping AS EDITED, over the sample — nothing is saved or fetched. */
  protected runPreview(): void {
    const d = this.draft();
    const mapping = d ? mappingOf(d) : undefined;
    if (!d || !mapping || this.previewing()) return;
    this.previewing.set(true);
    this.previewProblems.set(NO_FEED_PROBLEMS);
    this.preview.set(null);
    const { format, targetType } = d;
    this.api.preview({ format, targetType, mapping, sample: this.sample() }).subscribe({
      next: (p) => {
        this.previewing.set(false);
        this.preview.set(p);
      },
      error: (err: { status?: number; error?: { message?: string } }) => {
        this.previewing.set(false);
        // A mapping problem is the mapping's: placed on the form, as a save would place it.
        const placed = placeFeedProblems(rulesOf(err, this.locale.t('feeds.previewError')));
        this.previewProblems.set({ ...placed, fields: { sample: placed.fields['sample'] ?? [] } });
        this.problems.set({ ...placed, general: [] });
      },
    });
  }

  protected entries(fields: Record<string, unknown>): [string, unknown][] {
    return Object.entries(fields);
  }

  /** A mapped value as text: a lookup as the label it will be resolved by, a list joined. */
  protected shown(value: unknown): string {
    if (Array.isArray(value)) return value.map((v) => this.shown(v)).join(' · ');
    if (value !== null && typeof value === 'object' && 'lookup' in value && 'label' in value) {
      const v = value as { lookup: string; label: string };
      return `${v.label} (${this.locale.t('feeds.lookupIn')} ${v.lookup})`;
    }
    return typeof value === 'string' ? value : JSON.stringify(value);
  }

  private change(fn: (d: FeedDraft) => FeedDraft): void {
    this.draft.update((d) => (d ? fn(d) : d));
    this.editors.setDirty(this.tabId(), this.dirty());
  }

  private adopt(f: InboundFeed): void {
    this.feed.set(f);
    this.draft.set(draftOf(f));
    this.problems.set(NO_FEED_PROBLEMS);
    this.editors.setDirty(this.tabId(), false);
  }
}

/**
 * Open a feed's tab. Here, not in the panel: the editor area defers each editor kind, and an eager
 * import of an editor module would pull it back into the initial bundle.
 */
export function openFeed(editors: EditorStore, feed: Pick<InboundFeed, 'id' | 'name'>): void {
  editors.open({ type: 'feed', resourceId: feed.id, title: feed.name, icon: 'codicon-rss' });
}

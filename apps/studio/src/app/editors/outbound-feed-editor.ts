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
import type {
  DeliveryReceipt,
  FeedKey,
  OutboundFeed,
  OutboundFeedInput,
  PushState,
} from '../core/generated/integration.types.ts';
import { CategoriesService } from '../core/categories.service.ts';
import type { Category } from '../core/generated/mam.types.ts';
import { Announcer } from '../core/announcer.ts';
import { LocaleService } from '../core/locale.service.ts';
import { OutboundFeedsService } from '../core/outbound-feeds.service.ts';
import { PermissionService } from '../core/permission.service.ts';
import { EditorStore } from '../workbench/editor.store.ts';
import { EditorHeader, formId } from './editor-header.ts';
import { formatWhen } from '../core/format.ts';
import { ServiceWords } from '../core/service-words.component.ts';

export type OutboundKind = OutboundFeedInput['kind'];
export const OUTBOUND_KINDS: readonly OutboundKind[] = [
  'epg-xmltv',
  'epg-tv-anytime',
  'hbbtv-launcher',
  'custom',
];

/** What a custom feed may publish, by source (integration-feeds §13.17) — Integration refuses the rest. */
export const ASSET_FIELDS = [
  'id',
  'title',
  'description',
  'mediaType',
  'durationSec',
  'categoryId',
  'genre',
  'productionDate',
  'episodeNo',
  'recommendedBroadcastStart',
  'recommendedBroadcastEnd',
  'expiresAt',
  'createdAt',
  'updatedAt',
] as const;
export const SCHEDULE_FIELDS = [
  'itemId',
  'start',
  'end',
  'title',
  'subTitle',
  'description',
  'episode',
  'live',
  'categoryId',
] as const;

export interface AppRow {
  name: string;
  url: string;
  /** '' — offered whatever is on air. */
  categoryId: string;
}

export interface CustomDraft {
  source: 'assets' | 'schedule';
  /** The category whose subtree an assets source publishes. */
  categoryId: string;
  format: 'json' | 'xml';
  fields: Array<{ from: string; as: string }>;
}

/** The editable half of an outbound feed. The slug is not here: it is fixed at creation. */
export interface OutboundDraft {
  name: string;
  description: string;
  kind: OutboundKind;
  enabled: boolean;
  /** EP-37.11: an hbbtv-launcher feed's red-button apps. */
  apps: AppRow[];
  /** EP-37.5: a custom feed's definition. */
  custom: CustomDraft;
  /** EP-37.6: where the document is POSTed when it changes; '' — no push. */
  pushUrl: string;
}

export const emptyCustom = (): CustomDraft => ({
  source: 'assets',
  categoryId: '',
  format: 'json',
  fields: [{ from: 'title', as: 'title' }],
});

export const draftOf = (f: OutboundFeed): OutboundDraft => ({
  name: f.name,
  description: f.description ?? '',
  kind: f.kind,
  enabled: f.enabled,
  apps: (f.launcher?.apps ?? []).map((a) => ({
    name: a.name,
    url: a.url,
    categoryId: a.categoryId ?? '',
  })),
  custom: f.custom
    ? {
        source: f.custom.source.type,
        categoryId: f.custom.source.categoryId ?? '',
        format: f.custom.format,
        fields: f.custom.fields.map((x) => ({ from: x.from, as: x.as })),
      }
    : emptyCustom(),
  pushUrl: f.push?.url ?? '',
});

/**
 * What Integration is sent — WHOLE, the slug as it is. Each kind's own part rides only with that
 * kind (Integration refuses a launcher's apps on any other, and requires a custom feed's definition),
 * and a field left blank is dropped. Before EP-37.5's editor, this sent the five common fields only,
 * and every save erased a launcher's apps.
 */
export const inputOf = (f: OutboundFeed, d: OutboundDraft): OutboundFeedInput => {
  const apps = d.apps
    .map((a) => ({ name: a.name.trim(), url: a.url.trim(), categoryId: a.categoryId }))
    .filter((a) => a.name !== '' || a.url !== '')
    .map((a) => ({
      name: a.name,
      url: a.url,
      ...(a.categoryId !== '' ? { categoryId: a.categoryId } : {}),
    }));
  const fields = d.custom.fields
    .map((x) => ({ from: x.from, as: x.as.trim() }))
    .filter((x) => x.from !== '' && x.as !== '');
  const pushUrl = d.pushUrl.trim();
  return {
    name: d.name.trim(),
    ...(d.description.trim() !== '' ? { description: d.description } : {}),
    slug: f.slug,
    kind: d.kind,
    enabled: d.enabled,
    ...(d.kind === 'hbbtv-launcher' && (apps.length > 0 || f.launcher !== undefined)
      ? { launcher: { apps } }
      : {}),
    ...(d.kind === 'custom'
      ? {
          custom: {
            source:
              d.custom.source === 'assets'
                ? { type: 'assets' as const, categoryId: d.custom.categoryId }
                : { type: 'schedule' as const },
            format: d.custom.format,
            fields,
          },
        }
      : {}),
    ...(d.kind !== 'hbbtv-launcher' && pushUrl !== '' ? { push: { url: pushUrl } } : {}),
  };
};

/** Open an outbound feed as an editor tab. */
export function openOutboundFeed(
  editors: EditorStore,
  feed: Pick<OutboundFeed, 'id' | 'name'>,
): void {
  editors.open({
    type: 'outbound-feed',
    resourceId: feed.id,
    title: feed.name,
    icon: 'codicon-radio-tower',
  });
}

/**
 * An outbound feed, as an editor tab (EP-37.12; integration-feeds.md §13.8, §13.11). Its definition —
 * name, kind, enabled; the slug and the URL a partner pulls are shown, not edited — and its API
 * keys, to `feed:admin` only (UX; Integration enforces it).
 *
 * A key's secret is shown ONCE, in the answer that issued it: Integration keeps only its hash. The
 * panel says so, offers a copy, and forgets the secret when dismissed or when the tab closes — it is
 * never written anywhere Studio keeps state. Rotation is issue a new key, hand it over, revoke the
 * old; a revoked key stays listed (its audit and receipts name it).
 */
@Component({
  selector: 'atlas-outbound-feed-editor',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [ContentText, FormsModule, EditorHeader, ServiceWords],
  template: `
    @if (loadError()) {
      <p class="error" role="alert">{{ loadError() }}</p>
    } @else if (!feed()) {
      <p class="muted">{{ locale.t('admin.loading') }}</p>
    } @else {
      <atlas-editor-header [heading]="feed()!.name" [version]="feed()!.version">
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
      <p class="muted">
        {{ locale.t('outbound.pullAt') }} <code dir="ltr">{{ pullUrl() }}</code>
      </p>
      @if (conflict()) {
        <p class="error" role="alert">
          {{ locale.t('outbound.conflict') }}
          <button type="button" class="link" (click)="reload()">
            {{ locale.t('outbound.reload') }}
          </button>
        </p>
      }
      @if (error()) {
        <p class="error" role="alert">{{ error() }}</p>
      }

      <form [id]="formId" (ngSubmit)="save()">
        <fieldset [disabled]="readOnly() || busy()">
          <div class="fields">
            <label>
              <span>{{ locale.t('outbound.name') }}</span>
              <input name="name" [ngModel]="d().name" (ngModelChange)="set('name', $event)" />
            </label>
            <label>
              <span>{{ locale.t('outbound.slug') }}</span>
              <input name="slug" dir="ltr" [value]="feed()!.slug" disabled />
              <small class="muted">{{ locale.t('outbound.slugFixed') }}</small>
            </label>
            <label>
              <span>{{ locale.t('outbound.kind') }}</span>
              <select name="kind" [ngModel]="d().kind" (ngModelChange)="set('kind', $event)">
                @for (k of kinds; track k) {
                  <option [value]="k">{{ locale.t('outbound.kinds.' + k) }}</option>
                }
              </select>
            </label>
            <label>
              <span>{{ locale.t('outbound.description') }}</span>
              <input
                name="description"
                atlasText
                [ngModel]="d().description"
                (ngModelChange)="set('description', $event)"
              />
            </label>
            <label class="check">
              <input
                type="checkbox"
                name="enabled"
                [ngModel]="d().enabled"
                (ngModelChange)="set('enabled', $event)"
              />
              <span>{{ locale.t('outbound.enabled') }}</span>
            </label>
          </div>

          @if (d().kind === 'custom') {
            <section class="part" data-part="custom">
              <h3>{{ locale.t('outbound.custom.title') }}</h3>
              <div class="fields">
                <label>
                  <span>{{ locale.t('outbound.custom.source') }}</span>
                  <select
                    name="customSource"
                    [ngModel]="d().custom.source"
                    (ngModelChange)="setCustom('source', $event)"
                  >
                    <option value="assets">{{ locale.t('outbound.custom.sourceAssets') }}</option>
                    <option value="schedule">
                      {{ locale.t('outbound.custom.sourceSchedule') }}
                    </option>
                  </select>
                </label>
                @if (d().custom.source === 'assets') {
                  <label>
                    <span>{{ locale.t('outbound.custom.category') }}</span>
                    <select
                      name="customCategory"
                      [ngModel]="d().custom.categoryId"
                      (ngModelChange)="setCustom('categoryId', $event)"
                    >
                      <option value="">{{ locale.t('outbound.custom.pickCategory') }}</option>
                      @for (c of categories(); track c.id) {
                        <option [value]="c.id">{{ c.path }}</option>
                      }
                    </select>
                  </label>
                }
                <label>
                  <span>{{ locale.t('outbound.custom.format') }}</span>
                  <select
                    name="customFormat"
                    [ngModel]="d().custom.format"
                    (ngModelChange)="setCustom('format', $event)"
                  >
                    <option value="json">JSON</option>
                    <option value="xml">XML</option>
                  </select>
                </label>
              </div>
              <p class="muted">{{ locale.t('outbound.custom.fieldsWhy') }}</p>
              <div class="table-scroll">
                <table class="rows">
                  <thead>
                    <tr>
                      <th>{{ locale.t('outbound.custom.from') }}</th>
                      <th>{{ locale.t('outbound.custom.as') }}</th>
                      <th></th>
                    </tr>
                  </thead>
                  <tbody>
                    @for (f of d().custom.fields; track $index; let i = $index) {
                      <tr>
                        <td>
                          <select
                            [name]="'from-' + i"
                            [attr.aria-label]="locale.t('outbound.custom.from')"
                            [ngModel]="f.from"
                            (ngModelChange)="setField(i, 'from', $event)"
                          >
                            @for (x of sourceFields(); track x) {
                              <option [value]="x">{{ x }}</option>
                            }
                          </select>
                        </td>
                        <td>
                          <input
                            [name]="'as-' + i"
                            [attr.aria-label]="locale.t('outbound.custom.as')"
                            dir="ltr"
                            maxlength="64"
                            [ngModel]="f.as"
                            (ngModelChange)="setField(i, 'as', $event)"
                          />
                        </td>
                        <td>
                          <button type="button" class="link" (click)="removeField(i)">
                            {{ locale.t('outbound.remove') }}
                          </button>
                        </td>
                      </tr>
                    }
                  </tbody>
                </table>
              </div>
              <button
                type="button"
                class="link"
                [disabled]="d().custom.fields.length >= 30"
                (click)="addField()"
              >
                {{ locale.t('outbound.custom.addField') }}
              </button>
            </section>
          }

          @if (d().kind === 'hbbtv-launcher') {
            <section class="part" data-part="launcher">
              <h3>{{ locale.t('outbound.apps.title') }}</h3>
              <p class="muted">{{ locale.t('outbound.apps.why') }}</p>
              @if (d().apps.length > 0) {
                <div class="table-scroll">
                  <table class="rows">
                    <thead>
                      <tr>
                        <th>{{ locale.t('outbound.apps.name') }}</th>
                        <th>{{ locale.t('outbound.apps.url') }}</th>
                        <th>{{ locale.t('outbound.apps.category') }}</th>
                        <th></th>
                      </tr>
                    </thead>
                    <tbody>
                      @for (a of d().apps; track $index; let i = $index) {
                        <tr>
                          <td>
                            <input
                              [name]="'app-name-' + i"
                              [attr.aria-label]="locale.t('outbound.apps.name')"
                              maxlength="120"
                              [ngModel]="a.name"
                              (ngModelChange)="setApp(i, 'name', $event)"
                            />
                          </td>
                          <td>
                            <input
                              [name]="'app-url-' + i"
                              [attr.aria-label]="locale.t('outbound.apps.url')"
                              dir="ltr"
                              type="url"
                              maxlength="2048"
                              [ngModel]="a.url"
                              (ngModelChange)="setApp(i, 'url', $event)"
                            />
                          </td>
                          <td>
                            <select
                              [name]="'app-category-' + i"
                              [attr.aria-label]="locale.t('outbound.apps.category')"
                              [ngModel]="a.categoryId"
                              (ngModelChange)="setApp(i, 'categoryId', $event)"
                            >
                              <option value="">{{ locale.t('outbound.apps.always') }}</option>
                              @for (c of categories(); track c.id) {
                                <option [value]="c.id">{{ c.path }}</option>
                              }
                            </select>
                          </td>
                          <td>
                            <button type="button" class="link" (click)="removeApp(i)">
                              {{ locale.t('outbound.remove') }}
                            </button>
                          </td>
                        </tr>
                      }
                    </tbody>
                  </table>
                </div>
              }
              <button
                type="button"
                class="link"
                [disabled]="d().apps.length >= 20"
                (click)="addApp()"
              >
                {{ locale.t('outbound.apps.add') }}
              </button>
            </section>
          } @else {
            <section class="part" data-part="push">
              <h3>{{ locale.t('outbound.push.title') }}</h3>
              <label class="wide">
                <span>{{ locale.t('outbound.push.url') }}</span>
                <input
                  name="pushUrl"
                  dir="ltr"
                  type="url"
                  maxlength="2048"
                  placeholder="https://"
                  [ngModel]="d().pushUrl"
                  (ngModelChange)="set('pushUrl', $event)"
                />
                <small class="muted">{{ locale.t('outbound.push.urlWhy') }}</small>
              </label>
            </section>
          }
        </fieldset>
      </form>

      @if (!readOnly()) {
        <section class="keys">
          <h3>{{ locale.t('outbound.keys') }}</h3>
          <p class="muted">{{ locale.t('outbound.keysWhy') }}</p>

          @if (secret(); as s) {
            <div class="secret" role="alert">
              <p>
                <strong>{{ locale.t('outbound.secretOnce') }}</strong>
              </p>
              <code dir="ltr" class="value">{{ s }}</code>
              <div class="row">
                <button type="button" (click)="copy(s)">{{ locale.t('outbound.copy') }}</button>
                @if (copied()) {
                  <span class="muted">{{ locale.t('outbound.copied') }}</span>
                }
                <button type="button" class="link" (click)="dismiss()">
                  {{ locale.t('outbound.stored') }}
                </button>
              </div>
            </div>
          }

          <form class="row" (ngSubmit)="issue()">
            <input
              name="label"
              [attr.aria-label]="locale.t('outbound.labelHint')"
              [(ngModel)]="label"
              maxlength="120"
              [placeholder]="locale.t('outbound.labelHint')"
              autocomplete="off"
            />
            <button type="submit" [disabled]="busy() || liveKeys() >= 5">
              {{ locale.t('outbound.issue') }}
            </button>
            @if (liveKeys() >= 5) {
              <span class="muted">{{ locale.t('outbound.keyCap') }}</span>
            }
          </form>

          @if (keys().length === 0) {
            <p class="muted">{{ locale.t('outbound.noKeys') }}</p>
          } @else {
            <div class="table-scroll">
              <table>
                <thead>
                  <tr>
                    <th>{{ locale.t('outbound.prefix') }}</th>
                    <th>{{ locale.t('outbound.label') }}</th>
                    <th>{{ locale.t('outbound.issued') }}</th>
                    <th></th>
                  </tr>
                </thead>
                <tbody>
                  @for (k of keys(); track k.id) {
                    <tr [class.revoked]="k.revokedAt">
                      <td dir="ltr">
                        <code>afk_{{ k.prefix }}…</code>
                      </td>
                      <td>{{ k.label ?? '' }}</td>
                      <td>{{ when(k.createdAt) }} · {{ k.createdBy }}</td>
                      <td>
                        @if (k.revokedAt) {
                          <span class="state" data-state="disabled"
                            >{{ locale.t('outbound.revoked') }} {{ when(k.revokedAt) }}</span
                          >
                        } @else {
                          <button
                            type="button"
                            class="danger"
                            [disabled]="busy()"
                            (click)="revoke(k)"
                          >
                            {{ locale.t('outbound.revoke') }}
                          </button>
                        }
                      </td>
                    </tr>
                  }
                </tbody>
              </table>
            </div>
          }
        </section>

        @if (feed()!.push && feed()!.kind !== 'hbbtv-launcher') {
          <section class="pushing" data-part="push-state">
            <h3>{{ locale.t('outbound.push.state') }}</h3>
            <p class="muted">
              <code dir="ltr">{{ feed()!.push!.url }}</code>
            </p>
            @if (pushSecret(); as s) {
              <div class="secret" role="alert">
                <p>
                  <strong>{{ locale.t('outbound.push.secretOnce') }}</strong>
                </p>
                <code dir="ltr" class="value">{{ s }}</code>
                <div class="row">
                  <button type="button" (click)="copy(s)">{{ locale.t('outbound.copy') }}</button>
                  <button type="button" class="link" (click)="pushSecret.set(null)">
                    {{ locale.t('outbound.stored') }}
                  </button>
                </div>
              </div>
            }
            @if (push(); as ps) {
              <dl class="facts">
                <dt>{{ locale.t('outbound.push.secret') }}</dt>
                <dd>
                  {{
                    ps.hasSecret
                      ? locale.t('outbound.push.hasSecret')
                      : locale.t('outbound.push.noSecret')
                  }}
                </dd>
                <dt>{{ locale.t('outbound.push.lastPushed') }}</dt>
                <dd>{{ ps.lastPushedAt ? when(ps.lastPushedAt) : '—' }}</dd>
                <dt>{{ locale.t('outbound.push.nextCheck') }}</dt>
                <dd>{{ ps.nextCheckAt ? when(ps.nextCheckAt) : '—' }}</dd>
                @if (ps.lastError) {
                  <dt>{{ locale.t('outbound.push.lastError') }}</dt>
                  <dd class="error">
                    <span [atlasWords]="ps.lastError"></span> ({{ ps.attempt }})
                  </dd>
                }
              </dl>
              <div class="row">
                <button type="button" [disabled]="busy()" (click)="issuePushSecret(ps.hasSecret)">
                  {{
                    ps.hasSecret
                      ? locale.t('outbound.push.rotate')
                      : locale.t('outbound.push.issue')
                  }}
                </button>
                <button
                  type="button"
                  [disabled]="busy() || !ps.hasSecret || ps.forced"
                  (click)="pushNow()"
                >
                  {{ ps.forced ? locale.t('outbound.push.queued') : locale.t('outbound.push.now') }}
                </button>
              </div>
            }
          </section>
        }

        <section class="deliveries" data-part="deliveries">
          <h3>{{ locale.t('outbound.deliveries.title') }}</h3>
          <div class="row">
            <select
              name="receiptKind"
              [attr.aria-label]="locale.t('outbound.deliveries.kind')"
              [ngModel]="receiptKind()"
              (ngModelChange)="filterReceipts($event)"
            >
              <option value="">{{ locale.t('outbound.deliveries.all') }}</option>
              <option value="pull">{{ locale.t('outbound.deliveries.pull') }}</option>
              <option value="push">{{ locale.t('outbound.deliveries.push') }}</option>
            </select>
          </div>
          @if (receipts().length === 0) {
            <p class="muted">{{ locale.t('outbound.deliveries.none') }}</p>
          } @else {
            <div class="table-scroll">
              <table>
                <thead>
                  <tr>
                    <th>{{ locale.t('outbound.deliveries.at') }}</th>
                    <th>{{ locale.t('outbound.deliveries.kind') }}</th>
                    <th>{{ locale.t('outbound.deliveries.who') }}</th>
                    <th>{{ locale.t('outbound.deliveries.status') }}</th>
                    <th>{{ locale.t('outbound.deliveries.size') }}</th>
                  </tr>
                </thead>
                <tbody>
                  @for (r of receipts(); track r.id) {
                    <tr [class.failed]="r.status === 0 || r.status >= 400">
                      <td>{{ when(r.at) }}</td>
                      <td>{{ locale.t('outbound.deliveries.' + r.kind) }}</td>
                      <td dir="ltr">
                        @if (r.keyId) {
                          <code>afk_{{ keyPrefix(r.keyId) }}…</code>
                        } @else {
                          —
                        }
                      </td>
                      <td>
                        {{ r.status === 0 ? locale.t('outbound.deliveries.noAnswer') : r.status }}
                        @if (r.detail) {
                          <small class="muted"> · <span [atlasWords]="r.detail"></span></small>
                        }
                      </td>
                      <td>{{ r.bytes !== undefined ? r.bytes : '—' }}</td>
                    </tr>
                  }
                </tbody>
              </table>
            </div>
            @if (receiptsNext()) {
              <button type="button" class="link" (click)="moreReceipts()">
                {{ locale.t('outbound.deliveries.more') }}
              </button>
            }
          }
        </section>
      }
    }
  `,
  styleUrls: ['./admin-editor.scss'],
  styles: `
    .keys {
      margin-block-start: var(--spacing-size160);
    }
    .part {
      margin-block: var(--spacing-size120);
    }
    .part h3 {
      margin-block: 0 var(--spacing-size40);
      font-size: var(--font-size-body1);
    }
    table.rows td input,
    table.rows td select {
      inline-size: 100%;
    }
    .secret {
      border: 1px solid var(--color-border);
      padding: var(--spacing-size80);
      margin-block-end: var(--spacing-size80);
    }
    .secret .value {
      display: block;
      word-break: break-all;
      margin-block: var(--spacing-size40);
    }
    table {
      inline-size: 100%;
      border-collapse: collapse;
      font-size: var(--font-size-label1);
    }
    th,
    td {
      text-align: start;
      padding: 2px var(--spacing-size40);
    }
    tr.revoked td {
      color: var(--color-fg-muted);
    }
    .pushing,
    .deliveries {
      margin-block-start: var(--spacing-size160);
    }
    .facts {
      display: grid;
      grid-template-columns: max-content 1fr;
      gap: 2px var(--spacing-size80);
      font-size: var(--font-size-label1);
    }
    .facts dt {
      color: var(--color-fg-muted);
    }
    .facts dd {
      margin: 0;
    }
    tr.failed td {
      color: var(--color-danger-text);
    }
  `,
})
export class OutboundFeedEditor implements OnInit {
  readonly feedId = input.required<string>();
  readonly tabId = input.required<string>();
  /** The form the header's Save submits. */
  protected readonly formId = formId();

  private readonly api = inject(OutboundFeedsService);
  private readonly categoriesApi = inject(CategoriesService);
  private readonly editors = inject(EditorStore);
  private readonly permissions = inject(PermissionService);
  protected readonly locale = inject(LocaleService);
  private readonly announcer = inject(Announcer);

  protected readonly kinds = OUTBOUND_KINDS;
  protected readonly feed = signal<OutboundFeed | null>(null);
  private readonly draft = signal<OutboundDraft | null>(null);
  protected readonly keys = signal<FeedKey[]>([]);
  /** EP-37.6: the push state, and the signing secret just issued — held until dismissed, never stored. */
  protected readonly push = signal<PushState | null>(null);
  protected readonly pushSecret = signal<string | null>(null);
  /** EP-37.7: the receipts shown, the kind filtered by, and the next page's cursor. */
  protected readonly receipts = signal<DeliveryReceipt[]>([]);
  protected readonly receiptKind = signal<'' | 'pull' | 'push'>('');
  protected readonly receiptsNext = signal<string | undefined>(undefined);
  /** The channel's categories — what a custom source and a launcher app are scoped to. */
  protected readonly categories = signal<Category[]>([]);
  /** The secret of the key just issued — held only until dismissed; never stored. */
  protected readonly secret = signal<string | null>(null);
  protected readonly copied = signal(false);
  protected readonly loadError = signal<string | null>(null);
  protected readonly error = signal<string | null>(null);
  protected readonly conflict = signal(false);
  protected readonly busy = signal(false);
  protected label = '';

  protected readonly d = computed(() => this.draft()!);
  /** UX only — Integration enforces `feed:admin` on writes and on every key route. */
  protected readonly readOnly = computed(() => !this.permissions.can('feed:admin'));
  protected readonly dirty = computed(() => {
    const f = this.feed();
    const d = this.draft();
    return !!f && !!d && JSON.stringify(inputOf(f, d)) !== JSON.stringify(inputOf(f, draftOf(f)));
  });
  protected readonly sourceFields = computed<readonly string[]>(() =>
    this.d().custom.source === 'schedule' ? SCHEDULE_FIELDS : ASSET_FIELDS,
  );
  protected readonly liveKeys = computed(() => this.keys().filter((k) => !k.revokedAt).length);
  protected readonly pullUrl = computed(
    () => `${globalThis.location?.origin ?? ''}/pub/${this.feed()?.slug ?? ''}`,
  );

  ngOnInit(): void {
    this.reload();
  }

  protected reload(): void {
    this.conflict.set(false);
    this.error.set(null);
    this.api.get(this.feedId()).subscribe({
      next: (f) => {
        this.adopt(f);
        if (!this.readOnly()) {
          this.loadKeys();
          this.loadReceipts();
          if (f.push && f.kind !== 'hbbtv-launcher') this.loadPush();
        }
        if (f.kind === 'custom' || f.kind === 'hbbtv-launcher') this.loadCategories();
      },
      error: () => this.loadError.set(this.locale.t('admin.loadError')),
    });
  }

  protected set<K extends keyof OutboundDraft>(key: K, value: OutboundDraft[K]): void {
    this.draft.update((d) => (d ? { ...d, [key]: value } : d));
    if (key === 'kind' && (value === 'custom' || value === 'hbbtv-launcher')) this.loadCategories();
    this.editors.setDirty(this.tabId(), this.dirty());
  }

  protected setCustom<K extends keyof CustomDraft>(key: K, value: CustomDraft[K]): void {
    this.draft.update((d) => {
      if (!d) return d;
      const custom = { ...d.custom, [key]: value };
      // A source's field list is its own: fields the new source cannot publish are dropped.
      if (key === 'source') {
        const allowed: readonly string[] = value === 'schedule' ? SCHEDULE_FIELDS : ASSET_FIELDS;
        custom.fields = custom.fields.filter((x) => allowed.includes(x.from));
      }
      return { ...d, custom };
    });
    this.editors.setDirty(this.tabId(), this.dirty());
  }

  protected setField(i: number, key: 'from' | 'as', value: string): void {
    this.editRows('custom', i, key, value);
  }

  protected addField(): void {
    const first = this.sourceFields()[0] ?? 'title';
    this.draft.update((d) =>
      d
        ? { ...d, custom: { ...d.custom, fields: [...d.custom.fields, { from: first, as: '' }] } }
        : d,
    );
    this.editors.setDirty(this.tabId(), this.dirty());
  }

  protected removeField(i: number): void {
    this.draft.update((d) =>
      d ? { ...d, custom: { ...d.custom, fields: d.custom.fields.filter((_, j) => j !== i) } } : d,
    );
    this.editors.setDirty(this.tabId(), this.dirty());
  }

  protected setApp(i: number, key: keyof AppRow, value: string): void {
    this.editRows('apps', i, key, value);
  }

  protected addApp(): void {
    this.draft.update((d) =>
      d ? { ...d, apps: [...d.apps, { name: '', url: '', categoryId: '' }] } : d,
    );
    this.editors.setDirty(this.tabId(), this.dirty());
  }

  protected removeApp(i: number): void {
    this.draft.update((d) => (d ? { ...d, apps: d.apps.filter((_, j) => j !== i) } : d));
    this.editors.setDirty(this.tabId(), this.dirty());
  }

  /** One cell of a row list: an app's, or a custom field's. */
  private editRows(list: 'apps' | 'custom', i: number, key: string, value: string): void {
    this.draft.update((d) => {
      if (!d) return d;
      if (list === 'apps') {
        return { ...d, apps: d.apps.map((a, j) => (j === i ? { ...a, [key]: value } : a)) };
      }
      const fields = d.custom.fields.map((x, j) => (j === i ? { ...x, [key]: value } : x));
      return { ...d, custom: { ...d.custom, fields } };
    });
    this.editors.setDirty(this.tabId(), this.dirty());
  }

  private loadReceipts(cursor?: string): void {
    const kind = this.receiptKind();
    this.api
      .receipts(this.feedId(), {
        ...(kind !== '' ? { kind } : {}),
        ...(cursor !== undefined ? { cursor } : {}),
      })
      .subscribe({
        next: (page) => {
          this.receipts.update((rs) =>
            cursor === undefined ? page.items : [...rs, ...page.items],
          );
          this.receiptsNext.set(page.next);
        },
        error: () => this.error.set(this.locale.t('admin.loadError')),
      });
  }

  private loadPush(): void {
    this.api.pushState(this.feedId()).subscribe({
      next: (state) => this.push.set(state),
      error: () => this.error.set(this.locale.t('admin.loadError')),
    });
  }

  private loadCategories(): void {
    if (this.categories().length > 0) return;
    this.categoriesApi.list().subscribe({
      next: (cs) => this.categories.set(cs),
      // Pickers fall back to empty; Integration still checks what is saved.
      error: () => this.categories.set([]),
    });
  }

  protected revert(): void {
    const f = this.feed();
    if (f) this.adopt(f);
  }

  protected save(): void {
    const f = this.feed();
    const d = this.draft();
    if (!f || !d || !this.dirty() || this.busy() || this.readOnly()) return;
    this.begin();
    this.api.replace(f.id, inputOf(f, d), f.version).subscribe({
      next: (saved) => {
        this.announcer.say(this.locale.t('editor.saved'));
        this.busy.set(false);
        this.adopt(saved);
        // A push address added (or changed) by this save: its state was never read, so the panel
        // would show the address and nothing to act on (found in a browser, 2026-12-21).
        if (saved.push && saved.kind !== 'hbbtv-launcher') this.loadPush();
        else this.push.set(null);
      },
      error: (err: { status?: number; error?: { message?: string } }) => this.fail(err),
    });
  }

  protected issue(): void {
    const f = this.feed();
    if (!f || this.busy() || this.readOnly()) return;
    this.begin();
    const label = this.label.trim();
    this.api.issueKey(f.id, label === '' ? undefined : label).subscribe({
      next: ({ key, secret }) => {
        this.busy.set(false);
        this.label = '';
        this.copied.set(false);
        this.secret.set(secret);
        this.keys.update((ks) => [key, ...ks]);
      },
      error: (err: { status?: number; error?: { message?: string } }) => this.fail(err),
    });
  }

  protected revoke(key: FeedKey): void {
    const f = this.feed();
    if (!f || this.busy() || this.readOnly()) return;
    if (!globalThis.confirm?.(this.locale.t('outbound.revokeConfirm'))) return;
    this.begin();
    this.api.revokeKey(f.id, key.id).subscribe({
      next: (revoked) => {
        this.busy.set(false);
        this.keys.update((ks) => ks.map((k) => (k.id === revoked.id ? revoked : k)));
      },
      error: (err: { status?: number; error?: { message?: string } }) => this.fail(err),
    });
  }

  protected issuePushSecret(rotating: boolean): void {
    const f = this.feed();
    if (!f || this.busy() || this.readOnly()) return;
    if (rotating && !globalThis.confirm?.(this.locale.t('outbound.push.rotateConfirm'))) return;
    this.begin();
    this.api.issuePushSecret(f.id).subscribe({
      next: ({ secret }) => {
        this.busy.set(false);
        this.copied.set(false);
        this.pushSecret.set(secret);
        this.loadPush();
      },
      error: (err: { status?: number; error?: { message?: string } }) => this.fail(err),
    });
  }

  protected pushNow(): void {
    const f = this.feed();
    if (!f || this.busy() || this.readOnly()) return;
    this.begin();
    this.api.pushNow(f.id).subscribe({
      next: (state) => {
        this.busy.set(false);
        this.push.set(state);
      },
      error: (err: { status?: number; error?: { message?: string } }) => this.fail(err),
    });
  }

  protected filterReceipts(kind: '' | 'pull' | 'push'): void {
    this.receiptKind.set(kind);
    this.receipts.set([]);
    this.receiptsNext.set(undefined);
    this.loadReceipts();
  }

  protected moreReceipts(): void {
    const cursor = this.receiptsNext();
    if (cursor !== undefined) this.loadReceipts(cursor);
  }

  /** A receipt names a key by id; people tell keys apart by their prefix. */
  protected keyPrefix(keyId: string): string {
    return this.keys().find((k) => k.id === keyId)?.prefix ?? '????????';
  }

  protected copy(secret: string): void {
    void globalThis.navigator?.clipboard?.writeText(secret).then(() => this.copied.set(true));
  }

  protected dismiss(): void {
    this.secret.set(null);
    this.copied.set(false);
  }

  protected when(iso: string): string {
    return formatWhen(this.locale.locale(), iso);
  }

  private loadKeys(): void {
    this.api.keys(this.feedId()).subscribe({
      next: (ks) => this.keys.set(ks),
      error: () => this.error.set(this.locale.t('admin.loadError')),
    });
  }

  private begin(): void {
    this.busy.set(true);
    this.error.set(null);
    this.conflict.set(false);
  }

  private fail(err: { status?: number; error?: { message?: string } }): void {
    this.busy.set(false);
    if (err.status === 409 && this.dirty()) this.conflict.set(true);
    else this.error.set(err.error?.message ?? this.locale.t('admin.writeError'));
  }

  private adopt(f: OutboundFeed): void {
    this.feed.set(f);
    this.draft.set(draftOf(f));
    this.editors.setDirty(this.tabId(), false);
  }
}

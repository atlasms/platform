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
import type { ContentSource } from '../core/content-language.ts';
import { ContentText } from '../core/content-text.directive.ts';
import { CategoriesService } from '../core/categories.service.ts';
import { WebSitesStore } from '../core/web-sites.store.ts';
import { categoryLabel, moveTargets } from '../core/category-tree.ts';
import type {
  Category,
  CategoryInheritance,
  CastEntry,
  MediaDefaultField,
  Person,
  UpdateCategoryInput,
  VocabularyTerm,
} from '../core/generated/mam.types.ts';
import { PeopleService } from '../core/people.service.ts';
import { Announcer } from '../core/announcer.ts';
import { LocaleService } from '../core/locale.service.ts';
import { PermissionService } from '../core/permission.service.ts';
import { EditorStore } from '../workbench/editor.store.ts';
import { EditorHeader, formId } from './editor-header.ts';
import { LanguageOptions } from './language-options.ts';
import {
  TERM_FIELD_VOCABULARY,
  termLabel,
  VocabulariesService,
  type TermField,
} from '../core/vocabularies.service.ts';
import { wordsOf } from '../core/refusals.ts';

/** The media defaults a category may set (EP-28.2) — the order the editor shows them in. */
const DEFAULT_FIELDS: readonly MediaDefaultField[] = [
  'structureId',
  'genre',
  'supplyType',
  'productionGroup',
  'productionDate',
  'textLanguage',
];
type Policy =
  | 'reviewNeeded'
  | 'keepDuration'
  | 'defaultExpiry'
  // EP-37.2 (FR-INT-6): the EPG fields, inherited like the policies.
  | 'showInEpg'
  | 'epgTitle'
  | 'epgDescription'
  // EP-37.3 (FR-INT-7): the web publishing profile, inherited the same way.
  | 'webState'
  | 'sendTrigger'
  | 'featured'
  | WebText;
/** The profile's typed fields: empty inherits. */
type WebText =
  | 'webKeepDuration'
  | 'publishStart'
  | 'publishEnd'
  | 'webCategory'
  // EP-37.10: the site (Integration's registry, by key) media here publish to.
  | 'webTarget'
  | 'webTitle'
  | 'webSummary'
  | 'webDescription';
const WEB_TEXT: readonly WebText[] = [
  'webKeepDuration',
  'publishStart',
  'publishEnd',
  'webCategory',
  'webTarget',
  'webTitle',
  'webSummary',
  'webDescription',
];
const POLICIES: readonly Policy[] = [
  'reviewNeeded',
  'keepDuration',
  'defaultExpiry',
  'showInEpg',
  'epgTitle',
  'epgDescription',
  'webState',
  'sendTrigger',
  'featured',
  ...WEB_TEXT,
];
/** A choice's value in words — what an "Inherit (…)" option names. */
const CHOICE_KEYS: Record<string, string> = {
  true: 'categories.yes',
  false: 'categories.no',
  published: 'categories.webPublished',
  unpublished: 'categories.webUnpublished',
  'on-approval': 'categories.sendOnApproval',
  'on-broadcast': 'categories.sendOnBroadcast',
  manual: 'categories.sendManual',
};
const isPolicy = (field: string): field is Policy =>
  (POLICIES as readonly string[]).includes(field);
const isWebText = (field: string): field is WebText =>
  (WEB_TEXT as readonly string[]).includes(field);
/** The list defaults (EP-28.4): term ids. An empty selection inherits from above. */
type ListDefault = 'subjectIds' | 'classificationIds';
const LIST_DEFAULTS: readonly ListDefault[] = ['subjectIds', 'classificationIds'];

export interface CategoryDraft {
  en: string;
  ar: string;
  fa: string;
  kind: string;
  sortOrder: number;
  description: string;
  mediaAddable: boolean;
  /** '' = this node does not set it, so it inherits. */
  defaults: Record<MediaDefaultField, string>;
  lists: Record<ListDefault, string[]>;
  /** Cast defaults (EP-28.5): empty inherits every role from above. */
  cast: CastEntry[];
  /** Tag labels, comma-separated; '' inherits. */
  tags: string;
  /** '' inherits; 'true' / 'false' set it. */
  reviewNeeded: '' | 'true' | 'false';
  keepDuration: string;
  defaultExpiry: string;
  showInEpg: '' | 'true' | 'false';
  epgTitle: string;
  epgDescription: string;
  webState: '' | NonNullable<Category['webState']>;
  sendTrigger: '' | NonNullable<Category['sendTrigger']>;
  featured: '' | 'true' | 'false';
  web: Record<WebText, string>;
}

export const draftOf = (c: Category): CategoryDraft => {
  const labels = c.labels as Record<string, string>;
  const own = (c.defaults ?? {}) as Partial<Record<MediaDefaultField, string>>;
  return {
    en: labels['en'] ?? '',
    ar: labels['ar'] ?? '',
    fa: labels['fa'] ?? '',
    kind: c.kind ?? '',
    sortOrder: c.sortOrder,
    description: c.description ?? '',
    mediaAddable: c.mediaAddable,
    defaults: Object.fromEntries(DEFAULT_FIELDS.map((f) => [f, own[f] ?? ''])) as Record<
      MediaDefaultField,
      string
    >,
    lists: {
      subjectIds: [...(c.defaults?.subjectIds ?? [])],
      classificationIds: [...(c.defaults?.classificationIds ?? [])],
    },
    tags: (c.defaults?.tags ?? []).join(', '),
    cast: [...(c.defaults?.cast ?? [])],
    reviewNeeded: c.reviewNeeded === undefined ? '' : c.reviewNeeded ? 'true' : 'false',
    keepDuration: c.keepDuration ?? '',
    defaultExpiry: c.defaultExpiry ?? '',
    showInEpg: c.showInEpg === undefined ? '' : c.showInEpg ? 'true' : 'false',
    epgTitle: c.epgTitle ?? '',
    epgDescription: c.epgDescription ?? '',
    webState: c.webState ?? '',
    sendTrigger: c.sendTrigger ?? '',
    featured: c.featured === undefined ? '' : c.featured ? 'true' : 'false',
    web: Object.fromEntries(WEB_TEXT.map((f) => [f, c[f] ?? ''])) as Record<WebText, string>,
  };
};

/** The PATCH body: only what changed, labels whole (MAM replaces the map). */
export function patchOf(before: Category, d: CategoryDraft): UpdateCategoryInput {
  const was = draftOf(before);
  const patch: UpdateCategoryInput = {};
  if (d.en !== was.en || d.ar !== was.ar || d.fa !== was.fa) {
    const labels: Record<string, string> = { ...(before.labels as Record<string, string>) };
    if (d.en.trim()) labels['en'] = d.en.trim();
    else delete labels['en'];
    if (d.ar.trim()) labels['ar'] = d.ar.trim();
    else delete labels['ar'];
    if (d.fa.trim()) labels['fa'] = d.fa.trim();
    else delete labels['fa'];
    patch.labels = labels;
  }
  if (d.kind !== was.kind) patch.kind = d.kind.trim();
  if (d.sortOrder !== was.sortOrder) patch.sortOrder = d.sortOrder;
  if (d.description !== was.description) patch.description = d.description;
  if (d.mediaAddable !== was.mediaAddable) patch.mediaAddable = d.mediaAddable;
  // A default or policy emptied is no longer set HERE: it inherits again (`inherit`).
  const inherit: NonNullable<UpdateCategoryInput['inherit']> = [];
  const defaults: NonNullable<UpdateCategoryInput['defaults']> = {};
  for (const f of DEFAULT_FIELDS) {
    if (d.defaults[f] === was.defaults[f]) continue;
    if (d.defaults[f].trim() === '') inherit.push(f);
    else defaults[f] = d.defaults[f].trim();
  }
  for (const f of LIST_DEFAULTS) {
    if (JSON.stringify(d.lists[f]) === JSON.stringify(was.lists[f])) continue;
    if (d.lists[f].length === 0) inherit.push(f);
    else defaults[f] = d.lists[f];
  }
  if (JSON.stringify(d.cast) !== JSON.stringify(was.cast)) {
    if (d.cast.length === 0) inherit.push('cast');
    else defaults.cast = d.cast;
  }
  if (d.tags !== was.tags) {
    const tags = d.tags
      .split(',')
      .map((t) => t.trim())
      .filter((t) => t !== '');
    if (tags.length === 0) inherit.push('tags');
    else defaults.tags = tags;
  }
  if (Object.keys(defaults).length > 0) patch.defaults = defaults;
  if (d.reviewNeeded !== was.reviewNeeded) {
    if (d.reviewNeeded === '') inherit.push('reviewNeeded');
    else patch.reviewNeeded = d.reviewNeeded === 'true';
  }
  for (const f of ['showInEpg', 'featured'] as const) {
    if (d[f] === was[f]) continue;
    if (d[f] === '') inherit.push(f);
    else patch[f] = d[f] === 'true';
  }
  if (d.webState !== was.webState) {
    if (d.webState === '') inherit.push('webState');
    else patch.webState = d.webState;
  }
  if (d.sendTrigger !== was.sendTrigger) {
    if (d.sendTrigger === '') inherit.push('sendTrigger');
    else patch.sendTrigger = d.sendTrigger;
  }
  for (const f of WEB_TEXT) {
    if (d.web[f] === was.web[f]) continue;
    if (d.web[f].trim() === '') inherit.push(f);
    else patch[f] = d.web[f].trim();
  }
  for (const f of ['keepDuration', 'defaultExpiry', 'epgTitle', 'epgDescription'] as const) {
    if (d[f] === was[f]) continue;
    if (d[f].trim() === '') inherit.push(f);
    else patch[f] = d[f].trim();
  }
  if (inherit.length > 0) patch.inherit = inherit;
  return patch;
}

/** Open a category as an editor tab. */
export function openCategory(editors: EditorStore, category: Category, locale: string): void {
  editors.open({
    type: 'category',
    resourceId: category.id,
    title: categoryLabel(category, locale),
    icon: 'codicon-list-tree',
  });
}

/**
 * A category, as an editor tab (#260; data-model.md §2.6). Its labels, kind, order, description
 * and whether media may go in it directly — saved over the version read, a 409 being a reload,
 * never a retry. Its KEY is shown and never editable: the path is built from keys. Deprecation and
 * the MOVE are separate actions, because each changes more than this row: deprecating takes the
 * branch out of pickers, and a move re-roots the whole subtree — so the move names its consequence
 * for grants before it is confirmed. MAM decides; this decides what to show.
 */
@Component({
  selector: 'atlas-category-editor',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [ContentText, FormsModule, EditorHeader, LanguageOptions],
  template: `
    @if (loadError()) {
      <p class="error" role="alert">{{ loadError() }}</p>
    } @else if (!category()) {
      <p class="muted">{{ locale.t('admin.loading') }}</p>
    } @else {
      <atlas-editor-header
        [heading]="title()"
        [path]="category()!.path"
        [version]="category()!.version"
      >
        @if (category()!.deprecatedAt) {
          <span class="tag warning">{{ locale.t('categories.deprecated') }}</span>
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

      @if (conflict()) {
        <p class="error" role="alert">
          {{ locale.t('categories.conflict') }}
          <button type="button" class="link" (click)="reload()">
            {{ locale.t('categories.reload') }}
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
              <span>{{ locale.t('categories.key') }}</span>
              <input name="key" [value]="category()!.key" disabled />
              <small class="muted">{{ locale.t('categories.keyFixed') }}</small>
            </label>
            <label>
              <span>{{ locale.t('categories.labelEn') }}</span>
              <input name="en" [ngModel]="d().en" (ngModelChange)="set('en', $event)" />
            </label>
            <label>
              <span>{{ locale.t('categories.labelAr') }}</span>
              <input
                name="ar"
                lang="ar"
                dir="rtl"
                [ngModel]="d().ar"
                (ngModelChange)="set('ar', $event)"
              />
            </label>
            <label>
              <span>{{ locale.t('categories.labelFa') }}</span>
              <input
                name="fa"
                lang="fa"
                dir="rtl"
                [ngModel]="d().fa"
                (ngModelChange)="set('fa', $event)"
              />
            </label>
            <label>
              <span>{{ locale.t('categories.kind') }}</span>
              <input
                name="kind"
                placeholder="program"
                [ngModel]="d().kind"
                (ngModelChange)="set('kind', $event)"
              />
            </label>
            <label>
              <span>{{ locale.t('categories.sortOrder') }}</span>
              <input
                name="sortOrder"
                type="number"
                step="1"
                [ngModel]="d().sortOrder"
                (ngModelChange)="set('sortOrder', +$event)"
              />
            </label>
            <label>
              <span>{{ locale.t('categories.description') }}</span>
              <input
                name="description"
                [atlasText]="textOf()"
                [ngModel]="d().description"
                (ngModelChange)="set('description', $event)"
              />
            </label>
            <label class="check">
              <input
                type="checkbox"
                name="mediaAddable"
                [ngModel]="d().mediaAddable"
                (ngModelChange)="set('mediaAddable', $event)"
              />
              <span>{{ locale.t('categories.mediaAddable') }}</span>
            </label>
          </div>

          <h3>{{ locale.t('categories.defaults') }}</h3>
          <p class="muted">{{ locale.t('categories.defaultsWhy') }}</p>
          <fieldset class="fields" [disabled]="!mayGroup('defaults')">
            <label>
              <span>{{ locale.t('categories.default.structureId') }}</span>
              <!-- EP-28.3: a term of the vocabulary; empty inherits from above. -->
              <select
                name="default-structureId"
                [ngModel]="d().defaults.structureId"
                (ngModelChange)="setDefault('structureId', $event)"
              >
                <option value="">{{ inheritOption('structureId') }}</option>
                @if (d().defaults.structureId && !isLive('structureId', d().defaults.structureId)) {
                  <option [value]="d().defaults.structureId">
                    {{ termName('structureId', d().defaults.structureId) }}
                  </option>
                }
                @for (t of liveTerms('structureId'); track t.id) {
                  <option [value]="t.id">{{ termName('structureId', t.id) }}</option>
                }
              </select>
              @if (origin('structureId'); as from) {
                <small class="muted">{{ locale.t('categories.inheritedFrom') }} {{ from }}</small>
              }
            </label>
            <label>
              <span>{{ locale.t('categories.default.genre') }}</span>
              <!-- EP-28.3: a term of the vocabulary; empty inherits from above. -->
              <select
                name="default-genre"
                [ngModel]="d().defaults.genre"
                (ngModelChange)="setDefault('genre', $event)"
              >
                <option value="">{{ inheritOption('genre') }}</option>
                @if (d().defaults.genre && !isLive('genre', d().defaults.genre)) {
                  <option [value]="d().defaults.genre">
                    {{ termName('genre', d().defaults.genre) }}
                  </option>
                }
                @for (t of liveTerms('genre'); track t.id) {
                  <option [value]="t.id">{{ termName('genre', t.id) }}</option>
                }
              </select>
              @if (origin('genre'); as from) {
                <small class="muted">{{ locale.t('categories.inheritedFrom') }} {{ from }}</small>
              }
            </label>
            <label>
              <span>{{ locale.t('categories.default.supplyType') }}</span>
              <!-- EP-28.3: a term of the vocabulary; empty inherits from above. -->
              <select
                name="default-supplyType"
                [ngModel]="d().defaults.supplyType"
                (ngModelChange)="setDefault('supplyType', $event)"
              >
                <option value="">{{ inheritOption('supplyType') }}</option>
                @if (d().defaults.supplyType && !isLive('supplyType', d().defaults.supplyType)) {
                  <option [value]="d().defaults.supplyType">
                    {{ termName('supplyType', d().defaults.supplyType) }}
                  </option>
                }
                @for (t of liveTerms('supplyType'); track t.id) {
                  <option [value]="t.id">{{ termName('supplyType', t.id) }}</option>
                }
              </select>
              @if (origin('supplyType'); as from) {
                <small class="muted">{{ locale.t('categories.inheritedFrom') }} {{ from }}</small>
              }
            </label>
            <label>
              <span>{{ locale.t('categories.default.productionGroup') }}</span>
              <!-- EP-28.3: a term of the vocabulary; empty inherits from above. -->
              <select
                name="default-productionGroup"
                [ngModel]="d().defaults.productionGroup"
                (ngModelChange)="setDefault('productionGroup', $event)"
              >
                <option value="">{{ inheritOption('productionGroup') }}</option>
                @if (
                  d().defaults.productionGroup &&
                  !isLive('productionGroup', d().defaults.productionGroup)
                ) {
                  <option [value]="d().defaults.productionGroup">
                    {{ termName('productionGroup', d().defaults.productionGroup) }}
                  </option>
                }
                @for (t of liveTerms('productionGroup'); track t.id) {
                  <option [value]="t.id">{{ termName('productionGroup', t.id) }}</option>
                }
              </select>
              @if (origin('productionGroup'); as from) {
                <small class="muted">{{ locale.t('categories.inheritedFrom') }} {{ from }}</small>
              }
            </label>
            <label>
              <span>{{ locale.t('categories.default.productionDate') }}</span>
              <input
                name="default-productionDate"
                type="date"
                [placeholder]="inherited('productionDate')"
                [ngModel]="d().defaults.productionDate"
                (ngModelChange)="setDefault('productionDate', $event)"
              />
              @if (origin('productionDate'); as from) {
                <small class="muted">{{ locale.t('categories.inheritedFrom') }} {{ from }}</small>
              }
            </label>
            <label>
              <span>{{ locale.t('categories.default.textLanguage') }}</span>
              <select
                name="default-textLanguage"
                atlasLanguages
                [chosen]="d().defaults.textLanguage"
                [inherited]="inherited('textLanguage')"
                (change)="setDefault('textLanguage', $any($event.target).value)"
              ></select>
              @if (origin('textLanguage'); as from) {
                <small class="muted">{{ locale.t('categories.inheritedFrom') }} {{ from }}</small>
              }
            </label>
            @for (f of listDefaults; track f) {
              <label>
                <span>{{ locale.t('categories.default.' + f) }}</span>
                <select
                  multiple
                  [name]="'default-' + f"
                  [ngModel]="d().lists[f]"
                  (ngModelChange)="setList(f, $event)"
                >
                  @for (t of listOptions(f); track t.id) {
                    <option [value]="t.id">{{ termName(f, t.id) }}</option>
                  }
                </select>
                @if (inheritedList(f); as from) {
                  <small class="muted">{{ locale.t('categories.inheritedFrom') }} {{ from }}</small>
                }
              </label>
            }
            <div class="cast">
              <span>{{ locale.t('categories.default.cast') }}</span>
              @for (e of d().cast; track $index) {
                <span>
                  {{ termName('cast', e.roleId) }} · {{ personName(e.personId) }}
                  <button
                    type="button"
                    class="action"
                    [attr.aria-label]="locale.t('admin.remove')"
                    (click)="removeCast($index)"
                  >
                    <span class="codicon codicon-close" aria-hidden="true"></span>
                  </button>
                </span>
              }
              @for (e of inheritedCastEntries(); track $index) {
                <small class="muted">
                  {{ termName('cast', e.roleId) }} · {{ personName(e.personId) }} ({{
                    e.from.path
                  }})
                </small>
              }
              <span>
                <select name="castRole" #role [attr.aria-label]="locale.t('assetEditor.castRole')">
                  @for (t of liveTerms('cast'); track t.id) {
                    <option [value]="t.id">{{ termName('cast', t.id) }}</option>
                  }
                </select>
                <select
                  name="castPerson"
                  #person
                  [attr.aria-label]="locale.t('assetEditor.castPerson')"
                >
                  @for (p of people(); track p.id) {
                    @if (!p.deprecatedAt) {
                      <option [value]="p.id">{{ p.name }}</option>
                    }
                  }
                </select>
                <button type="button" class="link" (click)="addCast(role.value, person.value)">
                  {{ locale.t('assetEditor.addCast') }}
                </button>
              </span>
            </div>
            <label>
              <span>{{ locale.t('categories.default.tags') }}</span>
              <input
                name="default-tags"
                [placeholder]="inheritedTags()"
                [ngModel]="d().tags"
                (ngModelChange)="set('tags', $event)"
              />
            </label>
          </fieldset>

          <h3>{{ locale.t('categories.policies') }}</h3>
          <fieldset class="fields" [disabled]="!mayGroup('policies')">
            <label>
              <span>{{ locale.t('categories.reviewNeeded') }}</span>
              <select
                name="reviewNeeded"
                [ngModel]="d().reviewNeeded"
                (ngModelChange)="set('reviewNeeded', $event)"
              >
                <option value="">
                  {{ locale.t('categories.inherit') }}{{ inheritedReview() }}
                </option>
                <option value="true">{{ locale.t('categories.yes') }}</option>
                <option value="false">{{ locale.t('categories.no') }}</option>
              </select>
            </label>
            <label>
              <span>{{ locale.t('categories.keepDuration') }}</span>
              <input
                name="keepDuration"
                [placeholder]="inherited('keepDuration') || 'P30D'"
                [ngModel]="d().keepDuration"
                (ngModelChange)="set('keepDuration', $event)"
              />
              @if (origin('keepDuration'); as from) {
                <small class="muted">{{ locale.t('categories.inheritedFrom') }} {{ from }}</small>
              }
            </label>
            <label>
              <span>{{ locale.t('categories.defaultExpiry') }}</span>
              <input
                name="defaultExpiry"
                [placeholder]="inherited('defaultExpiry') || 'P1Y'"
                [ngModel]="d().defaultExpiry"
                (ngModelChange)="set('defaultExpiry', $event)"
              />
              @if (origin('defaultExpiry'); as from) {
                <small class="muted">{{ locale.t('categories.inheritedFrom') }} {{ from }}</small>
              }
              <small class="muted">{{ locale.t('categories.defaultExpiryWhy') }}</small>
            </label>
          </fieldset>

          <!-- EP-37.2 (FR-INT-6): what the EPG says of airings here; empty inherits from above. -->
          <h3>{{ locale.t('categories.epg') }}</h3>
          <fieldset class="fields" [disabled]="!mayGroup('policies')">
            <label>
              <span>{{ locale.t('categories.showInEpg') }}</span>
              <select
                name="showInEpg"
                [ngModel]="d().showInEpg"
                (ngModelChange)="set('showInEpg', $event)"
              >
                <option value="">
                  {{ locale.t('categories.inherit')
                  }}{{ inherited('showInEpg') ? ' (' + inherited('showInEpg') + ')' : '' }}
                </option>
                <option value="true">{{ locale.t('categories.yes') }}</option>
                <option value="false">{{ locale.t('categories.no') }}</option>
              </select>
            </label>
            <label>
              <span>{{ locale.t('categories.epgTitle') }}</span>
              <input
                name="epgTitle"
                [atlasText]="textOf()"
                maxlength="200"
                [placeholder]="inherited('epgTitle')"
                [ngModel]="d().epgTitle"
                (ngModelChange)="set('epgTitle', $event)"
              />
              @if (origin('epgTitle'); as from) {
                <small class="muted">{{ locale.t('categories.inheritedFrom') }} {{ from }}</small>
              }
            </label>
            <label>
              <span>{{ locale.t('categories.epgDescription') }}</span>
              <textarea
                name="epgDescription"
                [atlasText]="textOf()"
                rows="3"
                maxlength="2000"
                [placeholder]="inherited('epgDescription')"
                [ngModel]="d().epgDescription"
                (ngModelChange)="set('epgDescription', $event)"
              ></textarea>
              @if (origin('epgDescription'); as from) {
                <small class="muted">{{ locale.t('categories.inheritedFrom') }} {{ from }}</small>
              }
            </label>
          </fieldset>

          <!-- EP-37.3 (FR-INT-7): how media here publish to a site; empty inherits from above. -->
          <h3>{{ locale.t('categories.web') }}</h3>
          <fieldset class="fields" [disabled]="!mayGroup('policies')">
            <label>
              <span>{{ locale.t('categories.webState') }}</span>
              <select
                name="webState"
                [ngModel]="d().webState"
                (ngModelChange)="set('webState', $event)"
              >
                <option value="">
                  {{ locale.t('categories.inherit') }}{{ inheritedChoice('webState') }}
                </option>
                <option value="published">{{ locale.t('categories.webPublished') }}</option>
                <option value="unpublished">{{ locale.t('categories.webUnpublished') }}</option>
              </select>
            </label>
            <label>
              <span>{{ locale.t('categories.sendTrigger') }}</span>
              <select
                name="sendTrigger"
                [ngModel]="d().sendTrigger"
                (ngModelChange)="set('sendTrigger', $event)"
              >
                <option value="">
                  {{ locale.t('categories.inherit') }}{{ inheritedChoice('sendTrigger') }}
                </option>
                <option value="on-approval">{{ locale.t('categories.sendOnApproval') }}</option>
                <option value="on-broadcast">{{ locale.t('categories.sendOnBroadcast') }}</option>
                <option value="manual">{{ locale.t('categories.sendManual') }}</option>
              </select>
            </label>
            <label>
              <span>{{ locale.t('categories.webTarget') }}</span>
              <select
                name="webTarget"
                [ngModel]="d().web.webTarget"
                (ngModelChange)="setWeb('webTarget', $event)"
              >
                <option value="">
                  {{ locale.t('categories.inherit')
                  }}{{ inherited('webTarget') ? ' (' + inherited('webTarget') + ')' : '' }}
                </option>
                @for (key of siteKeys(); track key) {
                  <option [value]="key">{{ siteName(key) }}</option>
                }
              </select>
              @if (origin('webTarget'); as from) {
                <small class="muted">{{ locale.t('categories.inheritedFrom') }} {{ from }}</small>
              }
            </label>
            <label>
              <span>{{ locale.t('categories.publishStart') }}</span>
              <input
                name="publishStart"
                [placeholder]="inherited('publishStart')"
                [ngModel]="d().web.publishStart"
                (ngModelChange)="setWeb('publishStart', $event)"
              />
              @if (origin('publishStart'); as from) {
                <small class="muted">{{ locale.t('categories.inheritedFrom') }} {{ from }}</small>
              }
              <small class="muted">{{ locale.t('categories.instantHint') }}</small>
            </label>
            <label>
              <span>{{ locale.t('categories.publishEnd') }}</span>
              <input
                name="publishEnd"
                [placeholder]="inherited('publishEnd')"
                [ngModel]="d().web.publishEnd"
                (ngModelChange)="setWeb('publishEnd', $event)"
              />
              @if (origin('publishEnd'); as from) {
                <small class="muted">{{ locale.t('categories.inheritedFrom') }} {{ from }}</small>
              }
              <small class="muted">{{ locale.t('categories.instantHint') }}</small>
            </label>
            <label>
              <span>{{ locale.t('categories.webKeepDuration') }}</span>
              <input
                name="webKeepDuration"
                [placeholder]="inherited('webKeepDuration')"
                [ngModel]="d().web.webKeepDuration"
                (ngModelChange)="setWeb('webKeepDuration', $event)"
              />
              @if (origin('webKeepDuration'); as from) {
                <small class="muted">{{ locale.t('categories.inheritedFrom') }} {{ from }}</small>
              }
              <small class="muted">{{ locale.t('categories.keepDurationHint') }}</small>
            </label>
            <label>
              <span>{{ locale.t('categories.webCategory') }}</span>
              <input
                name="webCategory"
                maxlength="200"
                [placeholder]="inherited('webCategory')"
                [ngModel]="d().web.webCategory"
                (ngModelChange)="setWeb('webCategory', $event)"
              />
              @if (origin('webCategory'); as from) {
                <small class="muted">{{ locale.t('categories.inheritedFrom') }} {{ from }}</small>
              }
            </label>
            <label>
              <span>{{ locale.t('categories.webTitle') }}</span>
              <input
                name="webTitle"
                [atlasText]="textOf()"
                maxlength="200"
                [placeholder]="inherited('webTitle')"
                [ngModel]="d().web.webTitle"
                (ngModelChange)="setWeb('webTitle', $event)"
              />
              @if (origin('webTitle'); as from) {
                <small class="muted">{{ locale.t('categories.inheritedFrom') }} {{ from }}</small>
              }
            </label>
            <label>
              <span>{{ locale.t('categories.webSummary') }}</span>
              <textarea
                name="webSummary"
                [atlasText]="textOf()"
                rows="3"
                maxlength="500"
                [placeholder]="inherited('webSummary')"
                [ngModel]="d().web.webSummary"
                (ngModelChange)="setWeb('webSummary', $event)"
              ></textarea>
              @if (origin('webSummary'); as from) {
                <small class="muted">{{ locale.t('categories.inheritedFrom') }} {{ from }}</small>
              }
            </label>
            <label>
              <span>{{ locale.t('categories.webDescription') }}</span>
              <textarea
                name="webDescription"
                [atlasText]="textOf()"
                rows="3"
                maxlength="5000"
                [placeholder]="inherited('webDescription')"
                [ngModel]="d().web.webDescription"
                (ngModelChange)="setWeb('webDescription', $event)"
              ></textarea>
              @if (origin('webDescription'); as from) {
                <small class="muted">{{ locale.t('categories.inheritedFrom') }} {{ from }}</small>
              }
            </label>
            <label>
              <span>{{ locale.t('categories.featured') }}</span>
              <select
                name="featured"
                [ngModel]="d().featured"
                (ngModelChange)="set('featured', $event)"
              >
                <option value="">
                  {{ locale.t('categories.inherit') }}{{ inheritedChoice('featured') }}
                </option>
                <option value="true">{{ locale.t('categories.yes') }}</option>
                <option value="false">{{ locale.t('categories.no') }}</option>
              </select>
            </label>
          </fieldset>
        </fieldset>
      </form>

      @if (!readOnly()) {
        <section>
          <h3>{{ locale.t('categories.move') }}</h3>
          <p class="muted">{{ locale.t('categories.moveWhy') }}</p>
          <div class="row">
            <select
              name="target"
              [attr.aria-label]="locale.t('categories.move')"
              [disabled]="busy()"
              [ngModel]="target()"
              (ngModelChange)="target.set($event)"
            >
              <option value="">{{ locale.t('categories.chooseParent') }}</option>
              @if (category()!.parentId) {
                <option value="(root)">{{ locale.t('categories.root') }}</option>
              }
              @for (c of targets(); track c.id) {
                <option [value]="c.id">{{ c.path }}</option>
              }
            </select>
            <button type="button" [disabled]="busy() || !target()" (click)="move()">
              {{ locale.t('categories.moveConfirm') }}
            </button>
          </div>
          @if (target()) {
            <p class="warning" role="note">
              {{ locale.t('categories.moveGrants') }} {{ category()!.path }} →
              {{ destination() }}
            </p>
          }
        </section>

        <section>
          <h3>{{ locale.t('admin.danger') }}</h3>
          <div class="row">
            @if (category()!.deprecatedAt) {
              <button type="button" [disabled]="busy()" (click)="deprecate(false)">
                {{ locale.t('categories.restore') }}
              </button>
            } @else {
              <button type="button" class="danger" [disabled]="busy()" (click)="deprecate(true)">
                {{ locale.t('categories.deprecate') }}
              </button>
            }
            <span class="muted">{{ locale.t('categories.deprecateWhy') }}</span>
          </div>
        </section>
      }
    }
  `,
  styleUrls: ['./admin-editor.scss'],
  styles: `
    .warning {
      color: var(--color-warning-text);
      font-size: var(--font-size-label1);
    }
  `,
})
export class CategoryEditor implements OnInit {
  readonly categoryId = input.required<string>();
  readonly tabId = input.required<string>();
  /** The form the header's Save submits. */
  protected readonly formId = formId();

  private readonly api = inject(CategoriesService);
  private readonly siteStore = inject(WebSitesStore);
  /** EP-37.10: the channel's web sites — what `webTarget` picks from (empty without `feed:read`). */
  protected readonly sites = this.siteStore.sites;
  /**
   * The keys the picker offers: the channel's sites, and the node's own value even when the list
   * lacks it (a reader without `feed:read`, a site since removed), so a save never drops it.
   */
  protected readonly siteKeys = computed(() => {
    const keys = this.sites().map((t) => t.key);
    const own = this.draft()?.web.webTarget ?? '';
    return own !== '' && !keys.includes(own) ? [...keys, own] : keys;
  });
  private readonly editors = inject(EditorStore);
  private readonly permissions = inject(PermissionService);
  protected readonly locale = inject(LocaleService);
  private readonly announcer = inject(Announcer);

  protected readonly category = signal<Category | null>(null);
  /** What this node inherits from its ancestors (EP-28.2) — the placeholders and their origin. */
  private readonly inheritance = signal<CategoryInheritance | null>(null);
  private readonly all = signal<Category[]>([]);
  private readonly draft = signal<CategoryDraft | null>(null);
  protected readonly target = signal('');
  protected readonly loadError = signal<string | null>(null);
  protected readonly error = signal<string | null>(null);
  protected readonly conflict = signal(false);
  protected readonly busy = signal(false);

  protected readonly d = computed(() => this.draft()!);
  /** What the node's own text is in (EP-45.11): the language its media get, chosen here or inherited. */
  protected readonly textOf = computed<ContentSource>(
    () => this.draft()?.defaults.textLanguage || this.inherited('textLanguage'),
  );
  protected readonly title = computed(() => {
    const c = this.category();
    return c ? categoryLabel(c, this.locale.locale()) : '';
  });
  /** UX only — MAM enforces `taxonomy:admin` over the path, strictly. */
  protected readonly readOnly = computed(() => {
    const c = this.category();
    return !c || !this.permissions.can('taxonomy:admin', { categoryPath: c.path });
  });
  /** Defaults and policies are their own field groups (UX only — MAM enforces them). */
  protected mayGroup(group: 'defaults' | 'policies'): boolean {
    const c = this.category();
    return (
      !!c && this.permissions.can('taxonomy:admin', { categoryPath: c.path, fieldGroup: group })
    );
  }
  protected readonly inheritedReview = computed(() => {
    const r = this.inheritance()?.policies.reviewNeeded;
    return r
      ? ` — ${this.locale.t(r.value ? 'categories.yes' : 'categories.no')} (${r.from.path})`
      : '';
  });
  protected readonly dirty = computed(() => {
    const c = this.category();
    const d = this.draft();
    return !!c && !!d && Object.keys(patchOf(c, d)).length > 0;
  });
  protected readonly targets = computed(() => {
    const c = this.category();
    return c ? moveTargets(this.all(), c) : [];
  });
  protected readonly destination = computed(() => {
    const c = this.category();
    const t = this.target();
    if (!c || !t) return '';
    const parent = this.all().find((x) => x.id === t);
    return `${parent?.path ?? '/'}${c.key}/`;
  });

  ngOnInit(): void {
    this.reload();
    // One copy for every view (#766): a site created or saved later shows in an open tab too.
    // Without feed:read the read fails and the picker offers only the node's own value.
    this.siteStore.load();
    const vocabularies = {
      ...TERM_FIELD_VOCABULARY,
      subjectIds: 'subject',
      classificationIds: 'classification',
      cast: 'cast-role',
    } as const;
    this.peopleApi.list(true).subscribe({
      next: (all) => this.people.set(all),
      error: () => undefined,
    });
    for (const [field, vocabulary] of Object.entries(vocabularies) as [
      TermField | ListDefault | 'cast',
      (typeof vocabularies)[TermField | ListDefault | 'cast'],
    ][]) {
      this.vocabularies.list(vocabulary, true).subscribe({
        next: (list) => this.terms.update((t) => ({ ...t, [field]: list })),
        error: () => undefined,
      });
    }
  }

  protected reload(): void {
    this.conflict.set(false);
    this.error.set(null);
    this.api.get(this.categoryId()).subscribe({
      next: (c) => this.adopt(c),
      error: () => this.loadError.set(this.locale.t('admin.loadError')),
    });
    this.api.list(true).subscribe({ next: (all) => this.all.set(all), error: () => undefined });
  }

  /** The terms each term default offers (EP-28.3) — deprecated too, to name an old value. */
  private readonly vocabularies = inject(VocabulariesService);
  private readonly terms = signal<
    Partial<Record<TermField | ListDefault | 'cast', VocabularyTerm[]>>
  >({});
  private readonly peopleApi = inject(PeopleService);
  protected readonly people = signal<Person[]>([]);

  protected personName(id: string): string {
    return this.people().find((p) => p.id === id)?.name ?? id;
  }

  /** Inherited cast of the roles this node does not name (EP-28.5, per role). */
  protected inheritedCastEntries() {
    const own = new Set((this.draft()?.cast ?? []).map((e) => e.roleId));
    return (this.inheritance()?.defaults.cast ?? []).filter((e) => !own.has(e.roleId));
  }

  protected addCast(roleId: string, personId: string): void {
    const d = this.draft();
    if (!d || !roleId || !personId) return;
    if (d.cast.some((e) => e.roleId === roleId && e.personId === personId)) return;
    this.set('cast', [...d.cast, { personId, roleId }]);
  }

  protected removeCast(index: number): void {
    const d = this.draft();
    if (d)
      this.set(
        'cast',
        d.cast.filter((_, i) => i !== index),
      );
  }
  protected readonly listDefaults = LIST_DEFAULTS;

  /** The terms a list offers: live ones, and any it holds that are no longer live. */
  protected listOptions(field: ListDefault): VocabularyTerm[] {
    const held = new Set(this.draft()?.lists[field] ?? []);
    return (this.terms()[field] ?? []).filter((t) => !t.deprecatedAt || held.has(t.id));
  }

  protected setList(field: ListDefault, ids: string[]): void {
    this.draft.update((d) => (d ? { ...d, lists: { ...d.lists, [field]: ids } } : d));
    this.editors.setDirty(this.tabId(), this.dirty());
  }

  /** Where an inherited list comes from, while this node sets none. */
  protected inheritedList(field: ListDefault): string | null {
    if ((this.draft()?.lists[field] ?? []).length > 0) return null;
    const hit = this.inheritance()?.defaults[field];
    return hit
      ? `${hit.from.path} (${hit.value.map((id) => this.termName(field, id)).join(', ')})`
      : null;
  }

  protected inheritedTags(): string {
    return this.inheritance()?.defaults.tags?.value.join(', ') ?? '';
  }

  protected liveTerms(field: TermField | ListDefault | 'cast'): VocabularyTerm[] {
    return (this.terms()[field] ?? []).filter((t) => !t.deprecatedAt);
  }

  protected isLive(field: TermField | ListDefault | 'cast', id: string): boolean {
    return this.liveTerms(field).some((t) => t.id === id);
  }

  protected termName(field: TermField | ListDefault | 'cast', id: string): string {
    const term = (this.terms()[field] ?? []).find((t) => t.id === id);
    if (!term) return id;
    const name = termLabel(term, this.locale.locale());
    return term.deprecatedAt ? `${name} (${this.locale.t('categories.deprecated')})` : name;
  }

  /** The empty choice: what this node would inherit for the field, or that nothing is set. */
  protected inheritOption(field: TermField): string {
    const value = this.inherited(field);
    return value
      ? `${this.locale.t('categories.inherit')} — ${this.termName(field, value)}`
      : this.locale.t('categories.inherit');
  }

  /** The value this node would inherit for a field, or ''. */
  /** The inherited value of a choice in words, as " (…)" — '' when nothing above sets it. */
  protected inheritedChoice(field: Policy): string {
    const v = this.inherited(field);
    return v === '' ? '' : ` (${this.locale.t(CHOICE_KEYS[v] ?? v)})`;
  }

  /** A site's name and key, as the picker shows it; a key the list lacks shows alone. */
  protected siteName(key: string): string {
    const site = this.sites().find((t) => t.key === key);
    return site ? `${site.name} (${key})` : key;
  }

  protected setWeb(field: WebText, value: string): void {
    this.draft.update((d) => (d ? { ...d, web: { ...d.web, [field]: value } } : d));
    this.editors.setDirty(this.tabId(), this.dirty());
  }

  protected inherited(field: MediaDefaultField | Policy): string {
    const i = this.inheritance();
    const hit = isPolicy(field) ? i?.policies[field] : i?.defaults[field];
    return hit === undefined ? '' : String(hit.value);
  }

  /** Where an inherited value is set — shown only while this node does not set its own. */
  protected origin(field: MediaDefaultField | Policy): string | null {
    const d = this.draft();
    if (!d) return null;
    const own = isWebText(field) ? d.web[field] : isPolicy(field) ? d[field] : d.defaults[field];
    if (own !== '') return null;
    const i = this.inheritance();
    const hit = isPolicy(field) ? i?.policies[field] : i?.defaults[field];
    return hit?.from.path ?? null;
  }

  protected setDefault(field: MediaDefaultField, value: string): void {
    this.draft.update((d) => (d ? { ...d, defaults: { ...d.defaults, [field]: value } } : d));
    this.editors.setDirty(this.tabId(), this.dirty());
  }

  protected set<K extends keyof CategoryDraft>(key: K, value: CategoryDraft[K]): void {
    this.draft.update((d) => (d ? { ...d, [key]: value } : d));
    this.editors.setDirty(this.tabId(), this.dirty());
  }

  protected revert(): void {
    const c = this.category();
    if (c) this.adopt(c);
  }

  protected save(): void {
    const c = this.category();
    const d = this.draft();
    if (!c || !d || !this.dirty() || this.busy() || this.readOnly()) return;
    this.write(this.api.update(c.id, c.version, patchOf(c, d)));
  }

  protected deprecate(deprecated: boolean): void {
    const c = this.category();
    if (!c || this.busy() || this.readOnly()) return;
    this.write(this.api.update(c.id, c.version, { deprecated }));
  }

  protected move(): void {
    const c = this.category();
    const t = this.target();
    if (!c || !t || this.busy() || this.readOnly()) return;
    this.write(this.api.move(c.id, t === '(root)' ? null : t, c.version), () =>
      this.target.set(''),
    );
  }

  private write(request: ReturnType<CategoriesService['update']>, then?: () => void): void {
    this.busy.set(true);
    this.error.set(null);
    this.conflict.set(false);
    request.subscribe({
      next: (saved) => {
        this.announcer.say(this.locale.t('editor.saved'));
        this.busy.set(false);
        this.adopt(saved);
        then?.();
        this.api.list(true).subscribe({ next: (all) => this.all.set(all), error: () => undefined });
      },
      error: (err: { status?: number; error?: { message?: string } }) => {
        this.busy.set(false);
        if (err.status === 409 && /changed since version/.test(wordsOf(err))) {
          this.conflict.set(true);
        } else this.error.set(err.error?.message ?? this.locale.t('admin.writeError'));
      },
    });
  }

  private adopt(c: Category): void {
    this.category.set(c);
    this.draft.set(draftOf(c));
    this.editors.setDirty(this.tabId(), false);
    // What it inherits depends on where it is, so it is read again after every write (a move).
    this.api.inherited(c.id).subscribe({
      next: (i) => this.inheritance.set(i),
      error: () => this.inheritance.set(null),
    });
  }
}

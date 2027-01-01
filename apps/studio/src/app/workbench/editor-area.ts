import { CdkDrag, CdkDropList, CdkDropListGroup, type CdkDragDrop } from '@angular/cdk/drag-drop';
import {
  afterNextRender,
  ChangeDetectionStrategy,
  Component,
  computed,
  effect,
  inject,
  Injector,
} from '@angular/core';
import type { ContentSource } from '../core/content-language.ts';
import { ContentText } from '../core/content-text.directive.ts';
import { Announcer } from '../core/announcer.ts';
import { fill, formatNumber } from '../core/format.ts';
import { codiconOf, hasContentTitle, tabTitle, type EditorTab } from './editor.model.ts';
import { AssetEditor } from '../editors/asset-editor.ts';
import { RundownEditor } from '../editors/rundown-editor.ts';
import { StoryEditor } from '../editors/story-editor.ts';
import { ScheduleEditor } from '../editors/schedule-editor.ts';
import { GroupEditor } from '../editors/group-editor.ts';
import { ProfileEditor } from '../editors/profile-editor.ts';
import { RoleEditor } from '../editors/role-editor.ts';
import { UserEditor } from '../editors/user-editor.ts';
import { WatcherEditor } from '../editors/watcher-editor.ts';
import { FeedEditor } from '../editors/feed-editor.ts';
import { OutboundFeedEditor } from '../editors/outbound-feed-editor.ts';
import { WebPublicationsEditor } from '../editors/web-publications-editor.ts';
import { WebTargetEditor } from '../editors/web-target-editor.ts';
import { RegistryEntryEditor } from '../editors/registry-entry-editor.ts';
import { RuleSetEditor } from '../editors/rule-set-editor.ts';
import { RecorderEditor } from '../editors/recorder-editor.ts';
import { RightsWindowEditor } from '../editors/rights-window-editor.ts';
import { CategoryEditor } from '../editors/category-editor.ts';
import { WorkflowEditor } from '../editors/workflow-editor.ts';
import { FieldSchemaEditor } from '../editors/field-schema-editor.ts';
import { EditProjectEditor } from '../editors/edit-project-editor.ts';
import { HistoryView } from '../editors/history-view.ts';
import { MediaResults } from '../editors/media-results.ts';
import { Dashboard } from '../panels/dashboard.ts';
import { CollectionEditor } from '../editors/collection/collection-editor.ts';
import { LocaleService } from '../core/locale.service.ts';
import { Viewport } from '../core/viewport.ts';
import { EditorStore } from './editor.store.ts';
import { TabList } from './tab-list.ts';

/**
 * The editor area: tabbed groups side by side, with tabs draggable between them
 * ([studio-frontend.md §1.2](../../../../../docs/architecture/studio-frontend.md)).
 *
 * Each editor KIND is `@defer`red: its code — and what only editors use, `@angular/forms` among it —
 * is a chunk fetched when a tab of that kind first renders, not part of the initial bundle every
 * session downloads before it can sign in. The dashboard stays eager: it is the landing tab. A chunk
 * that fails to load (a redeploy replaced it under an open Studio) says so rather than rendering an
 * empty pane.
 *
 * Every tab pane remains mounted while another tab is focused. Destroying an inactive asset editor
 * would discard its unsaved form while the tab still showed a dirty dot — an especially dangerous
 * lie in a multi-tab workbench.
 */
@Component({
  selector: 'atlas-editor-area',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [
    ContentText,
    TabList,
    CdkDrag,
    CdkDropList,
    CdkDropListGroup,
    AssetEditor,
    CollectionEditor,
    Dashboard,
    RundownEditor,
    StoryEditor,
    ScheduleEditor,
    UserEditor,
    GroupEditor,
    RoleEditor,
    ProfileEditor,
    WatcherEditor,
    FeedEditor,
    OutboundFeedEditor,
    WebTargetEditor,
    WebPublicationsEditor,
    RegistryEntryEditor,
    RuleSetEditor,
    RecorderEditor,
    RightsWindowEditor,
    CategoryEditor,
    WorkflowEditor,
    FieldSchemaEditor,
    EditProjectEditor,
    HistoryView,
    MediaResults,
  ],
  template: `
    @if (store.isEmpty()) {
      <div class="empty-state">
        <p>{{ locale.t('editor.empty') }}</p>
        <p class="muted">
          {{ locale.t('editor.emptyHint') }}
        </p>
      </div>
    } @else {
      <div class="groups" [class.narrow]="narrow()" cdkDropListGroup>
        @for (group of store.groups(); track group.id) {
          <!-- A click anywhere in a group makes it the active one — a pointer convenience. Its
               keyboard equivalent is (focusin): focus moving into the group by any key does the
               same, so the group itself is not a control and is not made focusable. -->
          <!-- eslint-disable-next-line @angular-eslint/template/click-events-have-key-events, @angular-eslint/template/interactive-supports-focus -->
          <section
            class="group"
            [class.focused]="group.id === store.activeGroupId()"
            [class.away]="narrow() && group.id !== store.activeGroupId()"
            (click)="store.focusGroup(group.id)"
            (focusin)="store.focusGroup(group.id)"
          >
            <div class="tab-bar">
              <div
                class="tabs"
                role="tablist"
                atlasTabList
                [attr.aria-label]="locale.t('editor.tabs')"
                cdkDropList
                cdkDropListOrientation="horizontal"
                [cdkDropListData]="group.id"
                (cdkDropListDropped)="onDrop($event)"
              >
                @for (tab of group.tabs; track tab.id) {
                  <div
                    class="tab"
                    role="tab"
                    [id]="'tab-' + tab.id"
                    [attr.aria-controls]="'panel-' + tab.id"
                    [attr.tabindex]="tab.id === group.activeTabId ? 0 : -1"
                    aria-keyshortcuts="Delete Control+F4 Control+Shift+ArrowLeft Control+Shift+ArrowRight Control+Alt+ArrowLeft Control+Alt+ArrowRight"
                    [attr.aria-selected]="tab.id === group.activeTabId"
                    cdkDrag
                    [cdkDragData]="tab.id"
                    [class.active]="tab.id === group.activeTabId"
                    [class.pinned]="tab.pinned"
                    [class.dirty]="tab.dirty"
                    (click)="store.focus(group.id, tab.id)"
                    (keydown.enter)="onTabKey($event, group.id, tab.id)"
                    (keydown.space)="onTabKey($event, group.id, tab.id)"
                    (keydown.delete)="onCloseKey($event, group.id, tab.id)"
                    (keydown.control.f4)="onCloseKey($event, group.id, tab.id)"
                    (keydown)="onMoveKey($event, tab.id)"
                    (dblclick)="store.togglePin(tab.id)"
                    (mousedown)="onMiddleDown($event)"
                    (auxclick)="onMiddleClick($event, group.id, tab.id)"
                    [title]="
                      titleOf(tab) + (tab.pinned ? ' (' + locale.t('editor.pinned') + ')' : '')
                    "
                  >
                    <span class="codicon icon {{ codiconOf(tab) }}" aria-hidden="true"></span>
                    <span class="label" [atlasText]="textOf(tab)">{{ titleOf(tab) }}</span>
                    @if (tab.pinned) {
                      <span class="codicon codicon-pinned pin" aria-hidden="true"></span>
                    }
                    <!-- A dirty tab shows a dot instead of the close icon until hovered, so unsaved
                       work is visible without hunting for it (VS Code's dirty tab). -->
                    <!-- The pointer's way to close. A control inside a tab is a control inside a control
                       (WCAG 4.1.2), so this is no control at all: not focusable, not in the accessibility tree.
                       The keyboard closes the focused tab with Delete or Ctrl+F4 (EP-45.2). -->
                    <span
                      class="button action close"
                      aria-hidden="true"
                      [title]="locale.t('editor.close')"
                      (click)="onClose($event, group.id, tab.id)"
                    >
                      <span class="codicon codicon-close" aria-hidden="true"></span>
                      @if (tab.dirty) {
                        <span class="codicon codicon-circle-filled dot" aria-hidden="true"></span>
                      }
                    </span>
                  </div>
                }
              </div>
              @if (narrow()) {
                @if (store.groups().length > 1) {
                  <button
                    type="button"
                    class="action split"
                    [title]="locale.t('editor.nextGroup')"
                    [attr.aria-label]="locale.t('editor.nextGroup')"
                    (click)="nextGroup($event)"
                  >
                    <span class="codicon codicon-split-horizontal" aria-hidden="true"></span>
                    {{ groupNumber() }}
                  </button>
                }
              } @else if (group.tabs.length > 1 && group.activeTabId) {
                <button
                  type="button"
                  class="action split"
                  [title]="locale.t('editor.split')"
                  [attr.aria-label]="locale.t('editor.split')"
                  (click)="store.splitTo(group.id, group.activeTabId)"
                >
                  <span class="codicon codicon-split-horizontal" aria-hidden="true"></span>
                </button>
              }
            </div>

            <div class="editor-body">
              @for (tab of group.tabs; track tab.id) {
                <div
                  class="editor-pane"
                  role="tabpanel"
                  [id]="'panel-' + tab.id"
                  [attr.aria-labelledby]="'tab-' + tab.id"
                  [class.full]="tab.type === 'collection'"
                  [hidden]="tab.id !== group.activeTabId"
                >
                  @switch (tab.type) {
                    @case ('collection') {
                      @defer (on immediate) {
                        <atlas-collection-editor [key]="tab.resourceId" [tabId]="tab.id" />
                      } @placeholder {
                        <p class="muted">{{ locale.t('editor.loading') }}</p>
                      } @error {
                        <p class="error" role="alert">{{ locale.t('editor.loadFailed') }}</p>
                      }
                    }
                    @case ('asset') {
                      @defer (on immediate) {
                        <atlas-asset-editor [assetId]="tab.resourceId" [tabId]="tab.id" />
                      } @placeholder {
                        <p class="muted">{{ locale.t('editor.loading') }}</p>
                      } @error {
                        <p class="error" role="alert">{{ locale.t('editor.loadFailed') }}</p>
                      }
                    }
                    @case ('media') {
                      @defer (on immediate) {
                        <atlas-media-results />
                      } @placeholder {
                        <p class="muted">{{ locale.t('editor.loading') }}</p>
                      } @error {
                        <p class="error" role="alert">{{ locale.t('editor.loadFailed') }}</p>
                      }
                    }
                    @case ('dashboard') {
                      <atlas-dashboard />
                    }
                    @case ('schedule') {
                      @defer (on immediate) {
                        <atlas-schedule-editor [scheduleId]="tab.resourceId" [tabId]="tab.id" />
                      } @placeholder {
                        <p class="muted">{{ locale.t('editor.loading') }}</p>
                      } @error {
                        <p class="error" role="alert">{{ locale.t('editor.loadFailed') }}</p>
                      }
                    }
                    @case ('rundown') {
                      @defer (on immediate) {
                        <atlas-rundown-editor [rundownId]="tab.resourceId" [tabId]="tab.id" />
                      } @placeholder {
                        <p class="muted">{{ locale.t('editor.loading') }}</p>
                      } @error {
                        <p class="error" role="alert">{{ locale.t('editor.loadFailed') }}</p>
                      }
                    }
                    @case ('story') {
                      @defer (on immediate) {
                        <atlas-story-editor [storyId]="tab.resourceId" [tabId]="tab.id" />
                      } @placeholder {
                        <p class="muted">{{ locale.t('editor.loading') }}</p>
                      } @error {
                        <p class="error" role="alert">{{ locale.t('editor.loadFailed') }}</p>
                      }
                    }
                    @case ('user') {
                      @defer (on immediate) {
                        <atlas-user-editor [userId]="tab.resourceId" [tabId]="tab.id" />
                      } @placeholder {
                        <p class="muted">{{ locale.t('editor.loading') }}</p>
                      } @error {
                        <p class="error" role="alert">{{ locale.t('editor.loadFailed') }}</p>
                      }
                    }
                    @case ('group') {
                      @defer (on immediate) {
                        <atlas-group-editor [groupId]="tab.resourceId" [tabId]="tab.id" />
                      } @placeholder {
                        <p class="muted">{{ locale.t('editor.loading') }}</p>
                      } @error {
                        <p class="error" role="alert">{{ locale.t('editor.loadFailed') }}</p>
                      }
                    }
                    @case ('role') {
                      @defer (on immediate) {
                        <atlas-role-editor [roleId]="tab.resourceId" [tabId]="tab.id" />
                      } @placeholder {
                        <p class="muted">{{ locale.t('editor.loading') }}</p>
                      } @error {
                        <p class="error" role="alert">{{ locale.t('editor.loadFailed') }}</p>
                      }
                    }
                    @case ('profile') {
                      @defer (on immediate) {
                        <atlas-profile-editor [profileRef]="tab.resourceId" [tabId]="tab.id" />
                      } @placeholder {
                        <p class="muted">{{ locale.t('editor.loading') }}</p>
                      } @error {
                        <p class="error" role="alert">{{ locale.t('editor.loadFailed') }}</p>
                      }
                    }
                    @case ('registry-entry') {
                      @defer (on immediate) {
                        <atlas-registry-entry-editor [entryRef]="tab.resourceId" [tabId]="tab.id" />
                      } @placeholder {
                        <p class="muted">{{ locale.t('editor.loading') }}</p>
                      } @error {
                        <p class="error" role="alert">{{ locale.t('editor.loadFailed') }}</p>
                      }
                    }
                    @case ('feed') {
                      @defer (on immediate) {
                        <atlas-feed-editor [feedId]="tab.resourceId" [tabId]="tab.id" />
                      } @placeholder {
                        <p class="muted">{{ locale.t('editor.loading') }}</p>
                      } @error {
                        <p class="error" role="alert">{{ locale.t('editor.loadFailed') }}</p>
                      }
                    }
                    @case ('outbound-feed') {
                      @defer (on immediate) {
                        <atlas-outbound-feed-editor [feedId]="tab.resourceId" [tabId]="tab.id" />
                      } @placeholder {
                        <p class="muted">{{ locale.t('editor.loading') }}</p>
                      } @error {
                        <p class="error" role="alert">{{ locale.t('editor.loadFailed') }}</p>
                      }
                    }
                    @case ('web-target') {
                      @defer (on immediate) {
                        <atlas-web-target-editor [siteId]="tab.resourceId" [tabId]="tab.id" />
                      } @placeholder {
                        <p class="muted">{{ locale.t('editor.loading') }}</p>
                      } @error {
                        <p class="error" role="alert">{{ locale.t('editor.loadFailed') }}</p>
                      }
                    }
                    @case ('web-publications') {
                      @defer (on immediate) {
                        <atlas-web-publications-editor [tabId]="tab.id" />
                      } @placeholder {
                        <p class="muted">{{ locale.t('editor.loading') }}</p>
                      } @error {
                        <p class="error" role="alert">{{ locale.t('editor.loadFailed') }}</p>
                      }
                    }
                    @case ('watcher') {
                      @defer (on immediate) {
                        <atlas-watcher-editor [watcherId]="tab.resourceId" [tabId]="tab.id" />
                      } @placeholder {
                        <p class="muted">{{ locale.t('editor.loading') }}</p>
                      } @error {
                        <p class="error" role="alert">{{ locale.t('editor.loadFailed') }}</p>
                      }
                    }
                    @case ('rules') {
                      @defer (on immediate) {
                        <atlas-rule-set-editor [setId]="tab.resourceId" [tabId]="tab.id" />
                      } @placeholder {
                        <p class="muted">{{ locale.t('editor.loading') }}</p>
                      } @error {
                        <p class="error" role="alert">{{ locale.t('editor.loadFailed') }}</p>
                      }
                    }
                    @case ('category') {
                      @defer (on immediate) {
                        <atlas-category-editor [categoryId]="tab.resourceId" [tabId]="tab.id" />
                      } @placeholder {
                        <p class="muted">{{ locale.t('editor.loading') }}</p>
                      } @error {
                        <p class="error" role="alert">{{ locale.t('editor.loadFailed') }}</p>
                      }
                    }
                    @case ('edit-project') {
                      @defer (on immediate) {
                        <atlas-edit-project-editor [projectId]="tab.resourceId" [tabId]="tab.id" />
                      } @placeholder {
                        <p class="muted">{{ locale.t('editor.loading') }}</p>
                      } @error {
                        <p class="error" role="alert">{{ locale.t('editor.loadFailed') }}</p>
                      }
                    }
                    @case ('rights-window') {
                      @defer (on immediate) {
                        <atlas-rights-window-editor [windowId]="tab.resourceId" [tabId]="tab.id" />
                      } @placeholder {
                        <p class="muted">{{ locale.t('editor.loading') }}</p>
                      } @error {
                        <p class="error" role="alert">{{ locale.t('editor.loadFailed') }}</p>
                      }
                    }
                    @case ('recorder') {
                      @defer (on immediate) {
                        <atlas-recorder-editor [recorderId]="tab.resourceId" [tabId]="tab.id" />
                      } @placeholder {
                        <p class="muted">{{ locale.t('editor.loading') }}</p>
                      } @error {
                        <p class="error" role="alert">{{ locale.t('editor.loadFailed') }}</p>
                      }
                    }
                    @case ('field-schema') {
                      @defer (on immediate) {
                        <atlas-field-schema-editor [schemaId]="tab.resourceId" [tabId]="tab.id" />
                      } @placeholder {
                        <p class="muted">{{ locale.t('editor.loading') }}</p>
                      } @error {
                        <p class="error" role="alert">{{ locale.t('editor.loadFailed') }}</p>
                      }
                    }
                    @case ('history') {
                      @defer (on immediate) {
                        <section class="history-tab">
                          <h2>{{ titleOf(tab) }}</h2>
                          <atlas-history
                            [entityType]="historyOf(tab.resourceId).type"
                            [entityId]="historyOf(tab.resourceId).id"
                            [linked]="true"
                          />
                        </section>
                      } @placeholder {
                        <p class="muted">{{ locale.t('editor.loading') }}</p>
                      } @error {
                        <p class="error" role="alert">{{ locale.t('editor.loadFailed') }}</p>
                      }
                    }
                    @case ('workflow') {
                      @defer (on immediate) {
                        <atlas-workflow-editor [workflowId]="tab.resourceId" [tabId]="tab.id" />
                      } @placeholder {
                        <p class="muted">{{ locale.t('editor.loading') }}</p>
                      } @error {
                        <p class="error" role="alert">{{ locale.t('editor.loadFailed') }}</p>
                      }
                    }
                    @default {
                      <h2>{{ titleOf(tab) }}</h2>
                      <p class="muted">
                        {{ locale.t('editor.notYet') }}
                      </p>
                    }
                  }
                </div>
              }
            </div>
          </section>
        }
      </div>
    }
  `,
  styleUrl: './editor-area.scss',
})
export class EditorArea {
  protected readonly codiconOf = codiconOf;
  protected readonly store = inject(EditorStore);
  protected readonly locale = inject(LocaleService);
  private readonly announcer = inject(Announcer);
  private readonly injector = inject(Injector);

  /**
   * In a narrow window one group is shown at a time, the one in use (EP-45.9): side by side, two
   * would each have half of 270px. The others keep what they hold, and the button goes round them.
   */
  protected readonly narrow = inject(Viewport).narrow;
  private readonly groupAt = computed(() =>
    this.store.groups().findIndex((g) => g.id === this.store.activeGroupId()),
  );
  /** Which group is shown, of how many: `1/2`. */
  protected readonly groupNumber = computed(() =>
    [this.groupAt() + 1, this.store.groups().length]
      .map((n) => formatNumber(this.locale.locale(), n))
      .join('/'),
  );

  protected nextGroup(event: Event): void {
    // The click would reach the group being left, and make it the one in use again.
    event.stopPropagation();
    const groups = this.store.groups();
    const next = groups[(this.groupAt() + 1) % groups.length];
    if (!next) return;
    this.store.focusGroup(next.id);
    // The button goes with its group: the focus moves to the tab now shown, and where that is is said.
    setTimeout(() => document.getElementById('tab-' + next.activeTabId)?.focus());
    if (next.activeTabId) this.sayWhere(next.activeTabId, true);
  }

  /**
   * The tab in hand is on the strip, not scrolled off it: a strip has room for two tabs in a narrow
   * window, and a tab opened from a panel goes to its end.
   */
  private readonly activeTabId = computed(() => this.store.activeTab()?.id);
  private readonly showTab = effect(() => {
    const id = this.activeTabId();
    if (id === undefined) return;
    afterNextRender(
      {
        read: () =>
          document
            .getElementById('tab-' + id)
            ?.scrollIntoView?.({ block: 'nearest', inline: 'nearest' }),
      },
      { injector: this.injector },
    );
  });

  /** A tab of Studio's own reads in the language chosen now; any other keeps its title (EP-45.6). */
  protected titleOf(tab: EditorTab): string {
    return tabTitle(tab, (key) => this.locale.t(key));
  }

  /** Whose text that title is: an asset's says its own language, a collection's is Studio's word. */
  protected textOf(tab: EditorTab): ContentSource {
    return hasContentTitle(tab) ? tab.lang : false;
  }

  /** A history tab names `<entityType>/<entityId>`; an id may itself hold a slash. */
  protected historyOf(resourceId: string): { type: string; id: string } {
    const at = resourceId.indexOf('/');
    return at < 0
      ? { type: resourceId, id: '' }
      : { type: resourceId.slice(0, at), id: resourceId.slice(at + 1) };
  }

  /**
   * Enter or Space on a tab shows it — the keyboard's click. Only when the TAB is the target: the
   * same keys on its close button bubble here, and must close the tab, not also re-select it.
   */
  protected onTabKey(event: Event, groupId: string, tabId: string): void {
    if (event.target !== event.currentTarget) return;
    event.preventDefault(); // Space would otherwise scroll the editor area
    this.store.focus(groupId, tabId);
  }

  /**
   * Delete or Ctrl+F4 on a tab closes it — the keyboard's close button — and focus goes to the
   * tab shown in its place, so it is not lost to the page (EP-45.2).
   */
  protected onCloseKey(event: Event, groupId: string, tabId: string): void {
    if (event.target !== event.currentTarget) return;
    event.preventDefault();
    const list = (event.currentTarget as HTMLElement).closest('[role=tablist]');
    if (!this.mayClose(tabId)) return;
    this.store.close(groupId, tabId);
    setTimeout(() => list?.querySelector<HTMLElement>('[role=tab][tabindex="0"]')?.focus());
  }

  /**
   * A middle click closes the tab, as a browser's and VS Code's do (#795). The press itself is
   * held back: on Windows a middle press starts autoscroll, and on Linux it pastes.
   */
  protected onMiddleDown(event: MouseEvent): void {
    if (event.button === 1) event.preventDefault();
  }

  protected onMiddleClick(event: MouseEvent, groupId: string, tabId: string): void {
    if (event.button !== 1) return;
    event.preventDefault();
    if (this.mayClose(tabId)) this.store.close(groupId, tabId);
  }

  /**
   * Whether a tab may close now: one with unsaved changes (its editor marked it dirty) asks first,
   * whichever way the person closes it — the close mark, a middle click, Delete or Ctrl+F4 (#795).
   * Studio's confirm is the browser's own, as the collection pane's discard is. An editor closing
   * its own tab (after deleting its item) goes through the store and is not asked.
   */
  private mayClose(tabId: string): boolean {
    const tab = this.store
      .groups()
      .flatMap((g) => g.tabs)
      .find((t) => t.id === tabId);
    if (!tab?.dirty) return true;
    const question = this.locale.t('editor.closeDirty').replace('{title}', this.titleOf(tab));
    return window.confirm(question);
  }

  /**
   * The keyboard's drag (EP-45.8, WCAG 2.1.1). On a focused tab, Ctrl+Shift with an arrow moves it
   * along its group, and Ctrl+Alt with an arrow into the previous or next group (VS Code's keys;
   * past the last group it opens a new one, as Split does). The arrows follow the reading
   * direction, as the tab list's do. The tab keeps the focus, and where it went is spoken: its
   * name is all a screen reader would say again.
   */
  protected onMoveKey(event: KeyboardEvent, tabId: string): void {
    if (event.target !== event.currentTarget) return;
    if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return;
    if (!event.ctrlKey || event.metaKey || event.shiftKey === event.altKey) return;
    event.preventDefault();
    const rtl = getComputedStyle(event.currentTarget as HTMLElement).direction === 'rtl';
    const by = (event.key === 'ArrowRight') !== rtl ? 1 : -1;
    if (event.shiftKey) this.store.shift(tabId, by);
    else this.store.toGroup(tabId, by);
    this.sayWhere(tabId, event.altKey);
    // A tab moved into another group is a new element there: give it the focus once it is drawn.
    setTimeout(() => document.getElementById('tab-' + tabId)?.focus());
  }

  private sayWhere(tabId: string, inGroups: boolean): void {
    const groups = this.store.groups();
    const g = groups.findIndex((x) => x.tabs.some((t) => t.id === tabId));
    const tabs = groups[g]?.tabs;
    if (!tabs) return;
    const values = inGroups
      ? { n: g + 1, count: groups.length }
      : { n: tabs.findIndex((t) => t.id === tabId) + 1, count: tabs.length };
    const key = inGroups ? 'editor.movedToGroup' : 'editor.movedTo';
    this.announcer.say(fill(this.locale.t(key), values, this.locale.locale()));
  }

  protected onClose(event: Event, groupId: string, tabId: string): void {
    // Without this the click also reaches the tab and focuses what is being removed.
    event.stopPropagation();
    if (this.mayClose(tabId)) this.store.close(groupId, tabId);
  }

  protected onDrop(event: CdkDragDrop<string>): void {
    const tabId = event.item.data as string;
    const from = event.previousContainer.data;
    const to = event.container.data;
    this.store.moveTab(from, tabId, to, event.currentIndex);
  }
}

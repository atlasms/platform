import { computed, Injectable, signal } from '@angular/core';
import {
  activeGroup,
  activeTab,
  close as closeTab,
  findTab,
  closeAll as closeAllTabs,
  closeOthers as closeOtherTabs,
  emptyLayout,
  focus as focusTab,
  focusGroup as focusEditorGroup,
  isDirty,
  moveTab as moveEditorTab,
  open as openTab,
  setDirty as setTabDirty,
  setLanguage as setTabLanguage,
  setTitle as setTabTitle,
  shiftTab,
  splitTo as splitTabTo,
  tabToGroup,
  togglePin as togglePinTab,
  type EditorLayout,
  type OpenDescriptor,
} from './editor.model.ts';

/**
 * The editor area's state.
 *
 * Every mutation delegates to the pure functions in `editor.model.ts`; this class only holds the
 * signal. Keeping the rules out of the store is what let the tab/group behaviour be tested
 * exhaustively without a DOM. Persistence is the workspace's (EP-30.7, `WorkspaceStore`): it
 * watches `layout` and saves it server-side, per person and channel, and `replace`s it on restore.
 */
@Injectable({ providedIn: 'root' })
export class EditorStore {
  private readonly _layout = signal<EditorLayout>(emptyLayout());

  readonly layout = this._layout.asReadonly();
  readonly groups = computed(() => this._layout().groups);
  readonly activeGroupId = computed(() => this._layout().activeGroupId);
  readonly activeTab = computed(() => activeTab(this._layout()));
  readonly activeGroup = computed(() => activeGroup(this._layout()));
  readonly hasUnsavedChanges = computed(() => isDirty(this._layout()));
  readonly isEmpty = computed(() => this._layout().groups.length === 0);

  private readonly _opened = signal(0);
  /**
   * Counts what was opened to be looked at, a tab that was already in front included: the layout
   * does not change then, and a narrow workbench must still uncover it (EP-45.9).
   */
  readonly opened = this._opened.asReadonly();

  open(descriptor: OpenDescriptor): void {
    this.update(openTab(this._layout(), descriptor));
    if (!descriptor.preserveFocus) this._opened.update((n) => n + 1);
  }

  focus(groupId: string, tabId: string): void {
    this.update(focusTab(this._layout(), groupId, tabId));
  }

  focusGroup(groupId: string): void {
    this.update(focusEditorGroup(this._layout(), groupId));
  }

  close(groupId: string, tabId: string): void {
    this.update(closeTab(this._layout(), groupId, tabId));
  }

  /** Close a tab wherever it is — an editor knows its tab id, not the group the user dragged it to. */
  closeTab(tabId: string): void {
    const found = findTab(this._layout(), tabId);
    if (found) this.close(found.group.id, tabId);
  }

  closeOthers(groupId: string, keepId: string): void {
    this.update(closeOtherTabs(this._layout(), groupId, keepId));
  }

  closeAll(groupId: string): void {
    this.update(closeAllTabs(this._layout(), groupId));
  }

  setDirty(tabId: string, dirty: boolean): void {
    this.update(setTabDirty(this._layout(), tabId, dirty));
  }

  setTitle(tabId: string, title: string): void {
    this.update(setTabTitle(this._layout(), tabId, title));
  }

  /** The language the item says its title is in; null leaves it to the channel. */
  setLanguage(tabId: string, lang: string | null): void {
    this.update(setTabLanguage(this._layout(), tabId, lang));
  }

  togglePin(tabId: string): void {
    this.update(togglePinTab(this._layout(), tabId));
  }

  splitTo(groupId: string, tabId: string): void {
    this.update(splitTabTo(this._layout(), groupId, tabId));
  }

  moveTab(fromGroupId: string, tabId: string, toGroupId: string, toIndex: number): void {
    this.update(moveEditorTab(this._layout(), fromGroupId, tabId, toGroupId, toIndex));
  }

  /** The keyboard's reorder: `by` places along its group. */
  shift(tabId: string, by: number): void {
    this.update(shiftTab(this._layout(), tabId, by));
  }

  /** The keyboard's move between groups: into the previous or the next one. */
  toGroup(tabId: string, by: -1 | 1): void {
    this.update(tabToGroup(this._layout(), tabId, by));
  }

  reset(): void {
    this.update(emptyLayout());
  }

  /** A restored workspace (EP-30.7) — the layout as saved, already checked by `fromDoc`. */
  replace(layout: EditorLayout): void {
    this.update(layout);
  }

  private update(next: EditorLayout): void {
    this._layout.set(next);
  }
}

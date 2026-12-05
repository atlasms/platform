// EP-30.7 — the workspace document (FR-UI-3): what Studio keeps of a person's workbench in a channel
// — the editor groups and their tabs, the side bar's panel and width. IAM stores it without reading
// it (`/users/me/workspace`), so this file is its only definition: what is written, and what is
// accepted back. Pure.

import type { EditorLayout } from './editor.model.ts';

export const MIN_SIDE_BAR = 160;
export const MAX_SIDE_BAR = 640;
export const DEFAULT_SIDE_BAR = 240;

export interface SideBarState {
  readonly panelId: string | null;
  readonly width: number;
}

export interface WorkspaceDoc {
  /** The document's own version — a shape change bumps it, and an older one is not trusted. */
  readonly v: 1;
  readonly editors: EditorLayout;
  readonly sideBar: SideBarState;
}

/**
 * The document to save. `dirty` is NOT kept: unsaved edits do not survive a reload, so a tab
 * restored as dirty would promise changes that are gone.
 */
export function toDoc(editors: EditorLayout, sideBar: SideBarState): WorkspaceDoc {
  return {
    v: 1,
    editors: {
      ...editors,
      groups: editors.groups.map((g) => ({
        ...g,
        tabs: g.tabs.map((t) => ({ ...t, dirty: false })),
      })),
    },
    sideBar,
  };
}

/**
 * A saved document, checked rather than trusted: it crossed a network and may come from an older
 * Studio. Anything that is not a version-1 document with a well-formed layout is `null` — start
 * clean rather than crash.
 */
export function fromDoc(value: unknown): WorkspaceDoc | null {
  if (!isRecord(value) || value['v'] !== 1 || !isLayout(value['editors'])) return null;
  const side = isRecord(value['sideBar']) ? value['sideBar'] : {};
  const panelId = typeof side['panelId'] === 'string' ? side['panelId'] : null;
  const width =
    typeof side['width'] === 'number' && Number.isFinite(side['width'])
      ? Math.max(MIN_SIDE_BAR, Math.min(MAX_SIDE_BAR, Math.round(side['width'])))
      : DEFAULT_SIDE_BAR;
  const editors = value['editors'];
  return {
    v: 1,
    editors: { groups: editors.groups, activeGroupId: editors.activeGroupId ?? null },
    sideBar: { panelId, width },
  };
}

/** An editor layout as the model needs it — every group and tab with its identifying strings. */
export function isLayout(value: unknown): value is EditorLayout {
  if (!isRecord(value) || !Array.isArray(value['groups'])) return false;
  const active = value['activeGroupId'];
  if (active !== null && active !== undefined && typeof active !== 'string') return false;
  return (value['groups'] as unknown[]).every(isGroup);
}

function isGroup(value: unknown): boolean {
  if (!isRecord(value) || typeof value['id'] !== 'string' || !Array.isArray(value['tabs'])) {
    return false;
  }
  return (value['tabs'] as unknown[]).every(
    (t) =>
      isRecord(t) &&
      typeof t['id'] === 'string' &&
      typeof t['type'] === 'string' &&
      typeof t['resourceId'] === 'string' &&
      typeof t['title'] === 'string',
  );
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

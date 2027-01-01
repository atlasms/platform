import { TestBed } from '@angular/core/testing';
import { beforeEach, describe, expect, it } from 'vitest';
import { EditorStore } from './editor.store.ts';

const STORAGE_KEY = 'atlas.studio.workspace.v1';

const store = (): EditorStore => {
  TestBed.resetTestingModule();
  return TestBed.inject(EditorStore);
};

describe('EditorStore', () => {
  beforeEach(() => {
    localStorage.clear();
  });

  it('opens editors and tracks the active tab', () => {
    const s = store();
    expect(s.isEmpty()).toBe(true);

    s.open({ type: 'asset', resourceId: '42', title: 'Clip 42' });
    expect(s.isEmpty()).toBe(false);
    expect(s.activeTab()?.title).toBe('Clip 42');
  });

  it('counts what was opened to be looked at, also what was in front already (EP-45.9)', () => {
    const s = store();
    const clip = { type: 'asset', resourceId: '42', title: 'Clip 42' } as const;
    s.open(clip);
    s.open(clip);
    expect(s.opened()).toBe(2);
    s.open({ type: 'asset', resourceId: '43', title: 'Behind', preserveFocus: true });
    expect(s.opened()).toBe(2);
  });

  it('reports unsaved changes across every group', () => {
    const s = store();
    s.open({ type: 'asset', resourceId: '1', title: 'One' });
    s.open({ type: 'asset', resourceId: '2', title: 'Two' });
    expect(s.hasUnsavedChanges()).toBe(false);

    s.setDirty('asset:1', true);
    expect(s.hasUnsavedChanges()).toBe(true);
  });

  describe('workspace persistence (FR-UI-3) — WorkspaceStore, since EP-30.7', () => {
    it('starts empty whatever the browser holds: the workspace is server-side now', () => {
      // What an older Studio kept here is whoever used this browser last (workspace.spec.ts).
      localStorage.setItem(
        STORAGE_KEY,
        JSON.stringify({ groups: [{ id: 'g', activeTabId: null, tabs: [] }], activeGroupId: 'g' }),
      );
      expect(store().isEmpty()).toBe(true);
    });

    it('replace() puts a restored layout in place as it was saved', () => {
      const first = store();
      first.open({ type: 'asset', resourceId: '1', title: 'One' });
      first.open({ type: 'asset', resourceId: '2', title: 'Two' });
      first.splitTo(first.activeGroupId()!, 'asset:2');
      const layout = first.layout();

      const restored = store();
      restored.replace(layout);
      expect(restored.groups()).toHaveLength(2);
      expect(restored.groups()[0]?.tabs.map((t) => t.resourceId)).toEqual(['1']);
      expect(restored.groups()[1]?.tabs.map((t) => t.resourceId)).toEqual(['2']);
      expect(restored.activeTab()?.resourceId).toBe('2');
    });
  });
});

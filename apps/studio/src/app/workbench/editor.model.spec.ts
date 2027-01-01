import { describe, expect, it } from 'vitest';
import {
  codiconOf,
  freshGroupId,
  shiftTab,
  tabTitle,
  tabToGroup,
  titleKeyOf,
  activeGroup,
  activeTab,
  close,
  closeAll,
  closeOthers,
  emptyLayout,
  findTab,
  focus,
  hasContentTitle,
  isDirty,
  moveTab,
  open,
  setDirty,
  setLanguage,
  splitTo,
  togglePin,
  type EditorLayout,
} from './editor.model.ts';

const asset = (id: string): { type: string; resourceId: string; title: string } => ({
  type: 'asset',
  resourceId: id,
  title: `Asset ${id}`,
});

const openMany = (ids: string[]): EditorLayout =>
  ids.reduce((layout, id) => open(layout, asset(id)), emptyLayout());

/**
 * Group ids come from a module-global counter, so hardcoding 'g1'/'g2' couples these tests to
 * every other spec file that creates a group — which is exactly how this suite went flaky under
 * vitest's parallel files. Address groups by position instead.
 */
const gid = (layout: EditorLayout, index: number): string => layout.groups[index]?.id ?? '';

const titles = (layout: EditorLayout, groupIndex = 0): string[] =>
  (layout.groups[groupIndex]?.tabs ?? []).map((t) => t.resourceId);

describe('editor layout', () => {
  describe('opening', () => {
    it('creates the first group and focuses the tab', () => {
      const layout = open(emptyLayout(), asset('1'));
      expect(layout.groups).toHaveLength(1);
      expect(activeTab(layout)?.resourceId).toBe('1');
    });

    it('opens into the active group and focuses the newcomer', () => {
      const layout = openMany(['1', '2', '3']);
      expect(layout.groups).toHaveLength(1);
      expect(titles(layout)).toEqual(['1', '2', '3']);
      expect(activeTab(layout)?.resourceId).toBe('3');
    });

    it('re-opening an item focuses the existing tab instead of duplicating it', () => {
      // Two tabs over one resource would each accumulate their own unsaved edits, and whichever
      // saved last would silently win.
      let layout = openMany(['1', '2']);
      layout = open(layout, asset('1'));
      expect(titles(layout)).toEqual(['1', '2']);
      expect(activeTab(layout)?.resourceId).toBe('1');
    });

    it('finds an already-open item in ANOTHER group and focuses it there', () => {
      let layout = openMany(['1', '2']);
      layout = splitTo(layout, gid(layout, 0), 'asset:2');
      expect(layout.groups).toHaveLength(2);

      layout = focus(layout, gid(layout, 0), 'asset:1');
      layout = open(layout, asset('2')); // lives in g2

      expect(layout.activeGroupId).toBe(gid(layout, 1));
      expect(activeTab(layout)?.resourceId).toBe('2');
      expect(layout.groups).toHaveLength(2);
    });

    it('preserveFocus opens without stealing focus — what workspace restore needs', () => {
      let layout = open(emptyLayout(), asset('1'));
      layout = open(layout, { ...asset('2'), preserveFocus: true });
      expect(titles(layout)).toEqual(['1', '2']);
      expect(activeTab(layout)?.resourceId).toBe('1');
    });
  });

  describe('closing', () => {
    it('focus moves to the tab on the RIGHT', () => {
      let layout = openMany(['1', '2', '3']);
      layout = focus(layout, gid(layout, 0), 'asset:2');
      layout = close(layout, gid(layout, 0), 'asset:2');
      expect(activeTab(layout)?.resourceId).toBe('3');
    });

    it('focus falls LEFT when the last tab is closed', () => {
      let layout = openMany(['1', '2', '3']); // '3' is active
      layout = close(layout, gid(layout, 0), 'asset:3');
      expect(activeTab(layout)?.resourceId).toBe('2');
    });

    it('closing an inactive tab leaves focus alone', () => {
      let layout = openMany(['1', '2', '3']); // '3' active
      layout = close(layout, gid(layout, 0), 'asset:1');
      expect(activeTab(layout)?.resourceId).toBe('3');
    });

    it('emptying the only group empties the layout', () => {
      let layout = open(emptyLayout(), asset('1'));
      layout = close(layout, gid(layout, 0), 'asset:1');
      expect(layout).toEqual(emptyLayout());
      expect(activeTab(layout)).toBeUndefined();
    });

    it('emptying one of two groups removes it and moves focus to a survivor', () => {
      // A stranded empty pane is the classic bug here.
      let layout = openMany(['1', '2']);
      layout = splitTo(layout, gid(layout, 0), 'asset:2');
      layout = close(layout, gid(layout, 1), 'asset:2');

      expect(layout.groups).toHaveLength(1);
      expect(layout.activeGroupId).toBe(gid(layout, 0));
      expect(activeGroup(layout)).toBeDefined();
    });

    it('closeOthers keeps the named tab and every pinned one', () => {
      let layout = openMany(['1', '2', '3', '4']);
      layout = togglePin(layout, 'asset:2');
      layout = closeOthers(layout, gid(layout, 0), 'asset:3');
      expect(titles(layout)).toEqual(['2', '3']);
    });

    it('closeAll keeps pinned tabs — that is what pinning is for', () => {
      let layout = openMany(['1', '2', '3']);
      layout = togglePin(layout, 'asset:2');
      layout = closeAll(layout, gid(layout, 0));
      expect(titles(layout)).toEqual(['2']);
    });

    it('closeAll on an entirely unpinned group removes the group', () => {
      let layout = openMany(['1', '2']);
      layout = closeAll(layout, gid(layout, 0));
      expect(layout.groups).toHaveLength(0);
    });

    it('closing an unknown tab or group is a no-op, not a crash', () => {
      const layout = openMany(['1']);
      expect(close(layout, gid(layout, 0), 'asset:nope')).toBe(layout);
      expect(close(layout, 'nope', 'asset:1')).toBe(layout);
    });
  });

  describe('dirty state', () => {
    it('tracks unsaved edits per tab and across the layout', () => {
      let layout = openMany(['1', '2']);
      expect(isDirty(layout)).toBe(false);

      layout = setDirty(layout, 'asset:1', true);
      expect(findTab(layout, 'asset:1')?.tab.dirty).toBe(true);
      expect(findTab(layout, 'asset:2')?.tab.dirty).toBe(false);
      expect(isDirty(layout)).toBe(true);

      layout = setDirty(layout, 'asset:1', false);
      expect(isDirty(layout)).toBe(false);
    });
  });

  describe('splitting', () => {
    it('moves the tab into a new group beside the old one', () => {
      let layout = openMany(['1', '2']);
      layout = splitTo(layout, gid(layout, 0), 'asset:2');

      expect(layout.groups).toHaveLength(2);
      expect(titles(layout, 0)).toEqual(['1']);
      expect(titles(layout, 1)).toEqual(['2']);
      expect(layout.activeGroupId).toBe(gid(layout, 1));
    });

    it('refuses to split a group with a single tab', () => {
      // Otherwise the source group empties and the split achieves nothing but churn.
      const layout = openMany(['1']);
      expect(splitTo(layout, gid(layout, 0), 'asset:1')).toBe(layout);
    });
  });

  describe('drag and drop', () => {
    it('reorders within a group', () => {
      let layout = openMany(['1', '2', '3']);
      layout = moveTab(layout, gid(layout, 0), 'asset:3', gid(layout, 0), 0);
      expect(titles(layout)).toEqual(['3', '1', '2']);
    });

    it('moves between groups at the requested index', () => {
      let layout = openMany(['1', '2', '3']);
      layout = splitTo(layout, gid(layout, 0), 'asset:3'); // g2 = [3]
      layout = moveTab(layout, gid(layout, 0), 'asset:1', gid(layout, 1), 0);

      expect(titles(layout, 0)).toEqual(['2']);
      expect(titles(layout, 1)).toEqual(['1', '3']);
      expect(layout.activeGroupId).toBe(gid(layout, 1));
      expect(activeTab(layout)?.resourceId).toBe('1');
    });

    it('a move that empties the source group removes it', () => {
      let layout = openMany(['1', '2']);
      layout = splitTo(layout, gid(layout, 0), 'asset:2'); // g1=[1], g2=[2]
      layout = moveTab(layout, gid(layout, 0), 'asset:1', gid(layout, 1), 0);

      expect(layout.groups).toHaveLength(1);
      expect(titles(layout, 0)).toEqual(['1', '2']);
      expect(layout.activeGroupId).toBe(layout.groups[0]?.id);
    });

    it('clamps an out-of-range drop index instead of tearing the list', () => {
      let layout = openMany(['1', '2']);
      layout = moveTab(layout, gid(layout, 0), 'asset:1', gid(layout, 0), 99);
      expect(titles(layout)).toEqual(['2', '1']);
    });

    it('leaves focus in the source group when a non-active tab moves out', () => {
      let layout = openMany(['1', '2', '3']); // '3' active in g1
      layout = splitTo(layout, gid(layout, 0), 'asset:3'); // g1=[1,2] active '2', g2=[3]
      layout = focus(layout, gid(layout, 0), 'asset:2');
      layout = moveTab(layout, gid(layout, 0), 'asset:1', gid(layout, 1), 0);

      expect(layout.groups[0]?.activeTabId).toBe('asset:2');
    });
  });
});

describe('a tab’s icon (#763)', () => {
  it('is the Codicon the tab names', () => {
    expect(codiconOf({ type: 'asset', icon: 'codicon-file-media' })).toBe('codicon-file-media');
  });

  it('a workspace saved before the design kit names a glyph: its type’s icon stands in', () => {
    // IAM keeps the workspace as Studio wrote it (EP-30.7), so a tab restored from it says '▤'.
    expect(codiconOf({ type: 'asset', icon: '▤' })).toBe('codicon-file-media');
    expect(codiconOf({ type: 'workflow', icon: '⇄' })).toBe('codicon-type-hierarchy');
    expect(codiconOf({ type: 'something-new', icon: '▢' })).toBe('codicon-file');
  });

  it('a tab opened without one gets its type’s', () => {
    const layout = open(emptyLayout(), { type: 'rules', resourceId: 'r1', title: 'R' });
    expect(activeTab(layout)?.icon).toBe('codicon-checklist');
  });
});

describe('group ids (EP-45.8)', () => {
  it('a new group never takes an id the layout already has — a restored workspace keeps its own', () => {
    // As restored after a reload: ids from an earlier page, which a counter would hand out again.
    const restored = {
      groups: [
        {
          id: 'g1',
          tabs: [
            {
              id: 'x',
              type: 'note',
              resourceId: 'x',
              title: 'x',
              icon: '',
              pinned: false,
              dirty: false,
            },
          ],
          activeTabId: 'x',
        },
        {
          id: 'g2',
          tabs: [
            {
              id: 'y',
              type: 'note',
              resourceId: 'y',
              title: 'y',
              icon: '',
              pinned: false,
              dirty: false,
            },
            {
              id: 'z',
              type: 'note',
              resourceId: 'z',
              title: 'z',
              icon: '',
              pinned: false,
              dirty: false,
            },
          ],
          activeTabId: 'y',
        },
      ],
      activeGroupId: 'g2',
    };
    expect(freshGroupId(restored)).toBe('g3');
    const split = splitTo(restored, 'g2', 'z');
    expect(new Set(split.groups.map((g) => g.id)).size).toBe(3);
    expect(split.groups.map((g) => g.tabs.map((t) => t.id))).toEqual([['x'], ['y'], ['z']]);
  });
});

describe('the language of a tab’s title (EP-45.11)', () => {
  it('is kept with the tab until the item no longer says one', () => {
    const l = openMany(['a', 'b']);
    const id = l.groups[0]!.tabs[0]!.id;
    const says = setLanguage(l, id, 'fa');
    expect(says.groups[0]!.tabs.map((t) => t.lang)).toEqual(['fa', undefined]);
    expect(setLanguage(says, id, 'fa'), 'nothing changed, nothing to save').toBe(says);
    expect(setLanguage(l, id, null)).toBe(l);
    const quiet = setLanguage(says, id, null);
    expect(Object.keys(quiet.groups[0]!.tabs[0]!)).not.toContain('lang');
  });

  it('belongs to what people title, not to what they name, nor to Studio’s own views', () => {
    const titled = ['asset', 'story', 'rundown', 'workflow'];
    const all = [...titled, 'collection', 'schedule', 'role', 'feed', 'history', 'category'];
    expect(all.filter((type) => hasContentTitle({ type }))).toEqual(titled);
  });
});

describe('moving a tab by keyboard (EP-45.8)', () => {
  const three = () => {
    let l = emptyLayout();
    for (const id of ['a', 'b', 'c']) l = open(l, { type: 'note', resourceId: id, title: id });
    return l;
  };
  const ids = (l: ReturnType<typeof emptyLayout>) =>
    l.groups.map((g) => g.tabs.map((t) => t.resourceId));
  const idOf = (l: ReturnType<typeof emptyLayout>, r: string) =>
    l.groups.flatMap((g) => g.tabs).find((t) => t.resourceId === r)!.id;

  it('shiftTab moves it along its group, stopping at the ends', () => {
    const l = three();
    expect(ids(shiftTab(l, idOf(l, 'a'), 1))).toEqual([['b', 'a', 'c']]);
    expect(ids(shiftTab(l, idOf(l, 'c'), -2))).toEqual([['c', 'a', 'b']]);
    expect(shiftTab(l, idOf(l, 'c'), 1)).toBe(l);
    expect(shiftTab(l, 'nope', 1)).toBe(l);
  });

  it('tabToGroup moves it to the end of the next or previous group; past the last it opens one', () => {
    const l = three();
    const split = tabToGroup(l, idOf(l, 'b'), 1);
    expect(ids(split)).toEqual([['a', 'c'], ['b']]);
    expect(split.activeGroupId).toBe(split.groups[1]!.id);
    expect(ids(tabToGroup(split, idOf(split, 'a'), 1))).toEqual([['c'], ['b', 'a']]);
    // Back into the first group; the one it leaves empty is removed.
    expect(ids(tabToGroup(split, idOf(split, 'b'), -1))).toEqual([['a', 'c', 'b']]);
    // Before the first group there is nowhere to go.
    expect(tabToGroup(l, idOf(l, 'a'), -1)).toBe(l);
  });
});

describe('a tab of Studio’s own is named in the language chosen now (EP-45.6)', () => {
  it('a collection, the dashboard and the media results have a locale key; data keeps its title', () => {
    expect(titleKeyOf({ type: 'collection', resourceId: 'admin/users' })).toBe('admin.users');
    expect(titleKeyOf({ type: 'collection', resourceId: 'taxonomy/categories' })).toBe(
      'admin.categories',
    );
    expect(titleKeyOf({ type: 'collection', resourceId: 'ingest/queue' })).toBe(
      'ingest.view.queue',
    );
    expect(titleKeyOf({ type: 'collection', resourceId: 'inbox/tasks' })).toBe(
      'inboxPanel.view.tasks',
    );
    expect(titleKeyOf({ type: 'collection', resourceId: 'newsroom/stories' })).toBe(
      'newsroomPanel.view.stories',
    );
    expect(titleKeyOf({ type: 'collection', resourceId: 'schedule/rights' })).toBe(
      'schedulePanel.view.rights',
    );
    expect(titleKeyOf({ type: 'dashboard', resourceId: 'dashboard' })).toBe('dashboard.title');
    expect(titleKeyOf({ type: 'media', resourceId: 'results' })).toBe('workbench.panels.media');
    expect(titleKeyOf({ type: 'asset', resourceId: '01K0' })).toBeNull();
    expect(titleKeyOf({ type: 'collection', resourceId: 'elsewhere/x' })).toBeNull();
  });

  it('tabTitle: the key in the language chosen now, else the title the tab was opened with', () => {
    const t = (key: string) => (key === 'admin.users' ? 'کاربران' : key);
    expect(tabTitle({ type: 'collection', resourceId: 'admin/users', title: 'Users' }, t)).toBe(
      'کاربران',
    );
    // A key the locale lacks (t gives it back) falls back to the stored title.
    expect(tabTitle({ type: 'dashboard', resourceId: 'dashboard', title: 'Dashboard' }, t)).toBe(
      'Dashboard',
    );
    expect(tabTitle({ type: 'asset', resourceId: '01K0', title: 'Evening news' }, t)).toBe(
      'Evening news',
    );
  });
});

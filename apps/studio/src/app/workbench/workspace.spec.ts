// EP-30.7 — the person's workspace, server-side per channel. The document is checked, not trusted,
// and never carries `dirty`; nothing is saved before the read lands; a pause of SAVE_DELAY_MS makes
// one save, compare-and-set on the version; a 409 is re-sent once against the version it names; a
// save waiting when the channel changes is dropped and the old channel's tabs are cleared; a failed
// read saves nothing; and the layout an older Studio left in the browser is removed, not imported.

import { provideHttpClient } from '@angular/common/http';
import { HttpTestingController, provideHttpClientTesting } from '@angular/common/http/testing';
import { TestBed } from '@angular/core/testing';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SessionStore } from '../core/session.store.ts';
import { EditorStore } from './editor.store.ts';
import { fromDoc, toDoc } from './workspace.ts';
import { LEGACY_STORAGE_KEY, SAVE_DELAY_MS, WorkspaceStore } from './workspace.store.ts';

const URL = '/api/v1/users/me/workspace';

const saved = (title: string) =>
  toDoc(
    {
      groups: [
        {
          id: 'g1',
          activeTabId: 't1',
          tabs: [
            {
              id: 't1',
              type: 'asset',
              resourceId: 'a1',
              title,
              icon: '▤',
              pinned: false,
              dirty: false,
            },
          ],
        },
      ],
      activeGroupId: 'g1',
    },
    { panelId: 'media', width: 320 },
  );

describe('the workspace document', () => {
  it('repairs a layout saved with two groups of one id: each tab once, each group id once (EP-45.8)', () => {
    const doc = saved('A');
    const twin = doc.editors.groups[0]!;
    const other = { ...twin.tabs[0]!, id: 't2', resourceId: 'a2' };
    const broken = {
      ...doc,
      editors: {
        groups: [twin, { ...twin, tabs: [...twin.tabs, other], activeTabId: 't1' }],
        activeGroupId: 'g1',
      },
    };
    const back = fromDoc(JSON.parse(JSON.stringify(broken)))!;
    expect(back.editors.groups.map((g) => g.tabs.map((t) => t.id))).toEqual([['t1'], ['t2']]);
    const [first, second] = back.editors.groups;
    expect(first!.id).toBe('g1');
    expect(second!.id).not.toBe('g1');
    // The second group's active tab was the one dropped: its remaining tab is active instead.
    expect(second!.activeTabId).toBe('t2');
    expect(back.editors.activeGroupId).toBe('g1');
    // A group whose every tab an earlier group holds goes altogether.
    const doubled = { ...doc, editors: { groups: [twin, twin], activeGroupId: 'g1' } };
    expect(fromDoc(doubled)!.editors.groups).toHaveLength(1);
  });

  it('keeps the language of a tab’s title, so a restored one needs no read of its item (EP-45.11)', () => {
    const doc = saved('خبر');
    const tab = { ...doc.editors.groups[0]!.tabs[0]!, lang: 'fa' };
    const editors = { ...doc.editors, groups: [{ ...doc.editors.groups[0]!, tabs: [tab] }] };
    const back = fromDoc(JSON.parse(JSON.stringify(toDoc(editors, doc.sideBar))))!;
    expect(back.editors.groups[0]!.tabs[0]!.lang).toBe('fa');
  });

  it('never keeps `dirty`, and accepts back only a well-formed version-1 document', () => {
    const doc = saved('A');
    const dirty = toDoc(
      {
        ...doc.editors,
        groups: [
          {
            ...doc.editors.groups[0]!,
            tabs: [{ ...doc.editors.groups[0]!.tabs[0]!, dirty: true }],
          },
        ],
      },
      doc.sideBar,
    );
    expect(dirty.editors.groups[0]!.tabs[0]!.dirty).toBe(false);
    expect(fromDoc(JSON.parse(JSON.stringify(doc)))).toEqual(doc);
    expect(fromDoc({ ...doc, v: 2 })).toBeNull();
    expect(fromDoc({ v: 1, editors: { groups: [{ id: 'g', tabs: [{ id: 1 }] }] } })).toBeNull();
    expect(fromDoc(null)).toBeNull();
    // A width out of range is held to the side bar's bounds.
    expect(fromDoc({ ...doc, sideBar: { panelId: 7, width: 99_999 } })?.sideBar).toEqual({
      panelId: null,
      width: 640,
    });
  });
});

describe('WorkspaceStore', () => {
  let http: HttpTestingController;
  let session: SessionStore;
  let editors: EditorStore;
  let store: WorkspaceStore;

  const signIn = (channelId: string, userId = 'u1') =>
    session.signIn({ userId, channelId, policy: { subjectId: userId, permVersion: 1, rules: [] } });
  const settle = () => TestBed.tick();
  const pause = () => {
    vi.advanceTimersByTime(SAVE_DELAY_MS);
  };

  beforeEach(() => {
    vi.useFakeTimers();
    localStorage.setItem(LEGACY_STORAGE_KEY, JSON.stringify(saved('someone else').editors));
    TestBed.resetTestingModule();
    TestBed.configureTestingModule({
      providers: [provideHttpClient(), provideHttpClientTesting()],
    });
    http = TestBed.inject(HttpTestingController);
    session = TestBed.inject(SessionStore);
    session.signOut();
    editors = TestBed.inject(EditorStore);
    store = TestBed.inject(WorkspaceStore);
    store.start();
    settle();
  });

  afterEach(() => {
    http.verify();
    vi.useRealTimers();
  });

  it('restores what was saved; saves nothing before the read; one save per pause, by version', () => {
    signIn('ch12');
    settle();
    // Nothing goes out but the read, however the workbench changes meanwhile.
    editors.open({ type: 'dashboard', resourceId: 'dashboard', title: 'D' });
    settle();
    pause();
    const read = http.expectOne(URL);
    expect(read.request.method).toBe('GET');
    expect(localStorage.getItem(LEGACY_STORAGE_KEY), 'removed, not imported').toBeNull();

    read.flush({ layout: saved('A'), version: 4 });
    settle();
    expect(editors.activeTab()?.title).toBe('A');
    expect(store.panelId()).toBe('media');
    expect(store.sideBarWidth()).toBe(320);
    expect(store.loadedKey()).toBe('u1@ch12');
    pause();
    http.expectNone(URL); // what was just read is not written back

    editors.open({ type: 'asset', resourceId: 'a2', title: 'B' });
    store.sideBarWidth.set(300);
    settle();
    vi.advanceTimersByTime(SAVE_DELAY_MS / 2);
    http.expectNone(URL);
    pause();
    const put = http.expectOne(`${URL}?version=4`);
    expect(put.request.method).toBe('PUT');
    const body = put.request.body as { layout: { sideBar: { width: number } } };
    expect(body.layout.sideBar.width).toBe(300);
    put.flush({ layout: body.layout, version: 5 });

    store.panelId.set('schedule');
    settle();
    pause();
    http.expectOne(`${URL}?version=5`).flush({ layout: {}, version: 6 });
  });

  it('another tab saved meanwhile: re-sent once against the version the 409 names', () => {
    signIn('ch12');
    settle();
    http.expectOne(URL).flush({ layout: null, version: 0 });
    settle();
    store.panelId.set('media');
    settle();
    pause();
    http
      .expectOne(`${URL}?version=0`)
      .flush({ details: { version: 7 } }, { status: 409, statusText: 'Conflict' });
    http.expectOne(`${URL}?version=7`).flush({ layout: {}, version: 8 });
  });

  it("a channel change drops the waiting save and the old channel's tabs, then reads the new one", () => {
    signIn('ch12');
    settle();
    http.expectOne(URL).flush({ layout: saved('A'), version: 1 });
    settle();
    editors.open({ type: 'asset', resourceId: 'a2', title: 'B' });
    settle();

    signIn('ch99');
    settle();
    expect(editors.isEmpty(), "ch12's tabs are gone before ch99's are read").toBe(true);
    expect(store.loadedKey()).toBeNull();
    pause();
    // Only the read of ch99 — the save that was waiting for ch12 is never sent.
    http.expectOne(URL).flush({ layout: null, version: 0 });
    settle();
    expect(store.loadedKey()).toBe('u1@ch99');
    expect(editors.isEmpty()).toBe(true);

    session.signOut();
    settle();
    expect(store.loadedKey()).toBeNull();
  });

  it('a failed read saves nothing over what may be there', () => {
    signIn('ch12');
    settle();
    http.expectOne(URL).flush({}, { status: 503, statusText: 'Unavailable' });
    settle();
    expect(store.loadedKey(), 'the workbench may still open its default view').toBe('u1@ch12');
    store.panelId.set('media');
    settle();
    pause();
    http.expectNone(URL);
  });

  it('flush sends the waiting save at once — before sign-out takes the token', () => {
    signIn('ch12');
    settle();
    http.expectOne(URL).flush({ layout: null, version: 0 });
    settle();
    store.panelId.set('media');
    settle();
    store.flush();
    http.expectOne(`${URL}?version=0`).flush({ layout: {}, version: 1 });
    pause();
    http.expectNone(URL);
  });
});

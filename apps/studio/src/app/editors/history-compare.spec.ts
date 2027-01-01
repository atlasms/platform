// Comparing two revisions in the History view (EP-41.5): which two, what is asked of logging, how a
// difference reads, and the way from a history to its item.

import { TestBed } from '@angular/core/testing';
import { Subject } from 'rxjs';
import { beforeEach, describe, expect, it } from 'vitest';
import type { History, HistoryDiff, HistoryEntry } from '../core/generated/logging.types.ts';
import { LocaleService } from '../core/locale.service.ts';
import { LogsService } from '../core/logs.service.ts';
import { expectAccessible } from '../testing/accessible.ts';
import { EditorStore } from '../workbench/editor.store.ts';
import { isProse, nameIn } from './history-values.ts';
import { HistoryView } from './history-view.ts';
import { channelWritesIn, langsOf } from '../testing/language.ts';

class FakeLogs {
  readonly histories: Subject<History>[] = [];
  readonly diffs: Array<{ pair: string; result: Subject<HistoryDiff> }> = [];
  history() {
    const s = new Subject<History>();
    this.histories.push(s);
    return s;
  }
  historyDiff(type: string, id: string, from: number, to: number) {
    const result = new Subject<HistoryDiff>();
    this.diffs.push({ pair: `${type}/${id} ${from}→${to}`, result });
    return result;
  }
}

class FakeLocale {
  locale = () => 'en-US';
  t = (key: string): string => (key === 'history.unchangedLines' ? '{count} unchanged' : key);
}

const revision = (n: number, title: string) => ({
  revision: n,
  action: n === 1 ? 'asset.created' : 'asset.updated',
  at: `2026-11-${10 + n}T09:00:00.000Z`,
  actorId: 'u1',
  messageId: `m${n}`,
  delta: { title: { after: title } },
});

function view(inputs: Record<string, unknown> = {}, count = 3) {
  const logs = new FakeLogs();
  TestBed.configureTestingModule({
    providers: [
      EditorStore,
      { provide: LogsService, useValue: logs },
      { provide: LocaleService, useClass: FakeLocale },
    ],
  });
  const fixture = TestBed.createComponent(HistoryView);
  const all = { entityType: 'asset', entityId: 'a1', ...inputs };
  for (const [name, value] of Object.entries(all)) fixture.componentRef.setInput(name, value);
  fixture.detectChanges();
  logs.histories[0]!.next({
    entityType: 'asset',
    entityId: 'a1',
    revisions: Array.from({ length: count }, (_, i) => revision(i + 1, `Cut ${i + 1}`)),
  });
  fixture.detectChanges();
  const root = fixture.nativeElement as HTMLElement;
  const click = (selector: string) => {
    root.querySelector<HTMLElement>(selector)!.click();
    fixture.detectChanges();
  };
  const answer = (over: Partial<HistoryDiff>) => {
    const base = { entityType: 'asset', entityId: 'a1', from: 0, to: 1, complete: true };
    logs.diffs.at(-1)!.result.next({ ...base, fields: [], ...over });
    fixture.detectChanges();
  };
  const pick = (name: string, value: number) => {
    const select = root.querySelector<HTMLSelectElement>(`select[name=${name}]`)!;
    select.value = String(value);
    select.dispatchEvent(new Event('change'));
    fixture.detectChanges();
  };
  const options = (name: string) =>
    [...root.querySelectorAll<HTMLOptionElement>(`select[name=${name}] option`)].map((o) =>
      Number(o.value),
    );
  const asked = () => logs.diffs.map((d) => d.pair);
  return { logs, fixture, root, click, answer, pick, options, asked };
}

const text = (e: Element | null | undefined): string => e?.textContent?.trim() ?? '';

describe('comparing revisions', () => {
  beforeEach(() => {
    localStorage.clear();
    TestBed.resetTestingModule();
  });

  it('starts at the latest change, offers only pairs in order, and asks again for another', () => {
    const v = view();
    expect(v.root.querySelector('atlas-history-compare')).toBeNull();
    v.click('.tools .compare');
    expect(v.asked()).toEqual(['asset/a1 2→3']);
    expect(v.options('from')).toEqual([2, 1, 0]);
    expect(v.options('to')).toEqual([3]);
    v.pick('from', 0);
    expect(v.asked().at(-1)).toBe('asset/a1 0→3');
    expect(v.options('to')).toEqual([3, 2, 1]);
    v.pick('to', 1);
    expect(v.asked().at(-1)).toBe('asset/a1 0→1');
  });

  it('compares any one revision with the one before it, the first with nothing', () => {
    const v = view();
    v.click('[data-revision="2"] .codicon-diff');
    expect(v.asked()).toEqual(['asset/a1 1→2']);
    v.click('[data-revision="1"] .codicon-diff');
    expect(v.asked().at(-1)).toBe('asset/a1 0→1');
  });

  it('reads as a diff: a sign for each side, the lines around, the rest counted', async () => {
    const v = view();
    v.click('.tools .compare');
    v.answer({
      fields: [
        {
          field: 'script',
          change: 'changed',
          lines: [
            { op: 'skip', count: 12 },
            { op: 'same', text: 'Good evening.' },
            { op: 'remove', text: 'Here is the news.' },
            { op: 'add', text: 'Here is the late news.' },
          ],
        },
        { field: 'rating', change: 'changed', before: 'PG', after: null },
        { field: 'web.tags', change: 'added', after: 3 },
      ],
    });
    const lines = (field: string) =>
      [...v.root.querySelectorAll(`[data-field="${field}"] .line`)].map(
        (l) => `${l.tagName.toLowerCase()} ${text(l)}`,
      );
    expect(lines('script')).toEqual([
      'div 12 unchanged',
      'div Good evening.',
      'del Here is the news.',
      'ins Here is the late news.',
    ]);
    expect(lines('rating')).toEqual(['del PG', 'ins null']);
    expect(lines('web.tags')).toEqual(['ins 3']);
    expect(v.root.querySelector('.incomplete')).toBeNull();
    await expectAccessible(v.root);
  });

  it('marks the words of an item with its language, never a state or an id (EP-45.11)', () => {
    const v = view({ textOf: 'de' });
    channelWritesIn('fa');
    v.logs.histories[0]!.next({
      entityType: 'asset',
      entityId: 'a1',
      revisions: [
        revision(1, 'Alt'),
        { ...revision(2, 'Neu'), delta: { state: { after: 'ready' }, title: { after: 'Neu' } } },
      ],
    });
    v.fixture.detectChanges();
    const shown = [...v.root.querySelectorAll('.delta ins')];
    expect(shown.map((e) => `${e.textContent} ${e.getAttribute('lang')}`).sort()).toEqual([
      'Alt de',
      'Neu de',
      'ready null',
    ]);
    v.click('.tools .compare');
    v.answer({
      fields: [
        { field: 'title', change: 'changed', before: 'Alt', after: 'Neu' },
        { field: 'state', change: 'changed', before: 'ready', after: 'approved' },
      ],
    });
    const lines = (field: string) => [`[data-field="${field}"] del`, `[data-field="${field}"] ins`];
    expect(langsOf(v.root, ...lines('title'), ...lines('state'))).toEqual(['de', 'de', null, null]);
    expect(['web.webTitle', 'text', 'web', 'categoryId', 'name'].map(isProse)).toEqual([
      true,
      true,
      false,
      false,
      false,
    ]);
  });

  it('says when there is no difference, and when one may be missing', () => {
    const v = view();
    v.click('.tools .compare');
    v.answer({ complete: false });
    const shown = text(v.root.querySelector('atlas-history-compare'));
    expect(shown).toContain('history.noDifference');
    expect(shown).toContain('history.incomplete');
  });

  it('closes, and one revision alone offers no pair to choose', () => {
    const v = view();
    v.click('.tools .compare');
    v.click('atlas-history-compare header .action');
    expect(v.root.querySelector('atlas-history-compare')).toBeNull();
    TestBed.resetTestingModule();
    expect(view({}, 1).root.querySelector('.tools')).toBeNull();
  });
});

describe('the item a history is of', () => {
  beforeEach(() => {
    localStorage.clear();
    TestBed.resetTestingModule();
  });

  it('opens from its own tab, by the name it has now', () => {
    const v = view({ linked: true });
    v.click('.open-item');
    expect(TestBed.inject(EditorStore).activeTab()).toMatchObject({
      type: 'asset',
      resourceId: 'a1',
      title: 'Cut 3',
    });
  });

  it('is not offered inside the item, nor for one without an editor of its own', () => {
    expect(view().root.querySelector('.open-item')).toBeNull();
    for (const entityType of ['setting', 'feed', 'constructor']) {
      TestBed.resetTestingModule();
      expect(view({ linked: true, entityType }).root.querySelector('.open-item')).toBeNull();
    }
  });

  it('takes its name from the last revision that gave it one', () => {
    const named = (n: number, delta: HistoryEntry['delta']) => ({ ...revision(n, ''), delta });
    expect(
      nameIn([
        named(1, { name: { after: 'Old' } }),
        named(3, { rating: { after: 'PG' } }),
        named(2, { name: { before: 'Old', after: 'New' } }),
      ]),
    ).toBe('New');
    expect(nameIn([named(1, { title: { after: { en: 'x' } } })])).toBeUndefined();
  });
});

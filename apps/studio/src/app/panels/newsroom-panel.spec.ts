// EP-38.8 — the Newsroom panel: the channel's rundowns by broadcast day, kept current, and a new
// one from a template or from nothing.

import { TestBed } from '@angular/core/testing';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Rundown, RundownTemplate } from '../core/generated/newsroom.types.ts';
import { LocaleService } from '../core/locale.service.ts';
import { NewsroomService } from '../core/newsroom.service.ts';
import { SessionStore } from '../core/session.store.ts';
import { WebSocketService } from '../core/websocket.service.ts';
import { browserZone, instantAt } from '../core/zoned.ts';
import { expectAccessible } from '../testing/accessible.ts';
import {
  EnglishLocale,
  FakeNewsroom,
  FakeSocket,
  rundownOf,
  textOf,
  type,
} from '../testing/newsroom.ts';
import { EditorStore } from '../workbench/editor.store.ts';
import { NewsroomPanel } from './newsroom-panel.ts';
import { channelWritesIn, langsOf } from '../testing/language.ts';

const at = (date: string, time: string) => instantAt(date, time, browserZone())!;
const rundown = (id: string, date: string, time: string, over: Partial<Rundown> = {}): Rundown =>
  rundownOf([], { id, title: id, date, slotStart: at(date, time), ...over });

const SIX = rundown('Six', '2027-01-01', '18:00', { state: 'ready' });
const LATE = rundown('Late', '2027-01-01', '18:00', { slotStart: at('2027-01-02', '00:30') });
const OLD = rundown('Old', '2026-12-31', '18:00');

const TEMPLATE: RundownTemplate = {
  id: 't1',
  channelId: 'ch12',
  name: 'Late bulletin',
  slotTime: '00:30',
  nextDay: true,
  timezone: 'UTC',
  plannedSec: 600,
  stories: [{ slug: 'HEADLINES', estDurationSec: 30 }, { slug: 'WEATHER' }],
  version: 1,
  createdBy: 'u9',
  createdAt: '2027-01-01T12:00:00.000Z',
  updatedAt: '2027-01-01T12:00:00.000Z',
};

function setup(options: { permissions?: string[]; items?: Rundown[] | null; next?: string } = {}) {
  const api = new FakeNewsroom();
  const socket = new FakeSocket();
  TestBed.configureTestingModule({
    providers: [
      EditorStore,
      { provide: NewsroomService, useValue: api },
      { provide: WebSocketService, useValue: socket },
      { provide: LocaleService, useValue: new EnglishLocale() },
    ],
  });
  TestBed.inject(SessionStore).signIn({
    userId: 'u1',
    channelId: 'ch12',
    policy: {
      subjectId: 'u1',
      permVersion: 1,
      rules: [{ id: 'r', permissions: options.permissions ?? ['news:read', 'news:write'] }],
    },
  });
  const fixture = TestBed.createComponent(NewsroomPanel);
  fixture.detectChanges();
  const root = fixture.nativeElement as HTMLElement;
  const draw = () => fixture.detectChanges();
  const answer = (name: string, value: unknown) => {
    api.last(name).answer(value);
    draw();
  };
  if (options.items !== null) {
    answer('rundowns', {
      items: options.items ?? [LATE, SIX, OLD],
      ...(options.next ? { nextCursor: options.next } : {}),
    });
  }
  const press = (selector: string) => {
    root.querySelector<HTMLElement>(selector)!.click();
    draw();
  };
  const submit = () => {
    root.querySelector('form')!.dispatchEvent(new Event('submit', { cancelable: true }));
    draw();
  };
  const create = (templates: RundownTemplate[] = [TEMPLATE]) => {
    press('details.create summary');
    answer('templates', templates);
  };
  const rows = () =>
    [...root.querySelectorAll('[data-node]:not([data-node^="view:"])')].map((e) =>
      (e.textContent ?? '').replace(/\s+/g, ' ').trim(),
    );
  const tab = () => TestBed.inject(EditorStore).activeTab();
  return { api, socket, fixture, root, draw, answer, press, submit, create, rows, tab };
}

describe('the Newsroom panel (EP-38.8)', () => {
  beforeEach(() => TestBed.resetTestingModule());
  afterEach(() => vi.useRealTimers());

  it('gathers a day’s bulletins under it, the latest day first, in the order they air', () => {
    const t = setup();
    const rows = t.rows();
    expect(rows).toHaveLength(5);
    expect(rows[0]).toBe('Jan 1, 2027');
    expect(rows[1]).toMatch(/6:00 PM Six.*Ready/);
    // After midnight, and still a bulletin of the day before.
    expect(rows[2]).toMatch(/12:30 AM Late.*Draft/);
    expect(rows[3]).toBe('Dec 31, 2026');
    expect(rows[4]).toMatch(/Old/);
  });

  it('a bulletin’s title is in the channel’s language, a day and a view in Studio’s (EP-45.11)', () => {
    const t = setup();
    channelWritesIn('fa');
    t.draw();
    expect(
      langsOf(t.root, '[data-node="rundown:Six"] .label', '[data-node="view:stories"] .label'),
    ).toEqual(['fa', null]);
  });

  it('opens one as a tab named by its day', () => {
    const t = setup();
    t.press('[data-node="rundown:Six"]');
    expect(t.tab()).toMatchObject({
      type: 'rundown',
      resourceId: 'Six',
      title: '\u2068Six\u2069 · Jan 1',
    });
  });

  it('the views stand above the days, and the one that is open is marked', () => {
    const t = setup();
    const first = [...t.root.querySelectorAll('[data-node]')].slice(0, 3);
    expect(first.map((n) => n.textContent!.trim())).toEqual(['My stories', 'Stories', 'Wires']);
    t.press('[data-node="view:stories"]');
    expect(t.tab()).toMatchObject({
      type: 'collection',
      resourceId: 'newsroom/stories',
      title: 'Stories',
    });
    const marked = () =>
      t.root.querySelector('[data-node][aria-selected=true]')?.getAttribute('data-node');
    expect(marked()).toBe('view:stories');
    t.press('[data-node="rundown:Six"]');
    expect(marked()).toBe('rundown:Six');
  });

  it('shows one day, and all of them again', () => {
    const t = setup();
    const day = t.root.querySelector<HTMLInputElement>('input[name=day]')!;
    day.value = '2026-12-31';
    day.dispatchEvent(new Event('change'));
    t.draw();
    expect(t.api.last('rundowns').args).toEqual([{ limit: 50, date: '2026-12-31' }]);
    t.answer('rundowns', { items: [] });
    expect(textOf(t.root, '.none')).toBe('No rundowns on that day.');
    t.press('.all-days');
    expect(t.api.last('rundowns').args).toEqual([{ limit: 50 }]);
  });

  it('the answer to an earlier question does not replace a later one’s', () => {
    const t = setup({ items: null });
    const first = t.api.last('rundowns');
    const day = t.root.querySelector<HTMLInputElement>('input[name=day]')!;
    day.value = '2026-12-31';
    day.dispatchEvent(new Event('change'));
    t.answer('rundowns', { items: [OLD] });
    first.answer({ items: [SIX, LATE] });
    t.draw();
    expect(t.rows()).toHaveLength(2);
  });

  it('reads further on, and keeps as many when it is read again', () => {
    vi.useFakeTimers();
    const many = Array.from({ length: 50 }, (_, i) => rundown(`R${i}`, '2027-01-01', '18:00'));
    const t = setup({ items: many, next: 'more' });
    t.press('button.more');
    expect(t.api.last('rundowns').args).toEqual([{ limit: 50, after: 'more' }]);
    // One that moved down the list meanwhile comes twice, and is shown once.
    t.answer('rundowns', { items: [many[49], OLD] });
    expect(t.rows()).toHaveLength(53);
    expect(t.root.querySelector('button.more')).toBeNull();

    t.socket.hear('rundown.updated', { rundownId: 'R1' });
    vi.advanceTimersByTime(300);
    expect(t.api.last('rundowns').args).toEqual([{ limit: 51 }]);
  });

  it('is kept current: a burst of events is one reading, another channel’s is none', () => {
    vi.useFakeTimers();
    const t = setup();
    expect(t.socket.patterns).toEqual(['atlas.ch12.rundown.>']);
    t.socket.hear('rundown.updated', { rundownId: 'x' }, 'ch99');
    vi.advanceTimersByTime(1000);
    expect(t.api.of('rundowns')).toHaveLength(1);
    for (let i = 0; i < 4; i++) t.socket.hear('rundown.updated', { rundownId: 'Six' });
    vi.advanceTimersByTime(1000);
    expect(t.api.of('rundowns')).toHaveLength(2);
    t.answer('rundowns', { items: [SIX] });
    expect(t.rows()).toHaveLength(2);
  });

  it('a list that could not be read says so, and can be asked for again', () => {
    const t = setup({ items: null });
    t.api.last('rundowns').refuse(503);
    t.draw();
    expect(textOf(t.root, '[role=alert]')).toContain('Could not load the rundowns.');
    t.press('[role=alert] button');
    t.answer('rundowns', { items: [] });
    expect(t.root.querySelector('[role=alert]')).toBeNull();
    expect(textOf(t.root, '.none')).toBe('No rundowns yet.');
  });

  it('a new one from a template needs only its day', () => {
    const t = setup();
    t.create();
    type(t.root, 'select[name=template]', 't1');
    t.draw();
    expect(t.root.querySelector('input[name=title]')).toBeNull();
    expect(textOf(t.root, '.from-template')).toBe(
      '00:30 (After midnight, on the next day) · 10:00 · Stories: 2',
    );
    type(t.root, 'input[name=date]', '2027-01-05');
    t.submit();
    expect(t.api.last('createRundown').args).toEqual([{ templateId: 't1', date: '2027-01-05' }]);
    t.answer('createRundown', rundown('Late', '2027-01-05', '18:00'));
    expect(t.tab()).toMatchObject({ type: 'rundown', title: '\u2068Late\u2069 · Jan 5' });
    expect(t.root.querySelector<HTMLDetailsElement>('details.create')!.open).toBe(false);
    expect(t.api.of('rundowns')).toHaveLength(2);
  });

  it('a new one from nothing says its title, slot and length, a slot after midnight on the next day', () => {
    const t = setup();
    t.create([]);
    expect(t.root.querySelector('select[name=template]')).toBeNull();
    type(t.root, 'input[name=date]', '2027-01-05');
    type(t.root, 'input[name=title]', 'Late');
    type(t.root, 'input[name=time]', '00:30');
    t.press('input[name=nextDay]');
    type(t.root, 'input[name=length]', '10');
    t.submit();
    expect(t.api.last('createRundown').args).toEqual([
      {
        title: 'Late',
        date: '2027-01-05',
        slotStart: at('2027-01-06', '00:30'),
        plannedSec: 600,
      },
    ]);
  });

  it('what is missing is said beside its field, and goes as it is filled in', () => {
    const t = setup();
    t.create([]);
    t.submit();
    const errors = () => [...t.root.querySelectorAll('form .error')].map((e) => e.textContent);
    expect(errors()).toEqual(['Give it a title.', 'Enter the time it starts.']);
    expect(t.api.of('createRundown')).toEqual([]);
    type(t.root, 'input[name=title]', 'Late');
    t.draw();
    expect(errors()).toEqual(['Enter the time it starts.']);
  });

  it('a refusal is shown in the service’s words, and what was typed stays', () => {
    const t = setup();
    t.create([]);
    type(t.root, 'input[name=title]', 'Late');
    type(t.root, 'input[name=time]', '18:00');
    t.draw();
    t.submit();
    t.api.last('createRundown').refuse(422, { message: 'plannedSec must be at most 86400' });
    t.draw();
    expect(textOf(t.root, 'form [role=alert]')).toBe('plannedSec must be at most 86400');
    expect(t.root.querySelector<HTMLInputElement>('input[name=title]')!.value).toBe('Late');
  });

  it('whoever may only read makes none', () => {
    const t = setup({ permissions: ['news:read'] });
    expect(t.root.querySelector('details.create')).toBeNull();
    expect(t.rows()).toHaveLength(5);
  });

  it('breaks no accessibility rule, with the form open and fields at fault', async () => {
    const t = setup({ next: 'more' });
    t.create([]);
    t.submit();
    expect(t.root.querySelectorAll('[aria-invalid=true]')).toHaveLength(2);
    await expectAccessible(t.root);
  });
});

// EP-38.9 — every story of the channel in one grid, kept current, read through in the pane.

import { TestBed } from '@angular/core/testing';
import { EMPTY } from 'rxjs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AssetsService } from '../../../core/assets.service.ts';
import type { Story } from '../../../core/generated/newsroom.types.ts';
import { LocaleService } from '../../../core/locale.service.ts';
import { NewsroomService } from '../../../core/newsroom.service.ts';
import { SessionStore } from '../../../core/session.store.ts';
import { WebSocketService } from '../../../core/websocket.service.ts';
import { expectAccessible } from '../../../testing/accessible.ts';
import {
  EnglishLocale,
  FakeNewsroom,
  FakeSocket,
  paragraph,
  rundownOf,
  scriptOf,
  story,
  textOf,
  type,
} from '../../../testing/newsroom.ts';
import { EditorStore } from '../../../workbench/editor.store.ts';
import { StoriesCollection } from './stories-collection.ts';
import { channelWritesIn, langsOf } from '../../../testing/language.ts';

const PORT = story('PORT', { title: 'Port strike', assignee: 'u1', status: 'review' });
const { rundownId: _, ...LOOSE } = story('WEATHER', { assignee: 'u2' });

function setup(
  options: { permissions?: string[]; items?: Story[]; next?: string; mine?: boolean } = {},
) {
  const api = new FakeNewsroom();
  const socket = new FakeSocket();
  TestBed.configureTestingModule({
    providers: [
      { provide: NewsroomService, useValue: api },
      { provide: WebSocketService, useValue: socket },
      { provide: LocaleService, useValue: new EnglishLocale() },
      { provide: AssetsService, useValue: { get: () => EMPTY } },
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
  const editors = TestBed.inject(EditorStore);
  editors.open({ type: 'collection', resourceId: 'newsroom/stories', title: 'Stories' });
  const fixture = TestBed.createComponent(StoriesCollection);
  fixture.componentRef.setInput('tabId', editors.activeTab()!.id);
  if (options.mine) fixture.componentRef.setInput('mine', true);
  const root = fixture.nativeElement as HTMLElement;
  const draw = () => fixture.detectChanges();
  const answer = (name: string, value: unknown) => {
    api.last(name).answer(value);
    draw();
  };
  draw();
  answer('rundowns', { items: [rundownOf([])] });
  answer('stories', {
    items: options.items ?? [PORT, LOOSE],
    ...(options.next ? { nextCursor: options.next } : {}),
  });
  const rows = () =>
    [...root.querySelectorAll('tr[data-row]')].map((r) =>
      [...r.querySelectorAll('td')].map((c) =>
        c.textContent!.replace(/[\u2068\u2069]/g, '').trim(),
      ),
    );
  const press = (selector: string) => {
    root.querySelector<HTMLElement>(selector)!.click();
    draw();
  };
  return { api, socket, root, draw, answer, rows, press, tab: () => editors.activeTab() };
}

describe('the Stories view (EP-38.9)', () => {
  beforeEach(() => TestBed.resetTestingModule());
  afterEach(() => vi.useRealTimers());

  it('lists each with where it stands, its rundown, and who has it', async () => {
    const t = setup();
    expect(t.rows().map((r) => r.slice(0, 6))).toEqual([
      ['PORT', 'Port strike', 'In review', 'News at six · Jan 1', 'you', '1:00'],
      ['WEATHER', '', 'Writing', '', 'u2', '1:00'],
    ]);
    await expectAccessible(t.root);
  });

  it('reads one through in the pane, and opens it from there', () => {
    const t = setup();
    t.press(`[data-row="${PORT.id}"]`);
    expect(t.api.last('script').args).toEqual([PORT.id]);
    t.answer('script', scriptOf([paragraph('a', 'The port is shut.')]));
    expect(textOf(t.root, '.story .text')).toBe('The port is shut.');
    t.press('button.open-story');
    expect(t.tab()).toMatchObject({ type: 'story', resourceId: PORT.id, title: 'PORT' });
  });

  it('a story’s name, title, rundown and script are in the channel’s language (EP-45.11)', () => {
    const t = setup();
    channelWritesIn('fa');
    t.press(`[data-row="${PORT.id}"]`);
    t.answer('script', scriptOf([paragraph('a', 'The port is shut.')]));
    const cell = (n: number) => `tr[data-row="${PORT.id}"] td:nth-child(${n})`;
    expect(
      langsOf(t.root, cell(1), cell(2), cell(3), cell(4), '.pane-title', '.story .text'),
    ).toEqual(['fa', 'fa', null, 'fa', 'fa', 'fa']);
  });

  it('is narrowed by Newsroom, to a status or to those in no rundown', () => {
    const t = setup();
    type(t.root, '[name=status]', 'review');
    expect(t.api.last('stories').args).toEqual([{ limit: 100, status: 'review' }]);
    const loose = t.root.querySelector<HTMLInputElement>('[name=loose]')!;
    loose.checked = true;
    loose.dispatchEvent(new Event('change'));
    expect(t.api.last('stories').args).toEqual([
      { limit: 100, status: 'review', rundownId: 'none' },
    ]);
  });

  it('the answer to an earlier question never stands under a later one', () => {
    const t = setup();
    type(t.root, '[name=status]', 'review');
    type(t.root, '[name=status]', 'ready');
    const [, review, ready] = t.api.of('stories');
    ready!.answer({ items: [{ ...PORT, status: 'ready' }] });
    review!.answer({ items: [PORT, LOOSE], nextCursor: 'x' });
    t.draw();
    expect(t.rows().map((r) => r[2])).toEqual(['Ready']);
    expect(t.root.querySelector('.more')).toBeNull();
  });

  it('reads on, and reading again never shortens the list', () => {
    vi.useFakeTimers();
    const many = Array.from({ length: 100 }, (_, i) => story(`S${i}`));
    const t = setup({ items: many, next: 'c1' });
    t.press('.more');
    expect(t.api.last('stories').args).toEqual([{ limit: 100, after: 'c1' }]);
    t.answer('stories', {
      items: [many[99], ...Array.from({ length: 50 }, (_, i) => story(`T${i}`))],
    });
    expect(t.rows()).toHaveLength(150);
    expect(t.root.querySelector('.more')).toBeNull();
    t.socket.hear('story.updated', { storyId: 'x' });
    vi.advanceTimersByTime(600);
    expect(t.api.last('stories').args).toEqual([{ limit: 150 }]);
  });

  it('is kept current: a burst of changes is one reading, another channel’s is none', () => {
    vi.useFakeTimers();
    const t = setup();
    t.socket.hear('story.updated', { storyId: PORT.id }, 'ch99');
    vi.advanceTimersByTime(1000);
    expect(t.api.of('stories')).toHaveLength(1);
    for (let i = 0; i < 5; i++) t.socket.hear('story.updated', { storyId: PORT.id });
    vi.advanceTimersByTime(1000);
    expect(t.api.of('stories')).toHaveLength(2);
    t.answer('stories', { items: [{ ...PORT, status: 'ready', version: 2 }] });
    expect(t.rows().map((r) => r[2])).toEqual(['Ready']);
    t.socket.hear('rundown.updated', { rundownId: 'r' });
    expect(t.api.of('rundowns')).toHaveLength(2);
  });

  it('after a gap, reads the rundowns’ names again as well (EP-45.10)', () => {
    const t = setup();
    t.socket.resync$.next('resumed');
    expect([t.api.of('stories').length, t.api.of('rundowns').length]).toEqual([2, 2]);
  });

  it('a new one opens as its own tab', () => {
    const t = setup();
    t.press('button.new');
    const submit = () => {
      t.root.querySelector('form')!.dispatchEvent(new Event('submit', { cancelable: true }));
      t.draw();
    };
    submit();
    expect(textOf(t.root, 'form .error')).toBe('Give it a slug.');
    type(t.root, '[name=slug]', ' FLOOD ');
    type(t.root, '[name=estimate]', 'soon');
    submit();
    expect(textOf(t.root, 'form .error')).toBe('Enter a length, such as 1:30.');
    type(t.root, '[name=estimate]', '1:30');
    submit();
    expect(t.api.last('createStory').args).toEqual([{ slug: 'FLOOD', estDurationSec: 90 }]);
    t.api.last('createStory').refuse(422, { message: 'slug is taken' });
    t.draw();
    expect(textOf(t.root, 'form [role=alert]')).toBe('slug is taken');
    submit();
    t.api.last('createStory').answer(story('FLOOD'));
    expect(t.tab()).toMatchObject({ type: 'story', title: 'FLOOD' });
  });

  it('a person’s own are the same view of those they have (EP-38.10)', () => {
    const t = setup({ mine: true, items: [PORT] });
    expect(textOf(t.root, 'h2')).toBe('My stories 1');
    expect(t.api.last('stories').args).toEqual([{ limit: 100, assignee: 'me' }]);
    expect(t.rows().map((r) => r.slice(0, 5))).toEqual([
      ['PORT', 'Port strike', 'In review', 'News at six · Jan 1', '1:00'],
    ]);
    // A new one made here is this person's too.
    t.press('button.new');
    type(t.root, '[name=slug]', 'FLOOD');
    t.root.querySelector('form')!.dispatchEvent(new Event('submit', { cancelable: true }));
    expect(t.api.last('createStory').args).toEqual([{ slug: 'FLOOD', assignee: 'u1' }]);
    type(t.root, '[name=status]', 'writing');
    t.answer('stories', { items: [] });
    expect(textOf(t.root, 'atlas-data-grid')).toContain('No story is with you.');
  });

  it('whoever may only read makes none', () => {
    expect(setup({ permissions: ['news:read'] }).root.querySelector('button.new')).toBeNull();
  });
});

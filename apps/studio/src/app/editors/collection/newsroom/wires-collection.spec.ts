// EP-38.10 — what the agencies sent: searched by Newsroom, read in the pane, made into a story once.

import { TestBed } from '@angular/core/testing';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { WireItem } from '../../../core/generated/newsroom.types.ts';
import { LocaleService } from '../../../core/locale.service.ts';
import { NewsroomService } from '../../../core/newsroom.service.ts';
import { SessionStore } from '../../../core/session.store.ts';
import { WebSocketService } from '../../../core/websocket.service.ts';
import { expectAccessible } from '../../../testing/accessible.ts';
import {
  EnglishLocale,
  FakeNewsroom,
  FakeSocket,
  RID,
  rundownOf,
  story,
  textOf,
  type,
  wire,
} from '../../../testing/newsroom.ts';
import { EditorStore } from '../../../workbench/editor.store.ts';
import { WiresCollection } from './wires-collection.ts';
import { channelWritesIn, langsOf } from '../../../testing/language.ts';

const QUAKE = wire('QUAKE', { headline: 'Quake off the coast', urgency: 1, body: 'At dawn.' });
const CUP = wire('CUP', {
  headline: 'Cup final moved',
  source: 'f2',
  sourceName: 'Sports',
  publishedAt: '2027-01-01T09:00:00.000Z',
});

function setup(options: { permissions?: string[]; items?: WireItem[]; next?: string } = {}) {
  const api = new FakeNewsroom();
  const socket = new FakeSocket();
  TestBed.configureTestingModule({
    providers: [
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
  const editors = TestBed.inject(EditorStore);
  editors.open({ type: 'collection', resourceId: 'newsroom/wires', title: 'Wires' });
  const fixture = TestBed.createComponent(WiresCollection);
  fixture.componentRef.setInput('tabId', editors.activeTab()!.id);
  const root = fixture.nativeElement as HTMLElement;
  const draw = () => fixture.detectChanges();
  const answer = (name: string, value: unknown) => {
    api.last(name).answer(value);
    draw();
  };
  const refuse = (name: string, status: number, body?: unknown) => {
    api.last(name).refuse(status, body);
    draw();
  };
  draw();
  if (api.of('rundowns').length > 0) answer('rundowns', { items: [rundownOf([])] });
  answer('wires', {
    items: options.items ?? [QUAKE, CUP],
    ...(options.next ? { nextCursor: options.next } : {}),
  });
  const rows = () =>
    [...root.querySelectorAll('tr[data-row]')].map((r) =>
      [...r.querySelectorAll('td')].map((c) => c.textContent!.trim()),
    );
  const headlines = () => rows().map((r) => r[2]);
  const press = (selector: string) => {
    root.querySelector<HTMLElement>(selector)!.click();
    draw();
  };
  const pick = (w: WireItem) => press(`[data-row="${w.id}"]`);
  const wait = (ms: number) => {
    vi.advanceTimersByTime(ms);
    draw();
  };
  const submit = () => {
    root
      .querySelector('form.promote')!
      .dispatchEvent(new Event('submit', { cancelable: true, bubbles: true }));
    draw();
  };
  const tab = () => editors.activeTab();
  return {
    ...{ api, socket, root, draw, answer, refuse, rows, headlines },
    ...{ press, pick, wait, submit, tab },
  };
}

describe('the Wires view (EP-38.10)', () => {
  beforeEach(() => {
    vi.useFakeTimers({ now: Date.parse('2027-01-01T12:00:00Z') });
    TestBed.resetTestingModule();
  });
  afterEach(() => vi.useRealTimers());

  it('lists each with its urgency, its agency and what became of it', () => {
    const held = wire('HELD', { embargoUntil: '2027-01-01T18:00:00.000Z', newerId: 'n' });
    const lifted = wire('LIFTED', { embargoUntil: '2027-01-01T06:00:00.000Z' });
    const t = setup({ items: [QUAKE, { ...CUP, usedInStoryId: 's1' }, held, lifted] });
    expect(t.rows().map((r) => r.slice(1))).toEqual([
      ['1', 'Quake off the coast', 'Agency', ''],
      ['', 'Cup final moved', 'Sports', 'Used'],
      ['', 'HELD', 'Agency', 'Later version came · Embargo'],
      ['', 'LIFTED', 'Agency', ''],
    ]);
  });

  it('shows one whole in the pane', async () => {
    vi.useRealTimers();
    const t = setup({ items: [{ ...QUAKE, language: 'en-GB' }] });
    t.pick(QUAKE);
    expect(textOf(t.root, 'atlas-wire-text h4')).toBe('Quake off the coast');
    expect(textOf(t.root, 'atlas-wire-text .text')).toBe('At dawn.');
    expect(t.root.querySelector('atlas-wire-text .text')!.getAttribute('lang')).toBe('en-GB');
    await expectAccessible(t.root);
  });

  it('a wire is in the language its feed says; where it says none, nobody can tell (EP-45.11)', () => {
    const t = setup({ items: [{ ...QUAKE, language: 'en-GB' }, CUP] });
    channelWritesIn('fa');
    t.draw();
    const headline = (w: WireItem) => `tr[data-row="${w.id}"] td:nth-child(3)`;
    expect(langsOf(t.root, headline(QUAKE), headline(CUP))).toEqual(['en-GB', null]);
  });

  it('one with a headline only says so, and one that is held back says until when', () => {
    const t = setup({
      items: [
        CUP,
        wire('HELD', { embargoUntil: '2027-01-01T18:00:00.000Z' }),
        wire('LIFTED', { embargoUntil: '2027-01-01T06:00:00.000Z' }),
      ],
    });
    t.pick(CUP);
    expect(textOf(t.root, 'atlas-wire-text')).toContain('A headline only, with no text.');
    expect(t.root.querySelector('.held')).toBeNull();
    t.pick(wire('HELD'));
    expect(textOf(t.root, '.held')).toContain('Embargo until');
    t.pick(wire('LIFTED'));
    expect(t.root.querySelector('.held')).toBeNull();
  });

  it('the box searches every wire, once the typing pauses', () => {
    const t = setup();
    type(t.root, '.filter', 'qua');
    t.wait(100);
    type(t.root, '.filter', ' quake ');
    t.wait(100);
    expect(t.api.of('wires')).toHaveLength(1);
    t.wait(300);
    expect(t.api.of('wires')).toHaveLength(2);
    expect(t.api.last('wires').args).toEqual([{ limit: 100, q: 'quake' }]);
    // What was there stays until the answer comes, and is not narrowed by half a word.
    expect(t.headlines()).toHaveLength(2);
    t.answer('wires', { items: [] });
    expect(textOf(t.root, 'atlas-data-grid')).toContain('Nothing matches the filter.');
  });

  it('is narrowed to one feed, and to those not used yet', () => {
    const t = setup();
    const feeds = [...t.root.querySelectorAll('[name=source] option')].map((o) => o.textContent);
    expect(feeds.map((f) => f!.trim())).toEqual(['Every feed', 'Agency', 'Sports']);
    type(t.root, '[name=source]', 'f2');
    const unused = t.root.querySelector<HTMLInputElement>('[name=unused]')!;
    unused.checked = true;
    unused.dispatchEvent(new Event('change'));
    expect(t.api.last('wires').args).toEqual([{ limit: 100, source: 'f2', unused: true }]);
    t.answer('wires', { items: [CUP, wire('X', { source: 'f3', sourceName: 'Weather' })] });
    // Those seen before can still be chosen.
    const now = [...t.root.querySelectorAll('[name=source] option')].map((o) => o.textContent);
    expect(now.map((f) => f!.trim())).toEqual(['Every feed', 'Agency', 'Sports', 'Weather']);
  });

  it('the answer to an earlier question never stands under a later one', () => {
    const t = setup();
    type(t.root, '[name=source]', 'f1');
    type(t.root, '[name=source]', 'f2');
    const [, first, second] = t.api.of('wires');
    second!.answer({ items: [CUP] });
    first!.answer({ items: [QUAKE], nextCursor: 'x' });
    t.draw();
    expect(t.headlines()).toEqual(['Cup final moved']);
    expect(t.root.querySelector('.more')).toBeNull();
  });

  it('a busy agency is read every two seconds at most, and the list is never shortened', () => {
    const many = Array.from({ length: 100 }, (_, i) => wire(`W${i}`));
    const t = setup({ items: many, next: 'c1' });
    t.press('.more');
    expect(t.api.last('wires').args).toEqual([{ limit: 100, after: 'c1' }]);
    t.answer('wires', { items: [many[99], wire('X1'), wire('X2')] });
    expect(t.rows()).toHaveLength(102);
    t.socket.hear('wire.received', { wireId: 'n' }, 'ch99');
    t.wait(3000);
    expect(t.api.of('wires')).toHaveLength(2);
    for (let i = 0; i < 30; i++) {
      t.socket.hear('wire.received', { wireId: `n${i}` });
      t.wait(100);
    }
    expect(t.api.of('wires').length).toBe(3);
    expect(t.api.last('wires').args).toEqual([{ limit: 102 }]);
  });

  it('the one being read stays, in its place, when the list no longer has it', () => {
    const t = setup();
    t.pick(CUP);
    t.socket.hear('wire.received', { wireId: 'n' });
    t.wait(2000);
    const later = wire('LATER', { publishedAt: '2027-01-01T11:00:00.000Z' });
    const early = wire('EARLY', { publishedAt: '2027-01-01T08:00:00.000Z' });
    t.answer('wires', { items: [later, early] });
    expect(t.api.last('wire').args).toEqual([CUP.id]);
    t.answer('wire', { ...CUP, usedInStoryId: 's1' });
    expect(t.headlines()).toEqual(['LATER', 'Cup final moved', 'EARLY']);
    expect(t.root.querySelector('button.open-story')).not.toBeNull();
  });

  it('hears that one was used, or is free again, from the story that did it', () => {
    const t = setup();
    t.socket.hear('story.updated', { storyId: 's9' });
    t.socket.hear('story.updated', { storyId: 's9', wireId: 'another' });
    t.wait(2000);
    expect(t.api.of('wires')).toHaveLength(1);
    t.socket.hear('story.updated', { storyId: 's9', wireId: QUAKE.id });
    t.wait(2000);
    expect(t.api.of('wires')).toHaveLength(2);
  });

  describe('a story from it', () => {
    it('is made from the wire as it is, and opens', () => {
      const t = setup();
      t.pick(QUAKE);
      expect(t.root.querySelector<HTMLInputElement>('[name=slug]')!.placeholder).toBe(
        'Quake off the coast',
      );
      t.submit();
      t.submit();
      expect(t.api.of('promoteWire').map((c) => c.args)).toEqual([[QUAKE.id, {}]]);
      t.answer('promoteWire', story('QUAKE'));
      expect(t.tab()).toMatchObject({ type: 'story', title: 'QUAKE' });
      expect(t.root.querySelector('form.promote')).toBeNull();
      expect(t.rows()[0]!.at(-1)).toBe('Used');
    });

    it('under a name of its own and in a rundown, which is kept for the next one', () => {
      const t = setup();
      t.pick(QUAKE);
      type(t.root, '[name=slug]', ' QUAKE ');
      type(t.root, '[name=rundown]', RID);
      t.submit();
      expect(t.api.last('promoteWire').args).toEqual([QUAKE.id, { slug: 'QUAKE', rundownId: RID }]);
      t.answer('promoteWire', story('QUAKE'));
      t.pick(CUP);
      expect(t.root.querySelector<HTMLInputElement>('[name=slug]')!.value).toBe('');
      t.submit();
      expect(t.api.last('promoteWire').args).toEqual([CUP.id, { rundownId: RID }]);
    });

    it('never goes to a rundown that was handed over meanwhile', () => {
      const t = setup();
      t.pick(QUAKE);
      type(t.root, '[name=rundown]', RID);
      t.socket.hear('rundown.updated', { rundownId: RID });
      expect(t.api.last('rundowns').args).toEqual([{ state: 'draft', limit: 50 }]);
      t.answer('rundowns', { items: [] });
      t.submit();
      expect(t.api.last('promoteWire').args).toEqual([QUAKE.id, {}]);
    });

    it('nor to one handed over during a gap (EP-45.10)', () => {
      const t = setup();
      const asked = t.api.of('rundowns').length;
      t.socket.resync$.next('resumed');
      expect(t.api.of('rundowns')).toHaveLength(asked + 1);
    });

    it('somebody who was faster made the only one: theirs is offered', () => {
      const t = setup();
      t.pick(QUAKE);
      t.submit();
      t.refuse('promoteWire', 409, { message: 'already', details: { storyId: 's7' } });
      expect(textOf(t.root, '.wire [role=alert]')).toBe('Someone made a story from it first.');
      t.press('button.open-story');
      expect(t.tab()).toMatchObject({ type: 'story', resourceId: 's7' });
    });

    it('another refusal is told in Newsroom’s words, and the form stays', () => {
      const t = setup();
      t.pick(QUAKE);
      t.submit();
      t.refuse('promoteWire', 422, { message: 'slug is too long' });
      expect(textOf(t.root, '.wire [role=alert]')).toBe('slug is too long');
      t.submit();
      expect(t.api.of('promoteWire')).toHaveLength(2);
      t.refuse('promoteWire', 404);
      expect(textOf(t.root, '.wire [role=alert]')).toBe('Could not make a story from it.');
      t.pick(CUP);
      expect(t.root.querySelector('.wire [role=alert]')).toBeNull();
    });

    it('whoever may only read makes none, and can open the one there is', () => {
      const t = setup({
        permissions: ['news:read'],
        items: [QUAKE, { ...CUP, usedInStoryId: 's1' }],
      });
      expect(t.api.of('rundowns')).toHaveLength(0);
      t.pick(QUAKE);
      expect(t.root.querySelector('form.promote')).toBeNull();
      t.pick(CUP);
      expect(t.root.querySelector('button.open-story')).not.toBeNull();
    });
  });

  it('a corrected one leads to the latest version, in the list or not', () => {
    const t = setup({ items: [{ ...CUP, newerId: 'new' }] });
    t.pick(CUP);
    expect(textOf(t.root, '.newer')).toContain('The agency has sent a later version.');
    t.press('.newer button');
    t.refuse('wire', 500);
    expect(textOf(t.root, '.wire [role=alert]')).toBe('Could not load.');
    t.press('.newer button');
    expect(t.api.last('wire').args).toEqual(['new']);
    t.answer('wire', { ...CUP, id: 'new', headline: 'Cup final on Sunday' });
    expect(textOf(t.root, 'atlas-wire-text h4')).toBe('Cup final on Sunday');
    expect(t.root.querySelector('.newer')).toBeNull();
    t.pick(CUP);
    t.press('.newer button');
    expect(t.api.of('wire')).toHaveLength(2);
    expect(textOf(t.root, 'atlas-wire-text h4')).toBe('Cup final on Sunday');
  });
});

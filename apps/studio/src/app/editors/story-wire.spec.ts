// EP-38.10 — the wire a story was made from, and the correction that came after it.

import { TestBed } from '@angular/core/testing';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Announcer } from '../core/announcer.ts';
import { LocaleService } from '../core/locale.service.ts';
import { NewsroomService } from '../core/newsroom.service.ts';
import { SessionStore } from '../core/session.store.ts';
import { WebSocketService } from '../core/websocket.service.ts';
import { expectAccessible } from '../testing/accessible.ts';
import { EnglishLocale, FakeNewsroom, FakeSocket, textOf, wire } from '../testing/newsroom.ts';
import { StoryWire } from './story-wire.ts';

const CUP = wire('CUP', { headline: 'Cup final moved', itemId: 'a-1' });
const SUNDAY = wire('SUNDAY', { headline: 'Cup final on Sunday', itemId: 'a-1' });

function setup() {
  const api = new FakeNewsroom();
  const socket = new FakeSocket();
  const said: string[] = [];
  TestBed.configureTestingModule({
    providers: [
      { provide: NewsroomService, useValue: api },
      { provide: WebSocketService, useValue: socket },
      { provide: LocaleService, useValue: new EnglishLocale() },
      { provide: Announcer, useValue: { say: (text: string) => said.push(text) } },
    ],
  });
  TestBed.inject(SessionStore).signIn({
    userId: 'u1',
    channelId: 'ch12',
    policy: { subjectId: 'u1', permVersion: 1, rules: [{ id: 'r', permissions: ['news:read'] }] },
  });
  const fixture = TestBed.createComponent(StoryWire);
  fixture.componentRef.setInput('wireId', CUP.id);
  const root = fixture.nativeElement as HTMLElement;
  const draw = () => fixture.detectChanges();
  const answer = (value: unknown) => {
    api.last('wire').answer(value);
    draw();
  };
  const press = (selector: string) => {
    root.querySelector<HTMLElement>(selector)!.click();
    draw();
  };
  const wait = (ms: number) => {
    vi.advanceTimersByTime(ms);
    draw();
  };
  draw();
  const headline = () => textOf(root, 'atlas-wire-text h4');
  return { api, socket, said, root, draw, answer, press, wait, headline };
}

describe('the wire a story was made from (EP-38.10)', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    TestBed.resetTestingModule();
  });
  afterEach(() => vi.useRealTimers());

  it('is there to be read, folded away', async () => {
    vi.useRealTimers();
    const t = setup();
    t.answer(CUP);
    expect(t.root.querySelector('details')!.open).toBe(false);
    t.press('summary');
    expect(t.root.querySelector('details')!.open).toBe(true);
    expect(t.headline()).toBe('Cup final moved');
    expect(t.root.querySelector('.corrected, .which')).toBeNull();
    await expectAccessible(t.root);
  });

  it('a correction that comes while the story is open is told', () => {
    const t = setup();
    t.answer(CUP);
    t.socket.hear('wire.received', { source: CUP.source, itemId: 'a-1' }, 'ch99');
    t.socket.hear('wire.received', { source: 'another', itemId: 'a-1' });
    t.socket.hear('wire.received', { source: CUP.source, itemId: 'a-2' });
    t.wait(1000);
    expect(t.api.of('wire')).toHaveLength(1);
    t.socket.hear('wire.received', { source: CUP.source, itemId: 'a-1' });
    t.wait(1000);
    t.answer({ ...CUP, newerId: SUNDAY.id });
    expect(textOf(t.root, '.corrected')).toContain('The agency has sent a later version');
    expect(t.said).toHaveLength(1);
    // Read again for another reason, it is not said again.
    t.socket.resync$.next('ch12');
    t.answer({ ...CUP, newerId: SUNDAY.id });
    expect(t.said).toHaveLength(1);
  });

  it('a wire with no id of the agency’s has no versions to wait for', () => {
    const t = setup();
    const { itemId: _, ...plain } = CUP;
    t.answer(plain);
    t.socket.hear('wire.received', { source: CUP.source });
    t.wait(1000);
    expect(t.api.of('wire')).toHaveLength(1);
  });

  it('shows the one used and the latest, which is read when asked for', () => {
    const t = setup();
    t.answer({ ...CUP, newerId: SUNDAY.id });
    expect(t.said).toEqual([]);
    expect(t.api.of('wire')).toHaveLength(1);
    t.press('.latest');
    expect(t.api.last('wire').args).toEqual([SUNDAY.id]);
    t.answer(SUNDAY);
    expect(t.headline()).toBe('Cup final on Sunday');
    t.press('.made');
    expect(t.headline()).toBe('Cup final moved');
    t.press('.latest');
    expect(t.headline()).toBe('Cup final on Sunday');
    expect(t.api.of('wire')).toHaveLength(2);
  });

  it('a later one still takes the place of the latest on screen', () => {
    const t = setup();
    t.answer({ ...CUP, newerId: SUNDAY.id });
    t.press('.latest');
    t.answer(SUNDAY);
    t.socket.resync$.next('ch12');
    t.answer({ ...CUP, newerId: 'third' });
    expect(t.api.last('wire').args).toEqual(['third']);
    t.answer(wire('THIRD', { headline: 'Cup final off' }));
    expect(t.headline()).toBe('Cup final off');
  });

  it('one that cannot be read says so, and can be asked for again', () => {
    const t = setup();
    t.api.last('wire').refuse(500);
    t.draw();
    expect(textOf(t.root, '[role=alert]')).toContain('Could not load.');
    t.press('[role=alert] button');
    t.answer({ ...CUP, newerId: SUNDAY.id });
    expect(t.headline()).toBe('Cup final moved');
    t.press('.latest');
    t.api.last('wire').refuse(500);
    t.draw();
    t.press('[role=alert] button');
    t.answer({ ...CUP, newerId: SUNDAY.id });
    t.answer(SUNDAY);
    expect(t.headline()).toBe('Cup final on Sunday');
  });
});

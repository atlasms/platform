// EP-38.8 — handing a bulletin to the schedule from the rundown editor: what is stored is what is
// handed over, a refusal names everything in the way and shrinks as it is worked through, and the
// schedule's own answer, when it comes, is shown and said.

import { TestBed } from '@angular/core/testing';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { Announcer } from '../core/announcer.ts';
import type { Handoff, Rundown, RundownDetail } from '../core/generated/newsroom.types.ts';
import { LocaleService } from '../core/locale.service.ts';
import { NewsroomService } from '../core/newsroom.service.ts';
import { SessionStore } from '../core/session.store.ts';
import { expectAccessible } from '../testing/accessible.ts';
import { EnglishLocale, FakeNewsroom, RID, rundownOf, story, textOf } from '../testing/newsroom.ts';
import { EditorStore } from '../workbench/editor.store.ts';
import { RundownHandoff } from './rundown-handoff.ts';

const handoff = (over: Partial<Handoff> = {}): Handoff => ({
  state: 'placed',
  rundownVersion: 5,
  by: 'u2',
  at: '2027-01-01T15:00:00.000Z',
  placed: {
    scheduleId: '01MBSCHED',
    start: '2027-01-01T18:00:00.000Z',
    end: '2027-01-01T18:30:00.000Z',
  },
  ...over,
});
const PORT = story('PORT', { status: 'ready' });

function setup(
  options: {
    permissions?: string[];
    rundown?: RundownDetail;
    unsaved?: boolean;
  } = {},
) {
  const api = new FakeNewsroom();
  TestBed.configureTestingModule({
    providers: [
      EditorStore,
      { provide: NewsroomService, useValue: api },
      { provide: LocaleService, useValue: new EnglishLocale() },
    ],
  });
  const permissions = options.permissions ?? ['news:read', 'news:send', 'schedule:read'];
  TestBed.inject(SessionStore).signIn({
    userId: 'u1',
    channelId: 'ch12',
    policy: { subjectId: 'u1', permVersion: 1, rules: [{ id: 'r', permissions }] },
  });
  const say = vi.spyOn(TestBed.inject(Announcer), 'say');
  const fixture = TestBed.createComponent(RundownHandoff);
  const moved: (Rundown | null)[] = [];
  fixture.componentInstance.moved.subscribe((r) => moved.push(r));
  const show = (rundown: RundownDetail) => {
    fixture.componentRef.setInput('rundown', rundown);
    fixture.detectChanges();
  };
  fixture.componentRef.setInput('unsaved', options.unsaved ?? false);
  show(options.rundown ?? rundownOf([PORT]));
  const root = fixture.nativeElement as HTMLElement;
  const button = () => root.querySelector<HTMLButtonElement>('button.hand-over');
  const press = () => {
    button()!.click();
    fixture.detectChanges();
  };
  return { api, fixture, root, show, button, press, moved, say };
}

describe('handing a bulletin over (EP-38.8)', () => {
  beforeEach(() => TestBed.resetTestingModule());

  it('hands over the version on screen, once, and passes on what came back', () => {
    const t = setup();
    expect(textOf(t.root, '.none')).toBe('Not handed over to the schedule yet.');
    expect(textOf(t.root, 'button.hand-over')).toBe('Hand over to the schedule');
    t.press();
    t.press();
    expect(t.api.of('handOff').map((c) => c.args)).toEqual([[RID, 5]]);
    expect(t.button()!.disabled).toBe(true);

    const sent = rundownOf([PORT], { version: 6, state: 'ready' });
    t.api.last('handOff').answer(sent);
    expect(t.moved).toEqual([sent]);
    expect(t.say).toHaveBeenCalledWith('Handed over. Waiting for the schedule’s answer.');
  });

  it('not while there is something unsaved, or with nothing in it; the button says why', () => {
    const t = setup({ unsaved: true });
    expect(t.button()!.disabled).toBe(true);
    expect(textOf(t.root, '.hint')).toBe('Save first: only what is stored can be handed over.');
    expect(t.button()!.getAttribute('aria-describedby')).toBe(t.root.querySelector('.hint')!.id);

    t.fixture.componentRef.setInput('unsaved', false);
    t.show(rundownOf([]));
    expect(textOf(t.root, '.hint')).toBe('There is no story in it yet.');
    t.press();
    expect(t.api.calls).toEqual([]);
  });

  it('is offered to whoever may hand over, while the rundown is not on air', () => {
    const reader = setup({ permissions: ['news:read', 'news:write'] });
    expect(reader.button()).toBeNull();
    expect(textOf(reader.root, '.none')).not.toBe('');

    TestBed.resetTestingModule();
    const onAir = setup({ rundown: rundownOf([PORT], { state: 'onair', handoff: handoff() }) });
    expect(onAir.button()).toBeNull();
  });

  it('a refusal names every story in the way, by its slug', () => {
    const a = story('PORT', {
      issues: [{ paragraphId: 'p1', kind: 'not-approved' }],
      status: 'ready',
    });
    const b = story('BUDGET', { status: 'review' });
    const c = story('CUP', { status: 'ready', embargoUntil: '2027-01-01T20:00:00.000Z' });
    const t = setup({ rundown: rundownOf([a, b, c]) });
    t.press();
    t.api.last('handOff').refuse(409, {
      details: {
        problems: [
          { kind: 'clip', storyId: a.id, issue: { paragraphId: 'p1', kind: 'not-approved' } },
          { kind: 'not-ready', storyId: b.id, status: 'writing' },
          { kind: 'embargoed', storyId: c.id, embargoUntil: c.embargoUntil },
          { kind: 'past-slot', storyId: a.id, paragraphId: 'p1' },
          { kind: 'too-many-clips', most: 200 },
        ],
      },
    });
    t.fixture.detectChanges();
    const lines = [...t.root.querySelectorAll('.refusal li')].map((li) => li.textContent);
    expect(lines).toHaveLength(5);
    expect(lines[0]).toBe('PORT: a clip is not approved.');
    // Where it stands now, not where it stood when it was refused.
    expect(lines[1]).toBe('BUDGET is not ready yet (In review).');
    expect(lines[2]).toMatch(/^CUP is under an embargo until Jan 1, 2027, .+\.$/);
    expect(lines[3]).toBe('PORT: a clip would end after the slot does.');
    expect(lines[4]).toBe('There are more than 200 clips in it.');
    expect([...t.fixture.componentInstance.blocked()]).toEqual([a.id, b.id, c.id]);
    // Nothing moved: the same rundown, still to be worked on.
    expect(t.moved).toEqual([]);
  });

  it('the list shrinks as the stories are worked through, and goes with a changed rundown', () => {
    const [a, b] = [story('PORT'), story('BUDGET')];
    const t = setup({ rundown: rundownOf([a, b]) });
    t.press();
    const problems = [a, b].map((s) => ({ kind: 'not-ready', storyId: s.id, status: 'writing' }));
    t.api.last('handOff').refuse(409, { details: { problems } });
    t.fixture.detectChanges();
    expect(t.root.querySelectorAll('.refusal li')).toHaveLength(2);

    t.show(rundownOf([{ ...a, status: 'ready' }, b]));
    expect(t.root.querySelectorAll('.refusal li')).toHaveLength(1);
    expect([...t.fixture.componentInstance.blocked()]).toEqual([b.id]);

    t.show(rundownOf([{ ...a, status: 'ready' }, b], { version: 6 }));
    expect(t.root.querySelector('.refusal')).toBeNull();
  });

  it('a rundown that moved on is said, and read again', () => {
    const t = setup();
    t.press();
    t.api.last('handOff').refuse(409, { details: { version: 6 } });
    t.fixture.detectChanges();
    expect(textOf(t.root, '.error')).toContain('someone changed the rundown meanwhile');
    expect(t.moved).toEqual([null]);
    expect(t.button()!.disabled).toBe(false);
  });

  it('the service’s own reason is shown as it is', () => {
    const t = setup();
    t.press();
    t.api.last('handOff').refuse(409, { message: 'News at six is on air' });
    t.fixture.detectChanges();
    expect(textOf(t.root, '.error')).toBe('News at six is on air');
  });

  it('the answer that comes later is shown, and said once', () => {
    const t = setup({
      rundown: rundownOf([PORT], {
        state: 'ready',
        handoff: { state: 'sent', rundownVersion: 5, by: 'u2', at: '2027-01-01T15:00:00.000Z' },
      }),
    });
    expect(textOf(t.root, '.standing')).toContain('Waiting for the schedule’s answer');
    expect(t.say).not.toHaveBeenCalled();

    const placed = rundownOf([PORT], { state: 'ready', version: 6, handoff: handoff() });
    t.show(placed);
    expect(textOf(t.root, '.standing')).toContain('The schedule of Jan 1, 2027 has it.');
    expect(textOf(t.root, '.placed')).toMatch(/^On air from .+ to .+\. Open the schedule$/);
    t.show({ ...placed, version: 7 });
    expect(t.say.mock.calls).toEqual([['The schedule of Jan 1, 2027 has it.']]);
  });

  it('a refusal by the schedule says what to do, and what is still placed', () => {
    const t = setup({
      rundown: rundownOf([PORT], {
        handoff: handoff({ state: 'refused', reason: 'being-sent', date: '2027-01-01' }),
      }),
    });
    expect(textOf(t.root, '.standing')).toContain('is being sent to the control room');
    expect(textOf(t.root, '.placed')).toContain('What was placed before is still in the schedule');
    expect(textOf(t.root, 'button.hand-over')).toBe('Hand over again');
  });

  it('says when the schedule has an earlier one than the rundown', () => {
    const t = setup({
      rundown: rundownOf([PORT], { state: 'ready', handoff: handoff({ changed: true }) }),
    });
    expect(textOf(t.root, '.changed')).toContain('The rundown has changed since.');
  });

  it('opens the schedule it is in, for whoever may see schedules', () => {
    const at = { rundown: rundownOf([PORT], { state: 'ready', handoff: handoff() }) };
    const t = setup(at);
    t.root.querySelector<HTMLButtonElement>('.open-schedule')!.click();
    expect(TestBed.inject(EditorStore).activeTab()).toMatchObject({
      type: 'schedule',
      resourceId: '01MBSCHED',
    });

    TestBed.resetTestingModule();
    const journalist = setup({ ...at, permissions: ['news:read'] });
    expect(journalist.root.querySelector('.open-schedule')).toBeNull();
    expect(textOf(journalist.root, '.placed')).toContain('On air from');
  });

  it('breaks no accessibility rule, refused and placed', async () => {
    const t = setup({ rundown: rundownOf([story('PORT')], { handoff: handoff() }) });
    t.press();
    t.api.last('handOff').refuse(409, {
      details: { problems: [{ kind: 'not-ready', storyId: '01MB-PORT', status: 'writing' }] },
    });
    t.fixture.detectChanges();
    expect(t.root.querySelector('.refusal')).not.toBeNull();
    await expectAccessible(t.root);
  });
});

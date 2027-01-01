// EP-31.11 — sending a schedule to air from the schedule editor: what keeps it from being sent is
// said, the send is asked once and at the version on screen, a refusal names every item at fault,
// and the end of a sending shows by itself, whether or not the schedule moved with it.

import { HttpErrorResponse } from '@angular/common/http';
import { signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { Subject } from 'rxjs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Announcer } from '../core/announcer.ts';
import { ExportProfilesService } from '../core/export-profiles.service.ts';
import type { ExportProfile, ExportRecord, Schedule } from '../core/generated/scheduling.types.ts';
import { LocaleService } from '../core/locale.service.ts';
import { SchedulesService } from '../core/schedules.service.ts';
import { SessionStore } from '../core/session.store.ts';
import { WebSocketService } from '../core/websocket.service.ts';
import { expectAccessible } from '../testing/accessible.ts';
import { EditorStore } from '../workbench/editor.store.ts';
import { outdatedDelivery, refusalOf, withEndings } from './schedule-send.model.ts';
import { ScheduleSend } from './schedule-send.ts';

const SID = '01K0000000000000000000SCHD';
const T0 = '2026-09-12T06:00:00.000Z';
/** A film on the reel, and one that has left it. */
const FILM = '01K0000000000000000000F1RM';
const GONE = '01K0000000000000000000G0NE';

const schedule = (over: Partial<Schedule> = {}): Schedule => ({
  id: SID,
  channelId: 'ch12',
  broadcastDate: '2026-09-12',
  timezone: 'UTC',
  state: 'validated',
  version: 4,
  createdAt: T0,
  updatedAt: T0,
  ...over,
});

const profile = (id: string, over: Partial<ExportProfile> = {}): ExportProfile => ({
  id,
  channelId: 'ch12',
  name: `Profile ${id}`,
  format: 'mcrlist',
  destination: `room-${id}`,
  pathRewrite: { playoutRoot: `D:\\${id}`, pathStyle: 'windows' },
  version: 1,
  createdBy: 'admin',
  createdAt: T0,
  updatedAt: T0,
  ...over,
});

const sending = (id: string, over: Partial<ExportRecord> = {}): ExportRecord => ({
  id,
  channelId: 'ch12',
  scheduleId: SID,
  scheduleVersion: 5,
  profileId: 'p1',
  profileName: 'Profile p1',
  format: 'mcrlist',
  destination: 'room-p1',
  playlist: 'ch12-2026-09-12.MCRlist',
  itemCount: 3,
  fileCount: 2,
  state: 'sending',
  requestedBy: 'sam',
  version: 1,
  createdAt: T0,
  updatedAt: T0,
  ...over,
});

const refused = (status: number, error: unknown) => new HttpErrorResponse({ status, error });

class FakeProfiles {
  readonly revision = signal(0);
  readonly reads: Subject<ExportProfile[]>[] = [];
  list() {
    const s = new Subject<ExportProfile[]>();
    this.reads.push(s);
    return s;
  }
}

class FakeSchedules {
  readonly sendingReads: Subject<ExportRecord[]>[] = [];
  sendings(_id: string) {
    const s = new Subject<ExportRecord[]>();
    this.sendingReads.push(s);
    return s;
  }
  readonly sends: {
    id: string;
    body: { profileId: string; version: number };
    result: Subject<ExportRecord>;
  }[] = [];
  sendToAir(id: string, body: { profileId: string; version: number }) {
    const result = new Subject<ExportRecord>();
    this.sends.push({ id, body, result });
    return result;
  }
}

function setup(
  options: {
    permissions?: string[];
    schedule?: Schedule;
    profiles?: ExportProfile[];
    sendings?: ExportRecord[];
  } = {},
) {
  const fake = new FakeSchedules();
  const profiles = new FakeProfiles();
  TestBed.configureTestingModule({
    providers: [
      EditorStore,
      { provide: ExportProfilesService, useValue: profiles },
      { provide: SchedulesService, useValue: fake },
      {
        provide: LocaleService,
        // The placeholders are kept, so a spec sees what was filled in.
        useValue: { t: (k: string) => `${k} {destination} {title} {count}`, locale: () => 'en-US' },
      },
    ],
  });
  TestBed.inject(SessionStore).signIn({
    userId: 'u1',
    channelId: 'ch12',
    policy: {
      subjectId: 'u1',
      permVersion: 1,
      rules: [{ id: 'r', permissions: options.permissions ?? ['schedule:read', 'schedule:send'] }],
    },
  });
  const fixture = TestBed.createComponent(ScheduleSend);
  const moved = vi.fn();
  fixture.componentInstance.moved.subscribe(moved);
  fixture.componentRef.setInput('schedule', options.schedule ?? schedule());
  fixture.componentRef.setInput('itemCount', 3);
  fixture.componentRef.setInput('titleOf', (id: string) =>
    id === FILM ? 'Evening News' : id === GONE ? id : `Clip ${id}`,
  );
  fixture.detectChanges();
  profiles.reads[0]?.next(options.profiles ?? [profile('p1')]);
  fake.sendingReads[0]?.next(options.sendings ?? []);
  fixture.detectChanges();
  const root = fixture.nativeElement as HTMLElement;
  const ws = TestBed.inject(WebSocketService);
  return {
    fake,
    profiles,
    fixture,
    moved,
    root,
    set: (input: string, value: unknown) => {
      fixture.componentRef.setInput(input, value);
      fixture.detectChanges();
    },
    button: () => root.querySelector<HTMLButtonElement>('.send-now')!,
    click: () => {
      root.querySelector<HTMLButtonElement>('.send-now')!.click();
      fixture.detectChanges();
    },
    hear: (ending: 'completed' | 'failed', payload: Record<string, unknown>, channel = 'ch12') => {
      ws.events$.next({
        subject: `atlas.${channel}.playout.export.${ending}`,
        payload: { type: `playout.export.${ending}`, channelId: channel, payload },
      });
      fixture.detectChanges();
    },
    text: (selector: string) => root.querySelector(selector)?.textContent?.trim() ?? null,
    states: () =>
      [...root.querySelectorAll('.sendings li')].map((li) => li.getAttribute('data-state')),
  };
}

describe('ScheduleSend', () => {
  let confirm: ReturnType<typeof vi.spyOn>;
  beforeEach(() => {
    TestBed.resetTestingModule();
    confirm = vi.spyOn(window, 'confirm').mockReturnValue(true);
  });
  afterEach(() => confirm.mockRestore());

  it('sends the version on screen with the profile shown, once the person confirms where it goes', () => {
    const t = setup();
    expect(t.text('.where')).toContain('room-p1');
    expect(t.text('.where')).toContain('D:\\p1');

    confirm.mockReturnValueOnce(false);
    t.click();
    expect(t.fake.sends, 'not confirmed: nothing is asked for').toHaveLength(0);

    t.click();
    expect(String(confirm.mock.calls[1]?.[0])).toBe('sendToAir.confirm room-p1 {title} 3');
    expect(t.fake.sends.map((s) => [s.id, s.body])).toEqual([
      [SID, { profileId: 'p1', version: 4 }],
    ]);
    // While it is asked, it cannot be asked twice.
    expect(t.button().disabled).toBe(true);
    t.click();
    expect(t.fake.sends).toHaveLength(1);

    t.fake.sends[0]!.result.next(sending('e1'));
    t.fixture.detectChanges();
    expect(t.states()).toEqual(['sending']);
    expect(t.moved, 'the schedule moved: the editor reads it again').toHaveBeenCalledOnce();
  });

  it('says why it cannot be sent: unsaved edits, a draft, one under way, no profile chosen', () => {
    const t = setup({ profiles: [profile('p1'), profile('p2')] });
    const why = () => (t.button().disabled ? t.text('.hint')?.split(' ')[0] : null);
    expect(why(), 'of two never used, neither is guessed').toBe('sendToAir.chooseFirst');
    const select = t.root.querySelector('select')!;
    select.value = 'p2';
    select.dispatchEvent(new Event('change'));
    t.fixture.detectChanges();
    expect(why()).toBeNull();
    // The reason is tied to the button, so it is read out with it.
    t.set('dirty', true);
    expect(why()).toBe('sendToAir.saveFirst');
    expect(t.root.querySelector('#' + t.button().getAttribute('aria-describedby'))).not.toBeNull();
    t.set('dirty', false);
    t.set('schedule', schedule({ state: 'draft' }));
    expect(why()).toBe('sendToAir.validateFirst');
    t.set('schedule', schedule({ state: 'sending' }));
    expect(why()).toBe('sendToAir.beingSent');
    // One that failed, and one already sent, can be sent as they are.
    for (const state of ['failed', 'sent'] as const) {
      t.set('schedule', schedule({ state }));
      expect(why()).toBeNull();
    }
    expect(t.fake.sends).toHaveLength(0);
  });

  it('offers the profile used last, and says a new playlist takes the old one’s place there', () => {
    const t = setup({
      profiles: [profile('p1'), profile('p2')],
      sendings: [sending('e1', { profileId: 'p2', destination: 'room-p2', state: 'sent' })],
      schedule: schedule({ state: 'sent', version: 5 }),
    });
    expect(t.root.querySelector('select')!.value).toBe('p2');
    t.click();
    expect(String(confirm.mock.calls[0]?.[0])).toContain('sendToAir.confirmAgain room-p2');
    expect(t.fake.sends[0]?.body.profileId).toBe('p2');
  });

  it('a refusal lists every item at fault and names each to the reel, until the reel changes', () => {
    const t = setup();
    t.click();
    t.fake.sends[0]!.result.error(
      refused(409, {
        code: 'CONFLICT',
        message: 'may not air: Clip a at … is not approved',
        details: {
          problems: [{ itemId: 'd', message: '“Clip d” is live' }],
          blocked: [
            { itemId: 'a', reason: 'not-approved', start: T0 },
            { itemId: 'b', reason: 'something-new', start: T0 },
          ],
        },
      }),
    );
    t.fixture.detectChanges();
    const lines = [...t.root.querySelectorAll('.refusal li')];
    expect(lines.map((li) => li.textContent?.trim())).toEqual([
      '“Clip d” is live',
      'sendToAir.blocked.notApproved {destination} Clip a {count}',
      'sendToAir.blocked.other {destination} Clip b {count}',
    ]);
    const isolated = lines.map((li) => li.querySelector('bdi') !== null);
    expect(isolated, 'the service’s English alone, in a right-to-left page').toEqual([
      true,
      false,
      false,
    ]);
    expect(t.root.querySelector('.refusal')?.getAttribute('role')).toBe('alert');
    expect(t.fixture.componentInstance.faultOf('a')).toContain('Clip a');
    expect(t.fixture.componentInstance.faultOf('c')).toBeNull();
    expect(t.fixture.componentInstance.faultOf(undefined)).toBeNull();
    expect(t.moved, 'nothing was stored, so nothing is read again').not.toHaveBeenCalled();
    expect(t.button().disabled, 'fixed elsewhere (an approval), it is sent again').toBe(false);

    // Edited, or stored anew, it is another reel and the items may be other ones.
    t.set('dirty', true);
    expect(t.fixture.componentInstance.faultOf('a')).toBeNull();
    t.set('dirty', false);
    expect(t.fixture.componentInstance.faultOf('a')).not.toBeNull();
    t.set('schedule', schedule({ version: 5 }));
    expect(t.root.querySelector('.refusal')).toBeNull();
  });

  it('a schedule that moved on meanwhile is read again, and the words stay beside the new version', () => {
    const t = setup();
    t.click();
    t.fake.sends[0]!.result.error(
      refused(409, { message: `schedule ${SID} is at version 5, not 4: reload it` }),
    );
    t.fixture.detectChanges();
    expect(t.moved).toHaveBeenCalledOnce();
    t.set('schedule', schedule({ version: 5 }));
    expect(t.text('.refusal')).toContain('sendToAir.stale');
    t.click();
    expect(t.fake.sends[1]?.body.version).toBe(5);
    expect(t.root.querySelector('.refusal'), 'asked again: the old answer goes').toBeNull();
  });

  it('any other refusal is shown in the service’s words, or in ours when it has none', () => {
    const t = setup();
    t.click();
    t.fake.sends[0]!.result.error(refused(409, { message: 'set the picture format first' }));
    t.fixture.detectChanges();
    expect(t.text('.refusal')).toBe('set the picture format first');
    t.click();
    t.fake.sends[1]!.result.error(refused(0, new ProgressEvent('error')));
    t.fixture.detectChanges();
    expect(t.text('.refusal')).toContain('sendToAir.error');
  });

  it('HSM’s word that it ended shows at once, is spoken, and a list read too early cannot undo it', () => {
    const t = setup({
      sendings: [sending('e1')],
      schedule: schedule({ state: 'sending', version: 5 }),
    });
    const said = () => TestBed.inject(Announcer).message().trim();
    t.hear('completed', { scheduleId: 'other', exportId: 'e1', destination: 'room-p1' });
    t.hear('completed', { scheduleId: SID, exportId: 'e1', destination: 'room-p1' }, 'ch99');
    expect(t.states(), 'another schedule’s, another channel’s').toEqual(['sending']);

    t.hear('completed', { scheduleId: SID, exportId: 'e1', destination: 'room-p1' });
    expect(t.states()).toEqual(['sent']);
    expect(said()).toContain('sendToAir.saidSent room-p1');

    // The schedule moves next, and the list read for that may still say `sending`.
    t.set('schedule', schedule({ state: 'sent', version: 6 }));
    t.fake.sendingReads[1]!.next([sending('e1')]);
    t.fixture.detectChanges();
    expect(t.states()).toEqual(['sent']);

    // Sent again to the same room: the same words, and spoken again.
    const first = TestBed.inject(Announcer).message();
    t.set('schedule', schedule({ state: 'sending', version: 7 }));
    t.fake.sendingReads[2]!.next([sending('e2'), sending('e1', { state: 'sent' })]);
    t.hear('completed', { scheduleId: SID, exportId: 'e2', destination: 'room-p1' });
    expect(said()).toContain('sendToAir.saidSent room-p1');
    expect(TestBed.inject(Announcer).message(), 'a change to the live region').not.toBe(first);
  });

  it('a failure shows its reason; one of a sending not in the list reads the list again', () => {
    const t = setup({
      sendings: [sending('e1')],
      schedule: schedule({ state: 'sending', version: 5 }),
    });
    t.hear('failed', {
      scheduleId: SID,
      exportId: 'e1',
      destination: 'room-p1',
      reason: 'disk full',
    });
    expect(t.states()).toEqual(['failed']);
    expect(t.text('.why')).toBe('disk full');

    t.hear('failed', {
      scheduleId: SID,
      exportId: 'e2',
      destination: 'room-p1',
      reason: 'no share',
    });
    expect(t.fake.sendingReads).toHaveLength(2);
    t.fake.sendingReads[1]!.next([sending('e2'), sending('e1', { state: 'failed', error: 'x' })]);
    t.fixture.detectChanges();
    expect(t.text('.why')).toBe('no share');
  });

  it('names a film by its title where HSM gives its id, and leaves an id the reel does not know', () => {
    const error = `asset ${FILM}: disk full; asset ${GONE}: disk full (retry)`;
    const t = setup({ sendings: [sending('e1', { state: 'failed', error })] });
    expect(t.text('.why')).toBe(
      `asset “Evening News”: disk full; asset ${GONE}: disk full (retry)`,
    );
  });

  it('refused by HSM on the spot, the sending is shown failed and is spoken: nothing live follows', () => {
    const t = setup();
    t.click();
    t.fake.sends[0]!.result.next(sending('e1', { state: 'failed', error: 'HSM refused: no' }));
    t.fixture.detectChanges();
    expect(t.states()).toEqual(['failed']);
    expect(TestBed.inject(Announcer).message()).toContain('sendToAir.saidFailed room-p1');
  });

  it('shows the last sending, the earlier ones on request, and that the control room is behind', () => {
    const t = setup({
      sendings: [
        sending('e2', { state: 'failed', error: 'x', scheduleVersion: 9 }),
        sending('e1', { state: 'sent', scheduleVersion: 6, completedAt: T0 }),
      ],
      schedule: schedule({ state: 'draft', version: 10 }),
    });
    expect(t.states()).toEqual(['failed']);
    expect(t.text('.outdated')).toContain('sendToAir.outdated room-p1');
    const earlier = t.root.querySelector<HTMLButtonElement>('.earlier')!;
    expect(earlier.getAttribute('aria-expanded')).toBe('false');
    earlier.click();
    t.fixture.detectChanges();
    expect(t.states()).toEqual(['failed', 'sent']);
    expect(earlier.getAttribute('aria-expanded')).toBe('true');
  });

  it('a reader sees the sendings and no form, and nothing at all before there is one', () => {
    const t = setup({
      permissions: ['schedule:read'],
      sendings: [sending('e1', { state: 'sent' })],
    });
    expect(t.profiles.reads).toHaveLength(0);
    expect(t.button()).toBeNull();
    expect(t.states()).toEqual(['sent']);
    TestBed.resetTestingModule();
    expect(setup({ permissions: ['schedule:read'] }).root.querySelector('section')).toBeNull();
  });

  it('no profile yet says who can add one; lists that did not load can be asked for again', () => {
    const none = setup({ profiles: [] });
    expect(none.text('.no-profiles')).toContain('sendToAir.noProfiles');
    expect(none.button()).toBeNull();
    TestBed.resetTestingModule();

    const t = setup();
    t.profiles.reads[0]!.error(refused(503, {}));
    t.fake.sendingReads[0]!.error(refused(503, {}));
    t.fixture.detectChanges();
    const retries = t.root.querySelectorAll<HTMLButtonElement>('.retry');
    expect(retries).toHaveLength(2);
    retries.forEach((b) => b.click());
    t.profiles.reads[1]!.next([profile('p1')]);
    t.fake.sendingReads[1]!.next([sending('e1')]);
    t.fixture.detectChanges();
    expect(t.root.querySelectorAll('.retry')).toHaveLength(0);
    expect(t.states()).toEqual(['sending']);
  });

  it('no profile yet: whoever may add one is taken there, and it is offered here once made', () => {
    const t = setup({
      permissions: ['schedule:read', 'schedule:send', 'schedule:admin'],
      profiles: [],
    });
    expect(t.text('.no-profiles')).toContain('sendToAir.noneYet');
    t.root.querySelector<HTMLButtonElement>('.add-profile')!.click();
    expect(TestBed.inject(EditorStore).activeTab()).toMatchObject({
      type: 'collection',
      resourceId: 'schedule/export-profiles',
    });

    t.profiles.revision.set(1);
    t.fixture.detectChanges();
    t.profiles.reads[1]!.next([profile('p1')]);
    t.fixture.detectChanges();
    expect(t.root.querySelector('.no-profiles')).toBeNull();
    expect(t.button().disabled).toBe(false);
  });

  it('breaks no WCAG rule axe can check', async () => {
    const t = setup({
      sendings: [sending('e2', { state: 'failed', error: 'x' }), sending('e1', { state: 'sent' })],
    });
    t.click();
    t.fake.sends[0]!.result.error(
      refused(409, {
        message: 'm',
        details: { problems: [{ itemId: 'a', message: 'live item' }] },
      }),
    );
    t.fixture.detectChanges();
    await expectAccessible(t.root);
  });
});

describe('the send-to-air model', () => {
  it('reads the faults under each check’s own name, and drops nothing the message cut short', () => {
    const issues = Array.from({ length: 30 }, (_, i) => ({
      kind: 'gap',
      severity: 'critical',
      message: `m${i}`,
      ...(i === 0 ? {} : { itemId: `i${i}` }),
    }));
    const r = refusalOf(
      refused(409, { message: 'm0; m1; and 28 more', details: { issues } }),
      String,
    );
    expect(r.kind === 'faults' && r.faults).toHaveLength(30);
    expect(r.kind === 'faults' && r.faults[0]).toEqual({ text: 'm0' });
  });

  it('knows a stale version by the service’s words, whatever language it is shown in (EP-45.12)', () => {
    const words = `schedule ${SID} is at version 5, not 4: reload it`;
    expect(refusalOf(refused(409, { message: 'عوض شده', words }), String).kind).toBe('stale');
    expect(refusalOf(refused(409, { message: 'reload it', words: 'no' }), String).kind).toBe(
      'message',
    );
  });

  it('does not take a 503 that says "reload it" for a stale version, nor break on an odd body', () => {
    expect(refusalOf(refused(503, { message: 'reload it' }), String).kind).toBe('message');
    for (const body of [null, 'text', { details: 'x' }, { details: { issues: 'x' } }]) {
      expect(refusalOf(refused(409, body), String)).toEqual({ kind: 'message', message: null });
    }
    expect(refusalOf(new Error('x'), String)).toEqual({ kind: 'message', message: null });
  });

  it('the control room is behind when it last received another version, and never mid-send', () => {
    const sent = sending('e1', { state: 'sent', scheduleVersion: 6 });
    expect(outdatedDelivery(schedule({ state: 'sent', version: 6 }), [sent])).toBeNull();
    expect(outdatedDelivery(schedule({ state: 'draft', version: 7 }), [sent])).toBe(sent);
    expect(outdatedDelivery(schedule({ state: 'sending', version: 8 }), [sent])).toBeNull();
    expect(outdatedDelivery(schedule({ version: 8 }), [sending('e2')])).toBeNull();
  });

  it('an ending heard live fills in a sending under way, and never rewrites one that has ended', () => {
    const heard = new Map([
      ['e1', { state: 'sent' as const }],
      ['e2', { state: 'sent' as const }],
    ]);
    const list = [sending('e1'), sending('e2', { state: 'failed', error: 'x' }), sending('e3')];
    expect(withEndings(list, heard).map((s) => s.state)).toEqual(['sent', 'failed', 'sending']);
  });
});

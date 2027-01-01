// EP-38.9 — the story editor: where a story stands and its next step, kept current while others
// work on it.

import { TestBed } from '@angular/core/testing';
import { EMPTY } from 'rxjs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Announcer } from '../core/announcer.ts';
import { AssetsService } from '../core/assets.service.ts';
import type { Paragraph, Script, Story } from '../core/generated/newsroom.types.ts';
import { LocaleService } from '../core/locale.service.ts';
import { NewsroomService } from '../core/newsroom.service.ts';
import { SessionStore } from '../core/session.store.ts';
import { WebSocketService } from '../core/websocket.service.ts';
import { expectAccessible } from '../testing/accessible.ts';
import {
  EnglishLocale,
  FakeNewsroom,
  FakeSocket,
  paragraph,
  RID,
  rundownOf,
  scriptOf,
  story,
  textOf,
  type,
  wire,
} from '../testing/newsroom.ts';
import { EditorStore } from '../workbench/editor.store.ts';
import { StoryEditor } from './story-editor.ts';
import { channelWritesIn, langsOf } from '../testing/language.ts';

const S = story('PORT', { status: 'review', version: 3 });
const P = paragraph('a', 'The port is shut.');
const CLIP = paragraph('b', '', { kind: 'clip', mediaRef: { assetId: 'm1', inSec: 0, outSec: 9 } });
const PRODUCER = ['news:read', 'news:write', 'news:approve'];
const WRITER = ['news:read', 'news:write'];

function setup(
  options: {
    story?: Story | null;
    permissions?: string[];
    paragraphs?: Paragraph[];
    script?: Partial<Script>;
  } = {},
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
      rules: [{ id: 'r', permissions: options.permissions ?? PRODUCER }],
    },
  });
  const editors = TestBed.inject(EditorStore);
  editors.open({ type: 'story', resourceId: S.id, title: 'story' });
  const tabId = editors.activeTab()!.id;
  const say = vi.spyOn(TestBed.inject(Announcer), 'say');
  const fixture = TestBed.createComponent(StoryEditor);
  const root = fixture.nativeElement as HTMLElement;
  document.body.append(root);
  fixture.componentRef.setInput('storyId', S.id);
  fixture.componentRef.setInput('tabId', tabId);
  const draw = () => fixture.detectChanges();
  draw();
  const now = options.story === undefined ? S : options.story;
  if (now !== null) {
    api.last('story').answer(now);
    api
      .last('script')
      .answer(
        scriptOf(options.paragraphs ?? [P], { status: now.status, version: 7, ...options.script }),
      );
    if (now.rundownId) api.last('rundown').answer(rundownOf([now]));
  }
  draw();
  const press = (selector: string) => {
    root.querySelector<HTMLElement>(selector)!.click();
    draw();
  };
  const write = (selector: string, value: string) => {
    type(root, selector, value);
    draw();
  };
  const submit = (selector: string) => {
    root.querySelector(selector)!.dispatchEvent(new Event('submit', { cancelable: true }));
    draw();
  };
  const pass = (ms: number) => {
    vi.advanceTimersByTime(ms);
    draw();
  };
  const moves = () =>
    [...root.querySelectorAll('.moves button')].map((b) =>
      b.textContent!.replace(/\s+/g, ' ').trim(),
    );
  const tab = () => editors.activeTab();
  return { api, socket, editors, root, draw, press, write, submit, pass, moves, tab, say, fixture };
}

describe('a story on screen (EP-38.9)', () => {
  beforeEach(() => {
    sessionStorage.clear();
    TestBed.resetTestingModule();
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    document.querySelectorAll('[ng-version]').forEach((e) => e.remove());
  });

  it('says what it is, where it stands, and which rundown it is in', async () => {
    const t = setup({
      story: {
        ...S,
        assignee: 'u1',
        assignedRole: 'reporter',
        embargoUntil: '2027-01-02T12:00:00.000Z',
      },
    });
    expect(textOf(t.root, 'h2')).toBe('PORT');
    expect(textOf(t.root, 'atlas-editor-header .tag')).toBe('In review');
    expect(textOf(t.root, '.facts')).toContain('youreporter');
    expect(textOf(t.root, '.embargo')).toMatch(/^Embargo until Jan 2, 2027/);
    expect(t.tab()).toMatchObject({ title: 'PORT', dirty: false });
    expect(textOf(t.root, '.in-rundown')).toContain('News at six');
    await expectAccessible(t.root);
    t.press('.in-rundown');
    expect(t.tab()).toMatchObject({ type: 'rundown', resourceId: RID });
  });

  it('what people wrote is marked with their language, what Studio says is not (EP-45.11)', () => {
    const t = setup({ story: { ...S, status: 'writing', statusReason: 'منبع دوم؟' } });
    channelWritesIn('fa');
    t.draw();
    expect(
      langsOf(t.root, 'h2', '.in-rundown', '.sent-back bdi', 'atlas-editor-header .tag'),
    ).toEqual(['fa', 'fa', 'fa', null]);
    expect(t.tab()).not.toHaveProperty('lang');
  });

  it('one in no rundown says so', () => {
    const { rundownId: _, ...loose } = S;
    const t = setup({ story: loose });
    expect(t.api.of('rundown')).toHaveLength(0);
    expect(textOf(t.root, 'atlas-editor-header')).toContain('In no rundown');
  });

  describe('its next step', () => {
    it('whoever approves passes it, naming the script that was read', () => {
      const t = setup();
      expect(t.moves()).toEqual(['Approve: ready to air', 'Send back…']);
      t.press('button.move');
      expect(t.api.last('moveStory').args).toEqual([
        S.id,
        { version: 3, to: 'ready', scriptVersion: 7 },
      ]);
      t.api.last('moveStory').answer({ ...S, status: 'ready', version: 4 });
      t.draw();
      expect(t.say).toHaveBeenCalledWith('PORT: Ready');
      expect(t.moves()).toEqual(['Send back…']);
      expect(t.api.of('script'), 'it is closed now').toHaveLength(2);
    });

    it('a story with no script is passed without one', () => {
      const t = setup({ paragraphs: [], script: { version: 0 } });
      t.press('button.move');
      expect(t.api.last('moveStory').args[1]).toEqual({ version: 3, to: 'ready' });
    });

    it('a writer sends it on, and does not pass it', () => {
      const writing = setup({ permissions: WRITER, story: { ...S, status: 'writing' } });
      expect(writing.moves()).toEqual(['Send to review']);
      writing.press('button.move');
      expect(writing.api.last('moveStory').args[1]).toEqual({ version: 3, to: 'review' });
      TestBed.resetTestingModule();
      expect(setup({ permissions: WRITER }).moves()).toEqual(['Send back…']);
    });

    it('whoever may only read is offered nothing', () => {
      const t = setup({ permissions: ['news:read'] });
      expect(t.root.querySelector('.moves, button.save, button.delete')).toBeNull();
    });

    it('going back takes a reason, and the next writer reads it', () => {
      const t = setup();
      t.press('button.back');
      expect(t.root.querySelector<HTMLButtonElement>('.confirm-back')!.disabled).toBe(true);
      t.submit('form.reason');
      expect(t.api.of('moveStory')).toHaveLength(0);
      t.write('[name=reason]', ' Name the union. ');
      t.submit('form.reason');
      expect(t.api.last('moveStory').args[1]).toEqual({
        version: 3,
        to: 'writing',
        reason: 'Name the union.',
      });
      t.api
        .last('moveStory')
        .answer({ ...S, status: 'writing', version: 4, statusReason: 'Name the union.' });
      t.draw();
      expect(textOf(t.root, '.sent-back')).toBe('Sent back: Name the union.');
      expect(t.root.querySelector('form.reason')).toBeNull();
    });

    it('waits until what was typed is stored', () => {
      vi.useFakeTimers();
      const t = setup();
      const button = () => t.root.querySelector<HTMLButtonElement>('button.move')!;
      t.write('atlas-story-script textarea', 'More.');
      expect(button().disabled).toBe(true);
      const why = t.root.querySelector(`#${button().getAttribute('aria-describedby')}`);
      expect(why?.textContent?.trim()).toBe('Waiting for the script to be saved');
      t.pass(2000);
      t.api.last('updateParagraph').answer({ ...P, text: 'More.', version: 2 });
      t.draw();
      expect(button().disabled).toBe(false);
      expect(button().hasAttribute('aria-describedby')).toBe(false);
    });

    it('or settled, when it is waiting for the person', () => {
      const t = setup();
      t.write('atlas-story-script textarea', 'Mine.');
      t.root
        .querySelector('[data-paragraph]')!
        .dispatchEvent(new FocusEvent('focusout', { bubbles: true }));
      const current = { ...P, text: 'Theirs.', version: 2 };
      t.api.last('updateParagraph').refuse(409, { details: { current } });
      t.draw();
      expect(textOf(t.root, '.moves')).toContain('A paragraph is not saved and waits for you');
      expect(t.tab()?.dirty).toBe(true);
    });

    it('a script that changed while it was read has to be read again', () => {
      const t = setup();
      t.press('button.move');
      t.api.last('moveStory').refuse(409, { details: { scriptVersion: 8 } });
      t.draw();
      expect(textOf(t.root, '.message')).toContain('The script changed while you were reading it');
      expect(t.api.of('script')).toHaveLength(2);
      t.api.last('story').answer(S);
      t.api.last('script').answer(scriptOf([{ ...P, text: 'New.', version: 2 }], { version: 8 }));
      t.draw();
      t.press('button.move');
      expect(t.api.last('moveStory').args[1]).toMatchObject({ scriptVersion: 8 });
      expect(t.root.querySelector('.message')).toBeNull();
    });

    it('a story that moved on, and any other refusal, say so', () => {
      const t = setup();
      t.press('button.move');
      t.api.last('moveStory').refuse(409, { details: { version: 4 } });
      t.draw();
      expect(textOf(t.root, '.message')).toContain('Someone changed the story meanwhile');
      t.api.last('story').answer({ ...S, version: 4 });
      t.draw();
      t.press('button.move');
      t.api.last('moveStory').refuse(409, { message: 'the clip has no media' });
      t.draw();
      expect(textOf(t.root, '.message')).toBe('the clip has no media');
    });
  });

  it('its details are saved from the header, and the tab is marked until they are', () => {
    const t = setup();
    const save = () => t.root.querySelector<HTMLButtonElement>('button.save')!;
    expect(save().disabled).toBe(true);
    t.write('atlas-story-details [name=title]', 'Port shut');
    expect(save().disabled).toBe(false);
    expect(t.tab()?.dirty).toBe(true);
    expect(save().getAttribute('form')).toBe(t.root.querySelector('atlas-story-details form')!.id);
    t.submit('atlas-story-details form');
    t.api.last('updateStory').answer({ ...S, title: 'Port shut', version: 4 });
    t.draw();
    expect(t.tab()?.dirty).toBe(false);
    expect(textOf(t.root, 'atlas-editor-header')).toContain('v4');
    t.write('atlas-story-details [name=title]', 'No');
    t.press('button.discard');
    expect(t.tab()?.dirty).toBe(false);
  });

  it('one on air is not changed', () => {
    const t = setup({ story: { ...S, status: 'onair' } });
    expect(t.root.querySelector('button.save, button.delete, .moves')).toBeNull();
    expect(
      t.root.querySelector<HTMLFieldSetElement>('atlas-story-details fieldset')!.disabled,
    ).toBe(true);
  });

  it('its history, and its script’s, are offered to whoever may read it', () => {
    expect(setup().root.querySelector('.history, .script-history')).toBeNull();
    TestBed.resetTestingModule();
    const t = setup({ permissions: [...PRODUCER, 'logs:read'] });
    t.press('button.history');
    expect(t.tab()).toMatchObject({ type: 'history', resourceId: `story/${S.id}` });
    t.press('button.script-history');
    expect(t.tab()).toMatchObject({ type: 'history', resourceId: `script/${S.id}` });
  });

  describe('deleting it', () => {
    it('asks first, and closes the tab', () => {
      const t = setup();
      const ask = vi.spyOn(window, 'confirm').mockReturnValue(false);
      t.press('button.delete');
      expect(ask).toHaveBeenCalledWith('Delete the story PORT and its script?');
      expect(t.api.of('deleteStory')).toHaveLength(0);
      ask.mockReturnValue(true);
      t.press('button.delete');
      expect(t.api.last('deleteStory').args).toEqual([S.id, 3]);
      t.api.last('deleteStory').answer(undefined);
      expect(t.tab()).toBeFalsy();
    });

    it('not over a change that was not seen', () => {
      const t = setup();
      vi.spyOn(window, 'confirm').mockReturnValue(true);
      t.press('button.delete');
      t.api.last('deleteStory').refuse(409, { details: { version: 4 } });
      t.draw();
      expect(textOf(t.root, '.message')).toContain('so it was not deleted');
      expect(t.api.of('story')).toHaveLength(2);
    });

    it('one that somebody else deleted keeps what was typed to be copied', () => {
      const t = setup();
      t.write('atlas-story-script textarea', 'Not saved yet.');
      t.socket.resync$.next('ch12');
      t.api.last('story').refuse(404);
      t.draw();
      expect(textOf(t.root, '[role=alert]')).toBe('This story has been deleted.');
      expect(textOf(t.root, '.lost blockquote')).toBe('Not saved yet.');
      // Closing the tab asks first: this is the only place those words still are.
      expect(t.tab()?.dirty).toBe(true);
    });

    it('one that was deleted with nothing typed in it closes without asking', () => {
      const t = setup();
      t.socket.resync$.next('ch12');
      t.api.last('story').refuse(404);
      t.draw();
      expect(t.root.querySelector('.lost')).toBeNull();
      expect(t.tab()?.dirty).toBe(false);
    });
  });

  it('one that was made from a wire has it beside the script (EP-38.10)', () => {
    expect(setup().root.querySelector('atlas-story-wire')).toBeNull();
    TestBed.resetTestingModule();
    const t = setup({ story: { ...S, wireId: 'w1' } });
    expect(t.api.last('wire').args).toEqual(['w1']);
    // Read once, and not again with every change of the story.
    t.api.last('wire').answer(wire('w1'));
    t.socket.resync$.next('ch12');
    t.api.last('story').answer({ ...S, wireId: 'w1', version: 4 });
    t.draw();
    expect(t.api.of('wire').map((c) => c.args[0])).toEqual(['w1', 'w1']); // opened, and resynced
  });

  describe('kept current', () => {
    beforeEach(() => vi.useFakeTimers());

    it('hears of this story only, and a burst is one reading', () => {
      const t = setup();
      expect(t.socket.patterns).toEqual([
        'atlas.ch12.story.>',
        'live.ch12.story.presence',
        'atlas.ch12.asset.>',
      ]);
      t.socket.hear('story.updated', { storyId: 'another' });
      t.socket.hear('story.updated', { storyId: S.id }, 'ch99');
      t.pass(5000);
      expect(t.api.of('story')).toHaveLength(1);
      for (let i = 0; i < 4; i++) t.socket.hear('story.updated', { storyId: S.id });
      t.pass(400);
      expect(t.api.of('story')).toHaveLength(2);
      expect(t.api.of('script')).toHaveLength(2);
      t.api.last('story').answer({ ...S, slug: 'PORT-2', status: 'writing', version: 4 });
      t.draw();
      expect(t.tab()?.title).toBe('PORT-2');
      expect(t.moves()).toEqual(['Send to review']);
    });

    it('an older reading that arrives late changes nothing', () => {
      const t = setup();
      t.socket.resync$.next('ch12');
      t.press('button.move');
      t.api.last('moveStory').answer({ ...S, status: 'ready', version: 4 });
      t.api.of('story')[1]!.answer(S);
      t.draw();
      expect(textOf(t.root, 'atlas-editor-header .tag')).toBe('Ready');
    });

    it('a review of its clips’ media is heard of, and no other', () => {
      const t = setup({ paragraphs: [P, CLIP] });
      t.socket.hear('asset.approved', { assetId: 'another' });
      t.pass(5000);
      expect(t.api.of('script')).toHaveLength(1);
      t.socket.hear('asset.approved', { assetId: 'm1' });
      t.pass(5000);
      expect(t.api.of('script')).toHaveLength(2);
    });

    it('who else is in the script is heard at once', () => {
      const t = setup();
      const present = [{ userId: 'u2', sessionId: 's2', paragraphId: 'a', at: 'T' }];
      t.socket.events$.next({
        subject: 'live.ch12.story.presence',
        payload: { channelId: 'ch12', payload: { storyId: 'another', present } },
      });
      t.draw();
      expect(t.root.querySelector('.others')).toBeNull();
      t.socket.events$.next({
        subject: 'live.ch12.story.presence',
        payload: { channelId: 'ch12', payload: { storyId: S.id, present } },
      });
      t.draw();
      expect(textOf(t.root, '.others')).toContain('u2');
    });
  });

  it('one that could not be read says so, and can be asked for again', () => {
    const t = setup({ story: null });
    t.api.last('story').refuse(503);
    t.draw();
    expect(textOf(t.root, '[role=alert]')).toContain('Could not load this story.');
    t.press('[role=alert] button');
    t.api.last('story').answer(S);
    t.draw();
    expect(textOf(t.root, 'h2')).toBe('PORT');
  });
});

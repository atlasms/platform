// EP-38.9 — a story's details: a form over the story it was filled from, like the rundown's.

import { TestBed } from '@angular/core/testing';
import { beforeEach, describe, expect, it } from 'vitest';
import type { Story } from '../core/generated/newsroom.types.ts';
import { LocaleService } from '../core/locale.service.ts';
import { NamesStore } from '../core/names.store.ts';
import { NewsroomService } from '../core/newsroom.service.ts';
import { SessionStore } from '../core/session.store.ts';
import { expectAccessible } from '../testing/accessible.ts';
import { EnglishLocale, FakeNewsroom, story, textOf, type } from '../testing/newsroom.ts';
import { StoryDetails } from './story-details.ts';
import { channelWritesIn, langsOf } from '../testing/language.ts';

const S = story('PORT', { title: 'Port strike', estDurationSec: 95, version: 3 });

function setup(options: { story?: Story; people?: { id: string; name: string }[] } = {}) {
  const api = new FakeNewsroom();
  const people = options.people ?? [];
  TestBed.configureTestingModule({
    providers: [
      { provide: NewsroomService, useValue: api },
      { provide: LocaleService, useValue: new EnglishLocale() },
      {
        provide: NamesStore,
        useValue: {
          load: () => undefined,
          people: () => people,
          isMe: (id: string) => id === 'u1',
          nameOf: (id: string) => people.find((p) => p.id === id)?.name ?? null,
        },
      },
    ],
  });
  TestBed.inject(SessionStore).signIn({
    userId: 'u1',
    channelId: 'ch12',
    policy: { subjectId: 'u1', permVersion: 1, rules: [] },
  });
  const fixture = TestBed.createComponent(StoryDetails);
  const root = fixture.nativeElement as HTMLElement;
  const saved: Story[] = [];
  let outdated = 0;
  fixture.componentInstance.saved.subscribe((s) => saved.push(s));
  fixture.componentInstance.outdated.subscribe(() => outdated++);
  fixture.componentRef.setInput('story', options.story ?? S);
  fixture.componentRef.setInput('editable', true);
  const draw = () => fixture.detectChanges();
  draw();
  const set = (name: string, value: string) => {
    type(root, `[name=${name}]`, value);
    draw();
  };
  const save = () => {
    root.querySelector('form')!.dispatchEvent(new Event('submit', { cancelable: true }));
    draw();
  };
  const becomes = (now: Story) => {
    fixture.componentRef.setInput('story', now);
    draw();
  };
  const value = (name: string) => root.querySelector<HTMLInputElement>(`[name=${name}]`)!.value;
  return {
    api,
    form: fixture.componentInstance,
    fixture,
    root,
    draw,
    set,
    save,
    becomes,
    value,
    saved,
    outdated: () => outdated,
  };
}

describe('a story’s details (EP-38.9)', () => {
  beforeEach(() => TestBed.resetTestingModule());

  it('saves only what was changed, over the version it was filled from', async () => {
    const t = setup();
    expect(t.value('estimate')).toBe('1:35');
    t.set('title', 'Port shut');
    expect(t.form.dirty()).toBe(true);
    t.save();
    expect(t.api.last('updateStory').args).toEqual([S.id, { version: 3, title: 'Port shut' }]);
    const after = { ...S, title: 'Port shut', version: 4 };
    t.api.last('updateStory').answer(after);
    t.draw();
    expect(t.saved).toEqual([after]);
    expect(t.form.dirty()).toBe(false);
    await expectAccessible(t.root);
  });

  it('its slug and title are in the channel’s language, its length in none (EP-45.11)', () => {
    const t = setup();
    channelWritesIn('fa');
    t.draw();
    expect(langsOf(t.root, '[name=slug]', '[name=title]', '[name=estimate]')).toEqual([
      'fa',
      'fa',
      null,
    ]);
  });

  it('a story taken by whoever presses for it is saved with the rest', () => {
    const t = setup();
    t.root.querySelector<HTMLElement>('button.mine')!.click();
    t.draw();
    expect(t.root.querySelector('button.mine')).toBeNull();
    expect(textOf(t.root, '.field .muted')).toBe('With you');
    t.set('role', 'reporter');
    t.save();
    expect(t.api.last('updateStory').args[1]).toEqual({
      version: 3,
      assignee: 'u1',
      assignedRole: 'reporter',
    });
  });

  it('nobody has no role', () => {
    const t = setup();
    expect(t.root.querySelector<HTMLInputElement>('[name=role]')!.disabled).toBe(true);
  });

  it('a person is chosen by name where names may be read, and by id where they may not', () => {
    const t = setup({ people: [{ id: 'u2', name: 'Jo Marsh' }] });
    const select = t.root.querySelector<HTMLSelectElement>('select[name=assignee]')!;
    expect([...select.options].map((o) => o.textContent!.trim())).toEqual(['nobody', 'Jo Marsh']);
    t.set('assignee', 'u2');
    t.save();
    expect(t.api.last('updateStory').args[1]).toEqual({ version: 3, assignee: 'u2' });
    TestBed.resetTestingModule();
    expect(setup().root.querySelector('input[name=assignee]')).not.toBeNull();
  });

  it('whoever has it and is on no list is shown by their id, and not taken off it', () => {
    const t = setup({
      story: { ...S, assignee: 'gone' },
      people: [{ id: 'u2', name: 'Jo Marsh' }],
    });
    expect(t.value('assignee')).toBe('gone');
    expect(t.form.dirty()).toBe(false);
  });

  it('what cannot be read is said under its field, and nothing is sent', () => {
    const t = setup();
    t.set('slug', ' ');
    t.set('estimate', 'soon');
    t.save();
    const said = [...t.root.querySelectorAll('small.error')].map((e) => e.textContent!.trim());
    expect(said).toEqual(['Give it a slug.', 'Enter a length, such as 1:30.']);
    expect(t.api.of('updateStory')).toHaveLength(0);
  });

  it('the same length typed another way is nothing to save', () => {
    const t = setup();
    t.set('estimate', '01:35');
    t.save();
    expect(t.api.of('updateStory')).toHaveLength(0);
    expect(t.form.dirty()).toBe(false);
  });

  describe('when somebody else changed the story', () => {
    it('something else of it is no matter: what was typed goes over the new version', () => {
      const t = setup();
      t.set('title', 'Mine');
      t.becomes({ ...S, status: 'review', version: 4 });
      expect(t.value('title')).toBe('Mine');
      expect(t.form.theirs()).toBe(false);
      t.save();
      expect(t.api.last('updateStory').args[1]).toEqual({ version: 4, title: 'Mine' });
    });

    it('the same is found out on saving, and saved over it', () => {
      const t = setup();
      t.set('title', 'Mine');
      t.save();
      t.api.last('updateStory').refuse(409, { details: { version: 4 } });
      t.api.last('story').answer({ ...S, rundownId: 'another', version: 4 });
      expect(t.api.last('updateStory').args[1]).toEqual({ version: 4, title: 'Mine' });
    });

    it('these details are shown, and nothing is written over them', () => {
      const t = setup();
      t.set('title', 'Mine');
      t.save();
      t.api.last('updateStory').refuse(409, { details: { version: 4 } });
      const theirs = { ...S, title: 'Theirs', version: 4 };
      t.api.last('story').answer(theirs);
      expect(t.api.of('updateStory')).toHaveLength(1);
      expect(t.outdated()).toBe(1);
      t.becomes(theirs);
      expect(t.value('title')).toBe('Mine');
      expect(textOf(t.root, '.theirs')).toContain('Theirs');
      t.save();
      expect(t.api.of('updateStory')).toHaveLength(1);
      t.root.querySelector<HTMLElement>('button.take')!.click();
      t.draw();
      expect(t.value('title')).toBe('Theirs');
      expect(t.root.querySelector('.theirs')).toBeNull();
    });

    it('and an untouched form just follows', () => {
      const t = setup();
      t.becomes({ ...S, title: 'Theirs', version: 4 });
      expect(t.value('title')).toBe('Theirs');
      expect(t.form.dirty()).toBe(false);
    });
  });

  it('Newsroom’s reason goes under its field, and any other above the form', () => {
    const t = setup();
    t.set('estimate', '9:00:00');
    t.save();
    t.api.last('updateStory').refuse(422, { message: 'estDurationSec must be at most 7200' });
    t.draw();
    expect(textOf(t.root, 'small.error')).toContain('at most 7200');
    expect(t.value('estimate')).toBe('9:00:00');
    // In the reader's language it is placed by what the service said (EP-45.12).
    const words = 'estDurationSec must be at most 7200';
    t.save();
    t.api.last('updateStory').refuse(422, { words, rules: [{ words, text: 'خیلی بلند' }] });
    t.draw();
    expect(textOf(t.root, 'small.error')).toBe('خیلی بلند');
    t.save();
    t.api.last('updateStory').refuse(409, { message: 'story PORT is on air' });
    t.draw();
    expect(textOf(t.root, '[role=alert]')).toBe('story PORT is on air');
    t.save();
    t.api.last('updateStory').refuse(503);
    t.draw();
    expect(textOf(t.root, '[role=alert]')).toContain('Could not save');
  });

  it('whoever may only read is shown it, and can change nothing', () => {
    const t = setup();
    t.fixture.componentRef.setInput('editable', false);
    t.draw();
    expect(t.root.querySelector('fieldset')!.disabled).toBe(true);
  });
});

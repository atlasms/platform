// EP-38.10 — the templates a bulletin is made from, as an administrator keeps them.

import { TestBed } from '@angular/core/testing';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { RundownTemplate } from '../../../core/generated/newsroom.types.ts';
import { LocaleService } from '../../../core/locale.service.ts';
import { NewsroomService } from '../../../core/newsroom.service.ts';
import { SessionStore } from '../../../core/session.store.ts';
import { expectAccessible } from '../../../testing/accessible.ts';
import { EnglishLocale, FakeNewsroom, textOf } from '../../../testing/newsroom.ts';
import { EditorStore } from '../../../workbench/editor.store.ts';
import { RundownTemplatesCollection } from './rundown-templates-collection.ts';
import { channelWritesIn, langsOf } from '../../../testing/language.ts';

const SIX: RundownTemplate = {
  id: 't6',
  channelId: 'ch12',
  name: 'News at six',
  slotTime: '18:00',
  nextDay: false,
  timezone: 'Europe/London',
  plannedSec: 1800,
  stories: [{ slug: 'HEADLINES', estDurationSec: 60 }, { slug: 'SPORT' }, { slug: 'WEATHER' }],
  version: 3,
  createdBy: 'u9',
  createdAt: '2027-01-01T12:00:00.000Z',
  updatedAt: '2027-01-01T12:00:00.000Z',
};
const LATE: RundownTemplate = {
  ...SIX,
  id: 't0',
  name: 'Late news',
  slotTime: '00:30',
  nextDay: true,
  stories: [],
};

async function setup(options: { permissions?: string[] } = {}) {
  const api = new FakeNewsroom();
  TestBed.configureTestingModule({
    providers: [
      { provide: NewsroomService, useValue: api },
      { provide: LocaleService, useValue: new EnglishLocale() },
    ],
  });
  TestBed.inject(SessionStore).signIn({
    userId: 'u1',
    channelId: 'ch12',
    policy: {
      subjectId: 'u1',
      permVersion: 1,
      rules: [{ id: 'r', permissions: options.permissions ?? ['news:read', 'config:admin'] }],
    },
  });
  const editors = TestBed.inject(EditorStore);
  editors.open({ type: 'collection', resourceId: 'admin/rundownTemplates', title: 'Templates' });
  const fixture = TestBed.createComponent(RundownTemplatesCollection);
  fixture.componentRef.setInput('tabId', editors.activeTab()!.id);
  const root = fixture.nativeElement as HTMLElement;
  document.body.append(root); // the focus is asked about
  const draw = async () => {
    fixture.detectChanges();
    await fixture.whenStable();
  };
  const answer = async (name: string, value: unknown) => {
    api.last(name).answer(value);
    await draw();
  };
  const refuse = async (name: string, status: number, body?: unknown) => {
    api.last(name).refuse(status, body);
    await draw();
  };
  await draw();
  await answer('templates', [SIX, LATE]);
  const answerList = async (all: RundownTemplate[]) => {
    await press('[aria-label="Refresh"]');
    await answer('templates', all);
  };
  const press = async (selector: string) => {
    root.querySelector<HTMLElement>(selector)!.click();
    await draw();
  };
  const pick = (t: RundownTemplate) => press(`[data-row="${t.id}"]`);
  const write = async (selector: string, value: string) => {
    const field = root.querySelector<HTMLInputElement>(selector)!;
    field.value = value;
    field.dispatchEvent(new Event('input', { bubbles: true }));
    await draw();
  };
  const submit = async () => {
    root
      .querySelector('form')!
      .dispatchEvent(new Event('submit', { cancelable: true, bubbles: true }));
    await draw();
  };
  const slugs = () =>
    [...root.querySelectorAll<HTMLInputElement>('.standing [name=slug]')].map((i) => i.value);
  const row = (n: number) => `.standing li:nth-child(${n})`;
  const errors = () => [...root.querySelectorAll('form .error')].map((e) => e.textContent!.trim());
  const dirty = () => editors.activeTab()!.dirty === true;
  const cleanup = () => root.remove();
  return {
    ...{ api, root, draw, answer, refuse, press, pick, write, submit },
    ...{ slugs, row, errors, dirty, answerList, cleanup },
  };
}

describe('the rundown templates (EP-38.10)', () => {
  let t: Awaited<ReturnType<typeof setup>>;
  beforeEach(() => TestBed.resetTestingModule());
  afterEach(() => {
    t.cleanup();
    vi.restoreAllMocks();
  });

  it('lists each with its slot, its length and its standing stories', async () => {
    t = await setup();
    const cells = [...t.root.querySelectorAll('tr[data-row]')].map((r) =>
      [...r.querySelectorAll('td')].slice(0, 5).map((c) => c.textContent!.trim()),
    );
    expect(cells).toEqual([
      ['News at six', '18:00', 'Europe/London', '30:00', 'HEADLINES · SPORT · WEATHER'],
      ['Late news', '00:30 (+1)', 'Europe/London', '30:00', ''],
    ]);
    await t.pick(SIX);
    await expectAccessible(t.root);
  });

  it('its stories’ names are in the channel’s language (EP-45.11)', async () => {
    const t = await setup();
    channelWritesIn('fa');
    await t.pick(SIX);
    expect(langsOf(t.root, '[name=slug]')).toEqual(['fa']);
  });

  it('is saved over the version it was read at', async () => {
    t = await setup();
    await t.pick(SIX);
    expect(t.dirty()).toBe(false);
    await t.write('[name=name]', 'News at 18');
    await t.write('[name=length]', '28:30');
    expect(t.dirty()).toBe(true);
    await t.submit();
    await t.submit();
    expect(t.api.of('replaceTemplate').map((c) => c.args)).toEqual([
      [
        't6',
        {
          ...{ name: 'News at 18', slotTime: '18:00', nextDay: false, timezone: 'Europe/London' },
          ...{ plannedSec: 1710, stories: SIX.stories, version: 3 },
        },
      ],
    ]);
    await t.answer('replaceTemplate', { ...SIX, name: 'News at 18', plannedSec: 1710, version: 4 });
    expect(t.dirty()).toBe(false);
    expect(textOf(t.root, '[data-row=t6]')).toContain('News at 18');
    await t.write('[name=name]', 'News');
    await t.submit();
    expect(t.api.last('replaceTemplate').args[1]).toMatchObject({ version: 4, plannedSec: 1710 });
  });

  it('a new one starts at this clock with half an hour', async () => {
    t = await setup();
    await t.pick(SIX);
    await t.press('button.new');
    expect(t.slugs()).toEqual([]);
    await t.submit();
    expect(t.errors()).toEqual(['Give it a name.', 'Enter the time it starts.']);
    expect(document.activeElement).toBe(t.root.querySelector('[name=name]'));
    await t.write('[name=name]', 'Noon');
    await t.write('[name=time]', '12:00');
    expect(t.errors()).toEqual([]);
    await t.submit();
    expect(t.api.last('createTemplate').args).toEqual([
      {
        ...{ name: 'Noon', slotTime: '12:00', nextDay: false, plannedSec: 1800, stories: [] },
        timezone: new Intl.DateTimeFormat().resolvedOptions().timeZone,
      },
    ]);
    await t.refuse('createTemplate', 409, { message: 'there is a rundown template Noon already' });
    expect(t.errors()).toEqual(['there is a rundown template Noon already']);
    expect(t.root.querySelector<HTMLInputElement>('[name=name]')!.value).toBe('Noon');
    await t.submit();
    await t.answer('createTemplate', { ...LATE, id: 'new', name: 'Noon', slotTime: '12:00' });
    expect(t.root.querySelector('[data-row=new]')!.getAttribute('aria-selected')).toBe('true');
    expect(t.dirty()).toBe(false);
  });

  it('the next day is for the small hours, and moving the time puts it right', async () => {
    t = await setup();
    await t.pick(LATE);
    await t.write('[name=time]', '18:00');
    await t.submit();
    expect(t.errors()).toEqual(['Only a slot before noon can be on the next day.']);
    await t.write('[name=time]', '01:00');
    expect(t.errors()).toEqual([]);
  });

  describe('its standing stories', () => {
    it('are added at the end, and written in at once', async () => {
      t = await setup();
      await t.pick(SIX);
      await t.press('.add');
      expect(t.dirty()).toBe(true);
      expect(t.slugs()).toEqual(['HEADLINES', 'SPORT', 'WEATHER', '']);
      expect(document.activeElement).toBe(t.root.querySelector(t.row(4) + ' [name=slug]'));
      await t.submit();
      expect(t.errors()).toEqual(['Give it a slug.']);
      await t.write(t.row(4) + ' [name=slug]', 'CLOSE');
      await t.write(t.row(4) + ' [name=estimate]', 'soon');
      await t.submit();
      expect(t.errors()).toEqual(['Enter a length, such as 1:30.']);
      expect(document.activeElement).toBe(t.root.querySelector(t.row(4) + ' [name=estimate]'));
      await t.write(t.row(4) + ' [name=estimate]', '0:20');
      await t.write(t.row(4) + ' [name=title]', 'Good night');
      await t.submit();
      expect(t.api.last('replaceTemplate').args[1]).toMatchObject({
        stories: [...SIX.stories, { slug: 'CLOSE', title: 'Good night', estDurationSec: 20 }],
      });
    });

    it('move one place, and the focus goes with them', async () => {
      t = await setup();
      await t.pick(SIX);
      await t.press(t.row(2) + ' .down');
      expect(t.slugs()).toEqual(['HEADLINES', 'WEATHER', 'SPORT']);
      expect(t.dirty()).toBe(true);
      // It is the last now, so its other arrow has the focus.
      expect(document.activeElement).toBe(t.root.querySelector(t.row(3) + ' .up'));
      await t.press(t.row(3) + ' .up');
      await t.press(t.row(2) + ' .up');
      expect(t.slugs()).toEqual(['SPORT', 'HEADLINES', 'WEATHER']);
    });

    it('are taken out, and the focus goes to the next one', async () => {
      t = await setup();
      await t.pick(SIX);
      await t.press(t.row(1) + ' .out');
      expect(t.slugs()).toEqual(['SPORT', 'WEATHER']);
      expect(t.dirty()).toBe(true);
      expect(document.activeElement).toBe(t.root.querySelector(t.row(1) + ' .out'));
      await t.press(t.row(2) + ' .out');
      expect(document.activeElement).toBe(t.root.querySelector(t.row(1) + ' .out'));
      await t.press(t.row(1) + ' .out');
      expect(document.activeElement).toBe(t.root.querySelector('.add'));
      await t.submit();
      expect(t.api.last('replaceTemplate').args[1]).toMatchObject({ stories: [] });
    });

    it('there are fifty at most', async () => {
      t = await setup();
      const stories = Array.from({ length: 50 }, (_, i) => ({ slug: `S${i}` }));
      await t.answerList([{ ...SIX, stories }]);
      await t.pick(SIX);
      expect(t.root.querySelector('.add')).toBeNull();
      await t.press(t.row(1) + ' .out');
      expect(t.root.querySelector('.add')).not.toBeNull();
    });
  });

  it('one that somebody changed meanwhile is shown as it is now', async () => {
    t = await setup();
    await t.pick(SIX);
    await t.write('[name=name]', 'Mine');
    await t.submit();
    await t.refuse('replaceTemplate', 409, { message: 'stale', details: { version: 4 } });
    await t.answer('templates', [{ ...SIX, name: 'Theirs', version: 4 }, LATE]);
    expect(t.errors()[0]).toContain('Someone changed this template meanwhile.');
    expect(t.root.querySelector<HTMLInputElement>('[name=name]')!.value).toBe('Theirs');
    expect(t.dirty()).toBe(false);
  });

  it('the list read again under the form does not make it a form over the new version', async () => {
    t = await setup();
    await t.pick(SIX);
    await t.write('[name=name]', 'Mine');
    await t.answerList([{ ...SIX, name: 'Theirs', version: 4 }, LATE]);
    await t.submit();
    expect(t.api.last('replaceTemplate').args[1]).toMatchObject({ name: 'Mine', version: 3 });
  });

  it('is deleted once that was confirmed', async () => {
    t = await setup();
    await t.pick(SIX);
    const ask = vi.spyOn(window, 'confirm').mockReturnValue(false);
    await t.press('.delete');
    expect(t.api.of('deleteTemplate')).toHaveLength(0);
    ask.mockReturnValue(true);
    await t.press('.delete');
    expect(ask.mock.lastCall![0]).toContain('News at six');
    expect(t.api.last('deleteTemplate').args).toEqual(['t6', 3]);
    await t.answer('deleteTemplate', undefined);
    await t.answer('templates', [LATE]);
    expect(t.root.querySelector('form')).toBeNull();
    expect(t.root.querySelectorAll('tr[data-row]')).toHaveLength(1);
  });

  it('one that is gone by now leaves the list', async () => {
    t = await setup();
    await t.pick(SIX);
    await t.submit();
    await t.refuse('replaceTemplate', 404);
    await t.answer('templates', [LATE]);
    expect(t.root.querySelector('form')).toBeNull();
  });

  it('whoever may only read them changes nothing', async () => {
    t = await setup({ permissions: ['news:read'] });
    expect(t.root.querySelector('button.new')).toBeNull();
    await t.pick(SIX);
    expect(t.root.querySelectorAll('form button')).toHaveLength(0);
    expect(t.root.querySelector<HTMLInputElement>('[name=name]')!.disabled).toBe(true);
  });
});

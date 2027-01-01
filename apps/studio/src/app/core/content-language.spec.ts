// EP-45.11 — the language of the customer's text (WCAG 3.1.2): the nearest that says it wins, the
// asset, its category, the category above, then the channel; where nobody does, nothing is claimed.
// The category tree is read only when a text on screen can be answered by nothing else, and once.

import { Component, signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { Subject } from 'rxjs';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { CategoriesService } from './categories.service.ts';
import { ContentLanguage, languagesOf, type ContentSource } from './content-language.ts';
import { ContentText } from './content-text.directive.ts';
import type { Category } from './generated/mam.types.ts';
import { languageName, languageOptions, LANGUAGE_TAGS } from './languages.ts';
import { asset, node } from './media-browser.testing.ts';
import { SessionStore } from './session.store.ts';

const says = (c: Category, textLanguage: string): Category => ({
  ...c,
  defaults: { textLanguage },
});
/** In path order, as MAM answers: /drama/ says Persian, its series says nothing, a season English. */
const TREE = [
  says(node('drama', '/drama/'), 'fa'),
  node('series', '/drama/series/', 'drama'),
  says(node('season', '/drama/series/season-1/', 'series'), 'en-GB'),
  node('news', '/news/'),
];

class FakeCategories {
  readonly lists: { deprecated: boolean; result: Subject<Category[]> }[] = [];
  list(deprecated = false) {
    const result = new Subject<Category[]>();
    this.lists.push({ deprecated, result });
    return result;
  }
}

function setup(permissions = ['taxonomy:read']) {
  TestBed.resetTestingModule();
  const categories = new FakeCategories();
  TestBed.configureTestingModule({
    providers: [{ provide: CategoriesService, useValue: categories }],
  });
  TestBed.inject(SessionStore).signIn({
    userId: 'u1',
    channelId: 'ch12',
    policy: { subjectId: 'u1', permVersion: 1, rules: [{ id: 'r', permissions }] },
  });
  return { categories, content: TestBed.inject(ContentLanguage) };
}

@Component({
  imports: [ContentText],
  template: `<b [atlasText]="source()">x</b><i atlasText>y</i>`,
})
class Host {
  readonly source = signal<ContentSource>(false);
}

describe('the language of the customer’s text', () => {
  beforeEach(() => TestBed.resetTestingModule());

  it('a category’s is its own, or its nearest ancestor’s', () => {
    expect([...languagesOf(TREE)]).toEqual([
      ['drama', 'fa'],
      ['series', 'fa'],
      ['season', 'en-GB'],
    ]);
  });

  it('the nearest wins: the asset, its category, the channel — and then nothing is claimed', () => {
    const { content } = setup();
    content.follow(new Subject<Category[]>()).subscribe();
    expect(content.of(asset('a', 'T', { categoryId: 'series' }))).toBeNull();

    content.setChannel('ar');
    expect(content.of('')).toBe('ar');
    expect(content.of(asset('a', 'T', { categoryId: 'series' })), 'the tree is not here yet').toBe(
      'ar',
    );
    const tree = new Subject<Category[]>();
    content.follow(tree).subscribe();
    tree.next(TREE);
    expect(content.of(asset('a', 'T', { categoryId: 'series' }))).toBe('fa');
    expect(content.of(asset('a', 'T', { categoryId: 'series', textLanguage: 'de' }))).toBe('de');
    expect(content.of(asset('a', 'T', { categoryId: 'news' }))).toBe('ar');
    expect(content.of(asset('a', 'T'))).toBe('ar');
    expect(content.of('en'), 'a tag already known').toBe('en');
    expect(content.of(false), 'not the customer’s, or nobody can say').toBeNull();
    // What the item says itself, with no channel behind it.
    expect(content.own(asset('a', 'T', { categoryId: 'news' }))).toBeNull();
  });

  it('a value that is no text is no language', () => {
    const { content } = setup();
    for (const none of [null, undefined, '', 7]) {
      content.setChannel('fa');
      content.setChannel(none);
      expect(content.channel()).toBeNull();
    }
  });

  it('another channel starts from nothing, and the last one’s late answer is not its own', () => {
    const { content } = setup();
    const late = new Subject<Category[]>();
    content.setChannel('fa');
    content.follow(late).subscribe();
    content.reset();
    late.next(TREE);
    expect(content.channel()).toBeNull();
    expect(content.of(asset('a', 'T', { categoryId: 'drama' }))).toBeNull();
  });

  it('marks the text, and follows what becomes known', () => {
    const { content, categories } = setup();
    const fixture = TestBed.createComponent(Host);
    const el = fixture.nativeElement as HTMLElement;
    const lang = (tag: string) => {
      fixture.detectChanges();
      return el.querySelector(tag)!.getAttribute('lang');
    };
    expect([lang('b'), lang('i')]).toEqual([null, null]);
    content.setChannel('ar');
    expect([lang('b'), lang('i')]).toEqual([null, 'ar']);

    fixture.componentInstance.source.set(asset('a', 'T', { categoryId: 'series' }));
    expect(lang('b')).toBe('ar');
    categories.lists[0]!.result.next(TREE);
    expect(lang('b')).toBe('fa');
  });

  it('reads the tree once, the deprecated too, and only for a text nothing nearer answers', () => {
    const { categories, content } = setup();
    const fixture = TestBed.createComponent(Host);
    const show = (source: ContentSource) => {
      fixture.componentInstance.source.set(source);
      fixture.detectChanges();
    };
    show('');
    show('fa');
    show(asset('a', 'T'));
    show(asset('a', 'T', { categoryId: 'series', textLanguage: 'fa' }));
    expect(categories.lists).toHaveLength(0);
    show(asset('a', 'T', { categoryId: 'series' }));
    show(asset('b', 'T', { categoryId: 'news' }));
    expect(categories.lists.map((l) => l.deprecated)).toEqual([true]);

    // Another channel has a tree of its own.
    content.reset();
    show(asset('c', 'T', { categoryId: 'x' }));
    expect(categories.lists).toHaveLength(2);
  });

  it('asks for no tree somebody reads already, nor one this person may not read', () => {
    const reading = setup();
    reading.content.follow(new Subject<Category[]>()).subscribe();
    reading.content.need(asset('a', 'T', { categoryId: 'series' }));
    expect(reading.categories.lists).toHaveLength(0);

    const barred = setup(['news:read']);
    barred.content.need(asset('a', 'T', { categoryId: 'series' }));
    expect(barred.categories.lists).toHaveLength(0);
  });
});

describe('the languages to choose from', () => {
  it('are tags as BCP 47 writes them, each once, each with a name in every language of Studio’s', () => {
    expect(new Set(LANGUAGE_TAGS).size).toBe(LANGUAGE_TAGS.length);
    for (const tag of LANGUAGE_TAGS) {
      expect(Intl.getCanonicalLocales(tag), tag).toEqual([tag]);
      for (const locale of ['en-US', 'ar-AE', 'fa-IR']) {
        expect(languageName(tag, locale), `${tag} in ${locale}`).not.toBe(tag);
      }
    }
  });

  it('read in the reader’s language, in its alphabet’s order', () => {
    expect(languageName('fa', 'en-US')).toBe('Persian');
    expect(languageName('fa', 'fa-IR')).toBe('فارسی');
    const names = languageOptions('fa-IR').map((o) => o.name);
    expect(names).toEqual([...names].sort(new Intl.Collator('fa-IR').compare));
  });

  it('one with no name in the reader’s language is called what English calls it', () => {
    const none = new Intl.DisplayNames(['gv'], { type: 'language', fallback: 'none' });
    expect(none.of('bo'), 'Manx has no name for it').toBeUndefined();
    expect(languageName('bo', 'gv')).toBe('Tibetan');
  });

  it('one the browser cannot name at all is not offered — unless it is the one set', () => {
    // Node knows them all; Chromium leaves 48 of the list out.
    const known = Intl.DisplayNames;
    const browser = vi.spyOn(Intl, 'DisplayNames').mockImplementation(function (locales, options) {
      const names = new known(locales, options);
      const of = (tag: string) => (tag === 'bo' ? undefined : names.of(tag));
      return { of } as Intl.DisplayNames;
    });
    const tags = (current?: string) => languageOptions('en-US', current).map((o) => o.tag);
    expect(tags()).not.toContain('bo');
    expect(tags()).toContain('fa');
    expect(languageOptions('en-US', 'bo').find((o) => o.tag === 'bo')?.name).toBe('bo');
    browser.mockRestore();
  });

  it('keep a tag that is not listed, and one that is no tag at all', () => {
    expect(languageOptions('en-US', 'de-AT').find((o) => o.tag === 'de-AT')?.name).toBe(
      'Austrian German',
    );
    expect(languageOptions('en-US', 'x_y').find((o) => o.tag === 'x_y')?.name).toBe('x_y');
    expect(languageOptions('en-US', 'fa')).toHaveLength(LANGUAGE_TAGS.length);
  });
});

// A service's refusal in the reader's language (EP-45.12): what the matcher makes of a sentence,
// what the interceptor passes on, and the catalogues themselves. That every refusal in the services'
// source has a translation is `npm run refusals:check`, which uses this same matcher.

import {
  HttpClient,
  HttpErrorResponse,
  provideHttpClient,
  withInterceptors,
} from '@angular/common/http';
import { HttpTestingController, provideHttpClientTesting } from '@angular/common/http/testing';
import { Component, signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { beforeEach, describe, expect, it } from 'vitest';
import arabic from '../../locales/refusals/ar-AE.json';
import persian from '../../locales/refusals/fa-IR.json';
import { ContentLanguage } from './content-language.ts';
import { errorReferenceInterceptor, ErrorReferenceStore } from './error-reference.ts';
import { LocaleService, type Locale } from './locale.service.ts';
import { rulesIn, Translator, type Catalogue } from './refusals.model.ts';
import { asSaid, refusalInterceptor, rulesOf, wordsOf } from './refusals.ts';
import { ServiceWords } from './service-words.component.ts';

/** The marks that keep a name or an id apart from the sentence around it. */
const bare = (text: string | null | undefined): string =>
  (text ?? '').replace(/[\u2066-\u2069]/g, '');

const CATALOGUE: Catalogue = {
  codes: { CONFLICT: 'تعارض', VALIDATION: 'نادرست', OTHER: 'نشد', WORDS: 'متن در نوار وضعیت.' },
  words: { title: 'عنوان', 'video.width': 'عرض تصویر', draft: 'پیش‌نویس' },
  rules: {
    'is required': 'لازم است',
    'must be at most {n} characters': 'حداکثر {n} نویسه',
  },
  sentences: {
    'schedule {id}': 'برنامهٔ {id} پیدا نشد',
    'schedule {id} is {state}': 'برنامهٔ {id} در وضعیت {state} است',
    '{permission} required': 'مجوز {permission} لازم است',
    '{name} already exists': '{name} از پیش هست',
    'a profile named {name} already exists': 'نمایهٔ {name} از پیش هست',
    'not used since {when}': 'از {when} استفاده نشده',
    'story {name}: {reason}': 'خبر {name}: {reason}',
    'it changed; retry': 'عوض شد، دوباره',
    'ffmpeg exited {id}: {cause}': 'ffmpeg با کد {id} پایان یافت: {cause}',
  },
};

describe('the matcher', () => {
  const t = new Translator(CATALOGUE, 'fa-IR');

  it('says a whole sentence, its numbers in the reader’s digits and its ids kept apart', () => {
    expect(t.say('schedule 01K0 is draft')).toBe('برنامهٔ \u206601K0\u2069 در وضعیت پیش‌نویس است');
    expect(bare(t.say('a profile named Main air already exists'))).toBe(
      'نمایهٔ Main air از پیش هست',
    );
    expect(t.say('title must be at most 1200 characters')).toBe('عنوان: حداکثر ۱٬۲۰۰ نویسه');
  });

  it('a rule is said of the field it starts with, by the field’s name where there is one', () => {
    expect(t.say('title is required')).toBe('عنوان: لازم است');
    expect(t.say('video.width: is required')).toBe('عرض تصویر: لازم است');
    expect(t.say('zone is required')).toBe('\u2066zone\u2069: لازم است');
    expect(t.say('is required')).toBe('لازم است');
    // Only a rule is: “title” is not the field of whatever sentence follows it.
    expect(t.say('title schedule 01K0')).toBeNull();
    expect(bare(t.say('title: schedule 01K0'))).toBe('عنوان: برنامهٔ 01K0 پیدا نشد');
  });

  it('the sentence with the most words of its own wins', () => {
    expect(bare(t.say('a profile named Main already exists'))).toBe('نمایهٔ Main از پیش هست');
    expect(bare(t.say('Main already exists'))).toBe('Main از پیش هست');
  });

  it('a permission is not any word before “required”', () => {
    expect(bare(t.say('asset:read required'))).toBe('مجوز asset:read لازم است');
    expect(t.say('title required')).toBeNull();
  });

  it('every reason of several, and a reason inside another', () => {
    expect(t.say('title is required; schedule 01K0 is draft')).toBe(
      'عنوان: لازم است؛ برنامهٔ \u206601K0\u2069 در وضعیت پیش‌نویس است',
    );
    expect(bare(t.say('story Budget: title is required'))).toBe('خبر Budget: عنوان: لازم است');
  });

  it('a date alone is that day, with no time', () => {
    expect(bare(t.say('not used since 2027-01-02'))).toBe('از ۱۲ دی ۱۴۰۵ استفاده نشده');
  });

  it('is null for a sentence with any part it does not know', () => {
    expect(t.say('the moon is full')).toBeNull();
    expect(t.say('title is required; the moon is full')).toBeNull();
    expect(t.say('story Budget: the moon is full')).toBeNull();
  });

  it('a tool’s own output is quoted in the sentence, unless the platform knows it', () => {
    expect(bare(t.say('ffmpeg exited 1: Invalid data; moov atom not found'))).toBe(
      'ffmpeg با کد 1 پایان یافت: Invalid data; moov atom not found',
    );
    expect(bare(t.say('ffmpeg exited 1: title is required'))).toBe(
      'ffmpeg با کد 1 پایان یافت: عنوان: لازم است',
    );
  });

  it('explains such a one by what it knows, and by the kind of problem it is', () => {
    expect(t.explain('title is required; the moon is full', 'VALIDATION')).toEqual({
      text: 'عنوان: لازم است؛ نادرست',
      complete: false,
    });
    expect(t.explain('the moon is full', 'TEAPOT')).toEqual({ text: 'نشد', complete: false });
  });

  it('a sentence with “; ” of its own is one reason', () => {
    expect(t.reasons('it changed; retry')).toEqual(['it changed; retry']);
    expect(t.reasons('title is required; video.width is required')).toHaveLength(2);
  });
});

describe('a refused request', () => {
  const locale = signal<Locale>('fa-IR');
  const ID = '01K8ZQ0A1B2C3D4E5F6G7H8J9K';
  const turn = () => new Promise((resolve) => setTimeout(resolve, 0));

  const problem = (message: string, more: object = {}) => ({
    type: 'about:blank',
    title: 'Conflict',
    status: 409,
    detail: message,
    instance: '/api/v1/x',
    code: 'CONFLICT',
    message,
    correlationId: ID,
    ...more,
  });

  beforeEach(() => {
    locale.set('fa-IR');
    TestBed.resetTestingModule();
    TestBed.configureTestingModule({
      providers: [
        provideHttpClient(withInterceptors([refusalInterceptor, errorReferenceInterceptor])),
        provideHttpClientTesting(),
        { provide: LocaleService, useValue: { locale, t: (k: string) => k } },
      ],
    });
  });

  /** Sends one, refuses it with `body`, and serves (or fails) the catalogue when it is asked for. */
  async function refuse(
    body: object | string | null,
    options: { status?: number; catalogue?: object | null } = {},
  ): Promise<HttpErrorResponse> {
    const http = TestBed.inject(HttpTestingController);
    let failed: HttpErrorResponse | undefined;
    TestBed.inject(HttpClient)
      .put('/api/v1/x', {})
      .subscribe({ error: (err: HttpErrorResponse) => (failed = err) });
    http
      .expectOne('/api/v1/x')
      .flush(body, { status: options.status ?? 409, statusText: 'Conflict' });
    const { catalogue = CATALOGUE } = options;
    for (const asked of http.match((r) => r.url.startsWith('/locales/refusals/'))) {
      if (catalogue) asked.flush(catalogue);
      else asked.flush('missing', { status: 404, statusText: 'Not Found' });
    }
    await turn();
    http.verify();
    expect(failed).toBeInstanceOf(HttpErrorResponse);
    return failed!;
  }

  it('reaches the screen in the reader’s language, and the service’s words stay beside it', async () => {
    const err = await refuse(problem('schedule 01K0 is draft'));
    expect(bare(err.error.message)).toBe('برنامهٔ 01K0 در وضعیت پیش‌نویس است');
    expect(err.error.detail).toBe(err.error.message);
    expect(err.status).toBe(409);
    expect(err.error.code).toBe('CONFLICT');
    expect(wordsOf(err)).toBe('schedule 01K0 is draft');
    expect(TestBed.inject(ErrorReferenceStore).last()?.words).toBeUndefined();
  });

  it('is the service’s own in an English Studio, with no catalogue asked for', async () => {
    locale.set('en-GB');
    const body = problem('schedule 01K0 is draft', { details: { version: 4 } });
    const err = await refuse(body);
    expect(err.error).toEqual(body);
    expect(wordsOf(err)).toBe('schedule 01K0 is draft');
  });

  it('reads each language’s catalogue once, when it is first needed', async () => {
    const http = TestBed.inject(HttpTestingController);
    await refuse(problem('schedule 01K0'));
    TestBed.inject(HttpClient)
      .get('/api/v1/y')
      .subscribe({ error: () => undefined });
    http.expectOne('/api/v1/y').flush(problem('schedule 01K0'), { status: 404, statusText: 'x' });
    await turn();
    http.expectNone('/locales/refusals/fa-IR.json');
    locale.set('ar-AE');
    TestBed.inject(HttpClient)
      .get('/api/v1/y')
      .subscribe({ error: () => undefined });
    http.expectOne('/api/v1/y').flush(problem('schedule 01K0'), { status: 404, statusText: 'x' });
    http.expectOne('/locales/refusals/ar-AE.json').flush(CATALOGUE);
  });

  it('what it cannot translate is explained, and the status bar is given the words', async () => {
    const err = await refuse(problem('the moon is full'));
    expect(err.error.message).toBe('تعارض متن در نوار وضعیت.');
    expect(TestBed.inject(ErrorReferenceStore).last()?.words).toBe('the moon is full');
  });

  it('does not point to words that are kept nowhere', async () => {
    const err = await refuse(problem('the moon is full', { correlationId: undefined }));
    expect(err.error.message).toBe('تعارض');
  });

  it('each reason keeps the words a form places it by', async () => {
    const err = await refuse(problem('title is required; video.width is required'), {
      status: 422,
    });
    expect(rulesOf(err, 'x')).toEqual([
      { words: 'title is required', text: 'عنوان: لازم است' },
      { words: 'video.width is required', text: 'عرض تصویر: لازم است' },
    ]);
  });

  it('the problems it lists are translated, their paths kept, and given back as said', async () => {
    const issues = [
      { path: 'title', message: 'is required' },
      { path: 'x', message: 'the moon is full' },
    ];
    const err = await refuse(problem('title is required', { details: { issues, version: 3 } }));
    const shown = err.error.details.issues;
    expect(shown[0]).toEqual({ path: 'title', message: 'لازم است', words: 'is required' });
    expect(shown[1].message).toBe('تعارض');
    expect(err.error.details.version).toBe(3);
    expect(asSaid<{ message: string }>(shown).map((i) => i.message)).toEqual([
      'is required',
      'the moon is full',
    ]);
    expect(TestBed.inject(ErrorReferenceStore).last()?.words).toBe('the moon is full');
  });

  it('goes on as it is when the catalogue cannot be read, which the next one tries again', async () => {
    const first = await refuse(problem('schedule 01K0'), { catalogue: null });
    expect(first.error.message).toBe('schedule 01K0');
    const second = await refuse(problem('schedule 01K0'));
    expect(bare(second.error.message)).toBe('برنامهٔ 01K0 پیدا نشد');
  });

  it('leaves alone what is not a problem document: a proxy’s page, a dropped connection', async () => {
    expect((await refuse('<html>', { status: 502 })).error).toBe('<html>');
    expect((await refuse(null, { status: 502 })).error).toBeNull();
    expect((await refuse({ error: 'no' }, { status: 400 })).error).toEqual({ error: 'no' });
  });

  it('a failure with no reason has the screen’s own to give', () => {
    expect(rulesOf(new HttpErrorResponse({ status: 0 }), 'not saved')).toEqual([
      { words: 'not saved', text: 'not saved' },
    ]);
    expect(rulesOf(null, 'not saved')).toHaveLength(1);
    expect(rulesIn('a; b')).toHaveLength(2);
  });

  describe('what a service wrote down (atlasWords)', () => {
    @Component({ imports: [ServiceWords], template: `<p [atlasWords]="words()"></p>` })
    class Host {
      readonly words = signal<string | undefined>('schedule 01K0 is draft');
    }

    it('is in the reader’s language once the catalogue is here, and marked English until then', async () => {
      const fixture = TestBed.createComponent(Host);
      const p = fixture.nativeElement.querySelector('p') as HTMLElement;
      fixture.detectChanges();
      expect(p.textContent).toBe('schedule 01K0 is draft');
      expect([p.lang, p.dir]).toEqual(['en', 'ltr']);
      TestBed.inject(HttpTestingController)
        .expectOne('/locales/refusals/fa-IR.json')
        .flush(CATALOGUE);
      await turn();
      fixture.detectChanges();
      expect(bare(p.textContent)).toBe('برنامهٔ 01K0 در وضعیت پیش‌نویس است');
      expect(p.hasAttribute('lang') || p.hasAttribute('dir')).toBe(false);

      fixture.componentInstance.words.set('the moon is full');
      fixture.detectChanges();
      expect(p.textContent).toBe('the moon is full');
      expect(p.lang).toBe('en');

      fixture.componentInstance.words.set(undefined);
      fixture.detectChanges();
      expect(p.textContent).toBe('');
      expect(p.hasAttribute('lang')).toBe(false);
    });

    it('may be a person’s own, which is never called English; and ids in it get their names', async () => {
      @Component({
        imports: [ServiceWords],
        template: `<p [atlasWords]="words()" orPerson [naming]="naming"></p>`,
      })
      class Job {
        readonly words = signal('صدا ندارد');
        readonly naming = (text: string) => text.replace('01K0', 'Evening news');
      }
      TestBed.overrideProvider(ContentLanguage, { useValue: { of: () => 'ar' } });
      const fixture = TestBed.createComponent(Job);
      fixture.detectChanges();
      TestBed.inject(HttpTestingController)
        .expectOne('/locales/refusals/fa-IR.json')
        .flush(CATALOGUE);
      await turn();
      fixture.detectChanges();
      const p = fixture.nativeElement.querySelector('p') as HTMLElement;
      expect([p.textContent, p.lang, p.dir]).toEqual(['صدا ندارد', 'ar', 'auto']);

      fixture.componentInstance.words.set('schedule 01K0 is draft');
      fixture.detectChanges();
      expect(bare(p.textContent)).toBe('برنامهٔ Evening news در وضعیت پیش‌نویس است');
      expect(p.hasAttribute('lang') || p.hasAttribute('dir')).toBe(false);
    });

    it('is as it was written in an English Studio, unmarked, with nothing read', () => {
      locale.set('en-US');
      const fixture = TestBed.createComponent(Host);
      fixture.detectChanges();
      const p = fixture.nativeElement.querySelector('p') as HTMLElement;
      expect(p.textContent).toBe('schedule 01K0 is draft');
      expect(p.hasAttribute('lang')).toBe(false);
      TestBed.inject(HttpTestingController).expectNone('/locales/refusals/en-US.json');
    });
  });
});

describe('the catalogues', () => {
  const holes = (text: string) => [...new Set(text.match(/\{\w+\}/g))].sort();
  const all = { 'ar-AE': arabic as Catalogue, 'fa-IR': persian as Catalogue };

  it('say the same sentences, in the same order', () => {
    for (const part of ['codes', 'words', 'rules', 'sentences'] as const) {
      expect(Object.keys(persian[part]), part).toEqual(Object.keys(arabic[part]));
    }
  });

  for (const [locale, catalogue] of Object.entries(all)) {
    it(`${locale} invents no placeholder, drops no reason, and leaves nothing blank`, () => {
      const entries = Object.entries({ ...catalogue.rules, ...catalogue.sentences });
      for (const [from, to] of entries) {
        expect(to.trim(), from).not.toBe('');
        for (const hole of holes(to)) expect(holes(from), from).toContain(hole);
        for (const hole of holes(from).filter((h) => /^.(reason|cause)/.test(h))) {
          expect(holes(to), from).toContain(hole);
        }
      }
    });

    it(`${locale} has a sentence for every problem code`, () => {
      for (const code of [
        'VALIDATION',
        'UNAUTHORIZED',
        'FORBIDDEN',
        'NOT_FOUND',
        'CONFLICT',
        'PAYLOAD_TOO_LARGE',
        'RATE_LIMITED',
        'UNAVAILABLE',
        'INTERNAL',
        'OTHER',
        'WORDS',
      ]) {
        expect(catalogue.codes[code], code).toBeTruthy();
      }
    });
  }
});

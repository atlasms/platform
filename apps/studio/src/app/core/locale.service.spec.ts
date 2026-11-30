// The locale service: a locale is laid over English, so an untranslated key reads in English;
// Persian and Arabic turn the document right-to-left; a stored locale that is not one is ignored.

import { provideHttpClient } from '@angular/common/http';
import { HttpTestingController, provideHttpClientTesting } from '@angular/common/http/testing';
import { TestBed } from '@angular/core/testing';
import { beforeEach, describe, expect, it } from 'vitest';
import { contentLanguage, isLocale, LocaleService } from './locale.service.ts';

const EN = {
  auth: { signIn: 'Sign in', signOut: 'Sign out' },
  transfers: { minimize: 'Minimize' },
};

function setup(stored?: string) {
  localStorage.clear();
  if (stored !== undefined) localStorage.setItem('atlas.locale', stored);
  TestBed.configureTestingModule({ providers: [provideHttpClient(), provideHttpClientTesting()] });
  const service = TestBed.inject(LocaleService);
  const http = TestBed.inject(HttpTestingController);
  return { service, http };
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

describe('LocaleService', () => {
  beforeEach(() => TestBed.resetTestingModule());

  it('lays a locale over English: what it does not translate reads in English, never as a key', async () => {
    const { service, http } = setup();
    http.expectOne('/locales/en.json').flush(EN);
    await settle();
    expect(service.t('auth.signIn')).toBe('Sign in');

    const switching = service.setLocale('fa');
    await settle();
    http.expectOne('/locales/fa.json').flush({ auth: { signIn: 'ورود' } });
    await switching;
    expect(service.t('auth.signIn')).toBe('ورود');
    expect(service.t('auth.signOut')).toBe('Sign out');
    expect(service.t('no.such.key')).toBe('no.such.key');
    expect(document.documentElement.dir).toBe('rtl');
    expect(document.documentElement.lang).toBe('fa');
    // English is fetched once, not again per switch.
    http.verify();
  });

  it('en-GB is English with British wording, left to right', async () => {
    const { service, http } = setup();
    http.expectOne('/locales/en.json').flush(EN);
    await settle();
    const switching = service.setLocale('en-GB');
    await settle();
    http.expectOne('/locales/en-GB.json').flush({ transfers: { minimize: 'Minimise' } });
    await switching;
    expect(service.t('transfers.minimize')).toBe('Minimise');
    expect(service.t('auth.signIn')).toBe('Sign in');
    expect(document.documentElement.dir).toBe('ltr');
    expect(document.documentElement.lang).toBe('en-GB');
    expect(localStorage.getItem('atlas.locale')).toBe('en-GB');
  });

  it('restores a stored locale, and ignores one that is not a locale', async () => {
    const restored = setup('ar');
    expect(restored.service.locale()).toBe('ar');
    TestBed.resetTestingModule();
    const ignored = setup('klingon');
    expect(ignored.service.locale()).toBe('en');
  });

  it('a missing locale file falls back to English rather than to keys', async () => {
    const { service, http } = setup();
    http.expectOne('/locales/en.json').flush(EN);
    await settle();
    const switching = service.setLocale('fa');
    await settle();
    http.expectOne('/locales/fa.json').flush('gone', { status: 404, statusText: 'Not Found' });
    await switching;
    expect(service.t('auth.signIn')).toBe('Sign in');
  });

  it('knows its locales, and the language content labels are keyed by', () => {
    expect(['en', 'en-GB', 'ar', 'fa'].every(isLocale)).toBe(true);
    expect(isLocale('en-US')).toBe(false);
    expect(contentLanguage('en-GB')).toBe('en');
    expect(contentLanguage('fa')).toBe('fa');
  });
});

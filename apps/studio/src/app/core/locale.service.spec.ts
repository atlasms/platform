// The locale service: a locale is laid over English, so an untranslated key reads in English;
// Persian and Arabic turn the document right-to-left; a stored locale that is not one is ignored.

import { provideHttpClient } from '@angular/common/http';
import { HttpTestingController, provideHttpClientTesting } from '@angular/common/http/testing';
import { TestBed } from '@angular/core/testing';
import { beforeEach, describe, expect, it } from 'vitest';
import { contentLanguage, isLocale, LocaleService, storedLocale } from './locale.service.ts';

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
    http.expectOne('/locales/en-US.json').flush(EN);
    await settle();
    expect(service.t('auth.signIn')).toBe('Sign in');

    const switching = service.setLocale('fa-IR');
    await settle();
    http.expectOne('/locales/fa-IR.json').flush({ auth: { signIn: 'ورود' } });
    await switching;
    expect(service.t('auth.signIn')).toBe('ورود');
    expect(service.t('auth.signOut')).toBe('Sign out');
    expect(service.t('no.such.key')).toBe('no.such.key');
    expect(document.documentElement.dir).toBe('rtl');
    expect(document.documentElement.lang).toBe('fa-IR');
    // English is fetched once, not again per switch.
    http.verify();
  });

  it('reads a key that holds dots of its own — a notification type is named by its event', async () => {
    const { service, http } = setup();
    http.expectOne('/locales/en-US.json').flush({
      inboxPanel: { type: { 'asset.approved': 'An asset I created is approved', alert: 'Alerts' } },
      a: { b: { c: 'nested' }, 'b.c': 'flat' },
    });
    await settle();
    expect(service.t('inboxPanel.type.asset.approved')).toBe('An asset I created is approved');
    expect(service.t('inboxPanel.type.alert')).toBe('Alerts');
    // The longest key that exists is taken first.
    expect(service.t('a.b.c')).toBe('flat');
    expect(service.t('inboxPanel.type.task.escalated')).toBe('inboxPanel.type.task.escalated');
  });

  it('en-GB is English with British wording, left to right', async () => {
    const { service, http } = setup();
    http.expectOne('/locales/en-US.json').flush(EN);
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
    const restored = setup('ar-AE');
    expect(restored.service.locale()).toBe('ar-AE');
    TestBed.resetTestingModule();
    const ignored = setup('klingon');
    expect(ignored.service.locale()).toBe('en-US');
  });

  it('reads a bare language stored before the codes carried a region as that language', () => {
    for (const [old, now] of [
      ['en', 'en-US'],
      ['ar', 'ar-AE'],
      ['fa', 'fa-IR'],
    ] as const) {
      TestBed.resetTestingModule();
      expect(setup(old).service.locale()).toBe(now);
    }
  });

  it('a missing locale file falls back to English rather than to keys', async () => {
    const { service, http } = setup();
    http.expectOne('/locales/en-US.json').flush(EN);
    await settle();
    const switching = service.setLocale('fa-IR');
    await settle();
    http.expectOne('/locales/fa-IR.json').flush('gone', { status: 404, statusText: 'Not Found' });
    await switching;
    expect(service.t('auth.signIn')).toBe('Sign in');
  });

  it('knows its locales, and the language content labels are keyed by', () => {
    expect(['en-US', 'en-GB', 'ar-AE', 'fa-IR'].every(isLocale)).toBe(true);
    expect(['en', 'ar', 'fa', 'fa-AF'].some(isLocale)).toBe(false);
    expect(storedLocale('fa-AF')).toBeUndefined();
    expect(contentLanguage('en-GB')).toBe('en');
    expect(contentLanguage('fa-IR')).toBe('fa');
  });
});

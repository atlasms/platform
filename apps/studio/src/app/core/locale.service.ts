import { inject, Injectable, signal, computed, effect } from '@angular/core';
import { DOCUMENT } from '@angular/common';
import { HttpClient } from '@angular/common/http';
import { firstValueFrom } from 'rxjs';

/**
 * The interface languages, in the order the pickers offer them. `name` is the language's own name
 * (a reader picks the language they can read, so it is never translated).
 *
 * English is the BASE: every other locale is loaded over it, so a key a locale has not translated
 * yet reads in English rather than as the raw key. That is also what makes `en-GB` small — it is
 * only the British spellings and wordings (programme, licence, minimise), not a second copy.
 */
export const LOCALES = [
  { code: 'en', name: 'English (US)', dir: 'ltr' },
  { code: 'en-GB', name: 'English (UK)', dir: 'ltr' },
  { code: 'ar', name: 'العربية', dir: 'rtl' },
  { code: 'fa', name: 'فارسی', dir: 'rtl' },
] as const;

export type Locale = (typeof LOCALES)[number]['code'];
type Direction = 'ltr' | 'rtl';

/** Is this one of Studio's interface languages? (A stored or picked value is input.) */
export function isLocale(value: unknown): value is Locale {
  return LOCALES.some((l) => l.code === value);
}

/**
 * The language a locale's CONTENT labels are keyed by — category and term labels, notification
 * titles — which are written per language, not per regional variant: `en-GB` reads `en` labels.
 */
export function contentLanguage(locale: Locale): string {
  return locale.split('-')[0]!;
}

interface Translations {
  [key: string]: string | Translations;
}

/**
 * Locale + RTL service (EP-11.6).
 *
 * - Loads translation JSON from `/locales/<locale>.json` at runtime, over `/locales/en.json`.
 * - Persists the chosen locale to localStorage so it survives reloads.
 * - Applies `dir="rtl"` + `lang` on `<html>` when Arabic or Persian (any RTL locale) is active.
 * - Provides a flat `t(key)` function for templates: `t('mediaPanel.search')`.
 *
 * The JSON files are flat-ish (nested objects allowed); `t()` walks the dot path.
 */
@Injectable({ providedIn: 'root' })
export class LocaleService {
  private readonly http = inject(HttpClient);
  private readonly doc = inject(DOCUMENT);

  private readonly _locale = signal<Locale>('en');
  private readonly _translations = signal<Translations>({});
  private readonly _loading = signal(false);
  /** English, fetched once: the base every other locale is laid over. */
  private base: Promise<Translations> | undefined;

  readonly locale = this._locale.asReadonly();
  readonly direction = computed<Direction>(
    () => LOCALES.find((l) => l.code === this._locale())?.dir ?? 'ltr',
  );
  readonly loading = this._loading.asReadonly();

  constructor() {
    // Restore from localStorage on bootstrap
    const saved = this.doc.defaultView?.localStorage?.getItem('atlas.locale');
    if (isLocale(saved)) this._locale.set(saved);
    // Apply direction whenever locale changes
    effect(() => {
      const html = this.doc.documentElement;
      html.dir = this.direction();
      html.lang = this._locale();
    });
    // Load initial translations
    void this.load(this._locale());
  }

  /** Switch locale and load its translations. */
  async setLocale(locale: Locale): Promise<void> {
    if (locale === this._locale()) return;
    this._locale.set(locale);
    this.doc.defaultView?.localStorage?.setItem('atlas.locale', locale);
    await this.load(locale);
  }

  /** Translate a dot-notation key, e.g. `t('mediaPanel.search')`. */
  t(key: string): string {
    const parts = key.split('.');
    let current: unknown = this._translations();
    for (const part of parts) {
      if (typeof current === 'object' && current !== null && part in current) {
        current = (current as Record<string, unknown>)[part];
      } else {
        return key; // fallback to key itself
      }
    }
    return typeof current === 'string' ? current : key;
  }

  /** Load a locale's translations, laid over English. */
  private async load(locale: Locale): Promise<void> {
    this._loading.set(true);
    try {
      const base = await this.english();
      const own = locale === 'en' ? {} : await this.fetch(locale);
      // A switch while this was loading: the later call owns the result.
      if (locale === this._locale()) this._translations.set(overlay(base, own));
    } finally {
      this._loading.set(false);
    }
  }

  private english(): Promise<Translations> {
    // A failed fetch is not cached: the next switch tries again.
    this.base ??= this.fetch('en').then((t) => {
      if (Object.keys(t).length === 0) this.base = undefined;
      return t;
    });
    return this.base;
  }

  /** One locale file — or nothing, so templates fall back rather than break. */
  private async fetch(locale: Locale): Promise<Translations> {
    try {
      return await firstValueFrom(this.http.get<Translations>(`/locales/${locale}.json`));
    } catch {
      return {};
    }
  }
}

/** `own` over `base`, key by key, at every depth. */
function overlay(base: Translations, own: Translations): Translations {
  const out: Translations = { ...base };
  for (const [key, value] of Object.entries(own)) {
    const under = out[key];
    out[key] =
      typeof value === 'object' && typeof under === 'object' ? overlay(under, value) : value;
  }
  return out;
}

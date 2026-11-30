// Every interface language says everything English says — the same keys, every value a non-empty
// string, every {placeholder} kept — and `en-GB` only re-words keys English has.
//
// English is the base each locale is laid over (LocaleService), so a key missing from Arabic or
// Persian would not show the raw key: it would quietly read in English. That fallback is for a
// release in a hurry, not a licence to leave translations out — so a missing key fails here.

import { describe, expect, it } from 'vitest';
import ar from '../../locales/ar-AE.json';
import enGB from '../../locales/en-GB.json';
import en from '../../locales/en-US.json';
import fa from '../../locales/fa-IR.json';
import { LOCALES } from './locale.service.ts';

type Tree = { [key: string]: string | Tree };

function flatten(tree: Tree, prefix = ''): Map<string, string> {
  const out = new Map<string, string>();
  for (const [key, value] of Object.entries(tree)) {
    const path = prefix ? `${prefix}.${key}` : key;
    if (typeof value === 'string') out.set(path, value);
    else for (const [k, v] of flatten(value, path)) out.set(k, v);
  }
  return out;
}

const placeholders = (text: string): string[] =>
  [...text.matchAll(/\{(\w+)\}/g)].map((m) => m[1]!).sort();

const english = flatten(en as Tree);

describe('locales', () => {
  // The imports above are by code, so a LOCALES entry and its file cannot drift apart unnoticed.
  it('offers exactly the four, each named by its language-region code', () => {
    expect(LOCALES.map((l) => l.code)).toEqual(['en-US', 'en-GB', 'ar-AE', 'fa-IR']);
    expect(LOCALES.filter((l) => l.dir === 'rtl').map((l) => l.code)).toEqual(['ar-AE', 'fa-IR']);
  });

  for (const [code, file] of [
    ['ar-AE', ar],
    ['fa-IR', fa],
  ] as const) {
    it(`${code} translates every English key, and nothing English does not have`, () => {
      const own = flatten(file as Tree);
      const missing = [...english.keys()].filter((k) => !own.has(k));
      const extra = [...own.keys()].filter((k) => !english.has(k));
      expect(missing, `missing in ${code}`).toEqual([]);
      expect(extra, `not in en`).toEqual([]);
    });

    it(`${code} keeps every placeholder and leaves nothing empty`, () => {
      const own = flatten(file as Tree);
      for (const [key, text] of english) {
        const translated = own.get(key) ?? '';
        expect(translated.trim(), `${code}: ${key} is empty`).not.toBe('');
        expect(placeholders(translated), `${code}: ${key}`).toEqual(placeholders(text));
      }
    });
  }

  it('en-GB only re-words keys English has, and says them differently', () => {
    const own = flatten(enGB as Tree);
    expect(own.size).toBeGreaterThan(0);
    for (const [key, text] of own) {
      expect(english.has(key), `en-GB: ${key} is not an English key`).toBe(true);
      expect(text, `en-GB: ${key} is the same as English`).not.toBe(english.get(key));
      expect(placeholders(text), key).toEqual(placeholders(english.get(key)!));
    }
  });
});

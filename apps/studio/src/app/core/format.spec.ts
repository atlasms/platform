import { describe, expect, it } from 'vitest';
import { fill, formatNumber, formatWhen } from './format.ts';

describe('format (EP-45.6): each locale its own calendar and digits', () => {
  it('Persian is the Solar Hijri calendar in Persian digits; Arabic (UAE) the Gregorian in Western', () => {
    expect(formatWhen('fa-IR', '2026-12-26', 'date')).toBe('۵ دی ۱۴۰۵');
    expect(formatWhen('ar-AE', '2026-12-26', 'date')).toContain('2026');
    expect(formatWhen('en-US', '2026-12-26', 'date')).toBe('Dec 26, 2026');
  });

  it('a broadcast day is that day in every time zone, not midnight UTC moved', () => {
    expect(formatWhen('en-US', '2026-01-01', 'date')).toBe('Jan 1, 2026');
  });

  it('nothing is empty, and what is not a moment is shown as given', () => {
    expect(formatWhen('fa-IR', undefined)).toBe('');
    expect(formatWhen('fa-IR', 'soon')).toBe('soon');
  });

  it('numbers take the locale’s digits — in a sentence too', () => {
    expect(formatNumber('fa-IR', 1234)).toBe('۱٬۲۳۴');
    expect(formatNumber('ar-AE', 1234)).toBe('1,234');
    expect(fill('{n} از {total}', { n: 3, total: 10 }, 'fa-IR')).toBe('۳ از ۱۰');
    expect(fill('{name} ({n})', { name: 'News 24', n: 2 }, 'en-US')).toBe('News 24 (2)');
    expect(fill('{n} of {missing}', { n: 1 }, 'en-US')).toBe('1 of {missing}');
  });
});

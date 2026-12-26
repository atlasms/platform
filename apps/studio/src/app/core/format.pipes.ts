import { Pipe, inject, type PipeTransform } from '@angular/core';
import { LocaleService } from './locale.service.ts';
import { formatNumber, formatWhen, type WhenStyle } from './format.ts';

/**
 * `{{ n | num }}` — a number in the person's digits (EP-45.6): `۱۲۳` in Persian, `123` in Arabic
 * (UAE) and English. `{{ p | num: 'percent' }}` is a percentage given as 0–100: `۴۵٪`.
 *
 * Impure, so a change of language re-renders it: the locale is a signal read while the template
 * runs, which marks the view when it changes, and a pure pipe would keep its last answer.
 */
@Pipe({ name: 'num', pure: false })
export class Num implements PipeTransform {
  private readonly locale = inject(LocaleService);

  transform(value: number | null | undefined, style?: 'percent'): string {
    if (value === null || value === undefined || Number.isNaN(value)) return '';
    return style === 'percent'
      ? formatNumber(this.locale.locale(), value / 100, { style: 'percent' })
      : formatNumber(this.locale.locale(), value);
  }
}

/**
 * `{{ iso | when }}` — a moment in the person's calendar and digits (EP-45.6): Solar Hijri in
 * Persian, Gregorian in Arabic (UAE) and English. `{{ iso | when: 'date' }}`, `'time'`, … for less.
 */
@Pipe({ name: 'when', pure: false })
export class When implements PipeTransform {
  private readonly locale = inject(LocaleService);

  transform(iso: string | null | undefined, style: WhenStyle = 'dateTime'): string {
    return formatWhen(this.locale.locale(), iso, style);
  }
}

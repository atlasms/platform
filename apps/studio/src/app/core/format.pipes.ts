import { Pipe, inject, type PipeTransform } from '@angular/core';
import { LocaleService, contentLanguage } from './locale.service.ts';
import { MediaTypesStore } from './media-types.store.ts';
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

/**
 * `{{ asset.mediaType | mediaType }}` — a media type by its name in the person's language: the
 * channel's registry label (configuration §12) in their content language, else Studio's own label
 * for a built-in kind, else the key itself. Never a raw locale key: a channel's own type (`promo`)
 * had shown as `mediaBrowser.mediaType.promo` (EP-45.7).
 */
@Pipe({ name: 'mediaType', pure: false })
export class MediaTypeName implements PipeTransform {
  private readonly locale = inject(LocaleService);
  private readonly types = inject(MediaTypesStore);

  constructor() {
    this.types.ensure();
  }

  transform(key: string | null | undefined): string {
    if (!key) return '';
    const labels = this.types.entries().find((e) => e.key === key)?.labels;
    const own = labels?.[contentLanguage(this.locale.locale())] ?? labels?.['en'];
    if (own) return own;
    const lookup = 'mediaBrowser.mediaType.' + key;
    const t = this.locale.t(lookup);
    return t === lookup ? key : t;
  }
}

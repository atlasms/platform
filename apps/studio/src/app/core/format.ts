// How Studio writes a moment or a number (EP-45.6; studio-frontend.md §5): as the person's locale
// writes it. The region decides the calendar and the digits, which is what the locale codes carry
// it for — `fa-IR` is the Solar Hijri calendar in Persian digits, `ar-AE` the Gregorian in Western
// ones (decided 2026-12-26: each locale's own convention). Timecodes, ids and codes are NOT
// formatted here: they stay Latin and left to right in every language (`.ltr`, styles/_base.scss).
//
// Pure functions of the locale CODE, so a component passes `locale.locale()` and its spec's fake
// LocaleService needs nothing more than it had.

export type WhenStyle =
  'date' | 'dayMonth' | 'dateTime' | 'dateTimeSeconds' | 'time' | 'timeSeconds';

const STYLES: Record<WhenStyle, Intl.DateTimeFormatOptions> = {
  date: { dateStyle: 'medium' },
  dayMonth: { day: 'numeric', month: 'short' },
  dateTime: { dateStyle: 'medium', timeStyle: 'short' },
  dateTimeSeconds: { dateStyle: 'medium', timeStyle: 'medium' },
  time: { timeStyle: 'short' },
  timeSeconds: { timeStyle: 'medium' },
};

/**
 * A moment as the locale writes it, in the browser's time zone. A date alone (`2026-12-26`, a
 * broadcast day) is that calendar day, not midnight UTC moved into the zone. Nothing, or what is
 * not a moment, is returned as given: a value is never hidden behind a formatting error.
 */
export function formatWhen(
  locale: string,
  iso: string | null | undefined,
  style: WhenStyle = 'dateTime',
): string {
  if (!iso) return '';
  const day = /^\d{4}-\d{2}-\d{2}$/.test(iso);
  const date = new Date(day ? `${iso}T12:00:00` : iso);
  if (Number.isNaN(date.getTime())) return iso;
  return new Intl.DateTimeFormat(locale, STYLES[style]).format(date);
}

/** A number in the locale's digits and separators. */
export function formatNumber(
  locale: string,
  value: number,
  options: Intl.NumberFormatOptions = {},
): string {
  return new Intl.NumberFormat(locale, options).format(value);
}

/** Several reasons in one line, parted as the reader's script parts them. */
export const joinReasons = (locale: string, reasons: readonly string[]): string =>
  reasons.join(/^(ar|fa)\b/.test(locale) ? '؛ ' : '; ');

/**
 * A translated text's `{name}` placeholders filled — a number in the locale's digits, anything
 * else as it is. A placeholder with no value is left showing, so a missing one is seen, not hidden.
 */
export function fill(
  text: string,
  values: Readonly<Record<string, string | number>>,
  locale: string,
): string {
  return text.replace(/\{(\w+)\}/g, (whole, key: string) => {
    const v = values[key];
    if (v === undefined) return whole;
    return typeof v === 'number' ? formatNumber(locale, v) : v;
  });
}

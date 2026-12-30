// Wall-clock time in an IANA zone, with nothing but `Intl`: what a local time names as an instant,
// and which local day an instant is on. Lifted out of RIM's recorder planner (EP-39) when reports
// (EP-41.1) needed the same local days; RIM's tests of the two DST nights still hold it.

/** A civil date. It belongs to no zone. */
export interface LocalDate {
  y: number;
  m: number;
  d: number;
}

const formatters = new Map<string, Intl.DateTimeFormat>();
function partsIn(zone: string, ms: number) {
  let f = formatters.get(zone);
  if (!f) {
    f = new Intl.DateTimeFormat('en-US', {
      timeZone: zone,
      hourCycle: 'h23',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
    });
    // A zone can come from a request, and its name matches in any case: bounded, or a caller could
    // fill the memory with spellings of one zone. There are some 600 real names.
    if (formatters.size >= 1000) formatters.clear();
    formatters.set(zone, f);
  }
  const parts = f.formatToParts(new Date(ms));
  const get = (type: string) => Number(parts.find((p) => p.type === type)!.value);
  return {
    y: get('year'),
    m: get('month'),
    d: get('day'),
    h: get('hour'),
    mi: get('minute'),
    s: get('second'),
  };
}

/** The zone's offset from UTC at an instant, in ms. */
export function offsetAt(zone: string, ms: number): number {
  const p = partsIn(zone, ms);
  return Date.UTC(p.y, p.m - 1, p.d, p.h, p.mi, p.s) - Math.floor(ms / 1000) * 1000;
}

/**
 * The instant a local wall-clock time names. A time that does not exist (the hour a spring DST
 * change skips) moves forward past the gap; a time that exists twice (the autumn hour) is the
 * EARLIER instant. Both are what a person reading "02:30" on that day most likely meant.
 */
export function localToUtc(zone: string, date: LocalDate, minuteOfDay: number): number {
  const naive = Date.UTC(date.y, date.m - 1, date.d, 0, minuteOfDay);
  const candidates = [
    naive - offsetAt(zone, naive - 12 * 3600_000),
    naive - offsetAt(zone, naive + 12 * 3600_000),
  ];
  const valid = candidates
    .filter((c) => {
      const p = partsIn(zone, c);
      return Date.UTC(p.y, p.m - 1, p.d, p.h, p.mi) === naive;
    })
    .sort((a, b) => a - b);
  // In a spring gap neither maps back; the pre-change offset lands just past the gap.
  return valid[0] ?? candidates[0]!;
}

/** The local date an instant falls on. */
export function localDateOf(zone: string, ms: number): LocalDate {
  const p = partsIn(zone, ms);
  return { y: p.y, m: p.m, d: p.d };
}

export function addDays(date: LocalDate, n: number): LocalDate {
  const t = new Date(Date.UTC(date.y, date.m - 1, date.d + n));
  return { y: t.getUTCFullYear(), m: t.getUTCMonth() + 1, d: t.getUTCDate() };
}

/** Is it a zone this runtime knows, such as `Europe/London`? */
export function isTimeZone(zone: unknown): zone is string {
  if (typeof zone !== 'string' || zone === '') return false;
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: zone });
    return true;
  } catch {
    return false;
  }
}

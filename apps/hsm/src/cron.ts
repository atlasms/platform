// When an integrity sweep last started (EP-36.5): the `sweep.cron` setting, five fields, in UTC.
//
// Only the question HSM asks: the latest firing at or before a moment. The setting's type checks the
// shape; whether the expression means anything is checked here, at the write.

import { ValidationError } from '@atlas/service-kit';

interface Cron {
  minutes: Set<number>;
  hours: Set<number>;
  daysOfMonth: Set<number>;
  months: Set<number>;
  daysOfWeek: Set<number>;
  /** cron's own rule: with both day fields restricted, a day matching EITHER fires. */
  eitherDay: boolean;
}

const FIELDS = [
  ['minute', 0, 59],
  ['hour', 0, 23],
  ['day of month', 1, 31],
  ['month', 1, 12],
  ['day of week', 0, 7],
] as const;

export function parseCron(expression: string): Cron {
  const fields = expression.trim().split(/\s+/);
  if (fields.length !== 5) {
    throw new ValidationError('a sweep schedule has five fields: minute hour day month weekday');
  }
  const sets = FIELDS.map(([name, min, max], i) => {
    const values = new Set<number>();
    for (const part of fields[i]!.split(',')) {
      const m = /^(?:(\*)|(\d+)(?:-(\d+))?)(?:\/(\d+))?$/.exec(part);
      const step = Number(m?.[4] ?? 1);
      const from = m?.[1] ? min : Number(m?.[2]);
      // `5/10`: from 5 to the end; `5`: 5 alone.
      const to = m?.[1] || (m?.[4] && !m[3]) ? max : Number(m?.[3] ?? m?.[2]);
      if (!m || step < 1 || from < min || to > max || from > to) {
        throw new ValidationError(`"${part}" is not a ${name} (${min}–${max}) in a sweep schedule`);
      }
      for (let v = from; v <= to; v += step) values.add(v);
    }
    return values;
  });
  const [minutes, hours, daysOfMonth, months, daysOfWeek] = sets as [
    Set<number>,
    Set<number>,
    Set<number>,
    Set<number>,
    Set<number>,
  ];
  if (daysOfWeek.has(7)) daysOfWeek.add(0); // both are Sunday
  return {
    minutes,
    hours,
    daysOfMonth,
    months,
    daysOfWeek,
    eitherDay: !fields[2]!.startsWith('*') && !fields[4]!.startsWith('*'),
  };
}

const DAY = 86_400_000;
/** Past every gap between two 29 Februaries. */
const LOOK_BACK_DAYS = 9 * 366;

/** The latest firing at or before `now`; `undefined` for a day that never comes (31 February). */
export function lastFiring(expression: string, now: Date): Date | undefined {
  const cron = parseCron(expression);
  const descending = (values: Set<number>): number[] => [...values].sort((a, b) => b - a);
  const hours = descending(cron.hours);
  const minutes = descending(cron.minutes);
  const today = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate());
  for (let back = 0; back < LOOK_BACK_DAYS; back++) {
    const day = new Date(today - back * DAY);
    if (!cron.months.has(day.getUTCMonth() + 1)) continue;
    const ofMonth = cron.daysOfMonth.has(day.getUTCDate());
    const ofWeek = cron.daysOfWeek.has(day.getUTCDay());
    if (cron.eitherDay ? !ofMonth && !ofWeek : !ofMonth || !ofWeek) continue;
    for (const h of hours) {
      for (const m of minutes) {
        const at = day.getTime() + (h * 60 + m) * 60_000;
        if (at <= now.getTime()) return new Date(at);
      }
    }
  }
  return undefined;
}

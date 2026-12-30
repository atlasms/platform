// What Studio knows of logging's reports (EP-41.4; logging-analytics.md §13): which there are, what
// each measures, and how a measure is written — on an axis, where every tick shares one scale, and
// on its own.

import { formatNumber } from '../../core/format.ts';
import type { ReportQuery } from '../../core/logs.service.ts';

export type Unit = 'count' | 'bytes' | 'seconds' | 'speed';

export interface Measure {
  readonly key: string;
  readonly unit: Unit;
}

export interface ReportView {
  /** The report's name in the contract; `activity` is `GET /metrics`. */
  readonly id: string;
  readonly icon: string;
  readonly permission: string;
  readonly measures: readonly Measure[];
}

/** Each measure is a chart of its own: they have different units, and one axis has one. */
export const REPORT_VIEWS: readonly ReportView[] = [
  {
    id: 'activity',
    icon: 'codicon-pulse',
    permission: 'ops:read',
    measures: [
      { key: 'events', unit: 'count' },
      { key: 'changes', unit: 'count' },
      { key: 'failures', unit: 'count' },
      { key: 'alerts', unit: 'count' },
    ],
  },
  {
    id: 'ingest-volume',
    icon: 'codicon-cloud-upload',
    permission: 'analytics:read',
    measures: [
      { key: 'accepted', unit: 'count' },
      { key: 'rejected', unit: 'count' },
      { key: 'quarantined', unit: 'count' },
      { key: 'sizeBytes', unit: 'bytes' },
      { key: 'durationSec', unit: 'seconds' },
    ],
  },
  {
    id: 'transcode-throughput',
    icon: 'codicon-server-process',
    permission: 'analytics:read',
    measures: [
      { key: 'completed', unit: 'count' },
      { key: 'failed', unit: 'count' },
      { key: 'renditions', unit: 'count' },
      { key: 'sizeBytes', unit: 'bytes' },
      { key: 'averageSec', unit: 'seconds' },
      { key: 'longestSec', unit: 'seconds' },
      { key: 'speed', unit: 'speed' },
    ],
  },
  {
    id: 'restore-times',
    icon: 'codicon-debug-restart',
    permission: 'analytics:read',
    measures: [
      { key: 'completed', unit: 'count' },
      { key: 'failed', unit: 'count' },
      { key: 'overdue', unit: 'count' },
      { key: 'sizeBytes', unit: 'bytes' },
      { key: 'averageSec', unit: 'seconds' },
      { key: 'longestSec', unit: 'seconds' },
    ],
  },
  {
    id: 'user-activity',
    icon: 'codicon-account',
    permission: 'analytics:read',
    measures: [
      { key: 'changes', unit: 'count' },
      { key: 'users', unit: 'count' },
    ],
  },
];

// --- the period -------------------------------------------------------------------------------------

export const PERIODS = ['24h', '7d', '30d', '90d'] as const;
export type Period = (typeof PERIODS)[number];

/**
 * A period ending now, as whole buckets of the browser's zone: `7d` is today and the six days before
 * it, not seven times 24 hours, so its first bar is a day like the others.
 */
export function queryOf(period: Period, now: Date): ReportQuery {
  const from = new Date(now);
  if (period === '24h') {
    from.setMinutes(0, 0, 0);
    from.setTime(from.getTime() - 23 * 3_600_000);
  } else {
    from.setHours(0, 0, 0, 0);
    from.setDate(from.getDate() - (Number.parseInt(period, 10) - 1));
  }
  return {
    from: from.toISOString(),
    to: now.toISOString(),
    bucket: period === '24h' ? 'hour' : 'day',
    timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
  };
}

// --- values -----------------------------------------------------------------------------------------

interface Scale {
  /** What a value is divided by to be written. */
  readonly by: number;
  readonly write: (locale: string, scaled: number, digits: number) => string;
}

const inUnit =
  (unit: string) =>
  (locale: string, n: number, digits: number): string =>
    formatNumber(locale, n, {
      ...{ style: 'unit', unit, unitDisplay: 'short', maximumFractionDigits: digits },
    });

const BYTES: readonly Scale[] = ['byte', 'kilobyte', 'megabyte', 'gigabyte', 'terabyte'].map(
  (unit, i) => ({ by: 1024 ** i, write: inUnit(unit) }),
);
const SECONDS: readonly Scale[] = [
  { by: 1, write: inUnit('second') },
  { by: 60, write: inUnit('minute') },
  { by: 3600, write: inUnit('hour') },
];
const COUNT: Scale = {
  by: 1,
  write: (locale, n, digits) => formatNumber(locale, n, { maximumFractionDigits: digits }),
};
const SPEED: Scale = { by: 1, write: (locale, n, digits) => `${COUNT.write(locale, n, digits)}×` };

/** The largest unit `value` is at least one of. */
function scaleOf(unit: Unit, value: number): Scale {
  if (unit === 'count') return COUNT;
  if (unit === 'speed') return SPEED;
  const scales = unit === 'bytes' ? BYTES : SECONDS;
  return [...scales].reverse().find((s) => value >= s.by) ?? scales[0]!;
}

/** A value on its own: `1.4 GB`, `3.5 min`, `2.1×`, `1,284`. Nothing was measured: a dash. */
export function formatMeasure(
  locale: string,
  unit: Unit,
  value: number | null | undefined,
): string {
  if (value === null || value === undefined) return '—';
  const scale = scaleOf(unit, value);
  return scale.write(locale, value / scale.by, 1);
}

export interface Axis {
  /** The value the top of the plot stands for. */
  readonly max: number;
  readonly ticks: readonly { readonly value: number; readonly label: string }[];
}

/** From zero to a round number at or above `max`, in two to four even steps, all in one unit. */
export function axisOf(locale: string, unit: Unit, max: number): Axis {
  const scale = scaleOf(unit, max);
  const top = max / scale.by;
  const rough = top / 4;
  const power = 10 ** Math.floor(Math.log10(rough));
  let step = ([1, 2, 5, 10].find((m) => m * power >= rough) ?? 10) * power;
  // Half an event is not a tick.
  if (unit === 'count') step = Math.max(1, step);
  const steps = Math.ceil(top / step - 1e-9);
  const digits = Math.max(0, -Math.floor(Math.log10(step)));
  const compact = unit === 'count' && step * steps >= 10_000;
  return {
    max: step * steps * scale.by,
    ticks: Array.from({ length: steps + 1 }, (_, i) => ({
      value: step * i * scale.by,
      label: compact
        ? formatNumber(locale, step * i, { notation: 'compact', maximumFractionDigits: 1 })
        : scale.write(locale, step * i, digits),
    })),
  };
}

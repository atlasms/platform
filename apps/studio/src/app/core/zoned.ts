// A wall clock in a named time zone, and the instant it means: a slot is planned as "18:00 in
// London", and every service stores the instant. Pure functions, shared by the schedule editor and
// the rundown editor.

/** The zone this browser is in: the operator is where the channel is (v0, studio-frontend.md §2). */
export const browserZone = (): string => Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';

/**
 * A wall-clock `HH:mm[:ss]` on `date` in `zone`, as an instant. The offset is MEASURED: the
 * browser has no zone arithmetic without a library, so it is read at the wall clock taken as UTC,
 * then once more at the result. The second read is what gets a clock change right. Wrong only for
 * the one wall-clock hour a year that does not exist.
 */
export function instantAt(date: string, time: string, zone: string): string | null {
  if (!/^\d{2}:\d{2}(:\d{2})?$/.test(time)) return null;
  const wall = Date.parse(`${date}T${time.length === 5 ? `${time}:00` : time}Z`);
  if (!Number.isFinite(wall)) return null;
  const first = wall - zoneOffsetMs(zone, wall);
  return new Date(wall - zoneOffsetMs(zone, first)).toISOString();
}

/** The zone's UTC offset at `atMs`, in milliseconds (positive east of UTC). */
function zoneOffsetMs(zone: string, atMs: number): number {
  try {
    const parts = new Intl.DateTimeFormat('en-GB', {
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hour12: false,
      timeZone: zone,
    }).formatToParts(new Date(atMs));
    const get = (type: string) => Number(parts.find((p) => p.type === type)?.value ?? NaN);
    const asUtc = Date.UTC(
      get('year'),
      get('month') - 1,
      get('day'),
      get('hour') % 24,
      get('minute'),
      get('second'),
    );
    return asUtc - Math.floor(atMs / 1000) * 1000;
  } catch {
    return 0;
  }
}

/** An instant as the wall clock reads it in `zone`: `{ date: '2027-01-01', time: '18:00' }`. */
export function wallClock(iso: string, zone: string): { date: string; time: string } | null {
  const at = Date.parse(iso);
  if (!Number.isFinite(at)) return null;
  const wall = new Date(at + zoneOffsetMs(zone, at)).toISOString();
  return { date: wall.slice(0, 10), time: wall.slice(11, 16) };
}

/** `date` moved by whole days: `addDays('2026-12-31', 1)` is `2027-01-01`. */
export function addDays(date: string, days: number): string {
  const at = Date.parse(`${date}T00:00:00Z`);
  return Number.isFinite(at) ? new Date(at + days * 86_400_000).toISOString().slice(0, 10) : date;
}

/** How many days `to` is after `from`. */
export function daysBetween(from: string, to: string): number {
  return Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / 86_400_000);
}

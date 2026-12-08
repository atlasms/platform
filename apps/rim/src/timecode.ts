// Timecode on a recorded file (EP-39.3; ADR-0007 decision 13): `tcIn`/`tcOut` on
// `recording.segment.completed` are the TIME OF DAY of the file's first and last frame, by the
// worker's (NTP) clock — its capture's `startedAt`/`endedAt` — in the recorder's zone, at the file's
// frame rate (the probe's). Non-drop-frame, counted at the NOMINAL rate: 29.97 counts frames 0–29,
// as a time-of-day stamp does; embedded SMPTE timecode is later work.

/** `HH:MM:SS:FF` for `at` in `timeZone`, at `fps` — or undefined when either cannot be read. */
export function timecodeAt(at: string, timeZone: string, fps: number): string | undefined {
  const ms = Date.parse(at);
  if (Number.isNaN(ms) || !Number.isFinite(fps) || fps <= 0) return undefined;
  let parts: Intl.DateTimeFormatPart[];
  try {
    parts = new Intl.DateTimeFormat('en-GB', {
      timeZone,
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hourCycle: 'h23',
    }).formatToParts(new Date(ms));
  } catch {
    return undefined; // not a zone this runtime knows
  }
  const get = (type: string) => parts.find((p) => p.type === type)?.value ?? '00';
  const nominal = Math.round(fps);
  const frame = Math.min(nominal - 1, Math.floor(((ms % 1000) / 1000) * nominal));
  const two = (n: string | number) => String(n).padStart(2, '0');
  return `${two(get('hour'))}:${two(get('minute'))}:${two(get('second'))}:${two(frame)}`;
}

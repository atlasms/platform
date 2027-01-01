import { describe, expect, it } from 'vitest';
import { addDays, daysBetween, instantAt, wallClock } from './zoned.ts';

describe('a wall clock in a zone (EP-38.8)', () => {
  it('a time in a zone is the instant it means there, in summer and in winter', () => {
    expect(instantAt('2026-07-01', '18:00', 'Europe/London')).toBe('2026-07-01T17:00:00.000Z');
    expect(instantAt('2026-12-01', '18:00', 'Europe/London')).toBe('2026-12-01T18:00:00.000Z');
    expect(instantAt('2026-12-01', '18:00:30', 'Asia/Tehran')).toBe('2026-12-01T14:30:30.000Z');
  });

  it('on the day the clocks change, the offset is the one at that time and not at midnight', () => {
    // London goes forward at 01:00Z on 28 March 2027.
    expect(instantAt('2027-03-28', '00:30', 'Europe/London')).toBe('2027-03-28T00:30:00.000Z');
    expect(instantAt('2027-03-28', '06:00', 'Europe/London')).toBe('2027-03-28T05:00:00.000Z');
    // New York does at 07:00Z on 14 March, hours after the same clock reads that in UTC.
    expect(instantAt('2027-03-14', '03:30', 'America/New_York')).toBe('2027-03-14T07:30:00.000Z');
  });

  it('what is not a time, or not a day, is no instant', () => {
    expect(instantAt('2027-01-01', '6pm', 'UTC')).toBeNull();
    expect(instantAt('', '18:00', 'UTC')).toBeNull();
  });

  it('an instant reads back as the same clock, and can be on another day there', () => {
    expect(wallClock('2026-07-01T17:00:00.000Z', 'Europe/London')).toEqual({
      date: '2026-07-01',
      time: '18:00',
    });
    expect(wallClock('2026-12-31T22:30:00.000Z', 'Asia/Tehran')).toEqual({
      date: '2027-01-01',
      time: '02:00',
    });
    expect(wallClock('soon', 'UTC')).toBeNull();
  });

  it('days are counted over the end of a month, a year, and a clock change', () => {
    expect(addDays('2026-12-31', 1)).toBe('2027-01-01');
    expect(addDays('2027-03-28', 1)).toBe('2027-03-29');
    expect(daysBetween('2026-12-31', '2027-01-01')).toBe(1);
    expect(daysBetween('2027-01-01', '2027-01-01')).toBe(0);
  });
});

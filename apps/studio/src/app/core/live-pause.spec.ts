import { TestBed } from '@angular/core/testing';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { LivePause } from './live-pause.ts';

describe('LivePause (EP-45.10)', () => {
  let pause: LivePause;
  let resumed: number;
  beforeEach(() => {
    vi.useFakeTimers({ now: new Date('2027-01-01T14:03:00.000Z') });
    TestBed.resetTestingModule();
    pause = TestBed.inject(LivePause);
    resumed = 0;
    pause.resumed$.subscribe(() => resumed++);
  });
  afterEach(() => vi.useRealTimers());

  it('starts live; paused, it knows since when, and a second press of it changes nothing', () => {
    expect([pause.on(), pause.since()]).toEqual([false, null]);
    pause.pause();
    expect([pause.on(), pause.since()]).toEqual([true, '2027-01-01T14:03:00.000Z']);
    vi.advanceTimersByTime(60_000);
    pause.pause();
    expect(pause.since()).toBe('2027-01-01T14:03:00.000Z');
  });

  it('resumed, it is off before anyone is told, and tells only once', () => {
    const seen: boolean[] = [];
    pause.resumed$.subscribe(() => seen.push(pause.on()));
    pause.pause();
    pause.resume();
    pause.resume();
    expect(seen).toEqual([false]);
  });

  it('cleared with the session, it tells nobody', () => {
    pause.pause();
    pause.clear();
    expect([pause.on(), resumed]).toEqual([false, 0]);
  });
});

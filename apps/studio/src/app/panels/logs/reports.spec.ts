// The reports (EP-41.4): what each period asks for, how a measure is written, and what the page and
// its charts show — to the eye, by keyboard, and as a table.

import { signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { Subject } from 'rxjs';
import { beforeEach, describe, expect, it } from 'vitest';
import type { Report } from '../../core/generated/logging.types.ts';
import { LocaleService } from '../../core/locale.service.ts';
import { LogsService, type ReportQuery } from '../../core/logs.service.ts';
import { expectAccessible } from '../../testing/accessible.ts';
import { MeasureChart } from './measure-chart.ts';
import { axisOf, formatMeasure, queryOf } from './report.model.ts';
import { ReportPage } from './report-view.ts';

class FakeLogs {
  readonly asked: Array<{ name: string; query: ReportQuery; result: Subject<Report> }> = [];
  report(name: string, query: ReportQuery) {
    const result = new Subject<Report>();
    this.asked.push({ name, query, result });
    return result;
  }
}

class FakeLocale {
  locale = () => 'en-US';
  direction = signal<'ltr' | 'rtl'>('ltr');
  t(key: string): string {
    return key === 'ingest.source.upload' ? 'Web upload' : key;
  }
}

function setup() {
  const logs = new FakeLogs();
  const locale = new FakeLocale();
  TestBed.configureTestingModule({
    providers: [
      { provide: LogsService, useValue: logs },
      { provide: LocaleService, useValue: locale },
    ],
  });
  return { logs, locale };
}

const text = (root: Element, selector: string): string[] =>
  [...root.querySelectorAll(selector)].map((e) => e.textContent?.replace(/\s+/g, ' ').trim() ?? '');

describe('the report model', () => {
  it('a period is whole days of the browser’s zone, today the last of them', () => {
    const now = new Date(2026, 5, 10, 15, 20, 30);
    const week = queryOf('7d', now);
    expect(new Date(week.from)).toEqual(new Date(2026, 5, 4, 0, 0, 0));
    expect(week.to).toBe(now.toISOString());
    expect(week.bucket).toBe('day');
    expect(week.timeZone).toBe(Intl.DateTimeFormat().resolvedOptions().timeZone);
    const day = queryOf('24h', now);
    expect(new Date(day.from)).toEqual(new Date(2026, 5, 9, 16, 0, 0));
    expect(day.bucket).toBe('hour');
  });

  it('writes a value in the unit it is at least one of, and nothing as a dash', () => {
    const w = (unit: Parameters<typeof formatMeasure>[1], v: number | null) =>
      formatMeasure('en-US', unit, v);
    expect(w('count', 12840)).toBe('12,840');
    expect(w('bytes', 1.5 * 1024 ** 3)).toBe('1.5 GB');
    expect(w('bytes', 0)).toBe('0 byte');
    expect(w('seconds', 45)).toBe('45 sec');
    expect(w('seconds', 90)).toBe('1.5 min');
    expect(w('seconds', 5400)).toBe('1.5 hr');
    expect(w('speed', 2.14)).toBe('2.1×');
    expect(w('seconds', null)).toBe('—');
  });

  it('an axis is round, in one unit, and never splits an event', () => {
    const axis = (unit: Parameters<typeof axisOf>[1], max: number) => {
      const a = axisOf('en-US', unit, max);
      return [Number(a.max.toFixed(6)), ...a.ticks.map((t) => t.label)];
    };
    expect(axis('count', 1)).toEqual([1, '0', '1']);
    expect(axis('count', 3)).toEqual([3, '0', '1', '2', '3']);
    expect(axis('count', 37)).toEqual([40, '0', '10', '20', '30', '40']);
    expect(axis('count', 38_000)).toEqual([40_000, '0', '10K', '20K', '30K', '40K']);
    expect(axis('seconds', 100)).toEqual([120, '0 min', '0.5 min', '1 min', '1.5 min', '2 min']);
    expect(axis('speed', 0.5)).toEqual([0.6, '0×', '0.2×', '0.4×', '0.6×']);
  });

  it('every value fits under its axis', () => {
    for (const unit of ['count', 'bytes', 'seconds', 'speed'] as const) {
      for (let v = 1; v < 1e13; v = Math.ceil(v * 1.37)) {
        const a = axisOf('en-US', unit, v);
        expect(a.max, `${unit} ${v}`).toBeGreaterThanOrEqual(v * (1 - 1e-9));
        expect(a.ticks.length, `${unit} ${v}`).toBeLessThanOrEqual(6);
      }
    }
  });
});

describe('MeasureChart', () => {
  beforeEach(() => TestBed.resetTestingModule());

  function chart(values: (number | null)[]) {
    const t = setup();
    const fixture = TestBed.createComponent(MeasureChart);
    const set = (name: string, value: unknown) => fixture.componentRef.setInput(name, value);
    set('label', 'Accepted');
    set('unit', 'count');
    set(
      'total',
      values.reduce<number>((n, v) => n + (v ?? 0), 0),
    );
    set('bucket', 'day');
    set(
      'points',
      values.map((value, i) => ({ start: new Date(2026, 5, i + 1).toISOString(), value })),
    );
    fixture.detectChanges();
    const root = fixture.nativeElement as HTMLElement;
    const plot = root.querySelector<HTMLElement>('.plot');
    const key = (k: string) => {
      plot!.dispatchEvent(new KeyboardEvent('keydown', { key: k, bubbles: true }));
      fixture.detectChanges();
      return plot!.getAttribute('aria-valuetext');
    };
    return { ...t, fixture, root, plot, key };
  }

  it('draws a column to scale for each day that has one', async () => {
    const c = chart([2, 0, null, 4]);
    expect(text(c.root, '.total')).toEqual(['6']);
    expect(c.root.querySelectorAll('.slot').length).toBe(4);
    const heights = [...c.root.querySelectorAll<HTMLElement>('.column')].map(
      (e) => e.style.blockSize,
    );
    expect(heights).toEqual(['50%', '100%']);
    await expectAccessible(c.root);
  });

  it('is one tab stop read by the arrows, which point the way time runs', () => {
    const c = chart([2, 0, null, 4]);
    expect(c.root.querySelectorAll('[tabindex="0"]').length).toBe(1);
    expect(c.plot!.getAttribute('aria-valuetext')).toBe('Jun 4, 2026: 4');
    expect(c.key('ArrowLeft')).toBe('Jun 3, 2026: —');
    expect(c.key('ArrowLeft')).toBe('Jun 2, 2026: 0');
    expect(c.key('Home')).toBe('Jun 1, 2026: 2');
    expect(c.key('ArrowLeft'), 'and stops at the end').toBe('Jun 1, 2026: 2');
    c.locale.direction.set('rtl');
    expect(c.key('ArrowLeft')).toBe('Jun 2, 2026: 0');
  });

  it('reads out the day under the pointer', () => {
    const c = chart([2, 5]);
    expect(c.root.querySelector('.reading')).toBeNull();
    c.root.querySelectorAll('.slot')[1]!.dispatchEvent(new Event('pointerenter'));
    c.fixture.detectChanges();
    expect(text(c.root, '.reading > *')).toEqual(['5', 'Jun 2, 2026']);
    c.plot!.dispatchEvent(new Event('pointerleave'));
    c.fixture.detectChanges();
    expect(c.root.querySelector('.reading')).toBeNull();
  });

  it('says there is nothing rather than drawing an empty plot', () => {
    const c = chart([0, null]);
    expect(c.plot).toBeNull();
    expect(text(c.root, '.none')).toEqual(['reports.noneInPeriod']);
  });
});

describe('ReportPage', () => {
  beforeEach(() => TestBed.resetTestingModule());

  const values = (accepted: number, sizeBytes: number | null) => ({
    ...{ accepted, rejected: 0, quarantined: 0, sizeBytes, durationSec: null },
  });
  const report = (accepted: number): Report => ({
    name: 'ingest-volume',
    channelId: 'ch12',
    from: '2026-06-01T00:00:00.000Z',
    to: '2026-06-03T00:00:00.000Z',
    bucket: 'day',
    timeZone: 'UTC',
    totals: values(accepted, 2048),
    buckets: [
      { start: '2026-06-01T12:00:00.000Z', values: values(accepted, 2048) },
      { start: '2026-06-02T12:00:00.000Z', values: values(0, null) },
    ],
    breakdown: {
      by: 'source',
      rows: [
        { key: 'upload', values: values(4, 2048) },
        { key: 'unknown', values: values(1, null) },
      ],
    },
  });

  function page(name = 'ingest-volume') {
    const t = setup();
    const fixture = TestBed.createComponent(ReportPage);
    fixture.componentRef.setInput('name', name);
    fixture.detectChanges();
    return { ...t, fixture, root: fixture.nativeElement as HTMLElement };
  }

  it('shows a chart for each measure, the breakdown and the same numbers as a table', async () => {
    const p = page();
    expect(p.logs.asked.map((a) => a.name)).toEqual(['ingest-volume']);
    p.logs.asked[0]!.result.next(report(5));
    p.fixture.detectChanges();
    expect(text(p.root, 'atlas-measure-chart .name')).toEqual(
      ['accepted', 'rejected', 'quarantined', 'sizeBytes', 'durationSec'].map(
        (k) => 'reports.measure.' + k,
      ),
    );
    expect(text(p.root, '.breakdown tbody th')).toEqual(['Web upload', 'reports.unknown']);
    expect(
      [...p.root.querySelectorAll<HTMLElement>('.breakdown .bar')].map((b) => b.style.inlineSize),
    ).toEqual(['100%', '25%']);
    const rows = [...p.root.querySelectorAll('.numbers tr')].map((row) => text(row, 'th, td'));
    expect(rows.slice(1)).toEqual([
      ['Jun 1, 2026', '5', '0', '0', '2 kB', '—'],
      ['Jun 2, 2026', '0', '0', '0', '—', '—'],
      ['reports.wholePeriod', '5', '0', '0', '2 kB', '—'],
    ]);
    await expectAccessible(p.root);
  });

  it('keeps the last period, faded, until the next one answers — and only the next one', () => {
    const p = page();
    p.logs.asked[0]!.result.next(report(5));
    p.fixture.detectChanges();
    const pick = (value: string) => {
      p.root.querySelector<HTMLInputElement>(`input[value="${value}"]`)!.click();
      p.fixture.detectChanges();
    };
    pick('90d');
    pick('7d');
    expect(p.logs.asked.length).toBe(3);
    expect(p.root.querySelector('.stale')?.getAttribute('aria-busy')).toBe('true');
    expect(text(p.root, '.total')[0]).toBe('5');
    p.logs.asked[2]!.result.next(report(7));
    p.logs.asked[1]!.result.next(report(90));
    p.fixture.detectChanges();
    expect(p.root.querySelector('.stale')).toBeNull();
    expect(text(p.root, '.total')[0]).toBe('7');
  });

  it('says why when it cannot be read, and can be asked again', () => {
    const p = page('user-activity');
    p.logs.asked[0]!.result.error({ status: 403, error: { message: 'missing analytics:read' } });
    p.fixture.detectChanges();
    expect(text(p.root, '[role=alert]')).toEqual(['missing analytics:read']);
    p.root.querySelector<HTMLButtonElement>('button.action')!.click();
    p.fixture.detectChanges();
    expect(p.logs.asked.length).toBe(2);
    expect(p.root.querySelector('[role=alert]')).toBeNull();
  });
});

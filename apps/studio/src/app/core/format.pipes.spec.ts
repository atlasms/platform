import { Component, signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { beforeEach, describe, expect, it } from 'vitest';
import { LocaleService } from './locale.service.ts';
import { Num, When } from './format.pipes.ts';

const code = signal('fa-IR');

@Component({
  selector: 'atlas-format-host',
  imports: [Num, When],
  template: `<span class="n">{{ 1234 | num }}</span
    ><span class="p">{{ 45 | num: 'percent' }}</span
    ><span class="d">{{ '2026-12-26' | when: 'date' }}</span>`,
})
class Host {}

describe('the num and when pipes (EP-45.6)', () => {
  beforeEach(() => {
    TestBed.resetTestingModule();
    code.set('fa-IR');
    TestBed.configureTestingModule({
      providers: [{ provide: LocaleService, useValue: { t: (k: string) => k, locale: code } }],
    });
  });

  it('write numbers and dates as the locale does — and again when the language changes', () => {
    const fixture = TestBed.createComponent(Host);
    fixture.detectChanges();
    const root = fixture.nativeElement as HTMLElement;
    const text = (sel: string) => root.querySelector(sel)?.textContent;
    expect(text('.n')).toBe('۱٬۲۳۴');
    expect(text('.p')).toBe('۴۵٪');
    expect(text('.d')).toBe('۵ دی ۱۴۰۵');
    code.set('ar-AE');
    fixture.detectChanges();
    expect(text('.n')).toBe('1,234');
    expect(text('.d')).toContain('2026');
  });
});

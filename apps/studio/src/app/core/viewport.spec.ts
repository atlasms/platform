// EP-45.9 — whether the window is narrow: one answer for the styles and for the focus.

import { DOCUMENT } from '@angular/common';
import { TestBed } from '@angular/core/testing';
import { beforeEach, describe, expect, it } from 'vitest';
import { NARROW, Viewport } from './viewport.ts';

class FakeQuery extends EventTarget {
  asked = '';
  matches: boolean;
  constructor(matches: boolean) {
    super();
    this.matches = matches;
  }
  to(matches: boolean): void {
    this.matches = matches;
    this.dispatchEvent(new Event('change'));
  }
}

const viewport = (view: unknown): Viewport => {
  TestBed.configureTestingModule({
    providers: [{ provide: DOCUMENT, useValue: { defaultView: view, querySelectorAll: () => [] } }],
  });
  return TestBed.inject(Viewport);
};

describe('Viewport', () => {
  beforeEach(() => TestBed.resetTestingModule());

  it('says whether the window is under 600px, and follows it', () => {
    const query = new FakeQuery(true);
    const v = viewport({ matchMedia: (q: string) => ((query.asked = q), query) });
    expect(query.asked).toBe(NARROW);
    expect(NARROW).toBe('(max-width: 599.98px)');
    expect(v.narrow()).toBe(true);
    query.to(false);
    expect(v.narrow()).toBe(false);
    query.to(true);
    expect(v.narrow()).toBe(true);
  });

  it('a browser that cannot say is taken as wide', () => {
    expect(viewport({}).narrow()).toBe(false);
  });

  it('stops listening with the app', () => {
    const query = new FakeQuery(false);
    const v = viewport({ matchMedia: () => query });
    TestBed.resetTestingModule();
    query.to(true);
    expect(v.narrow()).toBe(false);
  });
});

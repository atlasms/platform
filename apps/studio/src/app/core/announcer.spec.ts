import { ChangeDetectionStrategy, Component, signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { beforeEach, describe, expect, it } from 'vitest';
import { announce, Announcer } from './announcer.ts';

@Component({
  selector: 'atlas-two-notices',
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: '',
})
class TwoNotices {
  readonly first = signal<string | null>(null);
  readonly second = signal<string | null>(null);
  protected readonly firstSaid = announce(() => this.first());
  protected readonly secondSaid = announce(() => this.second());
}

describe('Announcer (EP-45.4)', () => {
  beforeEach(() => TestBed.resetTestingModule());

  it('says the same words twice as two changes, so the second save is heard too', () => {
    const announcer = TestBed.inject(Announcer);
    announcer.say('Saved.');
    const first = announcer.message();
    announcer.say('Saved.');
    expect(announcer.message()).not.toBe(first);
    expect(announcer.message().trim()).toBe('Saved.');
    announcer.say('');
    expect(announcer.message().trim()).toBe('Saved.');
  });

  it("speaks a screen's notice when it changes to some text, and only then", async () => {
    const fixture = TestBed.createComponent(TwoNotices);
    const announcer = TestBed.inject(Announcer);
    await fixture.whenStable();
    expect(announcer.message()).toBe('');

    fixture.componentInstance.first.set('Draft saved.');
    await fixture.whenStable();
    expect(announcer.message()).toBe('Draft saved.');

    // A second screen's notice is said; the first one's is not said again because the region changed.
    fixture.componentInstance.second.set('Published.');
    await fixture.whenStable();
    expect(announcer.message()).toBe('Published.');
    fixture.componentInstance.first.set(null);
    await fixture.whenStable();
    expect(announcer.message()).toBe('Published.');
  });
});

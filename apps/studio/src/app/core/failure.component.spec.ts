import { HttpErrorResponse } from '@angular/common/http';
import { Component, signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { describe, expect, it } from 'vitest';
import { expectAccessible } from '../testing/accessible.ts';
import { failureIn, refusal } from '../testing/refusal.ts';
import { failureOf, FailureMessage, type Failure } from './failure.component.ts';

@Component({
  imports: [FailureMessage],
  template: `<atlas-failure class="error" [failure]="failure()" />`,
})
class Host {
  readonly failure = signal<Failure>({ what: 'Not saved.', why: ['one', 'two'] });
}

describe('a failed action (EP-45.14)', () => {
  it('is what failed, and each reason the service gave, once', () => {
    expect(
      failureOf(refusal(422, 'name is required; url is not a URL; name is required'), 'No'),
    ).toEqual({
      what: 'No',
      why: ['name is required', 'url is not a URL'],
    });
  });

  it('gives the reasons in the reader’s language when they come translated', () => {
    const err = refusal(409, 'این روز جدول دارد', {
      words: 'a schedule for 2026-09-20 already exists in this channel',
      rules: [
        {
          words: 'a schedule for 2026-09-20 already exists in this channel',
          text: 'این روز جدول دارد',
        },
      ],
    });
    expect(failureOf(err, 'No').why).toEqual(['این روز جدول دارد']);
  });

  it('has no reason when the service never answered, or something else did', () => {
    for (const err of [
      new Error('network'),
      new HttpErrorResponse({ status: 0, error: new ProgressEvent('error') }),
      new HttpErrorResponse({ status: 502, error: '<html>Bad Gateway</html>' }),
      null,
    ]) {
      expect(failureOf(err, 'No')).toEqual({ what: 'No', why: [] });
    }
  });

  it('is an alert that says the one and lists the other', async () => {
    const fixture = TestBed.createComponent(Host);
    const root = fixture.nativeElement as HTMLElement;
    fixture.detectChanges();
    expect(failureIn(root)).toEqual({ what: 'Not saved.', why: ['one', 'two'] });
    await expectAccessible(root);

    fixture.componentInstance.failure.set({ what: 'Not saved.', why: [] });
    fixture.detectChanges();
    expect(failureIn(root)).toEqual({ what: 'Not saved.', why: [] });
    expect(root.querySelector('ul')).toBeNull();
  });
});

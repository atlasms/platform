import { ChangeDetectionStrategy, Component, signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { beforeEach, describe, expect, it } from 'vitest';
import { expectAccessible } from '../testing/accessible.ts';
import { Problem } from './problem.directive.ts';

@Component({
  selector: 'atlas-problem-host',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [Problem],
  template: `
    <form>
      <label>
        <span>Name</span>
        <input name="name" aria-describedby="name-hint" />
        <small id="name-hint">Shown in the catalogue.</small>
        @for (m of problems(); track m) {
          <small class="error" atlasProblem>{{ m }}</small>
        }
      </label>
    </form>
  `,
})
class ProblemHost {
  readonly problems = signal<string[]>([]);
}

function setup() {
  const fixture = TestBed.createComponent(ProblemHost);
  const root = fixture.nativeElement as HTMLElement;
  const input = root.querySelector('input')!;
  return { fixture, root, input };
}

describe('atlasProblem (EP-45.4)', () => {
  beforeEach(() => TestBed.resetTestingModule());

  it("marks its control invalid and adds itself to the control's description", async () => {
    const { fixture, root, input } = setup();
    await fixture.whenStable();
    expect(input.hasAttribute('aria-invalid')).toBe(false);

    fixture.componentInstance.problems.set(['name is required']);
    await fixture.whenStable();
    const message = root.querySelector('small.error')!;
    expect(input.getAttribute('aria-invalid')).toBe('true');
    // The hint it already had stays, and comes first.
    expect(input.getAttribute('aria-describedby')).toBe(`name-hint ${message.id}`);
    await expectAccessible(root);
  });

  it('stays invalid while any of its problems is shown, and lets go when the last one goes', async () => {
    const { fixture, input } = setup();
    fixture.componentInstance.problems.set(['name is required', 'name is too long']);
    await fixture.whenStable();
    expect(input.getAttribute('aria-describedby')?.split(' ')).toHaveLength(3);

    fixture.componentInstance.problems.set(['name is too long']);
    await fixture.whenStable();
    expect(input.getAttribute('aria-invalid')).toBe('true');
    expect(input.getAttribute('aria-describedby')?.split(' ')).toHaveLength(2);

    fixture.componentInstance.problems.set([]);
    await fixture.whenStable();
    expect(input.hasAttribute('aria-invalid')).toBe(false);
    expect(input.getAttribute('aria-describedby')).toBe('name-hint');
  });
});

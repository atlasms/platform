// EP-34.7 — a step's run-time policies in the designer: offered where publish accepts them, each
// edit emitting the step's whole policy, a blank removing one, a bad duration kept out and said so.

import { TestBed } from '@angular/core/testing';
import { beforeEach, describe, expect, it } from 'vitest';
import type { Step, WorkflowDefinition } from '@atlas/contracts/workflow-types';
import { LocaleService } from '../core/locale.service.ts';
import { StepPolicyPanel } from './step-policy.ts';
import { policiesOf, setStepPolicy, type StepPolicy } from './workflow-graph.ts';

class FakeLocale {
  locale = () => 'en';
  loading = () => false;
  t(key: string): string {
    return key;
  }
}

const command: Step = {
  id: 's_tx',
  kind: 'command',
  name: 'Transcode',
  config: {},
} as unknown as Step;
const review: Step = { id: 's_review', kind: 'human-task', name: 'Review' } as unknown as Step;
const end: Step = { id: 's_end', kind: 'end', name: 'End' } as unknown as Step;

function setup(step: Step) {
  TestBed.configureTestingModule({ providers: [{ provide: LocaleService, useClass: FakeLocale }] });
  const fixture = TestBed.createComponent(StepPolicyPanel);
  fixture.componentRef.setInput('step', step);
  fixture.componentRef.setInput('steps', [command, review, end]);
  const emitted: StepPolicy[] = [];
  fixture.componentInstance.policyChange.subscribe((p) => emitted.push(p));
  fixture.detectChanges();
  const root = fixture.nativeElement as HTMLElement;
  const change = (selector: string, value: string) => {
    const el = root.querySelector(selector) as HTMLInputElement | HTMLSelectElement;
    el.value = value;
    el.dispatchEvent(new Event('change'));
    fixture.detectChanges();
  };
  return { fixture, root, emitted, change };
}

describe('policies in the model', () => {
  it('a timeout and an error path where a step waits; a retry and a compensation on a command', () => {
    expect(policiesOf('command')).toEqual({
      timeout: true,
      onError: true,
      retry: true,
      compensation: true,
    });
    expect(policiesOf('human-task')).toEqual({
      timeout: true,
      onError: true,
      retry: false,
      compensation: false,
    });
    expect(Object.values(policiesOf('end')).some(Boolean)).toBe(false);
  });

  it('setStepPolicy replaces the policies whole — an absent one is removed, the rest untouched', () => {
    const def = {
      name: 'w',
      steps: [{ ...command, timeout: 'PT1M', retry: { maxAttempts: 2 } }, review],
      transitions: [],
    } as unknown as WorkflowDefinition;
    const next = setStepPolicy(def, 's_tx', { onError: { transitionTo: 's_review' } });
    expect(next.steps[0]).toEqual({ ...command, onError: { transitionTo: 's_review' } });
    expect(next.steps[1]).toBe(def.steps[1]);
  });
});

describe('StepPolicyPanel', () => {
  beforeEach(() => TestBed.resetTestingModule());

  it('a command offers every policy; a human step no retry; an end nothing', () => {
    const cmd = setup(command);
    expect(cmd.root.querySelector('.timeout')).not.toBeNull();
    expect(cmd.root.querySelector('.attempts')).not.toBeNull();
    expect(cmd.root.querySelector('.compensation')).not.toBeNull();
    TestBed.resetTestingModule();
    const person = setup(review);
    expect(person.root.querySelector('.timeout')).not.toBeNull();
    expect(person.root.querySelector('.attempts')).toBeNull();
    TestBed.resetTestingModule();
    expect(setup(end).root.textContent?.trim()).toBe('');
  });

  it('each edit emits the whole policy; blank removes; a bad duration is refused and said so', () => {
    const t = setup({ ...command, timeout: 'PT5M' } as Step);
    t.change('.on-error', 'go:s_review');
    expect(t.emitted.at(-1)).toEqual({ timeout: 'PT5M', onError: { transitionTo: 's_review' } });
    t.change('.attempts', '3');
    expect(t.emitted.at(-1)).toEqual({ timeout: 'PT5M', retry: { maxAttempts: 3 } });
    t.change('.timeout', '');
    expect(t.emitted.at(-1)).toEqual({});

    const before = t.emitted.length;
    t.change('.timeout', 'thirty minutes');
    expect(t.emitted.length).toBe(before);
    expect(t.root.querySelector('.error')?.textContent).toContain('stepPolicy.badDuration');
    t.change('.attempts', '0');
    expect(t.root.querySelector('.error')?.textContent).toContain('stepPolicy.badAttempts');
  });

  it('a retry takes a backoff once it exists; a compensation names another step', () => {
    const t = setup({ ...command, retry: { maxAttempts: 2 } } as Step);
    t.change('.backoff', 'exponential');
    expect(t.emitted.at(-1)).toEqual({
      retry: { maxAttempts: 2, backoff: { type: 'exponential' } },
    });
    t.change('.compensation', 's_review');
    expect(t.emitted.at(-1)).toEqual({ retry: { maxAttempts: 2 }, compensation: 's_review' });
  });
});

import { Component, computed, inject, input, output, signal } from '@angular/core';
import type { OnError, Retry, Step } from '@atlas/contracts/workflow-types';
import { LocaleService } from '../core/locale.service.ts';
import { policiesOf, type StepPolicy } from './workflow-graph.ts';

/** ISO 8601 duration, as the DSL's `Duration` (workflow-definition.schema.json). */
const DURATION = /^P(?!$)(\d+Y)?(\d+M)?(\d+W)?(\d+D)?(T(?!$)(\d+H)?(\d+M)?(\d+S)?)?$/;

/**
 * A step's run-time policies in the designer's property panel (EP-34.7): its timeout, where it
 * goes when it fails, and — a command's — how it retries and which step undoes it. Offered only
 * where publish accepts them (`policiesOf`). Every edit emits the step's WHOLE policy, as the
 * config panel emits the whole config; a blank field removes its policy. A duration the DSL would
 * refuse is kept out of the definition and said so beside the field — publish is still the gate.
 */
@Component({
  selector: 'atlas-step-policy',
  styles: `
    :host {
      display: block;
      font-size: 0.75rem;
    }
    h3 {
      margin: var(--space-2) 0 var(--space-1);
      font-size: 0.75rem;
      text-transform: uppercase;
      color: var(--color-fg-muted);
    }
    label {
      display: flex;
      flex-direction: column;
      gap: 2px;
      margin-block-end: var(--space-1);
      color: var(--color-fg-muted);
    }
    fieldset {
      margin: 0 0 var(--space-1);
      padding: 0 0 0 var(--space-2);
      border: none;
      border-inline-start: 2px solid var(--color-border);
    }
    legend {
      padding: 0;
      font-weight: 600;
      color: var(--color-fg-muted);
    }
    input,
    select {
      min-inline-size: 0;
      padding: var(--space-1);
      color: var(--color-fg);
      background: var(--color-bg-hover);
      border: 1px solid transparent;
      border-radius: var(--radius-md);
      font: inherit;
    }
    .error {
      color: var(--color-danger);
      margin: 0;
    }
  `,
  template: `
    @let can = offered();
    @if (can.timeout || can.retry) {
      <h3>{{ locale.t('stepPolicy.title') }}</h3>
    }
    @if (can.timeout) {
      <label>
        {{ locale.t('stepPolicy.timeout') }}
        <input
          class="timeout"
          placeholder="PT30M"
          [value]="step().timeout ?? ''"
          [disabled]="readOnly()"
          (change)="setTimeout($any($event.target).value)"
        />
      </label>
    }
    @if (can.onError) {
      <label>
        {{ locale.t('stepPolicy.onError') }}
        <select
          class="on-error"
          [disabled]="readOnly()"
          (change)="setOnError($any($event.target).value)"
        >
          <option value="" [selected]="onErrorValue() === ''">
            {{ locale.t('stepPolicy.onErrorDefault') }}
          </option>
          <option value="fail" [selected]="onErrorValue() === 'fail'">
            {{ locale.t('stepPolicy.onErrorFail') }}
          </option>
          <option value="compensate" [selected]="onErrorValue() === 'compensate'">
            {{ locale.t('stepPolicy.onErrorCompensate') }}
          </option>
          @for (s of others(); track s.id) {
            <option [value]="'go:' + s.id" [selected]="onErrorValue() === 'go:' + s.id">
              {{ locale.t('stepPolicy.onErrorGoTo') }} {{ s.name ?? s.id }}
            </option>
          }
        </select>
      </label>
    }
    @if (can.retry) {
      <fieldset class="retry">
        <legend>{{ locale.t('stepPolicy.retry') }}</legend>
        <label>
          {{ locale.t('stepPolicy.maxAttempts') }}
          <input
            class="attempts"
            type="number"
            min="1"
            [value]="step().retry?.maxAttempts ?? ''"
            [disabled]="readOnly()"
            (change)="setRetry({ maxAttempts: $any($event.target).value })"
          />
        </label>
        @if (step().retry) {
          <label>
            {{ locale.t('stepPolicy.backoff') }}
            <select
              class="backoff"
              [disabled]="readOnly()"
              (change)="setRetry({ type: $any($event.target).value })"
            >
              <option value="" [selected]="!step().retry?.backoff?.type">—</option>
              <option value="fixed" [selected]="step().retry?.backoff?.type === 'fixed'">
                {{ locale.t('stepPolicy.fixed') }}
              </option>
              <option
                value="exponential"
                [selected]="step().retry?.backoff?.type === 'exponential'"
              >
                {{ locale.t('stepPolicy.exponential') }}
              </option>
            </select>
          </label>
          <label>
            {{ locale.t('stepPolicy.initial') }}
            <input
              class="initial"
              placeholder="PT10S"
              [value]="step().retry?.backoff?.initial ?? ''"
              [disabled]="readOnly()"
              (change)="setRetry({ initial: $any($event.target).value })"
            />
          </label>
        }
      </fieldset>
    }
    @if (can.compensation) {
      <label>
        {{ locale.t('stepPolicy.compensation') }}
        <select
          class="compensation"
          [disabled]="readOnly()"
          (change)="setCompensation($any($event.target).value)"
        >
          <option value="" [selected]="!step().compensation">—</option>
          @for (s of others(); track s.id) {
            <option [value]="s.id" [selected]="step().compensation === s.id">
              {{ s.name ?? s.id }}
            </option>
          }
        </select>
      </label>
    }
    @if (problem()) {
      <p class="error" role="alert">{{ problem() }}</p>
    }
  `,
})
export class StepPolicyPanel {
  protected readonly locale = inject(LocaleService);

  readonly step = input.required<Step>();
  /** Every step of the definition — the targets an error path or a compensation may name. */
  readonly steps = input.required<readonly Step[]>();
  readonly readOnly = input(false);
  /** The step's whole policy after an edit. */
  readonly policyChange = output<StepPolicy>();

  protected readonly offered = computed(() => policiesOf(this.step().kind));
  protected readonly others = computed(() => this.steps().filter((s) => s.id !== this.step().id));
  /** `''` (the default: fail), `fail`, `compensate`, or `go:<stepId>`. */
  protected readonly onErrorValue = computed(() => {
    const e = this.step().onError;
    if (e === undefined) return '';
    return typeof e === 'object' ? `go:${e.transitionTo}` : e;
  });
  protected readonly problem = signal<string | null>(null);

  private current(): StepPolicy {
    const s = this.step();
    return {
      ...(s.timeout !== undefined ? { timeout: s.timeout } : {}),
      ...(s.retry !== undefined ? { retry: s.retry } : {}),
      ...(s.onError !== undefined ? { onError: s.onError } : {}),
      ...(s.compensation !== undefined ? { compensation: s.compensation } : {}),
    };
  }

  private emit(patch: Partial<StepPolicy>, drop: (keyof StepPolicy)[] = []): void {
    const next: StepPolicy = { ...this.current(), ...patch };
    for (const key of drop) delete next[key];
    this.problem.set(null);
    this.policyChange.emit(next);
  }

  /** A duration the DSL accepts, or `undefined` for blank; a bad one is refused and said so. */
  private duration(raw: string): string | undefined | null {
    const v = raw.trim();
    if (v === '') return undefined;
    if (!DURATION.test(v)) {
      this.problem.set(`${this.locale.t('stepPolicy.badDuration')} ${v}`);
      return null;
    }
    return v;
  }

  protected setTimeout(raw: string): void {
    const d = this.duration(raw);
    if (d === null) return;
    if (d === undefined) this.emit({}, ['timeout']);
    else this.emit({ timeout: d });
  }

  protected setOnError(value: string): void {
    if (value === '') return this.emit({}, ['onError']);
    const onError: OnError = value.startsWith('go:')
      ? { transitionTo: value.slice(3) }
      : (value as 'fail' | 'compensate');
    this.emit({ onError });
  }

  protected setRetry(patch: { maxAttempts?: string; type?: string; initial?: string }): void {
    const before = this.step().retry;
    if (patch.maxAttempts !== undefined) {
      const n = Number(patch.maxAttempts);
      if (patch.maxAttempts.trim() === '') return this.emit({}, ['retry']);
      if (!Number.isInteger(n) || n < 1) {
        this.problem.set(this.locale.t('stepPolicy.badAttempts'));
        return;
      }
      return this.emit({ retry: { ...(before ?? {}), maxAttempts: n } });
    }
    if (!before) return;
    const backoff: NonNullable<Retry['backoff']> = { ...(before.backoff ?? {}) };
    if (patch.type !== undefined) {
      if (patch.type === '') delete backoff.type;
      else backoff.type = patch.type as 'fixed' | 'exponential';
    }
    if (patch.initial !== undefined) {
      const d = this.duration(patch.initial);
      if (d === null) return;
      if (d === undefined) delete backoff.initial;
      else backoff.initial = d;
    }
    const { backoff: _b, ...rest } = before;
    void _b;
    this.emit({ retry: Object.keys(backoff).length > 0 ? { ...rest, backoff } : rest });
  }

  protected setCompensation(id: string): void {
    if (id === '') this.emit({}, ['compensation']);
    else this.emit({ compensation: id });
  }
}

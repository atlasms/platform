import {
  ChangeDetectionStrategy,
  Component,
  computed,
  inject,
  input,
  output,
  signal,
} from '@angular/core';
import { LocaleService } from '../core/locale.service.ts';
import { FeelInput } from './feel-input.ts';
import {
  entriesOf,
  fieldKind,
  labelOf,
  optionsOf,
  parseVersion,
  propertiesOf,
  renameKey,
  withProperty,
  type Schema,
} from './schema-form.model.ts';
import { Problem } from '../core/problem.directive.ts';

/**
 * One field of a property panel, rendered from its JSON Schema (EP-23.5; DSL doc §12.3) — and,
 * for an object, each of its properties as a field of its own, recursively. The value flows in;
 * every edit flows out as the field's WHOLE new value (`valueChange`), so the parent replaces
 * rather than patches and the definition stays one immutable signal.
 *
 * FEEL fields — and a data mapping's values — are the FEEL editor (`atlas-feel-input`, EP-23.6).
 */
let fieldCount = 0;

@Component({
  selector: 'atlas-schema-field',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [Problem, FeelInput],
  template: `
    @switch (kind()) {
      @case ('object') {
        <fieldset [class.nested]="depth() > 0">
          @if (label()) {
            <!-- At the top, the label names the form; the panel's own heading already shows it. -->
            <legend [class.sr-only]="depth() === 0">
              {{ label() }}
              @if (required()) {
                <span class="req" aria-hidden="true">*</span>
              }
            </legend>
          }
          @if (description(); as d) {
            @if (depth() === 0) {
              <p class="hint">{{ d }}</p>
            }
          }
          @for (p of properties(); track p.key) {
            <atlas-schema-field
              [schema]="p.schema"
              [value]="child(p.key)"
              [label]="labelOf(p.key)"
              [required]="p.required"
              [choices]="choices()"
              [readOnly]="readOnly()"
              [depth]="depth() + 1"
              [vars]="vars()"
              [fieldKey]="p.key"
              (valueChange)="setChild(p.key, $event)"
            />
          }
        </fieldset>
      }
      @case ('map') {
        <fieldset class="nested">
          <legend>
            {{ label() }}
            @if (required()) {
              <span class="req" aria-hidden="true">*</span>
            }
          </legend>
          @for (row of rows(); track $index) {
            <div class="row">
              <input
                class="key"
                [value]="row[0]"
                [disabled]="readOnly()"
                [attr.aria-label]="label() + ' — ' + locale.t('schemaForm.key')"
                (change)="rename(row[0], $any($event.target).value)"
              />
              <atlas-feel-input
                [value]="row[1]"
                [readOnly]="readOnly()"
                [vars]="vars()"
                [ariaLabel]="label() + ' ' + row[0]"
                (valueChange)="setChild(row[0], $event, true)"
              />
              @if (!readOnly()) {
                <button type="button" class="link remove" (click)="setChild(row[0], undefined)">
                  {{ locale.t('schemaForm.remove') }}
                </button>
              }
            </div>
          }
          @if (!readOnly()) {
            <button type="button" class="link" (click)="addRow()">
              {{ locale.t('schemaForm.addRow') }}
            </button>
          }
        </fieldset>
      }
      @default {
        <div class="field" [title]="description() ?? ''">
          <label class="name" [for]="id" [class.sr-only]="depth() === 0">
            {{ label() }}
            @if (required()) {
              <span class="req" aria-hidden="true">*</span>
            }
          </label>
          @switch (kind()) {
            @case ('boolean') {
              <input
                [id]="id"
                type="checkbox"
                [checked]="value() === true"
                [disabled]="readOnly()"
                (change)="emit($any($event.target).checked ? true : undefined)"
              />
            }
            @case ('number') {
              <input
                [id]="id"
                type="number"
                [value]="value() ?? ''"
                [disabled]="readOnly()"
                (input)="emitNumber($any($event.target).value)"
              />
            }
            @case ('enum') {
              <select [id]="id" [disabled]="readOnly()" (change)="emit($any($event.target).value)">
                @if (!required()) {
                  <option value="" [selected]="value() === undefined">—</option>
                }
                @for (o of options(); track o) {
                  <option [value]="o" [selected]="value() === o">{{ o }}</option>
                }
              </select>
            }
            @case ('choice') {
              <select [id]="id" [disabled]="readOnly()" (change)="emit($any($event.target).value)">
                <option value="" [selected]="!value()">—</option>
                @for (o of options(); track o) {
                  <option [value]="o" [selected]="value() === o">{{ o }}</option>
                }
              </select>
            }
            @case ('version') {
              <input
                [id]="id"
                [value]="value() ?? ''"
                [disabled]="readOnly()"
                placeholder="latest"
                (input)="emitVersion($any($event.target).value)"
              />
            }
            @case ('feel') {
              <atlas-feel-input
                [inputId]="id"
                [value]="text()"
                [readOnly]="readOnly()"
                [vars]="vars()"
                (valueChange)="emit($event)"
              />
            }
            @case ('json') {
              <textarea
                [id]="id"
                class="feel"
                rows="3"
                [value]="json()"
                [disabled]="readOnly()"
                (change)="emitJson($any($event.target).value)"
              ></textarea>
            }
            @default {
              <input
                [id]="id"
                [value]="value() ?? ''"
                [disabled]="readOnly()"
                [placeholder]="placeholder()"
                (input)="emit($any($event.target).value)"
              />
            }
          }
          @if (problem()) {
            <span class="problem" role="alert" atlasProblem>{{ locale.t(problem()!) }}</span>
          }
        </div>
      }
    }
  `,
  styles: `
    :host {
      display: block;
    }
    fieldset {
      margin: 0;
      padding: 0;
      border: none;
      display: flex;
      flex-direction: column;
      gap: var(--spacing-size40);
    }
    fieldset.nested {
      padding-inline-start: var(--spacing-size80);
      border-inline-start: 2px solid var(--color-border);
    }
    legend {
      padding: 0;
      margin-block-end: var(--spacing-size40);
      font-size: var(--font-size-body2);
      font-weight: 600;
      color: var(--color-fg-muted);
    }
    .field {
      display: flex;
      flex-direction: column;
      gap: 2px;
      font-size: var(--font-size-body2);
    }
    .name {
      color: var(--color-fg-muted);
    }
    .req {
      color: var(--color-danger-text);
      margin-inline-start: 2px;
    }
    input,
    select,
    textarea {
      min-inline-size: 0;
    }
    input[type='checkbox'] {
      align-self: flex-start;
    }
    .feel {
      font-family: ui-monospace, monospace;
    }
    /* The target, its Remove, then the expression on a line of its own: three columns side by side
       left the target a few pixels wide in the property panel. */
    .row {
      display: grid;
      grid-template-columns: 1fr auto;
      gap: var(--spacing-size40);
      align-items: center;
      padding-block-end: var(--spacing-size40);
      border-block-end: 1px dashed var(--color-border);
    }
    .row atlas-feel-input {
      grid-column: 1 / -1;
    }
    .row .key {
      font-family: ui-monospace, monospace;
    }
    .hint {
      margin: 0;
      font-size: var(--font-size-body2);
      color: var(--color-fg-muted);
    }
    button.link {
      align-self: flex-start;
      padding: 0;
      color: var(--color-fg-link);
      background: none;
      border: none;
      font: inherit;
      font-size: var(--font-size-body2);
      cursor: pointer;
    }
    .problem {
      color: var(--color-danger-text);
    }
  `,
})
export class SchemaField {
  readonly schema = input.required<Schema>();
  readonly value = input<unknown>(undefined);
  readonly label = input('');
  readonly required = input(false);
  /** The palette entry's closed lists, for a field marked `x-choices`. */
  readonly choices = input<Record<string, unknown> | undefined>(undefined);
  readonly readOnly = input(false);
  readonly depth = input(0);
  /** The workflow's declared var names, for every FEEL field below (EP-23.6). */
  readonly vars = input<readonly string[]>([]);
  /** The property this field is in its parent — a mapping's targets depend on it. */
  readonly fieldKey = input('');
  /** The field's whole new value — `undefined` when it was emptied. */
  readonly valueChange = output<unknown>();

  protected readonly locale = inject(LocaleService);
  protected readonly labelOf = labelOf;
  /** Ties the field's label to its control — unique per instance, not per schema key. */
  protected readonly id = `schema-field-${++fieldCount}`;
  /** A locale key naming what is wrong with what was typed, until it is fixed. */
  protected readonly problem = signal<string | null>(null);

  protected readonly kind = computed(() => fieldKind(this.schema()));
  protected readonly properties = computed(() => propertiesOf(this.schema()));
  protected readonly options = computed(() =>
    optionsOf(this.schema(), this.choices(), this.value()),
  );
  protected readonly rows = computed(() => entriesOf(this.value()));
  protected readonly description = computed(() => {
    const d = this.schema()['description'];
    return typeof d === 'string' ? d : null;
  });
  protected readonly text = computed(() => {
    const v = this.value();
    return typeof v === 'string' ? v : '';
  });
  protected readonly json = computed(() =>
    this.value() === undefined ? '' : JSON.stringify(this.value(), null, 2),
  );
  protected readonly placeholder = computed(() =>
    this.kind() === 'feel' ? '= …' : this.kind() === 'duration' ? 'PT30M' : '',
  );

  protected child(key: string): unknown {
    const v = this.value();
    return typeof v === 'object' && v !== null ? (v as Record<string, unknown>)[key] : undefined;
  }

  /** A property or a mapping row changed; `keepEmpty` keeps a mapping row whose value is blank. */
  protected setChild(key: string, value: unknown, keepEmpty = false): void {
    const next =
      keepEmpty && value === ''
        ? { ...((this.value() as Record<string, unknown> | undefined) ?? {}), [key]: '' }
        : withProperty(this.value(), key, value);
    this.valueChange.emit(Object.keys(next).length === 0 && !this.required() ? undefined : next);
  }

  protected rename(from: string, to: string): void {
    this.valueChange.emit(renameKey(this.value(), from, to.trim()));
  }

  /**
   * A new mapping row: a target to fill in, and a FEEL expression to give it. An `output` maps INTO
   * the workflow's vars (`vars.…`); an `input` maps into the command or sub-flow's payload — its
   * own field names, so its new row is not a `vars.` path.
   */
  protected addRow(): void {
    const current = (this.value() as Record<string, unknown> | undefined) ?? {};
    const base = this.fieldKey() === 'output' ? 'vars.new' : 'field';
    let n = 1;
    while (`${base}${n}` in current) n++;
    this.valueChange.emit({ ...current, [`${base}${n}`]: '= ' });
  }

  protected emit(value: unknown): void {
    this.problem.set(null);
    this.valueChange.emit(value === '' ? undefined : value);
  }

  protected emitNumber(text: string): void {
    this.emit(text.trim() === '' ? undefined : Number(text));
  }

  protected emitVersion(text: string): void {
    const v = parseVersion(text);
    if (v === null) {
      this.problem.set('schemaForm.badVersion');
      return;
    }
    this.emit(v);
  }

  protected emitJson(text: string): void {
    if (text.trim() === '') return this.emit(undefined);
    try {
      this.emit(JSON.parse(text));
    } catch {
      this.problem.set('schemaForm.badJson');
    }
  }
}

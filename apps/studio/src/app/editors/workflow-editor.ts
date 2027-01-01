import { HttpErrorResponse } from '@angular/common/http';
import {
  ChangeDetectionStrategy,
  Component,
  DestroyRef,
  ElementRef,
  Injector,
  afterNextRender,
  computed,
  effect,
  inject,
  input,
  signal,
  untracked,
  viewChild,
  type OnInit,
} from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import {
  FCanvasComponent,
  FFlowComponent,
  FFlowModule,
  type FCreateConnectionEvent,
  type FMoveNodesEvent,
  type FSelectionChangeEvent,
} from '@foblex/flow';
import { ContentText } from '../core/content-text.directive.ts';
import type {
  StepConfig,
  StepKind,
  ValidationIssue,
  VarDecl,
} from '@atlas/contracts/workflow-types';
import type {
  DraftInput,
  PaletteEntry,
  Workflow,
  WorkflowDefinition,
  WorkflowInstance,
} from '../core/generated/bms.types.ts';
import { Announcer, announce } from '../core/announcer.ts';
import { LocaleService } from '../core/locale.service.ts';
import { CategoriesService } from '../core/categories.service.ts';
import { pickerOptions } from '../core/category-tree.ts';
import type { Category } from '../core/generated/mam.types.ts';
import { MediaTypesStore } from '../core/media-types.store.ts';
import { PermissionService } from '../core/permission.service.ts';
import { SessionStore } from '../core/session.store.ts';
import { LivePause } from '../core/live-pause.ts';
import { WebSocketService } from '../core/websocket.service.ts';
import { WorkflowsService } from '../core/workflows.service.ts';
import { EditorStore } from '../workbench/editor.store.ts';
import { EditorHeader } from './editor-header.ts';
import { FlowTheme } from './flow-theme.ts';
import { provideFlowA11y } from './flow-a11y.ts';
import {
  addStep,
  connect,
  connectTargets,
  outline,
  moveSteps,
  nextFreePoint,
  removeSelection,
  renameStep,
  initialOf,
  initialText,
  newVar,
  setHeader,
  setScope,
  setStepPolicy,
  setVars,
  VAR_NAME,
  VAR_TYPES,
  setDefaultEdge,
  setEdge,
  setStepConfig,
  stepOfConnector,
  toGraph,
} from './workflow-graph.ts';
import type { OutlineRow, StepPolicy } from './workflow-graph.ts';
import { StepPolicyPanel } from './step-policy.ts';
import { FeelInput } from './feel-input.ts';
import { OVERLAY_REFRESH_MS, isLive, stepStatuses } from './instance-overlay.model.ts';
import { SchemaField } from './schema-field.ts';
import { Problem } from '../core/problem.directive.ts';
import { When } from '../core/format.pipes.ts';
import { formatWhen } from '../core/format.ts';
import { ServiceWords } from '../core/service-words.component.ts';
import { asSaid, Refusals } from '../core/refusals.ts';

/** How long the designer waits after an edit before asking BMS to judge the graph (DSL §12.2). */
export const VALIDATE_DEBOUNCE_MS = 400;

/**
 * What a save sends and what "dirty" compares: the WHOLE editable definition. It used to be the
 * graph alone (steps and transitions), so a change to the scope, the vars, the name or the
 * description left Save disabled — the scope could not be saved on its own.
 */
const graphOf = (d: WorkflowDefinition) =>
  JSON.stringify({
    n: d.name,
    d: d.description,
    sc: d.scope,
    v: d.vars,
    s: d.steps,
    t: d.transitions,
  });

/**
 * The workflow designer (EP-23.4; DSL doc §12): a workflow's graph on a Foblex Flow canvas, edited
 * THIN over the definition — every gesture is a pure operation on the definition signal
 * (workflow-graph.ts), and the canvas only renders what that signal says.
 *
 * - Steps are added from the palette (BMS's `GET /workflows/palette`, EP-23.1), dragged (their
 *   `position` written back — presentation only), connected out → in, and removed with their
 *   edges. What the canvas can know for certain it refuses at once (an edge into a start, out of
 *   an end, onto itself, or twice); the rest is BMS's validator, asked {@link VALIDATE_DEBOUNCE_MS}
 *   after each edit, whose issues are painted on the steps and edges they name.
 * - Save is the whole graph over the revision read (`PUT /draft?revision=`): a 409 is someone
 *   else's save in between, and the workflow is read again rather than written over.
 * - With no open draft the latest published version is shown; saving opens the next draft.
 *   Without `workflow:admin`, or once archived, the canvas is read-only.
 *
 * A step's configuration (23.5), a condition's FEEL (23.6) and publishing (23.7) are next.
 */
@Component({
  selector: 'atlas-workflow-editor',
  changeDetection: ChangeDetectionStrategy.OnPush,
  // Focusable, so Delete reaches THIS designer — every tab stays mounted, so a document-wide
  // listener would delete in every open workflow at once.
  host: { tabindex: '-1', '(keydown)': 'onKey($event)' },
  // EP-45.5: Foblex's keyboard layer, its messages from the locales.
  providers: [provideFlowA11y()],
  imports: [
    ServiceWords,
    ContentText,
    When,
    Problem,
    FFlowModule,
    FlowTheme,
    SchemaField,
    FeelInput,
    StepPolicyPanel,
    EditorHeader,
  ],
  template: `
    <atlas-flow-theme />
    @if (workflow(); as w) {
      <atlas-editor-header
        [heading]="def()?.name || w.name"
        headingText=""
        [version]="headVersion(w)"
      >
        <span class="tag" [class.success]="w.state === 'active'">{{
          locale.t('workflowsPanel.state.' + w.state)
        }}</span>
        @if (w.draftVersion !== undefined && w.state !== 'draft') {
          <span class="tag warning">{{ locale.t('workflowsPanel.draft') }}</span>
        }
        @if (instances().length > 0) {
          <select
            class="instances"
            [attr.aria-label]="locale.t('workflowEditor.instances')"
            [disabled]="busy() || dirty()"
            (change)="watch($any($event.target).value)"
          >
            <option value="" [selected]="!overlay()">
              {{ locale.t('workflowEditor.design') }}
            </option>
            @for (i of instances(); track i.id) {
              <option [value]="i.id" [selected]="overlay()?.id === i.id">
                {{ i.startedAt | when }} ·
                {{ locale.t('workflowEditor.instanceState.' + i.state) }} · v{{ i.version }}
              </option>
            }
          </select>
        }
        @if (versionChoices().length > 1 && !overlay()) {
          <select
            class="versions"
            [attr.aria-label]="locale.t('workflowEditor.versions')"
            [disabled]="busy() || dirty()"
            (change)="view($any($event.target).value)"
          >
            @for (v of versionChoices(); track v.value) {
              <option [value]="v.value" [selected]="v.value === viewingValue()">
                {{ v.label }}
              </option>
            }
          </select>
        }
        <button
          type="button"
          class="action fit"
          [title]="locale.t('workflowEditor.fit')"
          [attr.aria-label]="locale.t('workflowEditor.fit')"
          (click)="fit()"
        >
          <span class="codicon codicon-screen-full" aria-hidden="true"></span>
        </button>
        @if (canEdit()) {
          <button class="primary" type="button" [disabled]="busy() || !dirty()" (click)="save()">
            {{ locale.t('workflowEditor.save') }}
          </button>
          <button type="button" [disabled]="busy() || !dirty()" (click)="revert()">
            {{ locale.t('workflowEditor.revert') }}
          </button>
          @if (w.draftVersion !== undefined || dirty()) {
            <button
              type="button"
              class="publish"
              [disabled]="!canPublish()"
              [attr.title]="publishBlocked() ? locale.t('workflowEditor.publishBlocked') : null"
              (click)="publish()"
            >
              {{ locale.t(dirty() ? 'workflowEditor.saveAndPublish' : 'workflowEditor.publish') }}
            </button>
          }
        } @else {
          <span class="tag">{{ locale.t('workflowEditor.readOnly') }}</span>
        }
        @if (isAdmin() && viewing() === null) {
          @if (w.state === 'active') {
            <button type="button" [disabled]="busy()" (click)="move('deactivate')">
              {{ locale.t('workflowEditor.deactivate') }}
            </button>
          } @else if (w.state === 'inactive') {
            <button type="button" [disabled]="busy()" (click)="move('activate')">
              {{ locale.t('workflowEditor.activate') }}
            </button>
          }
          @if (w.state === 'active' || w.state === 'inactive') {
            <button type="button" class="danger" [disabled]="busy()" (click)="archive()">
              {{
                locale.t(
                  confirmArchive() ? 'workflowEditor.confirmArchive' : 'workflowEditor.archive'
                )
              }}
            </button>
          }
        }
      </atlas-editor-header>

      @if (canEdit()) {
        <nav class="palette" [attr.aria-label]="locale.t('workflowEditor.palette')">
          @for (p of palette(); track p.kind) {
            <button type="button" [attr.data-kind]="p.kind" (click)="add(p.kind)">
              <span class="codicon {{ glyph(p.kind) }}" aria-hidden="true"></span>
              {{ kindLabel(p) }}
            </button>
          }
          <button
            type="button"
            class="danger"
            [disabled]="selectedSteps().length + selectedEdges().length === 0"
            (click)="removeSelected()"
          >
            {{ locale.t('workflowEditor.remove') }}
          </button>
        </nav>
      }

      @if (error()) {
        <p class="error" role="alert">{{ error() }}</p>
      }
      @if (notice()) {
        <p class="notice">{{ notice() }}</p>
      }

      <div class="body">
        <f-flow
          [attr.aria-label]="def()?.name || w.name"
          fDraggable
          [fDraggableDisabled]="!canEdit()"
          (fCreateConnection)="onConnect($event)"
          (fMoveNodes)="onMove($event)"
          (fSelectionChange)="onSelect($event)"
          (fDeleteSelected)="removeSelected()"
        >
          <f-canvas fZoom>
            <f-connection-for-create />
            <ng-container ngProjectAs="[fConnections]">
              @for (e of graph().edges; track e.id) {
                <f-connection
                  [fConnectionId]="e.id"
                  [fSourceId]="e.source"
                  [fTargetId]="e.target"
                  fType="segment"
                  fBehavior="fixed"
                  [attr.aria-label]="edgeName(e.id)"
                  [class.marker-error]="e.marker === 'error'"
                  [class.marker-warning]="e.marker === 'warning'"
                  [class.default]="e.isDefault"
                >
                  @if (e.label) {
                    <div fConnectionContent class="edge-label">{{ e.label }}</div>
                  }
                </f-connection>
              }
            </ng-container>
            <ng-container ngProjectAs="[fNodes]">
              @for (n of graph().nodes; track n.id) {
                <div
                  fNode
                  fDragHandle
                  class="step"
                  [fNodeId]="n.id"
                  [fNodePosition]="n.position"
                  [fNodeDraggingDisabled]="!canEdit()"
                  [attr.data-kind]="n.kind"
                  [attr.data-marker]="n.marker ?? null"
                  [attr.data-status]="n.status ?? null"
                  [attr.title]="issuesOf(n.id)"
                  [attr.aria-label]="nodeName(n)"
                >
                  @if (n.target) {
                    <div
                      fConnector
                      class="port in"
                      fConnectorType="target"
                      [fConnectorDisabled]="!canEdit()"
                      [fConnectorId]="n.target"
                    ></div>
                  }
                  <span class="codicon glyph {{ glyph(n.kind) }}" aria-hidden="true"></span>
                  <span class="label" atlasText>{{ n.label }}</span>
                  @if (n.source) {
                    <div
                      fConnector
                      class="port out"
                      fConnectorType="source"
                      [fConnectorDisabled]="!canEdit()"
                      [fConnectorId]="n.source"
                    ></div>
                  }
                </div>
              }
            </ng-container>
          </f-canvas>
        </f-flow>

        <aside class="side">
          <!-- EP-45.5: the canvas as a list, in the order the flow runs — one stop in the tab order. -->
          <section class="outline">
            <h3 id="{{ tabId() }}-steps">{{ locale.t('workflowEditor.steps') }}</h3>
            <p class="muted hint" id="{{ tabId() }}-steps-hint">
              {{ locale.t('workflowEditor.stepsHint') }}
            </p>
            <ul
              role="listbox"
              class="steps"
              aria-multiselectable="true"
              [attr.aria-labelledby]="tabId() + '-steps'"
              [attr.aria-describedby]="tabId() + '-steps-hint'"
            >
              @for (row of outlineRows(); track row.step.id) {
                <li
                  role="option"
                  [attr.data-step]="row.step.id"
                  [attr.data-marker]="markerOf(row.step.id)"
                  [attr.aria-selected]="selectedSteps().includes(row.step.id)"
                  [attr.tabindex]="row.step.id === outlineActive() ? 0 : -1"
                  [attr.aria-label]="rowName(row)"
                  (click)="pickStep(row.step.id)"
                  (keydown)="onOutlineKey($event)"
                >
                  <span class="codicon {{ glyph(row.step.kind) }}" aria-hidden="true"></span>
                  <span class="name" atlasText>{{ row.step.name || row.step.id }}</span>
                  <span class="kind">{{ locale.t('workflowEditor.kind.' + row.step.kind) }}</span>
                  @if (markerOf(row.step.id); as m) {
                    <span class="marker">{{
                      locale.t(
                        m === 'error' ? 'workflowEditor.hasError' : 'workflowEditor.hasWarning'
                      )
                    }}</span>
                  }
                  @if (statusOf(row.step.id); as st) {
                    <span class="status">{{ locale.t('workflowEditor.status.' + st) }}</span>
                  }
                  @if (row.step.kind !== 'end') {
                    <span class="exits">
                      @if (row.exits.length > 0) {
                        <span class="codicon codicon-arrow-right flip" aria-hidden="true"></span>
                        <span class="sr-only">{{ locale.t('workflowEditor.goesTo') }}</span>
                        <span atlasText>{{ exitNames(row) }}</span>
                      } @else {
                        {{ locale.t('workflowEditor.noExits') }}
                      }
                    </span>
                  }
                </li>
              }
            </ul>
          </section>
          @if (!overlay() && canStart()) {
            <details class="start" [open]="starting()">
              <summary (click)="starting.set(!starting()); $event.preventDefault()">
                {{ locale.t('workflowEditor.start') }}
              </summary>
              <label>
                {{ locale.t('workflowEditor.startAsset') }}
                <input [value]="startAsset()" (input)="startAsset.set($any($event.target).value)" />
              </label>
              <label>
                {{ locale.t('workflowEditor.startVars') }}
                <textarea
                  rows="3"
                  [value]="startVars()"
                  (input)="startVars.set($any($event.target).value)"
                ></textarea>
              </label>
              <button type="button" class="start-run" [disabled]="busy()" (click)="startRun()">
                {{ locale.t('workflowEditor.startSubmit') }}
              </button>
            </details>
          }
          @if (overlay(); as run) {
            <section class="run" [attr.data-state]="run.state">
              <h3>{{ locale.t('workflowEditor.run') }}</h3>
              <p>
                {{ locale.t('workflowEditor.instanceState.' + run.state) }} · v{{ run.version }}
                @if (live()) {
                  <span class="muted">· {{ locale.t('workflowEditor.following') }}</span>
                }
              </p>
              <p class="muted">
                {{ locale.t('workflowEditor.startedBy') }} {{ run.startedBy }} ·
                {{ run.startedAt | when }}
                @if (run.endedAt) {
                  → {{ run.endedAt | when }}
                }
              </p>
              @if (run.error) {
                <p class="error" [atlasWords]="run.error"></p>
              }
              @if (canAct()) {
                @for (stepId of waitingSteps(run); track stepId) {
                  <details class="signal" [attr.data-step]="stepId">
                    <summary>
                      {{ locale.t('workflowEditor.signal') }} — {{ stepName(stepId) }}
                    </summary>
                    <label>
                      {{ locale.t('workflowEditor.signalPayload') }}
                      <textarea
                        rows="3"
                        [value]="signalPayload()"
                        (input)="signalPayload.set($any($event.target).value)"
                      ></textarea>
                    </label>
                    <button
                      type="button"
                      class="send-signal"
                      [disabled]="busy()"
                      (click)="sendSignal(run.id, stepId)"
                    >
                      {{ locale.t('workflowEditor.signalSubmit') }}
                    </button>
                  </details>
                }
              }
              <ol class="history">
                @for (h of run.history ?? []; track h.seq) {
                  <li [attr.data-event]="h.event">
                    <span class="at">{{ h.at | when: 'timeSeconds' }}</span>
                    {{ stepName(h.stepId) }} — {{ locale.t('workflowEditor.event.' + h.event) }}
                  </li>
                }
              </ol>
            </section>
          }
          @if (selectedStep(); as s) {
            <label>
              {{ locale.t('workflowEditor.stepName') }}
              <input
                class="step-name"
                atlasText
                [value]="s.name ?? ''"
                [disabled]="!canEdit()"
                (input)="rename(s.id, $any($event.target).value)"
              />
            </label>
            <p class="muted">{{ locale.t('workflowEditor.kind.' + s.kind) }} · {{ s.id }}</p>
            @if (s.kind !== 'end') {
              <section class="leads">
                <h3>{{ locale.t('workflowEditor.goesTo') }}</h3>
                @for (x of exitsOf(s.id); track x.transition.id) {
                  <button type="button" class="link exit" (click)="pickEdge(x.transition.id)">
                    <span class="codicon codicon-arrow-right flip" aria-hidden="true"></span>
                    <span atlasText>{{ x.to?.name || x.transition.to }}</span>
                    @if (x.transition.name || x.transition.when) {
                      <span class="muted">({{ x.transition.name || x.transition.when }})</span>
                    }
                  </button>
                } @empty {
                  <p class="muted">{{ locale.t('workflowEditor.noExits') }}</p>
                }
                @if (canEdit() && targetsOf(s.id).length > 0) {
                  <select
                    class="connect-to"
                    [attr.aria-label]="locale.t('workflowEditor.connectTo')"
                    (change)="connectTo(s.id, $any($event.target))"
                  >
                    <option value="" selected>{{ locale.t('workflowEditor.connectTo') }}</option>
                    @for (target of targetsOf(s.id); track target.id) {
                      <option atlasText [value]="target.id">{{ target.name || target.id }}</option>
                    }
                  </select>
                }
              </section>
            }
            @if (entryOf(s.kind); as entry) {
              <h3>{{ locale.t('workflowEditor.config') }}</h3>
              <!-- The chosen command's payload fields and answers, offered — not guessed (EP-23). -->
              @if (commandOf(s); as cmd) {
                <section class="command-help">
                  @if (cmd.input) {
                    <p class="muted">{{ locale.t('workflowEditor.commandInputs') }}</p>
                    <ul class="inputs">
                      @for (f of cmd.input.fields; track f) {
                        <li [class.missing]="!hasInput(s, f) && cmd.input.required.includes(f)">
                          @if (hasInput(s, f)) {
                            <span class="codicon codicon-check" aria-hidden="true"></span>
                            <code>{{ f }}</code>
                          } @else {
                            <button
                              type="button"
                              class="link add-input"
                              [disabled]="!canEdit()"
                              (click)="addInput(s.id, f)"
                            >
                              + <code>{{ f }}</code>
                            </button>
                          }
                          @if (cmd.input.required.includes(f)) {
                            <span class="req">{{ locale.t('workflowEditor.required') }}</span>
                          }
                        </li>
                      }
                    </ul>
                  }
                  @if (cmd.completes.length > 0 && !awaitsOf(s)) {
                    <p class="muted">{{ locale.t('workflowEditor.commandAnswers') }}</p>
                    @for (e of cmd.completes; track e) {
                      <button
                        type="button"
                        class="link await"
                        [disabled]="!canEdit()"
                        (click)="awaitAnswer(s.id, e)"
                      >
                        {{ locale.t('workflowEditor.awaitThis') }} <code>{{ e }}</code>
                      </button>
                    }
                  }
                </section>
              }
              <atlas-schema-field
                class="config"
                [label]="locale.t('workflowEditor.config')"
                [schema]="entry.configSchema"
                [value]="s.config ?? {}"
                [choices]="entry.choices"
                [readOnly]="!canEdit()"
                [vars]="varNames()"
                (valueChange)="configure(s.id, $event)"
              />
            } @else if (!canEdit() && s.config) {
              <!-- The palette is an admin's (EP-23.1): a reader sees the configuration as it is. -->
              <h3>{{ locale.t('workflowEditor.config') }}</h3>
              <pre class="json">{{ jsonOf(s.config) }}</pre>
            }
            <!-- EP-34.7: the step's timeout, error path, retry and compensation. -->
            <atlas-step-policy
              [step]="s"
              [steps]="def()?.steps ?? []"
              [readOnly]="!canEdit()"
              (policyChange)="setPolicy(s.id, $event)"
            />
          } @else if (selectedEdge(); as e) {
            <label>
              {{ locale.t('workflowEditor.edgeName') }}
              <input
                [value]="e.name ?? ''"
                [disabled]="!canEdit()"
                (input)="editEdge(e.id, { name: $any($event.target).value })"
              />
            </label>
            @if (fromBranch(e.from)) {
              <div class="when">
                <span>{{ locale.t('workflowEditor.when') }}</span>
                <atlas-feel-input
                  [value]="e.when ?? ''"
                  [readOnly]="!canEdit()"
                  [vars]="varNames()"
                  [ariaLabel]="locale.t('workflowEditor.when')"
                  (valueChange)="editEdge(e.id, { when: $event })"
                />
              </div>
              <label class="check">
                <input
                  type="checkbox"
                  [checked]="e.isDefault === true"
                  [disabled]="!canEdit()"
                  (change)="makeDefault(e.id, $any($event.target).checked)"
                />
                {{ locale.t('workflowEditor.isDefault') }}
              </label>
            }
            <p class="ends">
              {{ locale.t('workflowEditor.edgeFrom') }}
              <button type="button" class="link from" atlasText (click)="pickStep(e.from)">
                {{ stepName(e.from) }}
              </button>
              {{ locale.t('workflowEditor.edgeTo') }}
              <button type="button" class="link to" atlasText (click)="pickStep(e.to)">
                {{ stepName(e.to) }}
              </button>
            </p>
            <p class="muted">{{ e.id }}</p>
          } @else if (def(); as d) {
            <!-- The workflow itself: its name, what it is for, and the vars its steps share. -->
            <section class="workflow">
              <h3>{{ locale.t('workflowEditor.workflow') }}</h3>
              <label>
                {{ locale.t('workflowEditor.name') }}
                <input
                  class="wf-name"
                  atlasText
                  maxlength="200"
                  [value]="d.name ?? ''"
                  [disabled]="!canEdit()"
                  (input)="editHeader({ name: $any($event.target).value })"
                />
                @if ((d.name ?? '').trim() === '') {
                  <span class="problem" atlasProblem>{{
                    locale.t('workflowEditor.nameRequired')
                  }}</span>
                }
              </label>
              <label>
                {{ locale.t('workflowEditor.description') }}
                <textarea
                  class="wf-description"
                  atlasText
                  rows="2"
                  [value]="d.description ?? ''"
                  [disabled]="!canEdit()"
                  (input)="editHeader({ description: $any($event.target).value })"
                ></textarea>
              </label>
              <h3>{{ locale.t('workflowEditor.vars') }}</h3>
              <p class="muted">{{ locale.t('workflowEditor.varsHint') }}</p>
              @for (v of d.vars ?? []; track $index; let i = $index) {
                <div class="var" [attr.data-var]="v.name">
                  <input
                    class="var-name"
                    [attr.aria-label]="locale.t('workflowEditor.varName')"
                    [value]="v.name"
                    [disabled]="!canEdit()"
                    (change)="editVar(i, { name: $any($event.target).value.trim() })"
                  />
                  <select
                    class="var-type"
                    [attr.aria-label]="locale.t('workflowEditor.varType')"
                    [disabled]="!canEdit()"
                    (change)="editVar(i, { type: $any($event.target).value })"
                  >
                    @for (t of varTypes; track t) {
                      <option [value]="t" [selected]="v.type === t">{{ t }}</option>
                    }
                  </select>
                  <input
                    class="var-initial"
                    [attr.aria-label]="locale.t('workflowEditor.varInitial')"
                    [placeholder]="locale.t('workflowEditor.varInitial')"
                    [value]="initialText(v)"
                    [disabled]="!canEdit()"
                    (change)="editInitial(i, $any($event.target).value)"
                  />
                  @if (canEdit()) {
                    <button type="button" class="link danger" (click)="removeVar(i)">
                      {{ locale.t('workflowEditor.removeVar') }}
                    </button>
                  }
                  @if (varProblem()[i]; as p) {
                    <span class="problem" atlasProblem>{{ locale.t(p) }}</span>
                  }
                </div>
              }
              @if (canEdit()) {
                <button type="button" class="link add-var" (click)="addVar()">
                  + {{ locale.t('workflowEditor.addVar') }}
                </button>
              }
            </section>
            <!-- EP-34.8: where this flow applies; the most specific active flow wins (bms.md §13k). -->
            <section class="scope">
              <h3>{{ locale.t('workflowEditor.scope') }}</h3>
              <label>
                {{ locale.t('workflowEditor.scopeCategory') }}
                <select
                  class="scope-category"
                  [disabled]="!canEdit()"
                  (change)="editScope({ categoryId: $any($event.target).value })"
                >
                  <option value="" [selected]="!d.scope?.categoryId">
                    {{ locale.t('workflowEditor.scopeAny') }}
                  </option>
                  @for (o of categoryOptions(); track o.id) {
                    <option [value]="o.id" [selected]="d.scope?.categoryId === o.id">
                      {{ o.label }}
                    </option>
                  }
                </select>
              </label>
              <label>
                {{ locale.t('workflowEditor.scopeMediaType') }}
                <select
                  class="scope-media-type"
                  [disabled]="!canEdit()"
                  (change)="editScope({ mediaType: $any($event.target).value })"
                >
                  <option value="" [selected]="!d.scope?.mediaType">
                    {{ locale.t('workflowEditor.scopeAny') }}
                  </option>
                  @for (m of mediaTypes.entries(); track m.key) {
                    <option [value]="m.key" [selected]="d.scope?.mediaType === m.key">
                      {{ m.labels?.[locale.locale()] ?? m.labels?.['en'] ?? m.key }}
                    </option>
                  }
                </select>
              </label>
              <p class="muted">{{ locale.t('workflowEditor.scopeHint') }}</p>
            </section>
          }
          <h3>{{ locale.t('workflowEditor.issues') }}</h3>
          @if (validating()) {
            <p class="muted">{{ locale.t('workflowEditor.validating') }}</p>
          } @else if (issues().length === 0) {
            <p class="muted">{{ locale.t('workflowEditor.noIssues') }}</p>
          }
          <ul class="issues">
            @for (i of issues(); track $index) {
              <li [attr.data-severity]="i.severity">
                <!-- Where it is, and a way there: the step or edge it names, selected on a click. -->
                @if (i.stepId || i.transitionId) {
                  <button type="button" class="link goto" (click)="goTo(i)">
                    {{ i.stepId ? stepName(i.stepId) : i.transitionId }}
                    @if (fieldOf(i); as f) {
                      <span class="field">({{ f }})</span>
                    }
                  </button>
                }
                <code>{{ i.code }}</code> <span [atlasWords]="i.message"></span>
              </li>
            }
          </ul>
        </aside>
      </div>
    } @else if (error()) {
      <p class="error" role="alert">{{ error() }}</p>
    } @else {
      <p class="muted">{{ locale.t('editor.loading') }}</p>
    }
  `,
  styles: `
    :host(:focus) {
      outline: none;
    }
    :host {
      --editor-head-inset: var(--spacing-size120);
      --editor-head-gap: 0;
      display: flex;
      flex-direction: column;
      block-size: 100%;
      min-block-size: 0;
      container-type: inline-size;
    }

    .versions,
    .instances {
      max-inline-size: 14rem;
    }

    .palette {
      display: flex;
      flex-wrap: wrap;
      gap: var(--spacing-size40);
      padding: var(--spacing-size40) var(--spacing-size80);
      border-block-end: 1px solid var(--color-border);
    }
    button.link {
      background: none;
    }
    button.danger {
      color: var(--color-danger-text);
      margin-inline-start: auto;
    }

    .history {
      margin: 0;
      padding-inline-start: var(--spacing-size120);
      font-size: var(--font-size-body2);
    }
    .history [data-event='failed'] {
      color: var(--color-danger-text);
    }
    .history .at {
      color: var(--color-fg-muted);
      font-family: ui-monospace, monospace;
    }
    .run p {
      margin: 0 0 var(--spacing-size40);
      font-size: var(--font-size-body2);
    }
    .instances,
    .versions {
      padding: var(--spacing-size40);
      color: inherit;
      background: var(--color-bg-hover);
      border: 1px solid transparent;
      border-radius: var(--radius-small);
      font: inherit;
    }
    /* One row the height of the tab: the property panel scrolls within it. Sized by content, a long
       panel (a command's mappings and policy) stretched the canvas past the window. */
    .body {
      flex: 1;
      display: grid;
      grid-template-columns: 1fr 22rem;
      grid-template-rows: minmax(0, 1fr);
      min-block-size: 0;
    }
    /* A diagram's coordinates are physical: it lays out left to right in every language. Inherited,
       right-to-left put each step's ports on the wrong sides and drew its connections off them. */
    f-flow {
      direction: ltr;
      display: block;
      block-size: 100%;
      min-block-size: 24rem;
    }
    /* The canvas is one stop in the tab order (Foblex's keyboard layer): it shows when it has it. */
    f-flow:focus-visible {
      outline: var(--size-stroke) solid var(--color-focus);
      outline-offset: calc(-1 * var(--size-stroke));
    }
    .outline .hint {
      margin: 0 0 var(--spacing-size40);
      font-size: var(--font-size-body2);
    }
    .steps {
      list-style: none;
      margin: 0 0 var(--spacing-size80);
      padding: 0;
      max-block-size: 14rem;
      overflow: auto;
      border: 1px solid var(--color-border);
      border-radius: var(--radius-small);
    }
    .steps [role='option'] {
      display: flex;
      flex-wrap: wrap;
      align-items: baseline;
      gap: 0 var(--spacing-size40);
      padding: 2px var(--spacing-size80);
      cursor: default;
    }
    .steps [role='option']:hover {
      background: var(--color-bg-hover);
    }
    .steps [role='option'][aria-selected='true'] {
      color: var(--color-fg-selected);
      background: var(--color-bg-selected);
      outline: var(--size-stroke) solid var(--color-border-selected);
      outline-offset: -1px;
    }
    .steps [role='option']:focus-visible {
      outline: var(--size-stroke) solid var(--color-focus);
      outline-offset: calc(-1 * var(--size-stroke));
    }
    .steps .kind,
    .steps .exits,
    .steps .status {
      font-size: var(--font-size-body2);
      color: var(--color-fg-muted);
    }
    .steps [aria-selected='true'] .kind,
    .steps [aria-selected='true'] .exits,
    .steps [aria-selected='true'] .status {
      color: inherit;
    }
    .steps .exits {
      flex-basis: 100%;
      padding-inline-start: calc(16px + var(--spacing-size40));
    }
    .steps .marker {
      font-size: var(--font-size-body2);
      color: var(--color-danger-text);
    }
    .steps [data-marker='warning'] .marker {
      color: var(--color-warning-text);
    }
    .steps [aria-selected='true'] .marker {
      color: inherit;
    }
    .leads {
      display: flex;
      flex-direction: column;
      align-items: flex-start;
      gap: var(--spacing-size40);
      margin-block-end: var(--spacing-size80);
    }
    .leads p {
      margin: 0;
    }
    .leads button.link,
    .ends button.link {
      padding: 0;
      color: var(--color-fg-link);
      background: none;
      font: inherit;
    }
    .leads .connect-to {
      align-self: stretch;
    }
    .ends {
      margin: 0 0 var(--spacing-size40);
    }
    .step {
      display: flex;
      align-items: center;
      gap: var(--spacing-size40);
      block-size: 36px;
      min-inline-size: 7.5rem;
      max-inline-size: 10rem;
      padding: 0 var(--spacing-size80);
      color: var(--color-fg);
      background: var(--color-bg-raised);
      border: 1px solid var(--color-border);
      border-radius: var(--radius-small);
      font-size: var(--font-size-label1);
      user-select: none;
    }
    .step[data-kind='start'],
    .step[data-kind='end'] {
      border-radius: 18px;
    }
    .step[data-kind='branch'],
    .step[data-kind='parallel'] {
      border-style: dashed;
    }
    .step[data-status='done'] {
      border-color: var(--color-success);
    }
    .step[data-status='active'],
    .step[data-status='waiting'] {
      color: var(--color-fg-selected);
      border-color: var(--color-focus);
      background: var(--color-bg-selected);
      box-shadow: 0 0 0 1px var(--color-focus);
    }
    .step[data-marker='warning'],
    .step[data-status='compensated'] {
      border-color: var(--color-warning);
    }
    .step[data-marker='error'],
    .step[data-status='failed'] {
      border-color: var(--color-danger);
      background: var(--color-danger-bg);
    }
    :host ::ng-deep .f-selected.step {
      outline: var(--size-stroke) solid var(--color-focus);
    }
    .label {
      unicode-bidi: plaintext;
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
    }
    .port {
      inline-size: 10px;
      block-size: 10px;
      flex: none;
      background: var(--color-bg);
      border: 2px solid var(--color-fg-muted);
      border-radius: 50%;
    }
    .port.in {
      margin-inline-start: calc(-1 * var(--spacing-size80) - 6px);
    }
    .port.out {
      margin-inline-start: auto;
      margin-inline-end: calc(-1 * var(--spacing-size80) - 6px);
    }
    .edge-label {
      padding: 0 var(--spacing-size40);
      color: var(--color-fg-muted);
      background: var(--color-bg);
      font-size: var(--font-size-body2);
    }
    .side {
      padding: var(--spacing-size80);
      min-block-size: 0;
      overflow: auto;
      border-inline-start: 1px solid var(--color-border);
    }
    /* No room for both (a narrow window, 200% zoom, a split editor): the canvas takes the full width
       and the rest goes under it, where the column above left it none (EP-45.9). It is shorter than
       the window, so that there is always something beside it to scroll the editor by. */
    @container (width < 640px) {
      .body {
        display: block;
        flex: none;
      }
      f-flow {
        block-size: min(24rem, 60vh);
        min-block-size: 0;
      }
      .side {
        overflow: visible;
        border-block-start: 1px solid var(--color-border);
        border-inline-start: none;
      }
    }
    .side h3 {
      margin: var(--spacing-size80) 0 var(--spacing-size40);
      font-size: var(--font-size-body2);
      text-transform: uppercase;
      color: var(--color-fg-muted);
    }
    .side label {
      display: flex;
      flex-direction: column;
      gap: var(--spacing-size40);
      margin-block-end: var(--spacing-size40);
    }
    .side .when {
      display: flex;
      flex-direction: column;
      gap: var(--spacing-size40);
      margin-block-end: var(--spacing-size40);
    }
    .side label.check {
      flex-direction: row;
      align-items: center;
    }
    .workflow textarea,
    .workflow input,
    .workflow select {
      min-inline-size: 0;
    }
    .var {
      display: grid;
      grid-template-columns: 1fr 6rem;
      gap: var(--spacing-size40);
      margin-block-end: var(--spacing-size40);
      padding-block-end: var(--spacing-size40);
      border-block-end: 1px dashed var(--color-border);
    }
    .var .var-initial {
      grid-column: 1;
    }
    .var .var-name {
      font-family: ui-monospace, monospace;
    }
    .var .problem,
    .workflow .problem {
      grid-column: 1 / -1;
      color: var(--color-danger-text);
      font-size: var(--font-size-body2);
    }
    .workflow button.link {
      padding: 0;
      background: none;
      color: var(--color-fg-link);
    }
    .workflow button.link.danger {
      color: var(--color-danger-text);
    }
    .issues button.goto {
      padding: 0;
      margin-inline-end: var(--spacing-size40);
      color: var(--color-fg-link);
      background: none;
      font: inherit;
      text-decoration: underline;
    }
    .issues .field {
      color: var(--color-fg-muted);
    }
    .command-help {
      margin-block-end: var(--spacing-size80);
      font-size: var(--font-size-body2);
    }
    .command-help p {
      margin: 0 0 2px;
    }
    .command-help .inputs {
      list-style: none;
      margin: 0 0 var(--spacing-size40);
      padding: 0;
      display: flex;
      flex-wrap: wrap;
      gap: var(--spacing-size40) var(--spacing-size80);
    }
    .command-help .missing {
      color: var(--color-danger-text);
    }
    .command-help .req {
      color: var(--color-fg-muted);
      font-size: var(--font-size-body2);
    }
    .command-help button.link {
      padding: 0;
      color: var(--color-fg-link);
      background: none;
    }
    .json {
      margin: 0;
      font-size: var(--font-size-body2);
      white-space: pre-wrap;
      overflow-wrap: anywhere;
    }
    .side .feel {
      font-family: ui-monospace, monospace;
    }
    .issues {
      margin: 0;
      padding-inline-start: var(--spacing-size120);
      font-size: var(--font-size-body2);
    }
    .issues [data-severity='error'] {
      color: var(--color-danger-text);
    }
    .issues [data-severity='warning'] {
      color: var(--color-warning-text);
    }
    .muted {
      color: var(--color-fg-muted);
    }
    .error {
      margin: var(--spacing-size40) var(--spacing-size80);
      color: var(--color-danger-text);
    }
    .notice {
      margin: var(--spacing-size40) var(--spacing-size80);
      color: var(--color-success-text);
    }
  `,
})
export class WorkflowEditor implements OnInit {
  readonly workflowId = input.required<string>();
  readonly tabId = input.required<string>();

  private readonly api = inject(WorkflowsService);
  private readonly editors = inject(EditorStore);
  private readonly permissions = inject(PermissionService);
  private readonly session = inject(SessionStore);
  private readonly ws = inject(WebSocketService);
  private readonly pause = inject(LivePause);
  private readonly destroyRef = inject(DestroyRef);
  protected readonly locale = inject(LocaleService);
  private readonly announcer = inject(Announcer);
  private readonly refusals = inject(Refusals);
  /** EP-34.8: the scope's choices — the channel's categories and media types. */
  private readonly categoriesApi = inject(CategoriesService);
  protected readonly mediaTypes = inject(MediaTypesStore);
  private readonly categories = signal<Category[]>([]);
  protected readonly categoryOptions = computed(() =>
    pickerOptions(this.categories(), this.locale.locale()),
  );

  protected readonly workflow = signal<Workflow | null>(null);

  /** The version the header names: the draft being edited, else the latest published; none for a new one. */
  protected headVersion(w: Workflow): number | null {
    if (w.draftVersion !== undefined) return w.draftVersion;
    return w.latestVersion > 0 ? w.latestVersion : null;
  }
  /** The definition being edited — the one source of truth the canvas projects. */
  protected readonly def = signal<WorkflowDefinition | null>(null);
  /** What was last read or saved: "dirty" is the graph differing from it. */
  private readonly saved = signal<string | null>(null);
  protected readonly palette = signal<PaletteEntry[]>([]);
  protected readonly issues = signal<ValidationIssue[]>([]);
  protected readonly validating = signal(false);
  protected readonly selectedSteps = signal<string[]>([]);
  protected readonly selectedEdges = signal<string[]>([]);
  protected readonly busy = signal(false);
  protected readonly error = signal<string | null>(null);
  protected readonly notice = signal<string | null>(null);
  /** Spoken through the workbench's live region (EP-45.4): inserted with its text, it would not be. */
  protected readonly announced = announce(() => this.notice());
  private readonly host = inject<ElementRef<HTMLElement>>(ElementRef);
  private readonly injector = inject(Injector);
  private readonly flow = viewChild(FFlowComponent);
  private readonly canvas = viewChild(FCanvasComponent);
  private validateTimer: ReturnType<typeof setTimeout> | undefined;
  private followTimer: ReturnType<typeof setInterval> | undefined;
  private validation = 0;

  /** UX only — BMS enforces `workflow:admin` on every write. */
  protected readonly isAdmin = computed(() => {
    this.session.policy(); // the dependency; the check reads it internally
    const w = this.workflow();
    return !!w && w.state !== 'archived' && this.permissions.can('workflow:admin');
  });
  /** A published version picked from the list (EP-23.7); null is the editable one. */
  protected readonly viewing = signal<number | null>(null);
  /** Editable: an admin, on the draft (or the latest version, which saving makes a draft). */
  protected readonly canEdit = computed(
    () => this.isAdmin() && this.viewing() === null && this.overlay() === null,
  );
  /** The workflow's recent instances (EP-23.9), for the overlay's picker. */
  protected readonly instances = signal<WorkflowInstance[]>([]);
  /** The instance painted on the canvas, or null — the designer as such. */
  protected readonly overlay = signal<WorkflowInstance | null>(null);

  // --- starting and signalling by hand (workflow:act; bms.yaml startInstance/signalInstance) ----
  /** UX only — BMS enforces `workflow:act`. */
  protected readonly canAct = computed(() => this.permissions.can('workflow:act'));
  /** Only an ACTIVE workflow with a published version starts. */
  protected readonly canStart = computed(() => {
    const w = this.workflow();
    return !!w && w.state === 'active' && w.latestVersion > 0 && this.canAct();
  });
  protected readonly starting = signal(false);
  protected readonly startAsset = signal('');
  protected readonly startVars = signal('');
  protected readonly signalPayload = signal('');
  protected readonly live = computed(() => {
    const run = this.overlay();
    return !!run && isLive(run.state);
  });
  protected readonly confirmArchive = signal(false);
  protected readonly viewingValue = computed(() => String(this.viewing() ?? 'current'));
  /** The editable definition first, then every other published version, newest first. */
  protected readonly versionChoices = computed(() => {
    const w = this.workflow();
    if (!w) return [];
    const current =
      w.draftVersion !== undefined
        ? `${this.locale.t('workflowsPanel.draft')} v${w.draftVersion}`
        : `v${w.latestVersion} · ${this.locale.t('workflowEditor.latest')}`;
    const published = w.versions
      .filter((v) => w.draftVersion !== undefined || v.version !== w.latestVersion)
      .map((v) => ({
        value: String(v.version),
        label: `v${v.version} · ${formatWhen(this.locale.locale(), v.publishedAt, 'date')} · ${v.publishedBy}`,
      }));
    return [{ value: 'current', label: current }, ...published];
  });
  /** Publish waits for a clean judgement: never while BMS is judging, or has found an error. */
  /**
   * Publish is blocked by a KNOWN error — not by a judgement still pending. Pressing the button
   * blurs the field just typed in; its change starts a judgement; disabled while pending, the
   * button was disabled before the click landed, and the click was silently lost. A click while
   * BMS is still judging is kept ({@link publishPending}) and goes ahead on a clean verdict.
   */
  protected readonly publishBlocked = computed(() =>
    this.issues().some((i) => i.severity === 'error'),
  );
  /** A publish asked for while BMS was still judging the graph — made when it answers clean. */
  private publishPending = false;
  protected readonly canPublish = computed(
    () => this.canEdit() && !this.busy() && !this.publishBlocked(),
  );
  protected readonly graph = computed(() => {
    const d = this.def();
    const run = this.overlay();
    if (!d) return { nodes: [], edges: [] };
    // A run is painted by its statuses alone: the validator's markers are about the draft.
    return run
      ? toGraph(d, [], stepStatuses(run.history ?? [], run.currentSteps))
      : toGraph(d, this.issues());
  });
  protected readonly dirty = computed(() => {
    const d = this.def();
    return !!d && this.saved() !== null && graphOf(d) !== this.saved();
  });
  protected readonly selectedStep = computed(() => {
    const ids = this.selectedSteps();
    return ids.length === 1 ? this.def()?.steps.find((s) => s.id === ids[0]) : undefined;
  });
  /** The declared vars, offered and checked by every FEEL field (EP-23.6). */
  protected readonly varNames = computed(() => (this.def()?.vars ?? []).map((v) => v.name));
  /** One edge selected, and no step: its own panel. */
  protected readonly selectedEdge = computed(() => {
    const ids = this.selectedEdges();
    return ids.length === 1 && this.selectedSteps().length === 0
      ? this.def()?.transitions.find((t) => t.id === ids[0])
      : undefined;
  });

  protected readonly varTypes = VAR_TYPES;
  protected readonly initialText = initialText;
  /** Per var, a locale key naming what is wrong with what was typed — until it is fixed. */
  protected readonly varProblem = signal<Record<number, string>>({});

  protected editHeader(patch: { name?: string; description?: string }): void {
    const d = this.def();
    if (!d || !this.canEdit()) return;
    this.edit(setHeader(d, patch));
  }

  protected addVar(): void {
    const d = this.def();
    if (!d || !this.canEdit()) return;
    this.edit(setVars(d, [...(d.vars ?? []), newVar(d)]));
  }

  protected removeVar(index: number): void {
    const d = this.def();
    if (!d || !this.canEdit()) return;
    this.varProblem.set({});
    this.edit(
      setVars(
        d,
        (d.vars ?? []).filter((_, i) => i !== index),
      ),
    );
  }

  /** A var's name or type. A name FEEL cannot reach, or one already taken, is refused here. */
  protected editVar(index: number, patch: Partial<VarDecl>): void {
    const d = this.def();
    if (!d || !this.canEdit()) return;
    const vars = [...(d.vars ?? [])];
    const v = vars[index];
    if (!v) return;
    if (patch.name !== undefined) {
      const taken = vars.some((x, i) => i !== index && x.name === patch.name);
      if (!VAR_NAME.test(patch.name) || taken) {
        this.varProblem.update((p) => ({
          ...p,
          [index]: taken ? 'workflowEditor.varTaken' : 'workflowEditor.varBadName',
        }));
        return;
      }
    }
    this.varProblem.update(({ [index]: _gone, ...rest }) => rest);
    const next: VarDecl = { ...v, ...patch };
    // A changed type keeps the initial value only if it is still a value of that type.
    if (patch.type !== undefined && next.initial !== undefined) {
      const kept = initialOf(patch.type, initialText(v));
      if (kept === null || kept === undefined) delete next.initial;
      else next.initial = kept;
    }
    vars[index] = next;
    this.edit(setVars(d, vars));
  }

  protected editInitial(index: number, text: string): void {
    const d = this.def();
    if (!d || !this.canEdit()) return;
    const vars = [...(d.vars ?? [])];
    const v = vars[index];
    if (!v) return;
    const value = initialOf(v.type, text);
    if (value === null) {
      this.varProblem.update((p) => ({ ...p, [index]: `workflowEditor.varBadInitial.${v.type}` }));
      return;
    }
    this.varProblem.update(({ [index]: _gone, ...rest }) => rest);
    const { initial: _old, ...rest } = v;
    void _old;
    vars[index] = value === undefined ? rest : { ...rest, initial: value };
    this.edit(setVars(d, vars));
  }

  /** A command step's chosen command, as the palette describes it — its fields and answers. */
  protected commandOf(s: { kind: string; config?: unknown }): CommandChoice | undefined {
    if (s.kind !== 'command') return undefined;
    const event = (s.config as { request?: { event?: string } } | undefined)?.request?.event;
    if (!event) return undefined;
    const list = this.entryOf('command')?.choices?.['commands'];
    return Array.isArray(list)
      ? (list as unknown as CommandChoice[]).find((c) => c.event === event)
      : undefined;
  }

  protected hasInput(s: { config?: unknown }, field: string): boolean {
    const input = (s.config as { request?: { input?: Record<string, unknown> } } | undefined)
      ?.request?.input;
    return Object.keys(input ?? {}).some((k) => k === field || k.startsWith(`${field}.`));
  }

  protected awaitsOf(s: { config?: unknown }): string | undefined {
    return (s.config as { await?: { event?: string } } | undefined)?.await?.event;
  }

  /** A mapping row for one of the command's fields, its expression to fill in. */
  protected addInput(stepId: string, field: string): void {
    const step = this.def()?.steps.find((x) => x.id === stepId);
    if (!step) return;
    const config = (step.config ?? {}) as Record<string, unknown>;
    const request = (config['request'] ?? {}) as Record<string, unknown>;
    const input = (request['input'] ?? {}) as Record<string, unknown>;
    this.configure(stepId, {
      ...config,
      request: { ...request, input: { ...input, [field]: '= ' } },
    });
  }

  /** Wait for the command's answer before the flow goes on. */
  protected awaitAnswer(stepId: string, event: string): void {
    const step = this.def()?.steps.find((x) => x.id === stepId);
    if (!step) return;
    const config = (step.config ?? {}) as Record<string, unknown>;
    const wait = (config['await'] ?? {}) as Record<string, unknown>;
    this.configure(stepId, { ...config, await: { ...wait, event } });
  }

  /** The palette entry a kind's property panel is generated from (EP-23.5). */
  protected entryOf(kind: StepKind): PaletteEntry | undefined {
    return this.palette().find((p) => p.kind === kind);
  }

  protected jsonOf(value: unknown): string {
    return JSON.stringify(value, null, 2);
  }

  protected fromBranch(stepId: string): boolean {
    return this.def()?.steps.find((s) => s.id === stepId)?.kind === 'branch';
  }

  constructor() {
    // The tab's dot follows every edit path. `setDirty` READS the layout it writes, so it runs
    // untracked — tracked, the effect would depend on its own write and never settle.
    effect(() => {
      const tabId = this.tabId();
      const dirty = this.dirty();
      untracked(() => this.editors.setDirty(tabId, dirty));
    });
    this.destroyRef.onDestroy(() => {
      clearTimeout(this.validateTimer);
      this.stopFollowing();
    });
  }

  ngOnInit(): void {
    // The scope's choices (EP-34.8): a failed read leaves "any" only.
    this.mediaTypes.ensure();
    this.categoriesApi.list().subscribe({
      next: (all) => this.categories.set(all),
      error: () => undefined,
    });
    this.load();
  }

  /** The workflow, and the definition to show: its open draft, else its latest published version. */
  protected load(): void {
    this.error.set(null);
    this.viewing.set(null);
    this.overlay.set(null);
    this.confirmArchive.set(false);
    this.api.instances(this.workflowId()).subscribe({
      next: (page) => this.instances.set(page.items),
      error: () => this.instances.set([]), // no runs to show is not the designer's error
    });
    this.api.get(this.workflowId()).subscribe({
      next: (w) => {
        this.workflow.set(w);
        if (w.draft) this.show(w.draft);
        else if (w.latestVersion > 0)
          this.api.version(w.id, w.latestVersion).subscribe({
            next: (d) => this.show(d),
            error: () => this.error.set(this.locale.t('workflowEditor.loadError')),
          });
        if (this.isAdmin() && this.palette().length === 0)
          this.api.palette().subscribe({
            next: (p) => this.palette.set(p),
            error: () => this.error.set(this.locale.t('workflowEditor.paletteError')),
          });
      },
      error: () => this.error.set(this.locale.t('workflowEditor.loadError')),
    });
  }

  private show(d: WorkflowDefinition, judge = true): void {
    this.def.set(d);
    this.saved.set(graphOf(d));
    // What is still there stays selected — a save must not close the panel being worked in.
    this.select(
      this.selectedSteps().filter((id) => d.steps.some((s) => s.id === id)),
      this.selectedEdges().filter((id) => d.transitions.some((t) => t.id === id)),
    );
    if (judge) this.scheduleValidation(0);
    else {
      clearTimeout(this.validateTimer);
      this.validating.set(false);
      this.issues.set([]);
    }
  }

  protected stepName(stepId: string): string {
    return this.def()?.steps.find((s) => s.id === stepId)?.name ?? stepId;
  }

  protected glyph(kind: StepKind): string {
    return GLYPHS[kind];
  }

  protected kindLabel(p: PaletteEntry): string {
    const key = `workflowEditor.kind.${p.kind}`;
    const t = this.locale.t(key);
    return t === key ? p.label : t;
  }

  protected issuesOf(stepId: string): string | null {
    const mine = this.issues().filter((i) => i.stepId === stepId);
    return mine.length
      ? mine.map((i) => this.refusals.say(i.message) ?? i.message).join('\n')
      : null;
  }

  // --- gestures: each one a pure operation on the definition ------------------------------------

  add(kind: StepKind): void {
    const d = this.def();
    if (!d || !this.canEdit()) return;
    const entry = this.palette().find((p) => p.kind === kind);
    const name = entry ? this.kindLabel(entry) : kind;
    const near = this.selectedSteps().length === 1 ? this.selectedSteps()[0] : undefined;
    const { def, stepId } = addStep(d, kind, name, nextFreePoint(d, near));
    this.edit(def);
    this.select([stepId], []);
    this.announcer.say(this.locale.t('workflowEditor.added').replace('{name}', name));
  }

  onConnect(event: FCreateConnectionEvent): void {
    const d = this.def();
    if (!d || !this.canEdit() || event.targetId === undefined) return;
    this.join(d, stepOfConnector(event.sourceId), stepOfConnector(event.targetId));
  }

  /** An edge made — by a drag, the canvas's C, or the panel's *Connect to…* — and said. */
  private join(d: WorkflowDefinition, from: string, to: string): boolean {
    const result = connect(d, from, to);
    if ('refused' in result) {
      this.notice.set(null);
      this.error.set(this.locale.t('workflowEditor.refused.' + result.refused));
      return false;
    }
    this.error.set(null);
    this.edit(result.def);
    this.announcer.say(
      this.locale
        .t('workflowEditor.connected')
        .replace('{from}', this.stepName(from))
        .replace('{to}', this.stepName(to)),
    );
    return true;
  }

  /** The panel's *Connect to…*: the edge made, the choice back to its prompt for the next. */
  protected connectTo(from: string, choice: HTMLSelectElement): void {
    const to = choice.value;
    choice.value = '';
    const d = this.def();
    if (!d || !this.canEdit() || to === '') return;
    this.join(d, from, to);
  }

  onMove(event: FMoveNodesEvent): void {
    const d = this.def();
    if (!d || !this.canEdit()) return;
    this.edit(moveSteps(d, event.nodes));
  }

  onSelect(event: FSelectionChangeEvent): void {
    this.selectedSteps.set([...event.nodeIds]);
    this.selectedEdges.set([...event.connectionIds]);
  }

  removeSelected(): void {
    const d = this.def();
    if (!d || !this.canEdit()) return;
    const steps = this.selectedSteps();
    const edges = this.selectedEdges();
    if (steps.length + edges.length === 0) return;
    const names = [
      ...steps.map((id) => this.stepName(id)),
      ...edges.map((id) => this.edgeName(id)),
    ].join(this.locale.t('workflowEditor.comma'));
    this.edit(removeSelection(d, steps, edges));
    this.select([], []);
    this.announcer.say(this.locale.t('workflowEditor.removed').replace('{names}', names));
  }

  // --- the canvas as a list, and by keyboard (EP-45.5) -------------------------------------------

  protected readonly outlineRows = computed(() => {
    const d = this.def();
    return d ? outline(d) : [];
  });
  /** The row that takes the tab stop: the first selected step, else the first. */
  protected readonly outlineActive = computed(() => {
    const rows = this.outlineRows();
    const chosen = this.selectedSteps().find((id) => rows.some((r) => r.step.id === id));
    return chosen ?? rows[0]?.step.id;
  });
  private readonly nodes = computed(() => new Map(this.graph().nodes.map((n) => [n.id, n])));

  protected markerOf(stepId: string): string | null {
    return this.nodes().get(stepId)?.marker ?? null;
  }

  protected statusOf(stepId: string): string | null {
    return this.nodes().get(stepId)?.status ?? null;
  }

  protected exitsOf(stepId: string) {
    return this.outlineRows().find((r) => r.step.id === stepId)?.exits ?? [];
  }

  /**
   * A row as it is spoken — one name, since the spans it is drawn with would run together
   * ("ReviewHuman task"): the step as the canvas names it, then where it leads.
   */
  protected rowName(row: OutlineRow): string {
    const node = this.nodes().get(row.step.id);
    const step = node ? this.nodeName(node) : (row.step.name ?? row.step.id);
    if (row.step.kind === 'end') return step;
    const leads =
      row.exits.length > 0
        ? `${this.locale.t('workflowEditor.goesTo')} ${this.exitNames(row)}`
        : this.locale.t('workflowEditor.noExits');
    return step + this.locale.t('workflowEditor.semicolon') + leads;
  }

  protected exitNames(row: OutlineRow): string {
    return row.exits
      .map((x) => x.to?.name || x.transition.to)
      .join(this.locale.t('workflowEditor.comma'));
  }

  /** The steps the panel's *Connect to…* offers: every one an edge from here may reach. */
  protected targetsOf(stepId: string) {
    const d = this.def();
    return d ? connectTargets(d, stepId) : [];
  }

  /** A step's name as the canvas speaks it: its name, its kind, and whether it has a problem. */
  protected nodeName(n: {
    id: string;
    label: string;
    kind: StepKind;
    marker?: string;
    status?: string;
  }): string {
    const parts = [n.label, this.locale.t('workflowEditor.kind.' + n.kind)];
    if (n.marker) {
      parts.push(
        this.locale.t(
          n.marker === 'error' ? 'workflowEditor.hasError' : 'workflowEditor.hasWarning',
        ),
      );
    }
    if (n.status) parts.push(this.locale.t('workflowEditor.status.' + n.status));
    return parts.join(this.locale.t('workflowEditor.comma'));
  }

  /** An edge as the canvas speaks it: from, to, and its name or condition. */
  protected edgeName(id: string): string {
    const t = this.def()?.transitions.find((x) => x.id === id);
    if (!t) return id;
    const ends = this.locale
      .t('workflowEditor.edgeOf')
      .replace('{from}', this.stepName(t.from))
      .replace('{to}', this.stepName(t.to));
    const label = t.name ?? t.when?.replace(/^=\s*/, '');
    return label ? `${ends} (${label})` : ends;
  }

  protected pickStep(stepId: string): void {
    this.select([stepId], []);
  }

  protected pickEdge(transitionId: string): void {
    this.select([], [transitionId]);
  }

  /**
   * The step list's keys (the listbox pattern): the arrows, Home and End choose a step — selected
   * as it is reached, so its panel follows; Enter or Space edits it (the focus to its name); Delete
   * removes it and keeps the focus in the list.
   */
  protected onOutlineKey(event: KeyboardEvent): void {
    const rows = this.outlineRows();
    if (rows.length === 0) return;
    const at = Math.max(
      0,
      rows.findIndex((r) => r.step.id === this.outlineActive()),
    );
    let next: number | undefined;
    if (event.key === 'ArrowDown') next = Math.min(rows.length - 1, at + 1);
    else if (event.key === 'ArrowUp') next = Math.max(0, at - 1);
    else if (event.key === 'Home') next = 0;
    else if (event.key === 'End') next = rows.length - 1;
    if (next !== undefined) {
      event.preventDefault();
      const id = rows[next]!.step.id;
      this.select([id], []);
      this.focusAfterRender(`.steps [data-step="${CSS.escape(id)}"]`);
      return;
    }
    if (event.key === 'Enter' || event.key === ' ') {
      event.preventDefault();
      const id = rows[at]!.step.id;
      if (!this.selectedSteps().includes(id)) this.select([id], []);
      this.focusAfterRender('.side .step-name');
      return;
    }
    if ((event.key === 'Delete' || event.key === 'Backspace') && this.canEdit()) {
      event.preventDefault();
      event.stopPropagation();
      if (this.selectedSteps().length + this.selectedEdges().length === 0) return;
      this.removeSelected();
      this.focusAfterRender('.steps [role=option][tabindex="0"]');
    }
  }

  private focusAfterRender(selector: string): void {
    afterNextRender(() => this.host.nativeElement.querySelector<HTMLElement>(selector)?.focus(), {
      injector: this.injector,
    });
  }

  /**
   * The selection, set FROM HERE — on the canvas too. Foblex keeps a selection of its own and emits
   * `fSelectionChange` only when IT changes: a selection changed here alone left the two apart, so
   * a click on what the canvas still thought selected emitted nothing (the panel never opened), and
   * "Remove selected" removed what this side held, not what was highlighted. Once the canvas has
   * rendered — a step just added is not a node yet.
   */
  private select(steps: string[], edges: string[]): void {
    this.selectedSteps.set(steps);
    this.selectedEdges.set(edges);
    afterNextRender(
      () => {
        const flow = this.flow();
        if (!flow) return;
        if (steps.length + edges.length === 0) flow.clearSelection();
        // Marked changed (the default): the next gesture — a click on empty canvas included —
        // must emit, or clearing the selection by clicking away would not reach the editor.
        else flow.select(steps, edges);
      },
      { injector: this.injector },
    );
  }

  /**
   * Delete or Backspace removes the selection — never while typing in a field, and not on the
   * canvas, whose keyboard layer asks for it itself (`fDeleteSelected`). A press on the canvas
   * focuses it (Foblex), so Delete reaches only the designer in use: every tab stays mounted.
   */
  protected onKey(event: KeyboardEvent): void {
    if (event.key !== 'Delete' && event.key !== 'Backspace') return;
    const t = event.target as HTMLElement | null;
    if (t?.closest('input, textarea, select, [contenteditable], f-flow')) return;
    if (this.selectedSteps().length + this.selectedEdges().length === 0) return;
    event.preventDefault();
    this.removeSelected();
  }

  /** An issue's step or edge, selected — its property panel opens on it. */
  protected goTo(issue: ValidationIssue): void {
    this.select(
      issue.stepId ? [issue.stepId] : [],
      issue.transitionId && !issue.stepId ? [issue.transitionId] : [],
    );
  }

  /** The field an issue's path names inside a step's config: `request › input`. */
  protected fieldOf(issue: ValidationIssue): string | null {
    const m = /\/config\/(.+)$/.exec(issue.path ?? '');
    return m ? m[1]!.split('/').join(' › ') : null;
  }

  /** Every step in view, whatever was added off to the side. */
  protected fit(): void {
    this.canvas()?.fitToScreen({ x: 40, y: 40 }, true);
  }

  rename(stepId: string, name: string): void {
    const d = this.def();
    if (!d || !this.canEdit()) return;
    this.edit(renameStep(d, stepId, name));
  }

  /** The property panel's whole new config for a step; emptied, it is `{}`, never absent. */
  configure(stepId: string, config: unknown): void {
    const d = this.def();
    if (!d || !this.canEdit()) return;
    this.edit(setStepConfig(d, stepId, (config ?? {}) as StepConfig));
  }

  /** EP-34.8: a change to one of the scope's fields; the other is kept. */
  editScope(patch: { categoryId?: string; mediaType?: string }): void {
    const d = this.def();
    if (!d || !this.canEdit()) return;
    this.edit(
      setScope(d, {
        ...(d.scope?.categoryId ? { categoryId: d.scope.categoryId } : {}),
        ...(d.scope?.mediaType ? { mediaType: d.scope.mediaType } : {}),
        ...patch,
      }),
    );
  }

  /** EP-34.7: the step's whole policy after an edit in the panel. */
  setPolicy(stepId: string, policy: StepPolicy): void {
    const d = this.def();
    if (!d || !this.canEdit()) return;
    this.edit(setStepPolicy(d, stepId, policy));
  }

  editEdge(id: string, patch: { name?: string; when?: string }): void {
    const d = this.def();
    if (!d || !this.canEdit()) return;
    this.edit(setEdge(d, id, patch));
  }

  makeDefault(id: string, on: boolean): void {
    const d = this.def();
    if (!d || !this.canEdit()) return;
    this.edit(setDefaultEdge(d, id, on));
  }

  private edit(next: WorkflowDefinition): void {
    if (next === this.def()) return;
    this.def.set(next);
    this.notice.set(null);
    this.scheduleValidation(VALIDATE_DEBOUNCE_MS);
  }

  // --- validation: BMS's rules, on the graph as it stands ----------------------------------------

  private scheduleValidation(delay: number): void {
    // Pending from the edit on, not from the request: a graph waiting out the debounce has not
    // been judged, and publish must not be offered on it.
    this.validating.set(true);
    clearTimeout(this.validateTimer);
    this.validateTimer = setTimeout(() => this.validate(), delay);
  }

  private validate(): void {
    const w = this.workflow();
    const d = this.def();
    if (!w || !d) return;
    const run = ++this.validation;
    this.validating.set(true);
    this.api.validate(w.id, inputOf(w, d)).subscribe({
      next: (result) => {
        if (run !== this.validation) return; // an edit since — its own run will answer
        this.validating.set(false);
        this.issues.set(result.issues as ValidationIssue[]);
        if (this.publishPending) {
          this.publishPending = false;
          if (this.publishBlocked()) {
            this.notice.set(null);
            this.error.set(this.locale.t('workflowEditor.publishInvalid'));
          } else this.publish();
        }
      },
      error: (err: unknown) => {
        if (run !== this.validation) return;
        this.validating.set(false);
        // No verdict, no publish: say so rather than leave the click unanswered.
        if (this.publishPending) {
          this.publishPending = false;
          this.notice.set(null);
          this.error.set(reasonOf(err) ?? this.locale.t('workflowEditor.publishError'));
        }
      },
    });
  }

  // --- save -------------------------------------------------------------------------------------

  /** The draft saved; `then` runs with the saved workflow (Save and publish). */
  save(then?: (saved: Workflow) => void): void {
    const w = this.workflow();
    const d = this.def();
    if (!w || !d || !this.dirty() || this.busy()) return;
    this.busy.set(true);
    this.error.set(null);
    this.api.saveDraft(w.id, w.revision, inputOf(w, d)).subscribe({
      next: (view) => {
        this.busy.set(false);
        this.workflow.set(view);
        if (view.draft) this.show(view.draft);
        this.notice.set(this.locale.t('workflowEditor.saved'));
        this.editors.setDirty(this.tabId(), false);
        this.written(view);
        then?.(view);
      },
      error: (err: unknown) => {
        this.busy.set(false);
        if (err instanceof HttpErrorResponse && err.status === 409) {
          // Someone saved in between: read theirs; never write over it. The read starts by
          // clearing the last error, so the reason is set after it.
          this.load();
          this.error.set(this.locale.t('workflowEditor.moved'));
        } else this.error.set(reasonOf(err) ?? this.locale.t('workflowEditor.saveError'));
      },
    });
  }

  // --- the live-instance overlay (EP-23.9) ---------------------------------------------------

  /**
   * An instance on the canvas — the version it is PINNED to, read-only, each step coloured by
   * where the run is — or, with no id, back to designing. A live run is re-read every
   * {@link OVERLAY_REFRESH_MS} and whenever an event names it: BMS publishes no event per step,
   * so the history is read, not pushed.
   */
  /** Steps the run is waiting on: an `awaiting` with nothing after it for that step. */
  protected waitingSteps(run: WorkflowInstance): string[] {
    const last = new Map<string, string>();
    for (const h of run.history ?? []) last.set(h.stepId, h.event);
    return [...last].filter(([, event]) => event === 'awaiting').map(([stepId]) => stepId);
  }

  protected startRun(): void {
    const w = this.workflow();
    if (!w || this.busy()) return;
    const vars = parseObject(this.startVars());
    if (vars === null) {
      this.error.set(this.locale.t('workflowEditor.badJson'));
      return;
    }
    const assetId = this.startAsset().trim();
    this.busy.set(true);
    this.error.set(null);
    this.api
      .start({
        workflowId: w.id,
        ...(vars !== undefined ? { vars } : {}),
        ...(assetId ? { assetId } : {}),
      })
      .subscribe({
        next: (run) => {
          this.busy.set(false);
          this.starting.set(false);
          this.startVars.set('');
          this.startAsset.set('');
          this.api.instances(w.id).subscribe({
            next: (page) => this.instances.set(page.items),
            error: () => undefined,
          });
          this.watch(run.id);
        },
        error: (err: { status?: number; error?: { message?: string } }) => {
          this.busy.set(false);
          this.error.set(
            err.status === 503
              ? this.locale.t('workflowEditor.runtimeAway')
              : (err.error?.message ?? this.locale.t('workflowEditor.startError')),
          );
        },
      });
  }

  protected sendSignal(instanceId: string, stepId: string): void {
    if (this.busy()) return;
    const payload = parseObject(this.signalPayload());
    if (payload === null) {
      this.error.set(this.locale.t('workflowEditor.badJson'));
      return;
    }
    this.busy.set(true);
    this.error.set(null);
    this.api.signal(instanceId, stepId, payload).subscribe({
      next: () => {
        this.busy.set(false);
        this.signalPayload.set('');
        this.watch(instanceId);
      },
      error: (err: { error?: { message?: string } }) => {
        this.busy.set(false);
        this.error.set(err.error?.message ?? this.locale.t('workflowEditor.signalError'));
      },
    });
  }

  watch(instanceId: string): void {
    const w = this.workflow();
    if (!w || this.dirty()) return;
    this.stopFollowing();
    if (instanceId === '') {
      this.load();
      return;
    }
    this.error.set(null);
    this.api.instance(instanceId).subscribe({
      next: (run) => {
        this.api.version(w.id, run.version).subscribe({
          next: (d) => {
            this.overlay.set(run);
            this.show(d, false);
            this.follow();
          },
          error: () => this.error.set(this.locale.t('workflowEditor.loadError')),
        });
      },
      error: () => this.error.set(this.locale.t('workflowEditor.runError')),
    });
  }

  private follow(): void {
    this.stopFollowing();
    if (!this.live()) return;
    this.followTimer = setInterval(() => {
      if (!this.pause.on()) this.reread();
    }, OVERLAY_REFRESH_MS);
  }

  private stopFollowing(): void {
    clearInterval(this.followTimer);
    this.followTimer = undefined;
  }

  /** The run read again; it stops being followed once it can no longer move. */
  private reread(): void {
    const run = this.overlay();
    if (!run) return this.stopFollowing();
    this.api.instance(run.id).subscribe({
      next: (fresh) => {
        if (this.overlay()?.id !== fresh.id) return; // left, or another run picked, meanwhile
        this.overlay.set(fresh);
        if (!isLive(fresh.state)) this.stopFollowing();
      },
      error: () => undefined, // the next tick tries again; a run read once stays on the canvas
    });
  }

  // `workflow.*` events reach a holder of workflow:read (websocket eligibility). One that names
  // the instance on the canvas re-reads it at once rather than at the next tick.
  private readonly wsSubscription = effect(() => {
    const channelId = this.session.channelId();
    if (channelId) void this.ws.subscribe(`atlas.${channelId}.workflow.>`);
  });
  private readonly wsEvents = this.ws.events$
    .pipe(takeUntilDestroyed(this.destroyRef))
    .subscribe(({ payload }) => {
      const id = (payload as { payload?: { instanceId?: unknown } } | null)?.payload?.instanceId;
      if (typeof id === 'string' && id === this.overlay()?.id) this.reread();
    });
  private readonly resumed = this.pause.resumed$
    .pipe(takeUntilDestroyed(this.destroyRef))
    .subscribe(() => {
      if (this.live()) this.reread();
    });

  // --- versions, publish, lifecycle (EP-23.7) ------------------------------------------------

  /** A published version shown read-only — or, `current`, back to the editable one. */
  view(choice: string): void {
    const w = this.workflow();
    if (!w || this.dirty()) return;
    if (choice === 'current') {
      this.load();
      return;
    }
    const version = Number(choice);
    this.api.version(w.id, version).subscribe({
      next: (d) => {
        this.viewing.set(version);
        this.show(d);
      },
      error: () => this.error.set(this.locale.t('workflowEditor.loadError')),
    });
  }

  /**
   * The draft published as an immutable version: saved first when it has unsaved edits, over
   * the revision that save returned. BMS judges it again — a 422's issues are painted where they
   * belong, a 403 is its reason (the authority a command step needs), a 409 a re-read.
   */
  publish(): void {
    if (!this.canPublish()) return;
    if (this.validating()) {
      this.publishPending = true;
      this.notice.set(this.locale.t('workflowEditor.validating'));
      return;
    }
    if (this.dirty()) {
      this.save((saved) => this.publishAt(saved));
      return;
    }
    const w = this.workflow();
    if (w) this.publishAt(w);
  }

  /** A write landed: the tab is called what the workflow is, and the panel lists it again. */
  private written(w: Workflow): void {
    this.editors.setTitle(this.tabId(), w.name);
    this.api.written$.next(w.id);
  }

  private publishAt(w: Workflow): void {
    this.busy.set(true);
    this.error.set(null);
    this.api.publish(w.id, w.revision).subscribe({
      next: (result) => {
        this.busy.set(false);
        this.load();
        const warnings = result.warnings?.length ?? 0;
        this.notice.set(
          `${this.locale.t('workflowEditor.published')} v${result.version}` +
            (warnings > 0 ? ` · ${warnings} ${this.locale.t('workflowEditor.warnings')}` : ''),
        );
      },
      error: (err: unknown) => {
        this.busy.set(false);
        if (err instanceof HttpErrorResponse && err.status === 422) {
          const body = err.error as { details?: { issues?: ValidationIssue[] } } | null;
          if (body?.details?.issues) this.issues.set(asSaid(body.details.issues));
          this.error.set(this.locale.t('workflowEditor.publishInvalid'));
        } else if (err instanceof HttpErrorResponse && err.status === 409) {
          this.load();
          this.error.set(this.locale.t('workflowEditor.moved'));
        } else this.error.set(reasonOf(err) ?? this.locale.t('workflowEditor.publishError'));
      },
    });
  }

  /** Archiving is final, so it takes a second click. */
  archive(): void {
    if (!this.confirmArchive()) {
      this.confirmArchive.set(true);
      return;
    }
    this.confirmArchive.set(false);
    this.move('archive');
  }

  /** A lifecycle move; refused while instances run, which BMS counts (`details.running`). */
  move(action: 'activate' | 'deactivate' | 'archive'): void {
    const w = this.workflow();
    if (!w || this.busy()) return;
    this.busy.set(true);
    this.error.set(null);
    this.api.transition(w.id, action, w.revision).subscribe({
      next: (view) => {
        this.busy.set(false);
        this.workflow.set(view);
        this.notice.set(this.locale.t(`workflowEditor.done.${action}`));
      },
      error: (err: unknown) => {
        this.busy.set(false);
        const body =
          err instanceof HttpErrorResponse
            ? (err.error as { details?: { running?: unknown } } | null)
            : null;
        const running = body?.details?.running;
        if (typeof running === 'number' && running > 0) {
          this.error.set(`${this.locale.t('workflowEditor.running')} ${running}`);
        } else if (err instanceof HttpErrorResponse && err.status === 409) {
          this.load();
          this.error.set(this.locale.t('workflowEditor.moved'));
        } else this.error.set(reasonOf(err) ?? this.locale.t('workflowEditor.moveError'));
      },
    });
  }

  /** The unsaved edits dropped: the workflow read again, as it stands on the server. */
  revert(): void {
    this.load();
  }
}

/** What a save or a validation sends: the whole graph, and the header the designer does not edit. */
export function inputOf(w: Workflow, d: WorkflowDefinition): DraftInput {
  return {
    name: d.name ?? w.name,
    ...(d.description !== undefined ? { description: d.description } : {}),
    ...(d.scope !== undefined ? { scope: d.scope } : {}),
    ...(d.vars !== undefined ? { vars: d.vars as unknown as Record<string, unknown>[] } : {}),
    steps: d.steps as unknown as Record<string, unknown>[],
    transitions: d.transitions as unknown as Record<string, unknown>[],
  };
}

/** A command a step may issue, as the palette lists it (`choices.commands`). */
interface CommandChoice {
  event: string;
  completes: string[];
  fails: string[];
  input?: { fields: string[]; required: string[] };
}

/** Each step kind's Codicon (the design kit, #763) — whole classes, so scripts/kit.mjs finds them. */
const GLYPHS: Record<StepKind, string> = {
  start: 'codicon-debug-start',
  end: 'codicon-primitive-square',
  command: 'codicon-gear',
  'human-task': 'codicon-person',
  'wait-event': 'codicon-mail',
  timer: 'codicon-watch',
  branch: 'codicon-repo-forked',
  parallel: 'codicon-layers',
  'sub-flow': 'codicon-type-hierarchy-sub',
};

/** The service's own words for a refusal, when it gave any. */
function reasonOf(err: unknown): string | null {
  if (!(err instanceof HttpErrorResponse)) return null;
  const body = err.error as { detail?: unknown; message?: unknown } | null;
  const text = body?.detail ?? body?.message;
  return typeof text === 'string' ? text : null;
}

/** A JSON object typed into a field: `undefined` when empty, `null` when it is not one. */
export function parseObject(text: string): Record<string, unknown> | undefined | null {
  if (text.trim() === '') return undefined;
  try {
    const value: unknown = JSON.parse(text);
    return typeof value === 'object' && value !== null && !Array.isArray(value)
      ? (value as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

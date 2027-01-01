import { HttpErrorResponse } from '@angular/common/http';
import { TestBed } from '@angular/core/testing';
import { Subject } from 'rxjs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ValidationIssue, WorkflowDefinition } from '@atlas/contracts/workflow-types';
import type {
  DraftInput,
  PaletteEntry,
  InstancePage,
  PublishResult,
  ValidationResult,
  Workflow,
  WorkflowInstance,
} from '../core/generated/bms.types.ts';
import { LocaleService } from '../core/locale.service.ts';
import { SessionStore } from '../core/session.store.ts';
import { WebSocketService } from '../core/websocket.service.ts';
import { LivePause } from '../core/live-pause.ts';
import { WorkflowsService } from '../core/workflows.service.ts';
import { Announcer } from '../core/announcer.ts';
import { expectAccessible } from '../testing/accessible.ts';
import { EditorStore } from '../workbench/editor.store.ts';
import { formatWhen } from '../core/format.ts';
import { OVERLAY_REFRESH_MS } from './instance-overlay.model.ts';
import { parseObject, VALIDATE_DEBOUNCE_MS, WorkflowEditor } from './workflow-editor.ts';
import { inOf, outOf } from './workflow-graph.ts';
import { channelWritesIn, langsOf } from '../testing/language.ts';
import { refusal } from '../testing/refusal.ts';

const definition = (): WorkflowDefinition => ({
  id: '01K00000000000000000000WF1',
  channelId: 'ch12',
  name: 'Review gate',
  version: 2,
  status: 'draft',
  steps: [
    { id: 's_start', kind: 'start', name: 'Start', position: { x: 0, y: 0 }, config: {} },
    {
      id: 's_review',
      kind: 'human-task',
      name: 'Review',
      position: { x: 180, y: 0 },
      config: { taskType: 'approve', assignee: { role: 'librarian' } },
    },
    { id: 's_end', kind: 'end', name: 'Done', position: { x: 360, y: 0 }, config: {} },
  ],
  transitions: [
    { id: 't1', from: 's_start', to: 's_review' },
    { id: 't2', from: 's_review', to: 's_end' },
  ],
});

const workflow = (overrides: Partial<Workflow> = {}): Workflow => ({
  id: '01K00000000000000000000WF1',
  channelId: 'ch12',
  state: 'active',
  name: 'Review gate',
  revision: 4,
  latestVersion: 1,
  draftVersion: 2,
  draft: definition(),
  versions: [],
  createdBy: 'u1',
  createdAt: '2026-10-20T09:00:00.000Z',
  updatedAt: '2026-10-20T09:00:00.000Z',
  ...overrides,
});

const HUMAN_TASK_SCHEMA = {
  type: 'object',
  required: ['taskType', 'assignee'],
  properties: {
    taskType: { enum: ['approve', 'edit', 'review', 'generic'] },
    assignee: {
      type: 'object',
      properties: { role: { type: 'string' }, userId: { type: 'string' } },
    },
    dueIn: { type: 'string', 'x-atlas-type': 'duration' },
  },
};
const run = (overrides: Partial<WorkflowInstance> = {}): WorkflowInstance => ({
  id: '01K00000000000000000000RUN',
  channelId: 'ch12',
  workflowId: '01K00000000000000000000WF1',
  version: 1,
  state: 'waiting',
  currentSteps: ['s_review'],
  startedAt: '2026-10-20T10:00:00.000Z',
  startedBy: 'bms',
  history: [
    { seq: 1, stepId: 's_start', event: 'entered', at: '2026-10-20T10:00:01.000Z' },
    { seq: 2, stepId: 's_start', event: 'completed', at: '2026-10-20T10:00:02.000Z' },
    { seq: 3, stepId: 's_review', event: 'entered', at: '2026-10-20T10:00:03.000Z' },
  ],
  ...overrides,
});

const PALETTE: PaletteEntry[] = (['command', 'human-task', 'branch', 'end'] as const).map(
  (kind) =>
    ({
      kind,
      label: kind,
      configSchema: kind === 'human-task' ? HUMAN_TASK_SCHEMA : { type: 'object' },
      ...(kind === 'command'
        ? {
            choices: {
              commands: [
                {
                  event: 'transcode.job.create',
                  completes: ['transcode.completed'],
                  fails: ['transcode.failed'],
                  input: {
                    fields: ['assetId', 'presetIds', 'priority'],
                    required: ['assetId', 'presetIds'],
                  },
                },
              ],
            },
          }
        : {}),
    }) as PaletteEntry,
);

class FakeWorkflows {
  readonly written$ = new Subject<string>();
  readonly gets: Subject<Workflow>[] = [];
  readonly versions: Array<{ version: number; result: Subject<WorkflowDefinition> }> = [];
  readonly palettes: Subject<PaletteEntry[]>[] = [];
  readonly validations: Array<{ input: DraftInput; result: Subject<ValidationResult> }> = [];
  readonly saves: Array<{ revision: number; input: DraftInput; result: Subject<Workflow> }> = [];
  readonly publishes: Array<{ revision: number; result: Subject<PublishResult> }> = [];
  readonly instanceLists: Subject<InstancePage>[] = [];
  readonly instanceReads: Array<{ id: string; result: Subject<WorkflowInstance> }> = [];
  readonly starts: Array<{ input: unknown; result: Subject<WorkflowInstance> }> = [];
  readonly signals: Array<{
    id: string;
    stepId: string;
    payload?: unknown;
    result: Subject<WorkflowInstance>;
  }> = [];
  start(input: unknown) {
    const result = new Subject<WorkflowInstance>();
    this.starts.push({ input, result });
    return result;
  }
  signal(id: string, stepId: string, payload?: unknown) {
    const result = new Subject<WorkflowInstance>();
    this.signals.push({ id, stepId, ...(payload !== undefined ? { payload } : {}), result });
    return result;
  }
  instances(_workflowId: string) {
    const s = new Subject<InstancePage>();
    this.instanceLists.push(s);
    return s;
  }
  instance(id: string) {
    const result = new Subject<WorkflowInstance>();
    this.instanceReads.push({ id, result });
    return result;
  }
  readonly moves: Array<{ action: string; revision: number; result: Subject<Workflow> }> = [];
  publish(_id: string, revision: number) {
    const result = new Subject<PublishResult>();
    this.publishes.push({ revision, result });
    return result;
  }
  transition(_id: string, action: string, revision: number) {
    const result = new Subject<Workflow>();
    this.moves.push({ action, revision, result });
    return result;
  }
  get(_id: string) {
    const s = new Subject<Workflow>();
    this.gets.push(s);
    return s;
  }
  version(_id: string, version: number) {
    const result = new Subject<WorkflowDefinition>();
    this.versions.push({ version, result });
    return result;
  }
  palette() {
    const s = new Subject<PaletteEntry[]>();
    this.palettes.push(s);
    return s;
  }
  validate(_id: string, input: DraftInput) {
    const result = new Subject<ValidationResult>();
    this.validations.push({ input, result });
    return result;
  }
  saveDraft(_id: string, revision: number, input: DraftInput) {
    const result = new Subject<Workflow>();
    this.saves.push({ revision, input, result });
    return result;
  }
}

class FakeLocale {
  locale = () => 'en';
  loading = () => false;
  t(key: string): string {
    // The separators a spoken name is joined with, as English has them.
    return SEPARATORS[key] ?? key;
  }
  setLocale(_locale: 'en' | 'ar'): Promise<void> {
    return Promise.resolve();
  }
}

interface Internal {
  add(kind: string): void;
  onConnect(e: { sourceId: string; targetId: string | undefined }): void;
  onMove(e: { nodes: { id: string; position: { x: number; y: number } }[] }): void;
  onSelect(e: { nodeIds: string[]; groupIds: string[]; connectionIds: string[] }): void;
  removeSelected(): void;
  rename(id: string, name: string): void;
  configure(id: string, config: unknown): void;
  editEdge(id: string, patch: { name?: string; when?: string }): void;
  makeDefault(id: string, on: boolean): void;
  publish(): void;
  view(choice: string): void;
  move(action: 'activate' | 'deactivate' | 'archive'): void;
  archive(): void;
  canPublish: () => boolean;
  notice: () => string | null;
  watch(id: string): void;
  overlay: () => WorkflowInstance | null;
  save(): void;
  revert(): void;
  editScope(patch: { categoryId?: string; mediaType?: string }): void;
  addInput(stepId: string, field: string): void;
  awaitAnswer(stepId: string, event: string): void;
  editHeader(patch: { name?: string; description?: string }): void;
  addVar(): void;
  removeVar(i: number): void;
  editVar(i: number, patch: Record<string, unknown>): void;
  editInitial(i: number, text: string): void;
  varProblem: () => Record<number, string>;
  onKey(e: KeyboardEvent): void;
  selectedSteps: () => string[];
  selectedEdges: () => string[];
  def: () => WorkflowDefinition | null;
  dirty: () => boolean;
  canEdit: () => boolean;
  error: () => string | null;
  issues: () => ValidationIssue[];
}

function setup(permissions = ['workflow:admin']) {
  localStorage.clear();
  const fake = new FakeWorkflows();
  const ws = {
    events$: new Subject<{ subject: string; payload: unknown }>(),
    resync$: new Subject<string>(),
    subscribed: [] as string[],
    subscribe(pattern: string) {
      this.subscribed.push(pattern);
      return Promise.resolve(true);
    },
  };
  TestBed.configureTestingModule({
    providers: [
      EditorStore,
      { provide: WorkflowsService, useValue: fake },
      { provide: LocaleService, useClass: FakeLocale },
      { provide: WebSocketService, useValue: ws },
    ],
  });
  TestBed.inject(SessionStore).signIn({
    userId: 'u1',
    channelId: 'ch12',
    policy: { subjectId: 'u1', permVersion: 1, rules: [{ id: 'r', permissions }] },
  });
  const editors = TestBed.inject(EditorStore);
  editors.open({ type: 'workflow', resourceId: workflow().id, title: 'Review gate' });
  const tabId = `workflow:${workflow().id}`;
  const fixture = TestBed.createComponent(WorkflowEditor);
  fixture.componentRef.setInput('workflowId', workflow().id);
  fixture.componentRef.setInput('tabId', tabId);
  fixture.detectChanges();
  const load = (w: Workflow = workflow()) => {
    fake.gets.at(-1)?.next(w);
    fake.palettes.at(-1)?.next(PALETTE);
    fixture.detectChanges();
  };
  return {
    fixture,
    root: fixture.nativeElement as HTMLElement,
    component: fixture.componentInstance as unknown as Internal,
    fake,
    load,
    editors,
    tabId,
    ws,
  };
}

const tabOf = (t: ReturnType<typeof setup>) =>
  t.editors
    .layout()
    .groups.flatMap((g) => g.tabs)
    .find((x) => x.id === t.tabId);

const SEPARATORS: Record<string, string> = {
  'workflowEditor.comma': ', ',
  'workflowEditor.semicolon': '; ',
};

describe('WorkflowEditor', () => {
  beforeEach(() => {
    TestBed.resetTestingModule();
    vi.useFakeTimers();
  });
  afterEach(() => vi.useRealTimers());

  it('shows the open draft as steps and connector-to-connector edges, and asks BMS to judge it', () => {
    const t = setup();
    t.load();
    const steps = [...t.root.querySelectorAll('.step .label')].map((n) => n.textContent);
    expect(steps).toEqual(['Start', 'Review', 'Done']);
    expect(t.root.querySelectorAll('f-connection').length).toBe(2);
    expect(t.root.querySelector('.step[data-kind="start"] .port.in')).toBeNull();
    expect(t.root.querySelector('.step[data-kind="end"] .port.out')).toBeNull();
    vi.advanceTimersByTime(0);
    expect(t.fake.validations.length).toBe(1);
    expect(t.component.dirty()).toBe(false);
  });

  it('its name and its steps’ names are in the channel’s language, a step’s kind in Studio’s (EP-45.11)', () => {
    const t = setup();
    channelWritesIn('fa');
    t.load();
    expect(langsOf(t.root, 'h2', '.step .label', '.wf-name')).toEqual(['fa', 'fa', 'fa']);
    expect(langsOf(t.root, '.exits [lang]', '.exits')).toEqual(['fa', null]);
    expect(langsOf(t.root, 'atlas-editor-header .tag')).toEqual([null]);
  });

  it('with no open draft it shows the latest published version', () => {
    const t = setup();
    const { draft: _d, draftVersion: _v, ...published } = workflow();
    t.load(published as Workflow);
    expect(t.fake.versions[0]?.version).toBe(1);
    t.fake.versions[0]?.result.next(definition());
    t.fixture.detectChanges();
    expect(t.root.querySelectorAll('.step').length).toBe(3);
  });

  it('a palette step is added right of the rest; a connection out → in becomes a transition', () => {
    const t = setup();
    t.load();
    t.component.add('command');
    const added = t.component.def()!.steps.at(-1)!;
    expect(added).toMatchObject({ id: 's_command_1', kind: 'command', position: { x: 540, y: 0 } });
    t.component.onConnect({ sourceId: outOf('s_review'), targetId: inOf('s_command_1') });
    expect(t.component.def()!.transitions.at(-1)).toEqual({
      id: 't3',
      from: 's_review',
      to: 's_command_1',
    });
    expect(t.component.dirty()).toBe(true);
    t.fixture.detectChanges();
    expect(tabOf(t)?.dirty).toBe(true);
  });

  it('a connection the canvas knows is wrong is refused with the reason, and changes nothing', () => {
    const t = setup();
    t.load();
    t.component.onConnect({ sourceId: outOf('s_review'), targetId: inOf('s_review') });
    expect(t.component.error()).toBe('workflowEditor.refused.self');
    t.component.onConnect({ sourceId: outOf('s_start'), targetId: undefined }); // dropped nowhere
    expect(t.component.def()!.transitions.length).toBe(2);
    expect(t.component.dirty()).toBe(false);
  });

  it('dragging writes positions back; removing the selection takes its edges', () => {
    const t = setup();
    t.load();
    t.component.onMove({ nodes: [{ id: 's_end', position: { x: 400, y: 80 } }] });
    expect(t.component.def()!.steps[2]!.position).toEqual({ x: 400, y: 80 });
    t.component.onSelect({ nodeIds: ['s_review'], groupIds: [], connectionIds: [] });
    t.component.removeSelected();
    expect(t.component.def()!.steps.map((s) => s.id)).toEqual(['s_start', 's_end']);
    expect(t.component.def()!.transitions).toEqual([]);
  });

  it('a new step goes beside the selected one, never on top of another', () => {
    const t = setup();
    t.load();
    t.component.onSelect({ nodeIds: ['s_start'], groupIds: [], connectionIds: [] });
    t.component.add('timer');
    const timer = t.component.def()!.steps.at(-1)!;
    // Beside the start is the review (180, 0): taken, so one row down.
    expect(timer.position).toEqual({ x: 180, y: 72 });
    expect(t.component.selectedSteps()).toEqual([timer.id]);
  });

  it('a change outside the graph — the scope — is an edit too, and is what a save sends', () => {
    const t = setup();
    t.load();
    expect(t.component.dirty()).toBe(false);
    t.component.editScope({ categoryId: 'cat-news' });
    expect(t.component.dirty()).toBe(true);
    t.component.save();
    expect(t.fake.saves.at(-1)?.input.scope).toEqual({ categoryId: 'cat-news' });
  });

  it('Delete removes the selection — and never while typing in a field', () => {
    const t = setup();
    t.load();
    t.component.onSelect({ nodeIds: [], groupIds: [], connectionIds: ['t1'] });
    const input = document.createElement('input');
    t.component.onKey(new KeyboardEvent('keydown', { key: 'Delete' }));
    expect(t.component.def()!.transitions.map((e) => e.id)).toEqual(['t2']);
    t.component.onSelect({ nodeIds: ['s_review'], groupIds: [], connectionIds: [] });
    const typing = new KeyboardEvent('keydown', { key: 'Backspace', bubbles: true });
    Object.defineProperty(typing, 'target', { value: input });
    t.component.onKey(typing);
    expect(t.component.def()!.steps.map((s) => s.id)).toContain('s_review');
  });

  it('a save keeps what was selected, so the panel being worked in stays open', () => {
    const t = setup();
    t.load();
    t.component.onSelect({ nodeIds: ['s_review'], groupIds: [], connectionIds: [] });
    t.component.rename('s_review', 'Editor review');
    t.component.save();
    const saved = t.fake.saves.at(-1)!;
    saved.result.next({ ...workflow(), revision: 2, draft: { ...t.component.def()! } });
    t.fixture.detectChanges();
    expect(t.component.selectedSteps()).toEqual(['s_review']);
  });

  it('a command step offers its chosen command’s fields and answer, and fills them in', () => {
    const t = setup();
    t.load();
    t.component.add('command');
    const id = t.component.def()!.steps.at(-1)!.id;
    t.component.configure(id, { action: 'proxy', request: { event: 'transcode.job.create' } });
    t.fixture.detectChanges();
    const help = t.root.querySelector('.command-help')!;
    expect(help.textContent).toContain('assetId');
    expect(help.querySelectorAll('li.missing').length).toBe(2); // the two required, unmapped
    t.component.addInput(id, 'assetId');
    t.component.awaitAnswer(id, 'transcode.completed');
    expect(t.component.def()!.steps.at(-1)!.config).toEqual({
      action: 'proxy',
      request: { event: 'transcode.job.create', input: { assetId: '= ' } },
      await: { event: 'transcode.completed' },
    });
    t.fixture.detectChanges();
    expect(t.root.querySelectorAll('.command-help li.missing').length).toBe(1);
  });

  it('the workflow’s name, description and vars are edited — a bad var refused — and saved', () => {
    const t = setup();
    t.load();
    t.component.editHeader({ name: 'Review gate v2', description: 'For the evening desk.' });
    t.component.addVar();
    t.component.editVar(0, { name: '9lives' });
    expect(t.component.varProblem()[0]).toBe('workflowEditor.varBadName');
    expect(t.component.def()!.vars).toEqual([{ name: 'var1', type: 'string' }]);
    t.component.editVar(0, { name: 'attempts', type: 'number' });
    t.component.editInitial(0, 'three');
    expect(t.component.varProblem()[0]).toBe('workflowEditor.varBadInitial.number');
    t.component.editInitial(0, '3');
    t.component.addVar();
    t.component.editVar(1, { name: 'attempts' });
    expect(t.component.varProblem()[1]).toBe('workflowEditor.varTaken');
    t.component.removeVar(1);
    t.component.save();
    expect(t.fake.saves.at(-1)?.input).toMatchObject({
      name: 'Review gate v2',
      description: 'For the evening desk.',
      vars: [{ name: 'attempts', type: 'number', initial: 3 }],
    });
  });

  it('a save retitles the tab and tells the Workflows panel', () => {
    const t = setup();
    t.load();
    const told: string[] = [];
    t.fake.written$.subscribe((id) => told.push(id));
    t.component.editHeader({ name: 'Renamed' });
    t.component.save();
    t.fake.saves
      .at(-1)!
      .result.next({ ...workflow(), name: 'Renamed', revision: 2, draft: t.component.def()! });
    t.fixture.detectChanges();
    expect(tabOf(t)?.title).toBe('Renamed');
    expect(told).toEqual([workflow().id]);
  });

  it('validation waits for the edits to settle, and only the last run paints', () => {
    const t = setup();
    t.load();
    vi.advanceTimersByTime(0);
    t.component.rename('s_review', 'R');
    t.component.rename('s_review', 'Re');
    vi.advanceTimersByTime(VALIDATE_DEBOUNCE_MS - 1);
    expect(t.fake.validations.length).toBe(1);
    vi.advanceTimersByTime(1);
    expect(t.fake.validations.length).toBe(2);
    expect(t.fake.validations[1]?.input.steps[1]).toMatchObject({ name: 'Re' });
    const issue: ValidationIssue = {
      severity: 'error',
      code: 'NO_PATH_TO_END',
      message: 'no path',
      stepId: 's_review',
    };
    t.fake.validations[0]?.result.next({ valid: true, issues: [] }); // stale — ignored
    t.fake.validations[1]?.result.next({ valid: false, issues: [issue] });
    t.fixture.detectChanges();
    expect(t.component.issues()).toEqual([issue]);
    expect(t.root.querySelector('.step[data-marker="error"] .label')?.textContent).toBe('Re');
    expect(t.root.querySelector('.issues li code')?.textContent).toBe('NO_PATH_TO_END');
  });

  it('save sends the whole graph over the revision read; a 409 reads the workflow again', () => {
    const t = setup();
    t.load();
    t.component.rename('s_review', 'Checked');
    t.component.save();
    expect(t.fake.saves[0]?.revision).toBe(4);
    expect(t.fake.saves[0]?.input).toMatchObject({ name: 'Review gate' });
    expect(t.fake.saves[0]?.input.steps.map((s) => s['name'])).toEqual([
      'Start',
      'Checked',
      'Done',
    ]);
    const saved = definition();
    saved.steps[1]!.name = 'Checked';
    t.fake.saves[0]?.result.next(workflow({ revision: 5, draft: saved }));
    expect(t.component.dirty()).toBe(false);

    t.component.rename('s_review', 'Again');
    t.component.save();
    t.fake.saves[1]?.result.error(new HttpErrorResponse({ status: 409 }));
    expect(t.component.error()).toBe('workflowEditor.moved');
    expect(t.fake.gets.length).toBe(2);
  });

  it('without workflow:admin — or once archived — the canvas is read-only', () => {
    const reader = setup(['workflow:read']);
    reader.load();
    expect(reader.component.canEdit()).toBe(false);
    expect(reader.root.querySelector('.palette')).toBeNull();
    reader.component.add('command');
    reader.component.onConnect({ sourceId: outOf('s_start'), targetId: inOf('s_end') });
    expect(reader.component.def()!.steps.length).toBe(3);
    expect(reader.component.def()!.transitions.length).toBe(2);
    expect(reader.fake.palettes.length).toBe(0); // the palette is an admin's (EP-23.1)

    TestBed.resetTestingModule();
    const archived = setup();
    archived.load(workflow({ state: 'archived' }));
    expect(archived.component.canEdit()).toBe(false);
  });

  it('a selected step’s property panel is generated from its kind’s palette schema, and edits the config', () => {
    const t = setup();
    t.load();
    t.component.onSelect({ nodeIds: ['s_review'], groupIds: [], connectionIds: [] });
    t.fixture.detectChanges();
    const config = t.root.querySelector('atlas-schema-field.config') as HTMLElement;
    const names = [...config.querySelectorAll('label.name')].map((l) =>
      l.textContent?.replace(/\s+/g, ' ').trim(),
    );
    expect(names).toEqual(['Task type *', 'Role', 'User id', 'Due in']);
    const dueIn = config.querySelector('input[placeholder="PT30M"]') as HTMLInputElement;
    dueIn.value = 'P1D';
    dueIn.dispatchEvent(new Event('input'));
    expect(t.component.def()!.steps[1]!.config).toEqual({
      taskType: 'approve',
      assignee: { role: 'librarian' },
      dueIn: 'P1D',
    });
    expect(t.component.dirty()).toBe(true);
    vi.advanceTimersByTime(VALIDATE_DEBOUNCE_MS);
    expect(t.fake.validations.at(-1)?.input.steps[1]).toMatchObject({ config: { dueIn: 'P1D' } });
    t.component.configure('s_review', undefined); // emptied: `{}`, never absent
    expect(t.component.def()!.steps[1]!.config).toEqual({});
  });

  it('a selected edge out of a branch edits its name, condition and default', () => {
    const t = setup();
    const def = definition();
    def.steps.push({ id: 's_gate', kind: 'branch', position: { x: 360, y: 0 }, config: {} });
    def.transitions.push({ id: 't3', from: 's_gate', to: 's_end' });
    t.load(workflow({ draft: def }));
    t.component.onSelect({ nodeIds: [], groupIds: [], connectionIds: ['t3'] });
    t.fixture.detectChanges();
    expect(t.root.querySelector('.side input.feel')).not.toBeNull(); // a branch edge has a condition
    t.component.editEdge('t3', { when: '= vars.ok' });
    t.component.makeDefault('t3', true);
    const edge = t.component.def()!.transitions.find((x) => x.id === 't3');
    expect(edge).toMatchObject({ when: '= vars.ok', isDefault: true });
    expect(t.component.def()!.steps.find((s) => s.id === 's_gate')?.config).toEqual({
      default: 't3',
    });

    t.component.onSelect({ nodeIds: [], groupIds: [], connectionIds: ['t1'] });
    t.fixture.detectChanges();
    expect(t.root.querySelector('.side input.feel')).toBeNull(); // only a branch's edges have one
  });

  it('a reader, who has no palette, sees a step’s configuration as it is', () => {
    const t = setup(['workflow:read']);
    t.load();
    t.component.onSelect({ nodeIds: ['s_review'], groupIds: [], connectionIds: [] });
    t.fixture.detectChanges();
    expect(t.root.querySelector('atlas-schema-field')).toBeNull();
    expect(JSON.parse(t.root.querySelector('pre.json')?.textContent ?? '')).toEqual({
      taskType: 'approve',
      assignee: { role: 'librarian' },
    });
  });

  it('publish waits for a clean judgement, then publishes over the revision read', () => {
    const t = setup();
    t.load();
    vi.advanceTimersByTime(0);
    t.fake.validations[0]?.result.next({
      valid: false,
      issues: [{ severity: 'error', code: 'E', message: 'e', stepId: 's_review' }],
    });
    expect(t.component.canPublish()).toBe(false); // it found an error
    t.component.rename('s_review', 'Fixed');
    vi.advanceTimersByTime(VALIDATE_DEBOUNCE_MS);
    t.fake.validations[1]?.result.next({ valid: true, issues: [] });
    expect(t.component.canPublish()).toBe(true);

    // Unsaved edits are saved first; the publish goes over the revision that save returned.
    t.component.publish();
    expect(t.fake.saves.length).toBe(1);
    const saved = definition();
    saved.steps[1]!.name = 'Fixed';
    t.fake.saves[0]?.result.next(workflow({ revision: 5, draft: saved }));
    expect(t.fake.publishes[0]?.revision).toBe(5);
    t.fake.publishes[0]?.result.next({
      workflowId: workflow().id,
      state: 'active',
      version: 2,
      publishedAt: '2026-10-20T10:00:00.000Z',
      revision: 6,
      warnings: [{ severity: 'warning', code: 'GAP', message: 'w' }],
    });
    expect(t.component.notice()).toBe('workflowEditor.published v2 · 1 workflowEditor.warnings');
    expect(t.fake.gets.length).toBe(2); // read again: the draft is a version now
  });

  it('a publish asked for while BMS is still judging waits for the verdict — never lost', () => {
    const t = setup();
    t.load();
    vi.advanceTimersByTime(0);
    t.fake.validations[0]?.result.next({ valid: true, issues: [] });
    t.component.rename('s_review', 'Typed, then straight to Publish');
    expect(t.component.canPublish()).toBe(true); // pending, not blocked
    t.component.publish();
    expect(t.fake.saves.length).toBe(0); // held for the verdict
    vi.advanceTimersByTime(VALIDATE_DEBOUNCE_MS);
    t.fake.validations.at(-1)?.result.next({ valid: true, issues: [] });
    expect(t.fake.saves.length).toBe(1); // clean: saved, then published
  });

  it('…and a verdict with an error answers the click instead of publishing', () => {
    const t = setup();
    t.load();
    vi.advanceTimersByTime(0);
    t.fake.validations[0]?.result.next({ valid: true, issues: [] });
    t.component.rename('s_review', 'Broken');
    t.component.publish();
    vi.advanceTimersByTime(VALIDATE_DEBOUNCE_MS);
    t.fake.validations.at(-1)?.result.next({
      valid: false,
      issues: [{ severity: 'error', code: 'E', message: 'e', stepId: 's_review' }],
    });
    expect(t.fake.saves.length).toBe(0);
    expect(t.component.error()).toBe('workflowEditor.publishInvalid');
  });

  it('…and no verdict at all says why it was not published (EP-45.14)', () => {
    const t = setup();
    t.load();
    vi.advanceTimersByTime(0);
    t.fake.validations[0]?.result.next({ valid: true, issues: [] });
    t.component.rename('s_review', 'Renamed');
    t.component.publish();
    vi.advanceTimersByTime(VALIDATE_DEBOUNCE_MS);
    t.fake.validations.at(-1)?.result.error(refusal(403, 'missing workflow:admin'));
    expect(t.component.error()).toBe('missing workflow:admin');
    expect(t.fake.publishes).toHaveLength(0);
  });

  it('a publish BMS refuses paints its issues where they belong', () => {
    const t = setup();
    t.load();
    vi.advanceTimersByTime(0);
    t.fake.validations[0]?.result.next({ valid: true, issues: [] });
    t.component.publish();
    const issue: ValidationIssue = {
      severity: 'error',
      code: 'UNKNOWN_COMMAND',
      message: 'not a command',
      stepId: 's_review',
    };
    t.fake.publishes[0]?.result.error(
      new HttpErrorResponse({
        status: 422,
        error: {
          code: 'VALIDATION',
          // As the interceptor passes it on: the list keeps the service's words, and translates
          // them where they are shown, like those a check finds (EP-45.12).
          details: { issues: [{ ...issue, message: 'فرمان نیست', words: 'not a command' }] },
        },
      }),
    );
    t.fixture.detectChanges();
    expect(t.component.error()).toBe('workflowEditor.publishInvalid');
    expect(t.component.issues()).toMatchObject([issue]);
    expect(t.root.querySelector('.step[data-marker="error"] .label')?.textContent).toBe('Review');
  });

  it('a published version is shown read-only; back to the draft is editable again', () => {
    const t = setup();
    t.load(
      workflow({
        versions: [{ version: 1, publishedAt: '2026-10-19T08:00:00.000Z', publishedBy: 'u2' }],
      }),
    );
    const options = [...t.root.querySelectorAll('select.versions option')].map((o) =>
      o.textContent?.trim(),
    );
    expect(options).toEqual(['workflowsPanel.draft v2', 'v1 · Oct 19, 2026 · u2']);
    t.component.view('1');
    expect(t.fake.versions.at(-1)?.version).toBe(1);
    const v1 = definition();
    v1.steps = v1.steps.slice(0, 2);
    t.fake.versions.at(-1)?.result.next(v1);
    expect(t.component.canEdit()).toBe(false);
    expect(t.component.def()!.steps.length).toBe(2);
    t.component.add('command');
    expect(t.component.def()!.steps.length).toBe(2); // a published version is immutable
    t.component.view('current');
    t.fake.gets.at(-1)?.next(workflow());
    expect(t.component.canEdit()).toBe(true);
  });

  it('lifecycle: deactivate over the revision; refused while instances run, with the count', () => {
    const t = setup();
    t.load();
    t.component.move('deactivate');
    expect(t.fake.moves[0]).toMatchObject({ action: 'deactivate', revision: 4 });
    t.fake.moves[0]?.result.error(
      new HttpErrorResponse({ status: 409, error: { code: 'CONFLICT', details: { running: 3 } } }),
    );
    expect(t.component.error()).toBe('workflowEditor.running 3');
    t.component.move('deactivate');
    t.fake.moves[1]?.result.next(workflow({ state: 'inactive', revision: 5 }));
    expect(t.component.notice()).toBe('workflowEditor.done.deactivate');
  });

  it('archiving is final, so it takes a second click', () => {
    const t = setup();
    t.load();
    t.component.archive();
    expect(t.fake.moves.length).toBe(0);
    t.fixture.detectChanges();
    expect(t.root.textContent).toContain('workflowEditor.confirmArchive');
    t.component.archive();
    expect(t.fake.moves[0]?.action).toBe('archive');
  });

  it('an instance is painted on the version it is pinned to — read-only, each step by its status', () => {
    const t = setup();
    t.load();
    expect(t.ws.subscribed).toContain('atlas.ch12.workflow.>');
    t.fake.instanceLists[0]?.next({ items: [run()] });
    t.fixture.detectChanges();
    expect(t.root.querySelectorAll('select.instances option').length).toBe(2);

    t.component.watch(run().id);
    t.fake.instanceReads[0]?.result.next(run());
    expect(t.fake.versions.at(-1)?.version).toBe(1); // the pinned version, not the draft
    t.fake.versions.at(-1)?.result.next(definition());
    t.fixture.detectChanges();
    const status = (label: string) =>
      [...t.root.querySelectorAll('.step')]
        .find((n) => n.querySelector('.label')?.textContent === label)
        ?.getAttribute('data-status');
    expect(status('Start')).toBe('done');
    expect(status('Review')).toBe('waiting');
    expect(status('Done')).toBeNull(); // not reached
    expect(t.component.canEdit()).toBe(false);
    t.component.add('command');
    expect(t.component.def()!.steps.length).toBe(3);
    const history = [...t.root.querySelectorAll('.history li')].map((li) =>
      li.textContent?.replace(/\s+/g, ' ').trim(),
    );
    // The time in the person's locale and zone (EP-45.6), as the formatter writes it wherever this runs.
    const at = formatWhen('en', '2026-10-20T10:00:01.000Z', 'timeSeconds');
    expect(history[0]).toBe(`${at} Start — workflowEditor.event.entered`);
  });

  it('a live run is followed: re-read on a timer and on an event naming it, until it ends', () => {
    const t = setup();
    t.load();
    t.component.watch(run().id);
    t.fake.instanceReads[0]?.result.next(run());
    t.fake.versions.at(-1)?.result.next(definition());
    vi.advanceTimersByTime(OVERLAY_REFRESH_MS);
    expect(t.fake.instanceReads.length).toBe(2);
    t.ws.events$.next({
      subject: 'atlas.ch12.workflow.completed',
      payload: { type: 'workflow.completed', payload: { instanceId: run().id } },
    });
    expect(t.fake.instanceReads.length).toBe(3);
    t.ws.events$.next({
      subject: 'atlas.ch12.workflow.completed',
      payload: { type: 'workflow.completed', payload: { instanceId: 'another' } },
    });
    expect(t.fake.instanceReads.length).toBe(3); // another run's event is not this one's
    t.fake.instanceReads[2]?.result.next(
      run({ state: 'completed', currentSteps: [], endedAt: '2026-10-20T10:05:00.000Z' }),
    );
    vi.advanceTimersByTime(OVERLAY_REFRESH_MS * 3);
    expect(t.fake.instanceReads.length).toBe(3); // ended: no longer followed
    expect(t.component.overlay()?.state).toBe('completed');
  });

  it('a live run stands still while live updates are paused, and is read at once after (EP-45.10)', () => {
    const t = setup();
    t.load();
    const pause = TestBed.inject(LivePause);
    pause.pause();
    pause.resume();
    expect(t.fake.instanceReads.length).toBe(0); // no run on the canvas
    t.component.watch(run().id);
    t.fake.instanceReads[0]?.result.next(run());
    t.fake.versions.at(-1)?.result.next(definition());
    pause.pause();
    vi.advanceTimersByTime(OVERLAY_REFRESH_MS * 3);
    expect(t.fake.instanceReads.length).toBe(1);
    pause.resume();
    expect(t.fake.instanceReads.length).toBe(2);
    t.fake.instanceReads[1]?.result.next(run({ state: 'completed', currentSteps: [] }));
    pause.pause();
    pause.resume();
    expect(t.fake.instanceReads.length).toBe(2); // it ended: nothing more to read
  });

  it('leaving the overlay is back to designing the draft', () => {
    const t = setup();
    t.load();
    t.component.watch(run().id);
    t.fake.instanceReads[0]?.result.next(run());
    t.fake.versions.at(-1)?.result.next(definition());
    t.component.watch('');
    t.fake.gets.at(-1)?.next(workflow());
    t.fake.palettes.at(-1)?.next([]);
    expect(t.component.overlay()).toBeNull();
    expect(t.component.canEdit()).toBe(true);
    vi.advanceTimersByTime(OVERLAY_REFRESH_MS * 2);
    expect(t.fake.instanceReads.length).toBe(1); // the timer went with the overlay
  });
});

// --- starting and signalling by hand (Studio coverage, 2026-11-30) -----------------------------

describe('WorkflowEditor — start and signal', () => {
  beforeEach(() => {
    TestBed.resetTestingModule();
    vi.useFakeTimers();
  });
  afterEach(() => vi.useRealTimers());

  it('workflow:act starts an active workflow — vars as a JSON object, for an asset — and watches the run', () => {
    const t = setup(['workflow:read', 'workflow:act']);
    t.load();
    const c = t.component as unknown as {
      startVars: { set(v: string): void };
      startAsset: { set(v: string): void };
      startRun(): void;
      error: () => string | null;
    };
    expect(t.root.querySelector('details.start')).not.toBeNull();
    c.startVars.set('[1, 2]');
    c.startRun();
    expect(t.fake.starts).toHaveLength(0);
    expect(c.error()).toBe('workflowEditor.badJson');
    c.startVars.set('{ "priority": "high" }');
    c.startAsset.set(' 01K00000000000000000000AST ');
    c.startRun();
    expect(t.fake.starts[0]?.input).toEqual({
      workflowId: workflow().id,
      vars: { priority: 'high' },
      assetId: '01K00000000000000000000AST',
    });
    t.fake.starts[0]!.result.next(run());
    expect(t.fake.instanceReads.at(-1)?.id).toBe(run().id); // watched
  });

  it('is not offered on an inactive workflow, or without workflow:act', () => {
    const inactive = setup(['workflow:act']);
    inactive.load(workflow({ state: 'inactive' }));
    expect(inactive.root.querySelector('details.start')).toBeNull();
    TestBed.resetTestingModule();
    const reader = setup(['workflow:read']);
    reader.load();
    expect(reader.root.querySelector('details.start')).toBeNull();
  });

  it('a waiting step can be signalled with a payload, and the run is read again', () => {
    const t = setup(['workflow:read', 'workflow:act']);
    t.load();
    const waiting = run({
      history: [
        ...run().history!,
        { seq: 4, stepId: 's_review', event: 'awaiting', at: '2026-10-20T10:00:04.000Z' },
      ],
    });
    t.component.watch(waiting.id);
    t.fake.instanceReads[0]?.result.next(waiting);
    t.fake.versions.at(-1)?.result.next(definition());
    t.fixture.detectChanges();
    const signal = t.root.querySelector('details.signal');
    expect(signal?.getAttribute('data-step')).toBe('s_review');
    const c = t.component as unknown as {
      signalPayload: { set(v: string): void };
      sendSignal(id: string, stepId: string): void;
    };
    c.signalPayload.set('{ "outcome": "approved" }');
    c.sendSignal(waiting.id, 's_review');
    expect(t.fake.signals[0]).toMatchObject({
      id: waiting.id,
      stepId: 's_review',
      payload: { outcome: 'approved' },
    });
  });
});

describe('parseObject', () => {
  it('is undefined for nothing, the object for an object, null for anything else', () => {
    expect(parseObject('  ')).toBeUndefined();
    expect(parseObject('{"a":1}')).toEqual({ a: 1 });
    for (const bad of ['[]', '1', '"x"', 'null', '{oops']) expect(parseObject(bad)).toBeNull();
  });
});

describe('WorkflowEditor — without a mouse (EP-45.5)', () => {
  beforeEach(() => {
    TestBed.resetTestingModule();
    vi.useFakeTimers();
  });
  afterEach(() => vi.useRealTimers());

  const key = (el: Element, k: string, init: KeyboardEventInit = {}) =>
    el.dispatchEvent(new KeyboardEvent('keydown', { key: k, bubbles: true, ...init }));
  const said = () => TestBed.inject(Announcer).message().trim();

  it('the canvas reads as a list in the order the flow runs, each step with where it leads', () => {
    const t = setup();
    t.load();
    const rows = [...t.root.querySelectorAll('.steps [role=option]')];
    expect(rows.map((r) => r.querySelector('.name')?.textContent)).toEqual([
      'Start',
      'Review',
      'Done',
    ]);
    expect(rows[1]!.querySelector('.exits')?.textContent).toContain('Done');
    // One name each, as it is spoken: the step, then where it leads.
    expect(rows[1]!.getAttribute('aria-label')).toBe(
      'Review, workflowEditor.kind.human-task; workflowEditor.goesTo Done',
    );
    expect(rows[2]!.getAttribute('aria-label')).toBe('Done, workflowEditor.kind.end');
    expect(rows[2]!.querySelector('.exits')).toBeNull(); // an end leads nowhere, and says nothing
    // One stop in the tab order.
    expect(rows.map((r) => r.getAttribute('tabindex'))).toEqual(['0', '-1', '-1']);
  });

  it('the arrows choose a step, Enter edits it, Delete removes it and keeps the focus in the list', () => {
    const t = setup();
    t.load();
    const list = t.root.querySelector('.steps')!;
    const first = list.querySelector<HTMLElement>('[role=option]')!;
    first.focus();
    key(first, 'ArrowDown');
    t.fixture.detectChanges();
    expect(t.component.selectedSteps()).toEqual(['s_review']);
    const review = list.querySelector<HTMLElement>('[data-step=s_review]')!;
    expect(review.getAttribute('aria-selected')).toBe('true');
    expect(document.activeElement).toBe(review);
    expect(t.root.querySelector<HTMLInputElement>('.side .step-name')?.value).toBe('Review');

    key(review, 'End');
    t.fixture.detectChanges();
    expect(t.component.selectedSteps()).toEqual(['s_end']);
    key(list.querySelector('[data-step=s_end]')!, 'Home');
    key(list.querySelector('[data-step=s_start]')!, 'ArrowDown');
    t.fixture.detectChanges();

    key(document.activeElement!, 'Enter');
    t.fixture.detectChanges();
    expect(document.activeElement).toBe(t.root.querySelector('.side .step-name'));

    const row = list.querySelector<HTMLElement>('[data-step=s_review]')!;
    row.focus();
    key(row, 'Delete');
    t.fixture.detectChanges();
    expect(t.component.def()!.steps.map((s) => s.id)).toEqual(['s_start', 's_end']);
    expect(said()).toBe('workflowEditor.removed');
    expect(document.activeElement?.closest('.steps')).toBe(list);
  });

  it('a step connects from its panel — offered only what would not be refused — and it is said', () => {
    const t = setup();
    t.load();
    t.component.add('timer');
    t.fixture.detectChanges();
    expect(said()).toBe('workflowEditor.added');
    const choice = t.root.querySelector<HTMLSelectElement>('.side .connect-to')!;
    // From the new timer: the review and the end; never the start, never itself.
    expect([...choice.options].map((o) => o.value)).toEqual(['', 's_review', 's_end']);
    choice.value = 's_end';
    choice.dispatchEvent(new Event('change'));
    t.fixture.detectChanges();
    expect(t.component.def()!.transitions.at(-1)).toMatchObject({ from: 's_timer_1', to: 's_end' });
    expect(said()).toBe('workflowEditor.connected');
    expect(t.component.dirty()).toBe(true);
    const again = t.root.querySelector<HTMLSelectElement>('.side .connect-to')!;
    expect(again.value).toBe(''); // back to its prompt, for the next
    expect([...again.options].map((o) => o.value)).toEqual(['', 's_review']);
  });

  it('a step’s panel leads to its edges, and an edge’s to its ends', () => {
    const t = setup();
    t.load();
    t.component.onSelect({ nodeIds: ['s_review'], groupIds: [], connectionIds: [] });
    t.fixture.detectChanges();
    const exit = t.root.querySelector<HTMLButtonElement>('.side .leads button.exit')!;
    expect(exit.textContent).toContain('Done');
    exit.click();
    t.fixture.detectChanges();
    expect(t.component.selectedEdges()).toEqual(['t2']);
    t.root.querySelector<HTMLButtonElement>('.side .ends button.from')!.click();
    t.fixture.detectChanges();
    expect(t.component.selectedSteps()).toEqual(['s_review']);
  });

  it('a reader is offered no connecting, and the canvas’s connectors are closed to them', () => {
    const t = setup(['workflow:read']);
    t.load();
    t.component.onSelect({ nodeIds: ['s_review'], groupIds: [], connectionIds: [] });
    t.fixture.detectChanges();
    expect(t.root.querySelector('.side .connect-to')).toBeNull();
    expect(t.root.querySelector('.side .leads button.exit')).not.toBeNull(); // still readable
  });

  it('the canvas is a keyboard widget: named, its steps and connections spoken by name', () => {
    const t = setup();
    t.load();
    vi.advanceTimersByTime(50); // Foblex applies its semantics on the next animation frame
    t.fixture.detectChanges();
    const flow = t.root.querySelector('f-flow')!;
    expect(flow.getAttribute('aria-label')).toBe('Review gate');
    expect(flow.getAttribute('role')).toBe('application');
    expect(flow.getAttribute('tabindex')).toBe('0');
    expect(t.root.querySelector('.step[data-kind=human-task]')?.getAttribute('aria-label')).toBe(
      'Review, workflowEditor.kind.human-task',
    );
    expect(t.root.querySelector('f-connection')?.getAttribute('aria-label')).toBe(
      'workflowEditor.edgeOf',
    );
  });

  it('Delete on the canvas is the canvas’s own — the designer does not remove twice', () => {
    const t = setup();
    t.load();
    t.component.onSelect({ nodeIds: [], groupIds: [], connectionIds: ['t1'] });
    const onCanvas = new KeyboardEvent('keydown', { key: 'Delete', bubbles: true });
    Object.defineProperty(onCanvas, 'target', { value: t.root.querySelector('f-flow') });
    t.component.onKey(onCanvas);
    expect(t.component.def()!.transitions.length).toBe(2);
  });

  it('breaks no WCAG rule axe can check — the list, a step’s panel, an edge’s', async () => {
    vi.useRealTimers();
    const t = setup();
    t.load();
    await expectAccessible(t.root);
    t.component.onSelect({ nodeIds: ['s_review'], groupIds: [], connectionIds: [] });
    t.fixture.detectChanges();
    await expectAccessible(t.root);
    t.component.onSelect({ nodeIds: [], groupIds: [], connectionIds: ['t2'] });
    t.fixture.detectChanges();
    await expectAccessible(t.root);
  });
});

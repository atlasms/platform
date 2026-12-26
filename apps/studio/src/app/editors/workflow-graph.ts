// The workflow designer's model (EP-23.4; DSL doc §12): the DEFINITION is the source of truth, and
// the canvas is a projection of it. Lifted from reference/bms-workflow/src/canvas — pure functions,
// each returning a NEW definition, so the editor holds one signal and Foblex Flow only renders.
// Swapping the canvas library would re-map `toGraph`, never the definition.
import type {
  Duration,
  OnError,
  Retry,
  Step,
  StepConfig,
  StepKind,
  Transition,
  ValidationIssue,
  VarDecl,
  WorkflowDefinition,
} from '@atlas/contracts/workflow-types';
import type { DraftInput } from '../core/generated/bms.types.ts';

export type Marker = 'error' | 'warning';

export interface Point {
  x: number;
  y: number;
}

export interface GraphNode {
  id: string;
  kind: StepKind;
  label: string;
  position: Point;
  /** The connector an edge LEAVES from — absent on an end, which nothing leaves. */
  source?: string;
  /** The connector an edge ARRIVES at — absent on a start, which nothing enters. */
  target?: string;
  marker?: Marker;
  /** Where a live instance is (EP-23.9) — only while the overlay is on. */
  status?: string;
}

export interface GraphEdge {
  id: string;
  source: string;
  target: string;
  label?: string;
  isDefault?: boolean;
  marker?: Marker;
}

export interface GraphView {
  nodes: GraphNode[];
  edges: GraphEdge[];
}

/** Connector ids: one out and one in per step, named by the step — so an edge maps back exactly. */
export const outOf = (stepId: string) => `out:${stepId}`;
export const inOf = (stepId: string) => `in:${stepId}`;
export const stepOfConnector = (connectorId: string): string =>
  connectorId.replace(/^(out|in):/, '');

/**
 * Every canvas node is one ROW tall (36 px), so a step's `position` — its left edge, centred on
 * `y + 18` (DSL doc §11.3, the BPMN layout) — is also the node's top-left here, and a diagram
 * laid out in either place looks the same in the other.
 */
export const NODE_HEIGHT = 36;

/** The canvas's picture of a definition, markers from a validation run laid over it. */
export function toGraph(
  def: WorkflowDefinition,
  issues: readonly ValidationIssue[] = [],
  statuses: Readonly<Record<string, string>> = {},
): GraphView {
  const worst = (id: string, key: 'stepId' | 'transitionId'): Marker | undefined => {
    const mine = issues.filter((i) => i[key] === id);
    return mine.some((i) => i.severity === 'error')
      ? 'error'
      : mine.length > 0
        ? 'warning'
        : undefined;
  };
  const nodes = def.steps.map((s, i): GraphNode => {
    const marker = worst(s.id, 'stepId');
    return {
      id: s.id,
      kind: s.kind,
      label: s.name ?? s.id,
      // A step written without a position (by an API client) is placed in a row, not on top of
      // the others; dragging it writes a real one.
      position: s.position ?? { x: i * 180, y: 240 },
      ...(s.kind !== 'end' ? { source: outOf(s.id) } : {}),
      ...(s.kind !== 'start' ? { target: inOf(s.id) } : {}),
      ...(marker ? { marker } : {}),
      ...(statuses[s.id] ? { status: statuses[s.id] } : {}),
    };
  });
  const edges = def.transitions.map((t): GraphEdge => {
    const marker = worst(t.id, 'transitionId');
    const label = t.name ?? (t.when ? t.when.replace(/^=\s*/, '') : undefined);
    return {
      id: t.id,
      source: outOf(t.from),
      target: inOf(t.to),
      ...(label !== undefined ? { label } : {}),
      ...(t.isDefault ? { isDefault: true } : {}),
      ...(marker ? { marker } : {}),
    };
  });
  return { nodes, edges };
}

const DEFAULT_CONFIG: Record<StepKind, StepConfig> = {
  start: {},
  end: {},
  command: { action: '', request: { event: '' } },
  'human-task': { taskType: 'approve', assignee: { role: '' } },
  'wait-event': { event: '', correlate: '= true' },
  timer: { mode: 'duration', value: 'PT1H' },
  branch: {},
  parallel: { mode: 'split' },
  'sub-flow': { workflowId: '' },
};

/** `s_<kind>_<n>` / `t<n>`: readable, and never a ULID — a BPMN id must not start with a digit. */
function freshId(existing: readonly string[], prefix: string): string {
  let n = 1;
  while (existing.includes(`${prefix}${n}`)) n++;
  return `${prefix}${n}`;
}

/** A new step of a kind at a point, named by the caller (the palette's label, localized). */
export function addStep(
  def: WorkflowDefinition,
  kind: StepKind,
  name: string,
  at: Point,
): { def: WorkflowDefinition; stepId: string } {
  const id = freshId(
    def.steps.map((s) => s.id),
    `s_${kind.replace('-', '_')}_`,
  );
  const step: Step = {
    id,
    kind,
    name,
    position: { x: Math.round(at.x), y: Math.round(at.y) },
    config: structuredClone(DEFAULT_CONFIG[kind]),
  };
  return { def: { ...def, steps: [...def.steps, step] }, stepId: id };
}

/** Where a step added with no drop point goes: one column right of everything there is. */
export const COLUMN = 180;
export const ROW = 72;
/** How many columns a row holds before a new step starts the next row. */
export const ROW_COLUMNS = 5;

/**
 * Where a new step goes. Beside `nearStepId` (the step selected when it was added — the next step
 * of a flow usually follows the one just made), else one column right of the rightmost step on the
 * LAST row, wrapping after {@link ROW_COLUMNS} columns. It used to be one column right of every
 * step, always on the first row: a flow ran off the canvas, under the property panel, after five
 * steps. Never on top of a step already there.
 */
export function nextFreePoint(def: WorkflowDefinition, nearStepId?: string): Point {
  if (def.steps.length === 0) return { x: 0, y: 0 };
  const taken = (p: Point) =>
    def.steps.some(
      (s) =>
        Math.abs((s.position?.x ?? 0) - p.x) < COLUMN / 2 &&
        Math.abs((s.position?.y ?? 0) - p.y) < ROW / 2,
    );
  const free = (p: Point): Point => {
    let q = p;
    while (taken(q)) q = { x: q.x, y: q.y + ROW };
    return q;
  };
  const near = nearStepId === undefined ? undefined : def.steps.find((s) => s.id === nearStepId);
  if (near) {
    const at = near.position ?? { x: 0, y: 0 };
    return free({ x: at.x + COLUMN, y: at.y });
  }
  const lastRow = Math.max(...def.steps.map((s) => s.position?.y ?? 0));
  const onLast = def.steps.filter((s) => (s.position?.y ?? 0) === lastRow);
  const right = Math.max(...onLast.map((s) => s.position?.x ?? 0));
  return right + COLUMN >= COLUMN * ROW_COLUMNS
    ? free({ x: 0, y: lastRow + ROW })
    : free({ x: right + COLUMN, y: lastRow });
}

export type ConnectRefusal = 'self' | 'duplicate' | 'into-start' | 'out-of-end' | 'unknown-step';

/**
 * An edge between two steps, or why not. What the canvas can know for certain it refuses here —
 * an edge into a start, out of an end, onto itself, or twice; everything else (a branch's
 * conditions, reachability) is the validator's, judged on the whole graph.
 */
export function connect(
  def: WorkflowDefinition,
  from: string,
  to: string,
): { def: WorkflowDefinition; transitionId: string } | { refused: ConnectRefusal } {
  const a = def.steps.find((s) => s.id === from);
  const b = def.steps.find((s) => s.id === to);
  if (!a || !b) return { refused: 'unknown-step' };
  if (from === to) return { refused: 'self' };
  if (b.kind === 'start') return { refused: 'into-start' };
  if (a.kind === 'end') return { refused: 'out-of-end' };
  if (def.transitions.some((t) => t.from === from && t.to === to)) return { refused: 'duplicate' };
  const id = freshId(
    def.transitions.map((t) => t.id),
    't',
  );
  const transition: Transition = { id, from, to };
  return { def: { ...def, transitions: [...def.transitions, transition] }, transitionId: id };
}

/** Positions written back — presentation only; nothing else about a step changes. */
export function moveSteps(
  def: WorkflowDefinition,
  moves: readonly { id: string; position: Point }[],
): WorkflowDefinition {
  const to = new Map(moves.map((m) => [m.id, m.position]));
  if (!def.steps.some((s) => to.has(s.id))) return def;
  return {
    ...def,
    steps: def.steps.map((s) => {
      const p = to.get(s.id);
      return p ? { ...s, position: { x: Math.round(p.x), y: Math.round(p.y) } } : s;
    }),
  };
}

export function renameStep(def: WorkflowDefinition, id: string, name: string): WorkflowDefinition {
  return {
    ...def,
    steps: def.steps.map((s) => (s.id === id ? { ...s, name } : s)),
  };
}

/** A step's configuration replaced whole — the property panel's edit (EP-23.5). */
export function setStepConfig(
  def: WorkflowDefinition,
  id: string,
  config: StepConfig,
): WorkflowDefinition {
  return {
    ...def,
    steps: def.steps.map((s) => (s.id === id ? { ...s, config } : s)),
  };
}

/**
 * Where a flow applies (EP-34.8; bms.md §13k): a category, a media type, both, or neither — the
 * channel-wide default. The most specific active flow wins for an asset. Blank fields are absent;
 * `usage` is not offered (decided 2026-12-06: out until an asset carries one) and is dropped.
 */
export function setScope(
  def: WorkflowDefinition,
  scope: { categoryId?: string; mediaType?: string },
): WorkflowDefinition {
  const { scope: _old, ...rest } = def;
  void _old;
  const next = {
    ...(scope.categoryId ? { categoryId: scope.categoryId } : {}),
    ...(scope.mediaType ? { mediaType: scope.mediaType } : {}),
  };
  return Object.keys(next).length > 0 ? { ...rest, scope: next } : rest;
}

/** The workflow's own name and description — what the Workflows panel lists it as. */
export function setHeader(
  def: WorkflowDefinition,
  header: { name?: string; description?: string },
): WorkflowDefinition {
  const next: WorkflowDefinition = { ...def };
  if (header.name !== undefined) next.name = header.name;
  if (header.description !== undefined) {
    if (header.description.trim() === '') delete next.description;
    else next.description = header.description;
  }
  return next;
}

export const VAR_TYPES: readonly VarDecl['type'][] = [
  'string',
  'number',
  'boolean',
  'object',
  'array',
];
/** A var name FEEL can reach as `vars.<name>`: letters, digits and `_`, not starting with a digit. */
export const VAR_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;

/** The declared vars, whole — none at all is no `vars`, not an empty list. */
export function setVars(def: WorkflowDefinition, vars: readonly VarDecl[]): WorkflowDefinition {
  const { vars: _old, ...rest } = def;
  void _old;
  return vars.length > 0 ? { ...rest, vars: vars.map((v) => ({ ...v })) } : rest;
}

/** A new var, named so it is free: `var1`, `var2`, … */
export function newVar(def: WorkflowDefinition): VarDecl {
  const taken = new Set((def.vars ?? []).map((v) => v.name));
  let n = 1;
  while (taken.has(`var${n}`)) n++;
  return { name: `var${n}`, type: 'string' };
}

/**
 * A var's initial value from what was typed, read as its type — or `undefined` for blank, or
 * `null` when the text is not a value of that type (the field says so; the definition keeps its
 * last good value).
 */
export function initialOf(type: VarDecl['type'], text: string): unknown {
  const t = text.trim();
  if (t === '') return undefined;
  switch (type) {
    case 'string':
      return text;
    case 'number':
      return Number.isFinite(Number(t)) ? Number(t) : null;
    case 'boolean':
      return t === 'true' ? true : t === 'false' ? false : null;
    case 'object':
    case 'array': {
      try {
        const v: unknown = JSON.parse(t);
        const ok =
          type === 'array'
            ? Array.isArray(v)
            : typeof v === 'object' && v !== null && !Array.isArray(v);
        return ok ? v : null;
      } catch {
        return null;
      }
    }
  }
}

/** A var's initial value as the field shows it. */
export function initialText(v: VarDecl): string {
  if (v.initial === undefined) return '';
  return typeof v.initial === 'string' ? v.initial : JSON.stringify(v.initial);
}

/** A step's run-time policies (EP-34.7): how long it may take, how it retries, where it fails to. */
export interface StepPolicy {
  timeout?: Duration;
  retry?: Retry;
  onError?: OnError;
  compensation?: string;
}

/**
 * Which policies a kind of step takes — offered only where publish would accept them: a timeout
 * and an error path on the steps that WAIT (a command, a person, an event); a retry and a
 * compensating step on a command only (`RETRY_NOT_COMMAND`, EP-22.9).
 */
export function policiesOf(kind: StepKind): Record<keyof StepPolicy, boolean> {
  const waits = kind === 'command' || kind === 'human-task' || kind === 'wait-event';
  return {
    timeout: waits,
    onError: waits,
    retry: kind === 'command',
    compensation: kind === 'command',
  };
}

/** A step's policies replaced whole — each one absent from `policy` is removed from the step. */
export function setStepPolicy(
  def: WorkflowDefinition,
  id: string,
  policy: StepPolicy,
): WorkflowDefinition {
  return {
    ...def,
    steps: def.steps.map((s) => {
      if (s.id !== id) return s;
      const {
        timeout: _t,
        retry: _r,
        onError: _o,
        compensation: _c,
        ...rest
      } = s as Step & StepPolicy;
      void _t;
      void _r;
      void _o;
      void _c;
      return {
        ...rest,
        ...(policy.timeout !== undefined ? { timeout: policy.timeout } : {}),
        ...(policy.retry !== undefined ? { retry: policy.retry } : {}),
        ...(policy.onError !== undefined ? { onError: policy.onError } : {}),
        ...(policy.compensation !== undefined ? { compensation: policy.compensation } : {}),
      } as Step;
    }),
  };
}

/** An edge's name or condition set — or removed when blank. */
export function setEdge(
  def: WorkflowDefinition,
  id: string,
  patch: { name?: string; when?: string },
): WorkflowDefinition {
  return {
    ...def,
    transitions: def.transitions.map((t) => {
      if (t.id !== id) return t;
      const next: Transition = { ...t };
      for (const key of ['name', 'when'] as const) {
        if (!(key in patch)) continue;
        const v = patch[key]?.trim() ? patch[key] : undefined;
        if (v === undefined) delete next[key];
        else next[key] = v;
      }
      return next;
    }),
  };
}

/**
 * An edge made — or unmade — its branch's DEFAULT: the one taken when no condition holds. A branch
 * has one, so its other edges stop being it, and the branch's `config.default` names it (the two
 * are the same fact, kept together as BPMN keeps it: the gateway's `default` flow).
 */
export function setDefaultEdge(
  def: WorkflowDefinition,
  id: string,
  on: boolean,
): WorkflowDefinition {
  const edge = def.transitions.find((t) => t.id === id);
  const branch = edge && def.steps.find((s) => s.id === edge.from && s.kind === 'branch');
  if (!edge || !branch) return def;
  return {
    ...def,
    steps: def.steps.map((s) =>
      s.id === branch.id ? { ...s, config: on ? { default: id } : {} } : s,
    ),
    transitions: def.transitions.map((t) => {
      if (t.from !== branch.id) return t;
      const { isDefault: _d, ...rest } = t;
      return on && t.id === id ? { ...rest, isDefault: true } : rest;
    }),
  };
}

/**
 * The selection removed: its steps, its edges, and every edge that touched a removed step. A
 * branch whose default edge went keeps no dangling `default`; an error path or compensation that
 * named a removed step is left for the validator to report — it is the author's to re-point.
 */
export function removeSelection(
  def: WorkflowDefinition,
  stepIds: readonly string[],
  transitionIds: readonly string[],
): WorkflowDefinition {
  const steps = new Set(stepIds);
  const edges = new Set(transitionIds);
  const transitions = def.transitions.filter(
    (t) => !edges.has(t.id) && !steps.has(t.from) && !steps.has(t.to),
  );
  const kept = new Set(transitions.map((t) => t.id));
  return {
    ...def,
    steps: def.steps
      .filter((s) => !steps.has(s.id))
      .map((s) => {
        const fallback =
          s.kind === 'branch' ? (s.config as { default?: string } | undefined)?.default : undefined;
        if (fallback === undefined || kept.has(fallback)) return s;
        return { ...s, config: {} };
      }),
    transitions,
  };
}

/**
 * A new workflow's first draft: a start and nothing else. `DraftInput` is the contract's wire
 * shape, whose steps bms.yaml types as plain objects; the DSL's own types are the stricter truth.
 */
export function newDraft(name: string, startName: string): DraftInput {
  const start: Step = {
    id: 's_start',
    kind: 'start',
    name: startName,
    position: { x: 0, y: 0 },
    config: {},
  };
  return { name, steps: [start as unknown as Record<string, unknown>], transitions: [] };
}

/** One row of the designer's step list: a step and where it goes. */
export interface OutlineRow {
  step: Step;
  exits: { transition: Transition; to: Step | undefined }[];
}

/**
 * The canvas read as a list (EP-45.5): every step once, in the order the flow runs — from each
 * start, along its transitions in the order they were made, breadth first — then any step nothing
 * reaches, as the definition holds them. A screen-reader user hears the flow, not the layout: two
 * steps side by side on the canvas say nothing about which comes first.
 */
export function outline(def: WorkflowDefinition): OutlineRow[] {
  const byId = new Map(def.steps.map((s) => [s.id, s]));
  const seen = new Set<string>();
  const order: Step[] = [];
  const queue = def.steps.filter((s) => s.kind === 'start');
  for (const s of queue) seen.add(s.id);
  while (queue.length > 0) {
    const s = queue.shift()!;
    order.push(s);
    for (const t of def.transitions) {
      const next = t.from === s.id ? byId.get(t.to) : undefined;
      if (next && !seen.has(next.id)) {
        seen.add(next.id);
        queue.push(next);
      }
    }
  }
  for (const s of def.steps) if (!seen.has(s.id)) order.push(s);
  return order.map((step) => ({
    step,
    exits: def.transitions
      .filter((t) => t.from === step.id)
      .map((transition) => ({ transition, to: byId.get(transition.to) })),
  }));
}

/** The steps an edge from `from` may go to — every step {@link connect} would not refuse. */
export function connectTargets(def: WorkflowDefinition, from: string): Step[] {
  return def.steps.filter((s) => !('refused' in connect(def, from, s.id)));
}

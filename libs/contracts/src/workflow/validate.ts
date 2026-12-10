import { approvingReviewPoint } from './review.ts';
import { payloadShape, validateDomain } from '../registry.ts';
import { WORKFLOW_COMMANDS } from './commands.ts';
import { correlationKeys } from './correlate.ts';
import { WORKFLOW_EVENTS, WORKFLOW_TRIGGERS } from './events.ts';
import { feelProblem, referencedVars } from './feel.ts';
import type {
  CommandConfig,
  HumanTaskConfig,
  StartConfig,
  ValidationIssue,
  ValidationResult,
  WaitEventConfig,
  WorkflowDefinition,
} from './types.ts';

/**
 * Tier 1 (the schema) and Tier 2 (the graph and its expressions) — the rules of
 * docs/architecture/bms-workflow-dsl-and-designer.md §6, lifted from reference/bms-workflow with
 * one addition: every expression is held to the restricted FEEL subset (§3), so an expression the
 * engine would refuse is refused at publish, named, and anchored to its step or edge.
 *
 * Sub-flow references (`sub-flow.workflowId` exists and is published) need the store, so BMS checks
 * them itself; everything here is a pure function of the definition.
 */
export function validateDefinition(def: unknown): ValidationResult {
  const issues: ValidationIssue[] = [];

  const schema = validateDomain('workflow-definition', def);
  if (!schema.valid) {
    for (const e of schema.errors) issues.push(schemaIssue(def, e));
    // The graph checks assume a well-formed shape.
    return { valid: false, issues };
  }
  const wf = def as WorkflowDefinition;
  const steps = wf.steps;
  const transitions = wf.transitions;
  const stepIds = new Set(steps.map((s) => s.id));
  const declaredVars = new Set((wf.vars ?? []).map((v) => v.name));
  const error = (code: string, message: string, at: Partial<ValidationIssue> = {}): void => {
    issues.push({ severity: 'error', code, message, ...at });
  };

  const dupStep = firstDuplicate(steps.map((s) => s.id));
  if (dupStep) error('DUP_STEP_ID', `duplicate step id "${dupStep}"`, { stepId: dupStep });
  const dupTr = firstDuplicate(transitions.map((t) => t.id));
  if (dupTr)
    error('DUP_TRANSITION_ID', `duplicate transition id "${dupTr}"`, { transitionId: dupTr });

  const starts = steps.filter((s) => s.kind === 'start');
  if (starts.length !== 1)
    error('START_COUNT', `must have exactly one start (found ${starts.length})`);
  if (!steps.some((s) => s.kind === 'end')) error('END_COUNT', 'must have at least one end');

  for (const t of transitions) {
    if (!stepIds.has(t.from))
      error('BAD_FROM', `transition "${t.id}" from unknown step "${t.from}"`, {
        transitionId: t.id,
      });
    if (!stepIds.has(t.to))
      error('BAD_TO', `transition "${t.id}" to unknown step "${t.to}"`, { transitionId: t.id });
  }

  const outAdj = new Map<string, string[]>();
  const inDeg = new Map<string, number>();
  for (const t of transitions) {
    if (!stepIds.has(t.from) || !stepIds.has(t.to)) continue;
    const out = outAdj.get(t.from) ?? [];
    out.push(t.to);
    outAdj.set(t.from, out);
    inDeg.set(t.to, (inDeg.get(t.to) ?? 0) + 1);
  }

  const start = starts.length === 1 ? starts[0] : undefined;
  if (start) {
    // A step is also reached by an error: its `onError.transitionTo` and its `compensation` handler
    // run when it fails (EP-22.9) — an error path is not unreachable for having no transition in.
    const byError = new Map<string, string[]>();
    for (const s of steps) {
      const to: string[] = [];
      if (s.onError && typeof s.onError === 'object') to.push(s.onError.transitionTo);
      if (s.compensation) to.push(s.compensation);
      if (to.length > 0) byError.set(s.id, to);
    }
    const seen = new Set<string>();
    const queue = [start.id];
    for (let n = queue.shift(); n !== undefined; n = queue.shift()) {
      if (seen.has(n)) continue;
      seen.add(n);
      queue.push(...(outAdj.get(n) ?? []), ...(byError.get(n) ?? []));
    }
    for (const s of steps)
      if (!seen.has(s.id))
        error('UNREACHABLE_STEP', `step "${s.id}" is unreachable from start`, { stepId: s.id });
  }

  for (const s of steps)
    if (s.kind !== 'end' && !outAdj.get(s.id)?.length)
      error('NO_OUTGOING', `step "${s.id}" (${s.kind}) has no outgoing transition`, {
        stepId: s.id,
      });

  // A branch needs a default — coverage of the conditions cannot be proven statically.
  for (const s of steps.filter((x) => x.kind === 'branch')) {
    const outs = transitions.filter((t) => t.from === s.id);
    const cfg = (s.config ?? {}) as { default?: string };
    const hasDefault = Boolean(cfg.default) || outs.some((t) => t.isDefault);
    if (!hasDefault && outs.every((t) => Boolean(t.when)))
      error(
        'BRANCH_NO_DEFAULT',
        `branch "${s.id}" has no default and every outgoing edge is conditional`,
        { stepId: s.id },
      );
    if (cfg.default && !outs.some((t) => t.id === cfg.default))
      error(
        'BRANCH_DEFAULT_MISSING',
        `branch "${s.id}" default "${cfg.default}" is not one of its outgoing transitions`,
        { stepId: s.id },
      );
  }

  for (const s of steps.filter((x) => x.kind === 'parallel')) {
    const mode = (s.config as { mode?: string } | undefined)?.mode;
    if (mode === 'split' && (outAdj.get(s.id)?.length ?? 0) < 2)
      issues.push({
        severity: 'warning',
        code: 'PARALLEL_SPLIT_DEGREE',
        message: `parallel split "${s.id}" has < 2 outgoing edges`,
        stepId: s.id,
      });
    if (mode === 'join' && (inDeg.get(s.id) ?? 0) < 2)
      issues.push({
        severity: 'warning',
        code: 'PARALLEL_JOIN_DEGREE',
        message: `parallel join "${s.id}" has < 2 incoming edges`,
        stepId: s.id,
      });
  }

  for (const s of steps) {
    if (s.compensation && !stepIds.has(s.compensation))
      error('BAD_COMPENSATION', `step "${s.id}" compensation "${s.compensation}" is not a step`, {
        stepId: s.id,
      });
    if (s.onError && typeof s.onError === 'object' && !stepIds.has(s.onError.transitionTo))
      error(
        'BAD_ONERROR_TARGET',
        `step "${s.id}" onError.transitionTo "${s.onError.transitionTo}" is not a step`,
        { stepId: s.id },
      );
  }

  // A command step issues a platform command, and its completion is the command's own answer
  // (commands.ts): anything else would publish what BMS has no business publishing, or wait for
  // what nobody sends.
  for (const s of steps.filter((x) => x.kind === 'command')) {
    const cfg = s.config as CommandConfig;
    const command = WORKFLOW_COMMANDS[cfg.request.event];
    if (!command) {
      error(
        'UNKNOWN_COMMAND',
        `step "${s.id}" issues "${cfg.request.event}", which is not a command a workflow may issue (${Object.keys(WORKFLOW_COMMANDS).join(', ')})`,
        { stepId: s.id, path: `/steps/${steps.indexOf(s)}/config/request/event` },
      );
      continue;
    }
    // The input is FEEL, so its VALUES are known only at run time — but its keys are the
    // command's fields (a dotted key builds a nested one: `inputFile.kind`). A misspelt or a
    // missing field is refused here rather than by the target, a step and an instance later.
    const shape = payloadShape(cfg.request.event);
    if (shape) {
      const at = { stepId: s.id, path: `/steps/${steps.indexOf(s)}/config/request/input` };
      const given = new Set(Object.keys(cfg.request.input ?? {}).map((k) => k.split('.')[0]!));
      for (const field of given)
        if (!shape.properties.includes(field))
          error(
            'COMMAND_INPUT',
            `step "${s.id}": ${cfg.request.event} has no field "${field}" (${shape.properties.join(', ')})`,
            at,
          );
      for (const field of shape.required)
        if (!given.has(field))
          error('COMMAND_INPUT', `step "${s.id}": ${cfg.request.event} needs "${field}"`, at);
    }
    if (cfg.await?.event !== undefined && !command.completes.includes(cfg.await.event))
      error(
        'AWAIT_EVENT',
        `step "${s.id}" awaits "${cfg.await.event}", but ${cfg.request.event} is answered by ${command.completes.join(', ')}`,
        { stepId: s.id, path: `/steps/${steps.indexOf(s)}/config/await/event` },
      );
    // The answer is matched by the command's correlation id, which the target carries back — no
    // expression could pick it out more exactly, so one is refused rather than silently ignored.
    // Waiting for an event by its keys is a wait-event step's (below).
    if (cfg.await?.correlate !== undefined)
      error(
        'CORRELATE_UNSUPPORTED',
        `step "${s.id}": a command's answer is matched by its correlation id; await.correlate is not supported`,
        { stepId: s.id, path: `/steps/${steps.indexOf(s)}/config/await/correlate` },
      );
  }

  // `retry` is a command's (EP-22.9, decided 2026-10-17): re-asking a person or re-waiting for an
  // event is the author's own loop, and a waiting step's timeout goes to its `onError`.
  for (const s of steps)
    if (s.retry !== undefined && s.kind !== 'command')
      error(
        'RETRY_NOT_COMMAND',
        `step "${s.id}" (${s.kind}) has a retry — only a command step retries; its timeout goes to onError`,
        { stepId: s.id, path: `/steps/${steps.indexOf(s)}/retry` },
      );

  // A start's trigger (EP-22.7): an event from the closed list BMS starts workflows on.
  for (const s of steps.filter((x) => x.kind === 'start')) {
    const event = (s.config as StartConfig | undefined)?.trigger?.event;
    if (event !== undefined && !WORKFLOW_TRIGGERS.includes(event))
      error(
        'UNKNOWN_TRIGGER',
        `step "${s.id}" starts on "${event}", which is not an event a workflow may start on (${WORKFLOW_TRIGGERS.join(', ')})`,
        { stepId: s.id, path: `/steps/${steps.indexOf(s)}/config/trigger/event` },
      );
  }

  // A wait-event step (EP-22.6): an event from the closed list the router consumes, matched by
  // equality keys on fields the event's payload has (events.ts, correlate.ts).
  for (const s of steps.filter((x) => x.kind === 'wait-event')) {
    const cfg = s.config as WaitEventConfig;
    const at = (key: string) => ({
      stepId: s.id,
      path: `/steps/${steps.indexOf(s)}/config/${key}`,
    });
    if (!WORKFLOW_EVENTS.includes(cfg.event)) {
      error(
        'UNKNOWN_EVENT',
        `step "${s.id}" waits for "${cfg.event}", which is not an event a workflow may wait for (${WORKFLOW_EVENTS.join(', ')})`,
        at('event'),
      );
      continue;
    }
    const parsed = correlationKeys(cfg.correlate);
    if ('problem' in parsed) {
      error('CORRELATE_SHAPE', `step "${s.id}": correlate — ${parsed.problem}`, at('correlate'));
      continue;
    }
    const shape = payloadShape(cfg.event);
    for (const { field } of parsed.keys) {
      const top = field.split('.')[0]!;
      if (shape && !shape.properties.includes(top))
        error(
          'CORRELATE_FIELD',
          `step "${s.id}": ${cfg.event} has no field "${top}" (${shape.properties.join(', ')})`,
          at('correlate'),
        );
    }
  }

  // A review step (EP-22.6, review plan WS-G): a human step with a `reviewPointId` is resolved by
  // MAM's verdict at that point, so it is an approval, and each point in a flow is its own — the
  // verdict history says WHERE each decision was made.
  const points = new Map<string, string>();
  for (const s of steps.filter((x) => x.kind === 'human-task')) {
    const cfg = s.config as HumanTaskConfig;
    if (cfg.reviewPointId === undefined) continue;
    const at = { stepId: s.id, path: `/steps/${steps.indexOf(s)}/config/reviewPointId` };
    if (cfg.taskType !== 'approve')
      error(
        'REVIEW_TASK_TYPE',
        `step "${s.id}" names review point "${cfg.reviewPointId}", so its taskType must be "approve" (not "${cfg.taskType}")`,
        at,
      );
    const other = points.get(cfg.reviewPointId);
    if (other !== undefined)
      error(
        'DUP_REVIEW_POINT',
        `steps "${other}" and "${s.id}" share review point "${cfg.reviewPointId}" — each point is its own`,
        at,
      );
    else points.set(cfg.reviewPointId, s.id);
  }

  // Which point APPROVES the asset (EP-24.7): one marked `approving`, or the last. Every other point's
  // approval only passes the asset on, so the workflow must say which one decides — unambiguously.
  for (const problem of approvingReviewPoint(wf).problems) {
    const first = 'stepId' in problem ? problem.stepId : problem.stepIds[0]!;
    const at = {
      stepId: first,
      path: `/steps/${steps.findIndex((x) => x.id === first)}/config/approving`,
    };
    if (problem.code === 'APPROVING_NOT_REVIEW')
      error(
        problem.code,
        `step "${problem.stepId}" is marked approving but names no review point — only a review step approves`,
        at,
      );
    else if (problem.code === 'DUP_APPROVING')
      error(
        problem.code,
        `steps ${problem.stepIds.map((id) => `"${id}"`).join(', ')} are all marked approving — one review point approves the asset`,
        at,
      );
    else
      error(
        problem.code,
        `review steps ${problem.stepIds.map((id) => `"${id}"`).join(', ')} could each be the last — mark the one that approves the asset with approving: true`,
        at,
      );
  }

  const exprs: { path: string; expr: string }[] = [];
  collectFeel(wf, '', exprs);
  for (const { path, expr } of exprs) {
    const anchor = anchorFromPath(path, wf);
    const problem = feelProblem(expr);
    if (problem) error(problem.code, `${problem.message} in "${expr}"`, { path, ...anchor });
    for (const v of referencedVars(expr))
      if (!declaredVars.has(v))
        issues.push({
          severity: 'warning',
          code: 'UNBOUND_VAR',
          message: `expression references undeclared var "${v}"`,
          path,
          ...anchor,
        });
  }

  return { valid: !issues.some((i) => i.severity === 'error'), issues };
}

/** Every FEEL expression — a string starting `=` — with its JSON pointer. */
function collectFeel(node: unknown, path: string, out: { path: string; expr: string }[]): void {
  if (typeof node === 'string') {
    if (/^\s*=/.test(node)) out.push({ path, expr: node });
  } else if (Array.isArray(node)) {
    node.forEach((v, i) => collectFeel(v, `${path}/${i}`, out));
  } else if (node && typeof node === 'object') {
    for (const [k, v] of Object.entries(node)) collectFeel(v, `${path}/${k}`, out);
  }
}

function firstDuplicate(xs: string[]): string | null {
  const seen = new Set<string>();
  for (const x of xs) {
    if (seen.has(x)) return x;
    seen.add(x);
  }
  return null;
}

/** /steps/3/config/... → the owning step; /transitions/2/when → the owning edge. */
function anchorFromPath(
  path: string,
  def: WorkflowDefinition,
): { stepId?: string } | { transitionId?: string } {
  const m = /^\/(steps|transitions)\/(\d+)/.exec(path);
  if (!m) return {};
  const idx = Number(m[2]);
  if (m[1] === 'steps') {
    const id = def.steps[idx]?.id;
    return id === undefined ? {} : { stepId: id };
  }
  const id = def.transitions[idx]?.id;
  return id === undefined ? {} : { transitionId: id };
}

/**
 * A schema refusal in a person's words, and on the step it concerns. The validator's own text
 * ("must NOT have fewer than 2 items") says nothing of WHERE; this names the step (by its name, else
 * its id) and the field, and gives the commonest case — a workflow of one step — a sentence of its
 * own. The step id rides along, so the designer marks the step.
 */
function schemaIssue(def: unknown, e: { message: string; path: string }): ValidationIssue {
  const parts = e.path.split('/').filter(Boolean);
  if (parts.length === 1 && parts[0] === 'steps' && /fewer than/.test(e.message)) {
    return {
      severity: 'error',
      code: 'SCHEMA',
      message: 'a workflow needs at least two steps — a start, and an end it can reach',
      path: e.path,
    };
  }
  const steps = (def as { steps?: unknown } | null)?.steps;
  if (parts[0] === 'steps' && parts[1] !== undefined && Array.isArray(steps)) {
    const step = steps[Number(parts[1])] as { id?: unknown; name?: unknown } | undefined;
    const id = typeof step?.id === 'string' ? step.id : undefined;
    const label = typeof step?.name === 'string' && step.name !== '' ? step.name : id;
    const field = parts.slice(2).join(' › ');
    return {
      severity: 'error',
      code: 'SCHEMA',
      message: `step "${label ?? parts[1]}"${field ? ` — ${field}` : ''}: ${e.message}`,
      path: e.path,
      ...(id !== undefined ? { stepId: id } : {}),
    };
  }
  return {
    severity: 'error',
    code: 'SCHEMA',
    message: parts.length ? `${parts.join(' › ')}: ${e.message}` : e.message,
    path: e.path,
  };
}

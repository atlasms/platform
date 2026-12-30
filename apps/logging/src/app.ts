// The Logging service's HTTP surface: a NestJS module on the shared shell (ADR-0014).
//
// `buildLoggingApp` builds the application with everything injected — no globals, no environment —
// so a test constructs one in memory and drives it with `app.inject()`. `main.ts` is the only
// place that reads config and talks to real infrastructure.
//
// What every service shares (correlation, tracing, golden signals, access log, the problem
// document, the probes, the served OpenAPI document) is `@atlas/service-nest`'s shell. What this
// service DOES is below: one provider holding the logic, and the controllers that serve it.
//
// Contracts first (AGENTS.md §5.1): the OpenAPI stub in docs/architecture/openapi/
// logging-analytics.yaml is written BEFORE or WITH a route, and each handler's `operationId` is the
// stub's; the test `the served document is held to the stub` fails when they part.

import {
  Body,
  Controller,
  Get,
  HttpCode,
  Inject,
  Injectable,
  Module,
  Param,
  Post,
  Put,
  Query,
  type DynamicModule,
} from '@nestjs/common';
import { ApiOperation, ApiTags } from '@nestjs/swagger';
import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import { buildEnvelope, delta, type EventPayloads } from '@atlas/contracts';
import { canEnforce, type EffectivePolicy } from '@atlas/policy';
import {
  Forbidden,
  NotFound,
  Unauthorized,
  ValidationError,
  type AccessLogPolicy,
  type AccessRecord,
  type HealthRegistry,
  type MetricRegistry,
  type Tracer,
} from '@atlas/service-kit';
import { CallerOf, Correlation, createServiceApp, type Caller } from '@atlas/service-nest';
import {
  DEFAULT_COLD_DAYS,
  DEFAULT_HOT_DAYS,
  effectivePolicy,
  parseRetentionPolicyInput,
  type RetentionDefaults,
} from './retention.ts';
import { appendEnvelope } from './sink.ts';
import type { AuditStore, LogBrowser, LogFilter, RetentionPolicy } from './store.ts';
import { diffRevisions, hasEvery } from './diff.ts';
import { parsePeriod, REPORT_NAMES, runReport, runStatistics, type ReportName } from './reports.ts';
import { entityRule, satisfies, taskParticipants, typeRule, visible } from './visibility.ts';

// The caller, as the gateway established them: the shell's, re-exported because tests and the
// service's public surface have always reached them from here.
export { callerOf, INTERNAL_HEADERS, type Caller } from '@atlas/service-nest';

export interface LoggingAppOptions {
  store: AuditStore;
  /**
   * Where `GET /logs` reads (EP-07.4): the OpenSearch index when the deployment has one, the
   * store itself otherwise. The history and the ingest always use the store — they are the
   * system of record's business. Both browsers pass the same conformance cases.
   */
  browser?: LogBrowser;
  /**
   * Resolves the caller's compiled policy — `PolicyClient` from `@atlas/policy/client` against IAM
   * in production, a stub in tests. Fails closed: `undefined` is a 401, never an empty policy.
   */
  policyFor: (userId: string) => Promise<EffectivePolicy | undefined> | EffectivePolicy | undefined;
  /** Liveness and readiness. `main.ts` registers the real dependency checks. */
  health?: HealthRegistry;
  /** Shared with `main.ts` so every counter lands in one /metrics exposition. */
  metrics?: MetricRegistry;
  /** Omit and requests are not traced. When present, each request is a server span. */
  tracer?: Tracer;
  /** One line per request worth logging (#245). Injected so tests stay headless. */
  onAccessLog?: (record: AccessRecord) => void;
  accessLogPolicy?: AccessLogPolicy;
  /** Every 5xx, where it is raised, with the correlation id the caller was given. */
  onError?: (err: unknown, context: { correlationId: string; url: string }) => void;
  /** The retention a channel has until an operator sets one (EP-19.4). */
  retentionDefaults?: RetentionDefaults;
  now?: () => Date;
}

/** The options `main.ts` (or a test) wires, as one provider. */
export const LOGGING_OPTIONS = Symbol('LoggingAppOptions');

const MAX_LIMIT = 200;
const DEFAULT_LIMIT = 50;

/** A log filter from a query string or a JSON body: one parser, one engine behind both routes. */
export function parseFilter(raw: Record<string, unknown>): LogFilter {
  const str = (k: string): string | undefined => {
    const v = raw[k];
    if (v === undefined || v === null || v === '') return undefined;
    if (typeof v !== 'string') throw new ValidationError(`${k} must be a string`);
    return v;
  };
  const num = (k: string): number | undefined => {
    const v = raw[k];
    if (v === undefined || v === null || v === '') return undefined;
    const n = typeof v === 'number' ? v : Number(v);
    if (!Number.isInteger(n) || n < 0)
      throw new ValidationError(`${k} must be a non-negative integer`);
    return n;
  };
  const types = (() => {
    const v = raw['types'] ?? raw['type'];
    if (v === undefined || v === null || v === '') return undefined;
    const list = Array.isArray(v) ? v : typeof v === 'string' ? v.split(',') : [v];
    if (!list.every((t) => typeof t === 'string' && t.length > 0)) {
      throw new ValidationError('types must be event type names');
    }
    return list as string[];
  })();
  const limit = Math.min(num('limit') ?? DEFAULT_LIMIT, MAX_LIMIT);
  if (limit < 1) throw new ValidationError('limit must be at least 1');
  const correlationId = str('correlationId');
  const actorId = str('actorId');
  const from = str('from');
  const to = str('to');
  const before = num('before');
  return {
    ...(types ? { types } : {}),
    ...(correlationId !== undefined ? { correlationId } : {}),
    ...(actorId !== undefined ? { actorId } : {}),
    ...(from !== undefined ? { from } : {}),
    ...(to !== undefined ? { to } : {}),
    ...(before !== undefined ? { before } : {}),
    limit,
  };
}

/** Never `updatedBy` in the delta as an identity is not a label: it is a field, and audited. */
const wire = (policy: RetentionPolicy) => ({ ...policy, defaults: policy.version === 0 });

/** What the service does, behind its routes. Every decision is strict (`canEnforce`). */
@Injectable()
export class LoggingService {
  private readonly browser: LogBrowser;
  private readonly defaults: RetentionDefaults;
  private readonly now: () => Date;

  constructor(@Inject(LOGGING_OPTIONS) private readonly options: LoggingAppOptions) {
    this.browser = options.browser ?? options.store;
    this.defaults = options.retentionDefaults ?? {
      hotDays: DEFAULT_HOT_DAYS,
      coldDays: DEFAULT_COLD_DAYS,
    };
    this.now = options.now ?? (() => new Date());
  }

  /**
   * The caller's compiled policy. "We could not determine your permissions" must never degrade
   * into "you have none, carry on" — to a caller with none the two look the same, and only one of
   * them is safe.
   */
  private async policyOf(caller: Caller): Promise<EffectivePolicy> {
    const policy = await this.options.policyFor(caller.userId);
    if (!policy) throw new Unauthorized('no policy for subject');
    return policy;
  }

  /**
   * The revision timeline of one entity (logging-analytics.md §6.4).
   *
   * Two permissions, both enforced: `logs:read` in the channel, AND read on the entity type — a
   * history is the entity's past states, so whoever may not read the asset may not read what it
   * used to be either. Strict evaluation (`canEnforce`): a predicate the caller's rules declare
   * but the request cannot satisfy is a refusal, never a widening.
   */
  async history(caller: Caller, entityType: string, id: string) {
    return {
      entityType,
      entityId: id,
      revisions: await this.readHistory(caller, entityType, id),
    };
  }

  /**
   * What changed between two of an entity's revisions (EP-41.2): the same read as its history,
   * behind the same rules, folded into one difference. The latest revision against the one before
   * it, unless the query says which; revision 0 is before the entity was made.
   */
  async historyDiff(
    caller: Caller,
    entityType: string,
    id: string,
    query: Record<string, unknown>,
  ) {
    // Read before the query is judged: whoever may not read the entity is refused for that alone.
    const entries = await this.readHistory(caller, entityType, id);
    const latest = entries.reduce((n, e) => Math.max(n, e.revision), 0);
    const revision = (key: string, fallback: number): number => {
      const v = query[key];
      if (v === undefined || v === '') return fallback;
      if (typeof v !== 'string' || !/^\d{1,9}$/.test(v)) {
        throw new ValidationError(`${key} must be a revision: a whole number, 0 or more`);
      }
      return Number(v);
    };
    const to = revision('to', latest);
    const from = revision('from', Math.max(0, to - 1));
    const about = { entityType, entityId: id, from, to };
    // The difference of nothing is nothing, for the reason its history is empty and not missing.
    if (entries.length === 0) return { ...about, complete: true, fields: [] };
    if (from >= to) throw new ValidationError('from must be an earlier revision than to');
    if (to > latest)
      throw new ValidationError(`there is no revision ${to}; the latest is ${latest}`);
    return {
      ...about,
      complete: hasEvery(entries, from, to),
      fields: diffRevisions(entries, from, to),
    };
  }

  /** An entity's revisions, if the caller may read them: {@link history}'s rules, for each reader. */
  private async readHistory(caller: Caller, entityType: string, id: string) {
    const policy = await this.policyOf(caller);
    // A task's own participants read its history without logs:read or task:audit (EP-25.2,
    // decided 2026-10-16). Read first, decided after — and a stranger gets the same 403 whether
    // or not the task exists, so the refusal says nothing about it.
    if (entityType === 'task') {
      const entries = await this.options.store.history(caller.channelId, entityType, id);
      if (taskParticipants(entries).has(caller.userId)) return entries;
    }
    const rule = entityRule(entityType);
    for (const [permission, context] of [
      ['logs:read', { channelId: caller.channelId }],
      [
        rule.permission,
        {
          channelId: caller.channelId,
          ...(rule.fieldGroup !== undefined ? { fieldGroup: rule.fieldGroup } : {}),
        },
      ],
    ] as const) {
      const decision = canEnforce(policy, permission, context);
      if (!decision.allowed) throw new Forbidden(decision.reason ?? `missing ${permission}`);
    }
    // The history of nothing is empty, not missing: a 404 here would tell a caller who may read
    // the channel that no such entity ever existed there, which is itself information.
    return this.options.store.history(caller.channelId, entityType, id);
  }

  /**
   * One page of the caller's channel's log, permission-filtered.
   *
   * `logs:read` is the door; each entry is then checked against the permission IT requires (see
   * visibility.ts), strictly. Filtering happens after the read, so a page can come back thin with
   * a cursor still present — that is normal, not the end of the log. The cursor advances per row
   * CONSIDERED, not per row returned: advancing only on visible rows would re-scan filtered ones
   * forever, and advancing past what was read would skip rows the loop never reached.
   */
  async browse(caller: Caller, filter: LogFilter) {
    const policy = await this.policyOf(caller);
    const door = canEnforce(policy, 'logs:read', { channelId: caller.channelId });
    if (!door.allowed) throw new Forbidden(door.reason ?? 'missing logs:read');

    const page = await this.browser.browse(caller.channelId, filter);
    const items = page.filter((e) => visible(policy, caller.channelId, e));
    const last = page[page.length - 1];
    // A cursor only when the store's page was full: a short page means the log ran out.
    const nextCursor = page.length === filter.limit && last ? last.seq : undefined;
    return { items, ...(nextCursor !== undefined ? { nextCursor } : {}) };
  }

  /**
   * A report on the caller's channel over a period (EP-41.1): `analytics:read`, and nothing more —
   * it counts, and shows no entry. Who changed how much is in one of them, so the permission is its
   * own and no reader of the log has it by reading the log.
   */
  async report(caller: Caller, name: string, query: Record<string, unknown>) {
    const policy = await this.policyOf(caller);
    const decision = canEnforce(policy, 'analytics:read', { channelId: caller.channelId });
    if (!decision.allowed) throw new Forbidden(decision.reason ?? 'missing analytics:read');
    if (!(REPORT_NAMES as readonly string[]).includes(name)) {
      throw new NotFound(`no report "${name}"; there are ${REPORT_NAMES.join(', ')}`);
    }
    return runReport(
      this.options.store.reports,
      name as ReportName,
      caller.channelId,
      parsePeriod(query, this.now()),
    );
  }

  /**
   * The channel's activity as counts (EP-41.3): `ops:read`, and then only over the entries this
   * caller could read in the log, by the browse's own rule. A count is information too: the number
   * of changes to roles is not for someone who may not know there were any.
   */
  async statistics(caller: Caller, query: Record<string, unknown>) {
    const policy = await this.policyOf(caller);
    const decision = canEnforce(policy, 'ops:read', { channelId: caller.channelId });
    if (!decision.allowed) throw new Forbidden(decision.reason ?? 'missing ops:read');
    return runStatistics(
      this.options.store.reports,
      caller.channelId,
      parsePeriod(query, this.now()),
      (type, entityType) => satisfies(policy, caller.channelId, typeRule(type, entityType)),
    );
  }

  /**
   * Retention is governance: `compliance:admin` for the read and the write, since how long the
   * audit log is hot is not something every reader of the log needs to know.
   */
  private async govern(caller: Caller): Promise<void> {
    const policy = await this.policyOf(caller);
    const decision = canEnforce(policy, 'compliance:admin', { channelId: caller.channelId });
    if (!decision.allowed) throw new Forbidden(decision.reason ?? 'missing compliance:admin');
  }

  async retentionPolicy(caller: Caller) {
    await this.govern(caller);
    return wire(
      effectivePolicy(
        caller.channelId,
        await this.options.store.retentionPolicy(caller.channelId),
        this.defaults,
      ),
    );
  }

  /**
   * The write is this service's own mutation, and it is audited the way every mutation on the
   * platform is — a field-level delta at the next revision — but appended to the log DIRECTLY, in
   * the transaction of the change, since the log is here.
   */
  async putRetentionPolicy(caller: Caller, body: unknown, correlationId: string) {
    await this.govern(caller);
    const input = parseRetentionPolicyInput(body);
    const before = await this.options.store.retentionPolicy(caller.channelId);
    const next: RetentionPolicy = {
      channelId: caller.channelId,
      ...input,
      version: (before?.version ?? 0) + 1,
      updatedAt: this.now().toISOString(),
      updatedBy: caller.userId,
    };
    const envelope = buildEnvelope({
      type: 'audit.recorded',
      channelId: caller.channelId,
      actor: { kind: 'user', id: caller.userId },
      correlationId,
      payload: {
        entityType: 'retention-policy',
        entityId: caller.channelId,
        revision: next.version,
        action: 'retention-policy.updated',
        origin: { service: 'logging' },
        delta: delta(
          before as unknown as Record<string, unknown> | undefined,
          next as unknown as Record<string, unknown>,
        ),
      } satisfies EventPayloads['audit.recorded'],
    });
    await this.options.store.transaction(async (tx) => {
      await tx.putRetentionPolicy(next);
      await appendEnvelope(tx, envelope);
    });
    return wire(next);
  }
}

// --- the controllers --------------------------------------------------------------------------------

@ApiTags('logs')
@Controller('api/v1')
export class LogsController {
  constructor(private readonly logging: LoggingService) {}

  @Get('history/:entityType/:id')
  @ApiOperation({ operationId: 'getHistory', summary: 'The revision timeline of one entity' })
  history(
    @CallerOf() caller: Caller,
    @Param('entityType') entityType: string,
    @Param('id') id: string,
  ) {
    return this.logging.history(caller, entityType, id);
  }

  @Get('history/:entityType/:id/diff')
  @ApiOperation({
    operationId: 'getHistoryDiff',
    summary: 'What changed between two revisions of one entity',
  })
  historyDiff(
    @CallerOf() caller: Caller,
    @Param('entityType') entityType: string,
    @Param('id') id: string,
    @Query() query: Record<string, unknown>,
  ) {
    return this.logging.historyDiff(caller, entityType, id, query);
  }

  // `GET /logs` takes its filter from the query string; `POST /logs/query` takes the same filter
  // as JSON, which is where a list of types fits (EP-19.3).
  @Get('logs')
  @ApiOperation({ operationId: 'browseLogs', summary: 'Browse the audit log, permission-filtered' })
  browse(@CallerOf() caller: Caller, @Query() query: Record<string, unknown>) {
    return this.logging.browse(caller, parseFilter(query));
  }

  @Post('logs/query')
  @HttpCode(200)
  @ApiOperation({ operationId: 'queryLogs', summary: 'The log browse, with its filter as JSON' })
  query(@CallerOf() caller: Caller, @Body() body: Record<string, unknown> | null | undefined) {
    return this.logging.browse(caller, parseFilter(body ?? {}));
  }
}

@ApiTags('reports')
@Controller('api/v1')
export class ReportsController {
  constructor(private readonly logging: LoggingService) {}

  @Get('reports/:name')
  @ApiOperation({ operationId: 'getReport', summary: 'A report on the channel over a period' })
  report(
    @CallerOf() caller: Caller,
    @Param('name') name: string,
    @Query() query: Record<string, unknown>,
  ) {
    return this.logging.report(caller, name, query);
  }

  @Get('metrics')
  @ApiOperation({
    operationId: 'getMetrics',
    summary: "The channel's activity as counts, over what the caller may read",
  })
  statistics(@CallerOf() caller: Caller, @Query() query: Record<string, unknown>) {
    return this.logging.statistics(caller, query);
  }
}

@ApiTags('admin')
@Controller('api/v1/retention-policies')
export class RetentionController {
  constructor(private readonly logging: LoggingService) {}

  @Get()
  @ApiOperation({ operationId: 'getRetentionPolicy', summary: "The channel's retention policy" })
  get(@CallerOf() caller: Caller) {
    return this.logging.retentionPolicy(caller);
  }

  @Put()
  @ApiOperation({
    operationId: 'putRetentionPolicy',
    summary: "Replace the channel's retention policy",
  })
  put(@CallerOf() caller: Caller, @Body() body: unknown, @Correlation() correlationId: string) {
    return this.logging.putRetentionPolicy(caller, body, correlationId);
  }
}

@Module({})
export class LoggingModule {
  static forRoot(options: LoggingAppOptions): DynamicModule {
    return {
      module: LoggingModule,
      controllers: [LogsController, ReportsController, RetentionController],
      providers: [{ provide: LOGGING_OPTIONS, useValue: options }, LoggingService],
    };
  }
}

export async function buildLoggingApp(options: LoggingAppOptions): Promise<NestFastifyApplication> {
  return createServiceApp(LoggingModule.forRoot(options), {
    service: 'logging',
    ...(options.health ? { health: options.health } : {}),
    ...(options.metrics ? { metrics: options.metrics } : {}),
    ...(options.tracer ? { tracer: options.tracer } : {}),
    ...(options.onAccessLog ? { onAccessLog: options.onAccessLog } : {}),
    ...(options.accessLogPolicy ? { accessLogPolicy: options.accessLogPolicy } : {}),
    ...(options.onError ? { onError: options.onError } : {}),
  });
}

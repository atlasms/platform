// The BMS service's HTTP surface: a NestJS module on the shared shell (ADR-0014).
//
// `buildBmsApp` builds the application with everything injected — no globals, no environment — so
// a test constructs one in memory and drives it with `app.inject()`. `main.ts` is the only place
// that reads config and talks to real infrastructure.
//
// What every service shares (correlation, tracing, golden signals, access log, the problem
// document, the probes, the served OpenAPI document) is `@atlas/service-nest`'s shell. What this
// service does is `BmsService` (service.ts); the controllers below parse each request and hand it
// over.
//
// Contracts first (AGENTS.md §5.1): the OpenAPI stub in docs/architecture/openapi/bms.yaml is
// written BEFORE or WITH a route, and each handler's `operationId` is the stub's; the test
// `the served document is held to the stub` fails when they part.

import {
  Body,
  Controller,
  Get,
  Headers,
  HttpCode,
  Inject,
  Injectable,
  Module,
  Param,
  Post,
  Put,
  Query,
  Res,
  type DynamicModule,
} from '@nestjs/common';
import { ApiOperation, ApiTags } from '@nestjs/swagger';
import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import type { FastifyReply } from 'fastify';
import { isUlid } from '@atlas/contracts';
import type { EffectivePolicy } from '@atlas/policy';
import {
  Unauthorized,
  ValidationError,
  type AccessLogPolicy,
  type AccessRecord,
  type HealthRegistry,
  type MetricRegistry,
  type Tracer,
} from '@atlas/service-kit';
import { callerOf, Correlation, createServiceApp } from '@atlas/service-nest';
import type { BmsService, Caller as ServiceCaller } from './service.ts';
import { parseDraftInput, parseRevision, type WorkflowState } from './workflow.ts';
import { INSTANCE_STATES, type InstanceState } from './instance.ts';
import { parseSignal, parseStartInstance } from './instance-input.ts';

const WORKFLOW_STATES: readonly WorkflowState[] = ['draft', 'active', 'inactive', 'archived'];

// The caller, as the gateway established them: the shell's, re-exported because tests and the
// service's public surface have always reached them from here.
export { callerOf, INTERNAL_HEADERS, type Caller } from '@atlas/service-nest';

export interface BmsAppOptions {
  service: BmsService;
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
}

/** The options `main.ts` (or a test) wires, as one provider. */
export const BMS_OPTIONS = Symbol('BmsAppOptions');

type HeaderMap = Record<string, string | string[] | undefined>;
type Q = Record<string, string | undefined>;

const positive = (value: string | undefined, name: string): number | undefined => {
  if (value === undefined) return undefined;
  if (!/^[1-9]\d*$/.test(value)) throw new ValidationError(`${name} must be a positive integer`);
  return Number(value);
};

/**
 * The service, and the caller resolved for it.
 *
 * The gateway authenticated; this service authorizes, with the caller's compiled policy. Every
 * route resolves the caller FIRST, before it reads its query or body, as it always has.
 */
@Injectable()
export class BmsApi {
  readonly service: BmsService;
  private readonly policyFor: BmsAppOptions['policyFor'];

  constructor(@Inject(BMS_OPTIONS) options: BmsAppOptions) {
    this.service = options.service;
    this.policyFor = options.policyFor;
  }

  async caller(headers: HeaderMap, correlationId: string): Promise<ServiceCaller> {
    const caller = callerOf(headers);
    const policy = await this.policyFor(caller.userId);
    // "We could not determine your permissions" must never degrade into "you have none, carry on".
    if (!policy) throw new Unauthorized('no policy for subject');
    return { ...caller, policy, correlationId };
  }
}

// --- workflow definitions (EP-22.2) ----------------------------------------------------------------

@ApiTags('workflows')
@Controller('api/v1/workflows')
export class WorkflowsController {
  constructor(private readonly api: BmsApi) {}

  @Get()
  @ApiOperation({ operationId: 'listWorkflows', summary: "A channel's workflows" })
  async list(@Headers() h: HeaderMap, @Correlation() cid: string, @Query() query: Q) {
    const caller = await this.api.caller(h, cid);
    const limit = query['limit'];
    if (limit !== undefined && !/^\d+$/.test(limit))
      throw new ValidationError('limit must be a positive integer');
    const state = query['state'];
    if (state !== undefined && !WORKFLOW_STATES.includes(state as WorkflowState))
      throw new ValidationError(`state must be one of ${WORKFLOW_STATES.join(', ')}`);
    const order = query['order'];
    if (order !== undefined && order !== 'asc' && order !== 'desc')
      throw new ValidationError('order must be asc or desc');
    return await this.api.service.list(caller, {
      ...(state !== undefined ? { state: state as WorkflowState } : {}),
      ...(query['after'] !== undefined ? { after: query['after'] } : {}),
      ...(order !== undefined ? { order } : {}),
      ...(limit !== undefined ? { limit: Number(limit) } : {}),
    });
  }

  @Post()
  @ApiOperation({ operationId: 'createWorkflow', summary: 'Create a workflow, as a draft' })
  async create(@Headers() h: HeaderMap, @Correlation() cid: string, @Body() body: unknown) {
    const caller = await this.api.caller(h, cid);
    return await this.api.service.create(caller, parseDraftInput(body));
  }

  /**
   * The catalog every authenticated user's client loads at sign-in (EP-22.11): the caller is
   * established by the gateway, and no workflow permission is asked — an active workflow is
   * visible to everyone in its channel. ETag'd: an unchanged catalog is a 304 with no body. The
   * reply is written by hand (`@Res()`), since its status depends on the request's validator.
   */
  @Get('catalog')
  @ApiOperation({ operationId: 'getWorkflowCatalog', summary: "The channel's active workflows" })
  async catalog(@Headers() h: HeaderMap, @Res() reply: FastifyReply) {
    const catalog = await this.api.service.catalog(callerOf(h));
    reply.header('etag', catalog.etag).header('cache-control', 'no-cache');
    if (h['if-none-match'] === catalog.etag) return reply.code(304).send();
    return reply.code(200).send(catalog);
  }

  /** The designer's palette (EP-23.1) — a static path, never read as a workflow id. */
  @Get('palette')
  @ApiOperation({ operationId: 'getPalette', summary: "The designer's palette" })
  async palette(@Headers() h: HeaderMap, @Correlation() cid: string) {
    return await this.api.service.palette(await this.api.caller(h, cid));
  }

  // BPMN 2.0 in and out (FR-BMS-10, EP-23.8; DSL doc §11).
  @Post('import')
  @ApiOperation({ operationId: 'importWorkflow', summary: 'Import a BPMN 2.0 document as a draft' })
  async importBpmn(@Headers() h: HeaderMap, @Correlation() cid: string, @Body() body: unknown) {
    const caller = await this.api.caller(h, cid);
    if (typeof body !== 'string' || body.trim() === '')
      throw new ValidationError('the body is a BPMN 2.0 document, sent as application/xml');
    return await this.api.service.importBpmn(caller, body);
  }

  @Get(':id')
  @ApiOperation({ operationId: 'getWorkflow', summary: 'One workflow' })
  async get(@Headers() h: HeaderMap, @Correlation() cid: string, @Param('id') id: string) {
    return await this.api.service.get(await this.api.caller(h, cid), id);
  }

  @Put(':id/draft')
  @ApiOperation({ operationId: 'saveDraft', summary: "Save a workflow's draft over its revision" })
  async saveDraft(
    @Headers() h: HeaderMap,
    @Correlation() cid: string,
    @Param('id') id: string,
    @Query() query: Q,
    @Body() body: unknown,
  ) {
    const caller = await this.api.caller(h, cid);
    return await this.api.service.saveDraft(
      caller,
      id,
      parseRevision(query['revision']),
      parseDraftInput(body),
    );
  }

  @Post(':id/validate')
  @HttpCode(200)
  @ApiOperation({ operationId: 'validateWorkflow', summary: 'Validate a draft, or the one given' })
  async validate(
    @Headers() h: HeaderMap,
    @Correlation() cid: string,
    @Param('id') id: string,
    @Body() body: unknown,
  ) {
    const caller = await this.api.caller(h, cid);
    return await this.api.service.validate(
      caller,
      id,
      body === undefined ? undefined : parseDraftInput(body),
    );
  }

  @Post(':id/publish')
  @HttpCode(200)
  @ApiOperation({ operationId: 'publishWorkflow', summary: 'Publish the draft as a version' })
  async publish(
    @Headers() h: HeaderMap,
    @Correlation() cid: string,
    @Param('id') id: string,
    @Query() query: Q,
  ) {
    const caller = await this.api.caller(h, cid);
    return await this.api.service.publish(caller, id, parseRevision(query['revision']));
  }

  @Post(':id/activate')
  @HttpCode(200)
  @ApiOperation({ operationId: 'activateWorkflow', summary: 'Activate a workflow' })
  async activate(
    @Headers() h: HeaderMap,
    @Correlation() cid: string,
    @Param('id') id: string,
    @Query() query: Q,
  ) {
    const caller = await this.api.caller(h, cid);
    return await this.api.service.activate(caller, id, parseRevision(query['revision']));
  }

  @Post(':id/deactivate')
  @HttpCode(200)
  @ApiOperation({ operationId: 'deactivateWorkflow', summary: 'Deactivate a workflow' })
  async deactivate(
    @Headers() h: HeaderMap,
    @Correlation() cid: string,
    @Param('id') id: string,
    @Query() query: Q,
  ) {
    const caller = await this.api.caller(h, cid);
    return await this.api.service.deactivate(caller, id, parseRevision(query['revision']));
  }

  @Post(':id/archive')
  @HttpCode(200)
  @ApiOperation({ operationId: 'archiveWorkflow', summary: 'Archive a workflow' })
  async archive(
    @Headers() h: HeaderMap,
    @Correlation() cid: string,
    @Param('id') id: string,
    @Query() query: Q,
  ) {
    const caller = await this.api.caller(h, cid);
    return await this.api.service.archive(caller, id, parseRevision(query['revision']));
  }

  /** A copy as a new workflow's draft (FR-BMS-2, EP-34.4). */
  @Post(':id/duplicate')
  @ApiOperation({ operationId: 'duplicateWorkflow', summary: "A copy as a new workflow's draft" })
  async duplicate(
    @Headers() h: HeaderMap,
    @Correlation() cid: string,
    @Param('id') id: string,
    @Query() query: Q,
    @Body() raw: unknown,
  ) {
    const caller = await this.api.caller(h, cid);
    const version = positive(query['version'], 'version');
    const body = raw ?? {};
    if (typeof body !== 'object' || body === null || Array.isArray(body))
      throw new ValidationError('the body is { name? }');
    for (const key of Object.keys(body)) {
      if (key !== 'name') throw new ValidationError(`${key} is not a duplicate field`);
    }
    const name = (body as { name?: unknown }).name;
    if (name !== undefined && (typeof name !== 'string' || name.trim() === '' || name.length > 200))
      throw new ValidationError('name is 1–200 characters');
    return await this.api.service.duplicate(caller, id, {
      ...(version !== undefined ? { version } : {}),
      ...(typeof name === 'string' ? { name: name.trim() } : {}),
    });
  }

  /**
   * The workflow as BPMN 2.0. The XML is written by hand (`@Res()`): its content type is not JSON,
   * and a failure still becomes the problem document, written by the shell's filter instead.
   */
  @Get(':id/export')
  @ApiOperation({ operationId: 'exportWorkflow', summary: 'The workflow as BPMN 2.0' })
  async exportBpmn(
    @Headers() h: HeaderMap,
    @Correlation() cid: string,
    @Param('id') id: string,
    @Query() query: Q,
    @Res() reply: FastifyReply,
  ) {
    const caller = await this.api.caller(h, cid);
    const format = query['format'];
    if (format !== undefined && format !== 'bpmn') throw new ValidationError('format must be bpmn');
    const version = positive(query['version'], 'version');
    const out = await this.api.service.exportBpmn(caller, id, version);
    return reply.code(200).type('application/xml; charset=utf-8').send(out.xml);
  }

  @Get(':id/versions/:version')
  @ApiOperation({ operationId: 'getWorkflowVersion', summary: 'One published version' })
  async version(
    @Headers() h: HeaderMap,
    @Correlation() cid: string,
    @Param('id') id: string,
    @Param('version') raw: string,
  ) {
    const caller = await this.api.caller(h, cid);
    const version = Number(raw);
    if (!Number.isSafeInteger(version) || version < 1)
      throw new ValidationError('version must be a positive integer');
    return await this.api.service.version(caller, id, version);
  }
}

// --- instances (EP-22.3) ------------------------------------------------------------------------

@ApiTags('instances')
@Controller('api/v1/instances')
export class InstancesController {
  constructor(private readonly api: BmsApi) {}

  @Get()
  @ApiOperation({ operationId: 'listInstances', summary: "A channel's workflow instances" })
  async list(@Headers() h: HeaderMap, @Correlation() cid: string, @Query() query: Q) {
    const caller = await this.api.caller(h, cid);
    const limit = query['limit'];
    if (limit !== undefined && !/^\d+$/.test(limit))
      throw new ValidationError('limit must be a positive integer');
    const state = query['state'];
    if (state !== undefined && !INSTANCE_STATES.includes(state as InstanceState))
      throw new ValidationError(`state must be one of ${INSTANCE_STATES.join(', ')}`);
    const assetId = query['assetId'];
    if (assetId !== undefined && !isUlid(assetId))
      throw new ValidationError('assetId must be a ULID');
    return await this.api.service.listInstances(caller, {
      ...(query['workflowId'] !== undefined ? { workflowId: query['workflowId'] } : {}),
      ...(assetId !== undefined ? { assetId } : {}),
      ...(state !== undefined ? { state: state as InstanceState } : {}),
      ...(query['after'] !== undefined ? { after: query['after'] } : {}),
      ...(limit !== undefined ? { limit: Number(limit) } : {}),
    });
  }

  @Post()
  @ApiOperation({ operationId: 'startInstance', summary: 'Start a workflow instance' })
  async start(@Headers() h: HeaderMap, @Correlation() cid: string, @Body() body: unknown) {
    const caller = await this.api.caller(h, cid);
    return await this.api.service.startInstance(caller, parseStartInstance(body));
  }

  @Get(':id')
  @ApiOperation({ operationId: 'getInstance', summary: 'One instance' })
  async get(@Headers() h: HeaderMap, @Correlation() cid: string, @Param('id') id: string) {
    return await this.api.service.getInstance(await this.api.caller(h, cid), id);
  }

  @Post(':id/signal')
  @HttpCode(202)
  @ApiOperation({ operationId: 'signalInstance', summary: 'Signal a waiting step' })
  async signal(
    @Headers() h: HeaderMap,
    @Correlation() cid: string,
    @Param('id') id: string,
    @Body() body: unknown,
  ) {
    const caller = await this.api.caller(h, cid);
    const { stepId, payload } = parseSignal(body);
    await this.api.service.signalInstance(caller, id, stepId, payload);
    return { accepted: true };
  }
}

@Module({})
export class BmsModule {
  static forRoot(options: BmsAppOptions): DynamicModule {
    return {
      module: BmsModule,
      controllers: [WorkflowsController, InstancesController],
      providers: [{ provide: BMS_OPTIONS, useValue: options }, BmsApi],
    };
  }
}

export async function buildBmsApp(options: BmsAppOptions): Promise<NestFastifyApplication> {
  return createServiceApp(BmsModule.forRoot(options), {
    service: 'bms',
    // An EMPTY body with a JSON content type is no body (undefined), as it always was here:
    // `POST /workflows/{id}/validate` with no body validates the stored draft.
    lenientJson: true,
    emptyJsonBody: 'none',
    // A BPMN file (EP-23.8) is the one body that is not JSON: taken as the text it is, and parsed
    // by the converter, which says what is wrong with it.
    configure: (fastify) =>
      fastify.addContentTypeParser(
        ['application/xml', 'text/xml'],
        { parseAs: 'string' },
        (_req, body, done) => done(null, body),
      ),
    ...(options.health ? { health: options.health } : {}),
    ...(options.metrics ? { metrics: options.metrics } : {}),
    ...(options.tracer ? { tracer: options.tracer } : {}),
    ...(options.onAccessLog ? { onAccessLog: options.onAccessLog } : {}),
    ...(options.accessLogPolicy ? { accessLogPolicy: options.accessLogPolicy } : {}),
    ...(options.onError ? { onError: options.onError } : {}),
  });
}

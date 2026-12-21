// The RIM service's HTTP surface: a NestJS module on the shared shell (ADR-0014).
//
// `buildRimApp` builds the application with everything injected — no globals, no environment — so
// a test constructs one in memory and drives it with `app.inject()`. `main.ts` is the only place
// that reads config and talks to real infrastructure.
//
// What every service shares (correlation, tracing, golden signals, access log, the problem
// document, the probes, the served OpenAPI document) is `@atlas/service-nest`'s shell. What this
// service does is `RimService` (service.ts); the controllers below parse each request and hand it
// over. The recorder worker's hand-off routes are signed (ADR-0008), behind `InternalSignatureGuard`
// and out of the public document.
//
// Contracts first (AGENTS.md §5.1): the OpenAPI stub in docs/architecture/openapi/rim.yaml is
// written BEFORE or WITH a route, and each handler's `operationId` is the stub's; the test
// `the served document is held to the stub` fails when they part.

import {
  Body,
  Controller,
  Delete,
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
  UseGuards,
  type CanActivate,
  type DynamicModule,
  type ExecutionContext,
} from '@nestjs/common';
import { ApiExcludeController, ApiOperation, ApiTags } from '@nestjs/swagger';
import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import type { FastifyRequest } from 'fastify';
import { isUlid } from '@atlas/contracts';
import type { EffectivePolicy } from '@atlas/policy';
import {
  INTERNAL_SIGNATURE_HEADER,
  MetricRegistry,
  PayloadTooLarge,
  Unauthorized,
  ValidationError,
  verifyInternal,
  type AccessLogPolicy,
  type AccessRecord,
  type Counter,
  type HealthRegistry,
  type Tracer,
} from '@atlas/service-kit';
import { callerOf, Correlation, createServiceApp } from '@atlas/service-nest';
import { parseRuleSetInput } from './acceptance.ts';
import { parseRecorderInput } from './recorder.ts';
import { parseWatcherInput } from './watcher.ts';
import type { Caller as ServiceCaller, RimService } from './service.ts';
import type { JobQuery } from './store.ts';
import { INGEST_STATES, parseStartUpload, type IngestJob, type IngestState } from './upload.ts';

// The caller, as the gateway established them: the shell's, re-exported because tests and the
// service's public surface have always reached them from here.
export { callerOf, INTERNAL_HEADERS, type Caller } from '@atlas/service-nest';

export interface RimAppOptions {
  service: RimService;
  /**
   * Resolves the caller's compiled policy — `PolicyClient` from `@atlas/policy/client` against IAM
   * in production, a stub in tests. Fails closed: `undefined` is a 401, never an empty policy.
   */
  policyFor: (userId: string) => Promise<EffectivePolicy | undefined> | EffectivePolicy | undefined;
  /**
   * The most bytes one part may carry — the service's part size, which the gateway must also
   * allow on this prefix. Fastify refuses a larger body before it is read (413, translated below).
   */
  partSizeBytes: number;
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
  /**
   * The keys internal requests are signed with (ADR-0008) — RIM's and its recorder worker's
   * shared Secret. Empty: every `/internal/` request is refused.
   */
  internalKeys?: readonly string[];
  /** Where a refused internal request is reported: main.ts logs it. The response says nothing. */
  onInternalRefused?: (reason: string, context: { correlationId: string; url: string }) => void;
  now?: () => Date;
}

type Resolved = RimAppOptions & { metrics: MetricRegistry };

/** The options `main.ts` (or a test) wires, as one provider, with the registry the shell exposes. */
export const RIM_OPTIONS = Symbol('RimAppOptions');

type HeaderMap = Record<string, string | string[] | undefined>;
type Q = { limit?: string; cursor?: string; state?: string; order?: string };

/**
 * The received path is where the bytes sit on this node's disk — HSM's business (EP-14) and an
 * operator's, not a client's. rim.yaml's IngestJob does not carry it, on any route.
 */
const wire = (job: IngestJob): Omit<IngestJob, 'receivedPath'> => {
  const { receivedPath: _path, ...rest } = job;
  void _path;
  return rest;
};

const partNumber = (raw: string): number => {
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 1)
    throw new ValidationError('part number must be a positive integer');
  return n;
};

/** Only the octet-stream parser yields a Buffer; anything else was the wrong content type. */
const partBytes = (body: unknown): Buffer => {
  if (!Buffer.isBuffer(body))
    throw new ValidationError('a part is sent as application/octet-stream');
  return body;
};

const parseQueue = (q: Q): JobQuery => {
  const limit = q.limit === undefined ? 50 : Number(q.limit);
  if (!Number.isInteger(limit) || limit < 1 || limit > 200) {
    throw new ValidationError('limit must be an integer between 1 and 200');
  }
  if (q.cursor !== undefined && !isUlid(q.cursor))
    throw new ValidationError('cursor must be a ULID');
  if (q.state !== undefined && !INGEST_STATES.includes(q.state as IngestState)) {
    throw new ValidationError(`state must be one of ${INGEST_STATES.join(', ')}`);
  }
  if (q.order !== undefined && q.order !== 'asc' && q.order !== 'desc') {
    throw new ValidationError('order must be asc or desc');
  }
  return {
    limit,
    order: q.order === 'asc' ? 'asc' : 'desc',
    ...(q.cursor !== undefined ? { cursor: q.cursor } : {}),
    ...(q.state !== undefined ? { state: q.state as IngestState } : {}),
  };
};

/**
 * The service, and the caller resolved for it.
 *
 * The gateway authenticated; this service authorizes, with the caller's compiled policy and the
 * resource context. Every public route resolves the caller FIRST, as it always has.
 */
@Injectable()
export class RimApi {
  readonly service: RimService;
  readonly options: Resolved;
  /** Internal (signed) requests refused: counted here, on the one instance, not on the guard. */
  readonly internalRefused: Counter;
  private readonly policyFor: RimAppOptions['policyFor'];

  constructor(@Inject(RIM_OPTIONS) options: Resolved) {
    this.service = options.service;
    this.options = options;
    this.policyFor = options.policyFor;
    this.internalRefused = options.metrics.counter({
      name: 'atlas_rim_internal_refused_total',
      help: 'Internal (signed) requests refused — a misconfigured worker, or someone probing.',
    });
  }

  async caller(headers: HeaderMap, correlationId: string): Promise<ServiceCaller> {
    const caller = callerOf(headers);
    const policy = await this.policyFor(caller.userId);
    // "We could not determine your permissions" must never degrade into "you have none, carry on".
    if (!policy) throw new Unauthorized('no policy for subject');
    return { ...caller, policy, correlationId };
  }
}

/**
 * The recorder's hand-off (EP-39; ADR-0008) — SIGNED, internal, never routed by the gateway.
 *
 * These routes authenticate the request, not a person: the signature must be one of `internalKeys`
 * over the method, the path and query, a timestamp within 60 s and the SHA-256 of the body as sent.
 * Authority then comes from the capture the request names. A refusal is one bare 401 — which check
 * failed is the log's business (`onInternalRefused`), not a caller's that is not ours.
 */
// Nest instantiates a guard named in @UseGuards as the controller's own injectable, apart from the
// module's providers (listing it there as well made two, and registered its counter twice). So the
// guard holds no state of its own: what it counts and reports is RimApi's, the module's one instance.
@Injectable()
export class InternalSignatureGuard implements CanActivate {
  constructor(private readonly api: RimApi) {}

  canActivate(context: ExecutionContext): boolean {
    const req = context.switchToHttp().getRequest<FastifyRequest>();
    const raw = Buffer.isBuffer(req.body) ? req.body : (req.rawBody ?? '');
    const header = req.headers[INTERNAL_SIGNATURE_HEADER];
    const { internalKeys, onInternalRefused, now } = this.api.options;
    const verdict = verifyInternal(
      internalKeys ?? [],
      { method: req.method, path: req.url, body: raw },
      typeof header === 'string' ? header : undefined,
      now?.() ?? new Date(),
    );
    if (!verdict.ok) {
      this.api.internalRefused.inc();
      onInternalRefused?.(verdict.reason, { correlationId: req.correlationId, url: req.url });
      throw new Unauthorized('not an internal request');
    }
    return true;
  }
}

// --- the upload (EP-15.1) ---------------------------------------------------------------------------

@ApiTags('uploads')
@Controller('api/v1/uploads')
export class UploadsController {
  constructor(private readonly api: RimApi) {}

  @Post()
  @ApiOperation({ operationId: 'startUpload', summary: 'Start a chunked upload' })
  async start(@Headers() h: HeaderMap, @Correlation() cid: string, @Body() body: unknown) {
    const caller = await this.api.caller(h, cid);
    return await this.api.service.start(caller, parseStartUpload(body));
  }

  @Get(':id')
  @ApiOperation({ operationId: 'getUpload', summary: "An upload's state" })
  async status(@Headers() h: HeaderMap, @Correlation() cid: string, @Param('id') id: string) {
    return await this.api.service.status(await this.api.caller(h, cid), id);
  }

  @Delete(':id')
  @HttpCode(204)
  @ApiOperation({ operationId: 'abortUpload', summary: 'Abort an upload' })
  async abort(@Headers() h: HeaderMap, @Correlation() cid: string, @Param('id') id: string) {
    await this.api.service.abort(await this.api.caller(h, cid), id);
  }

  @Put(':id/parts/:n')
  @HttpCode(204)
  @ApiOperation({ operationId: 'putUploadPart', summary: 'Send one part' })
  async putPart(
    @Headers() h: HeaderMap,
    @Correlation() cid: string,
    @Param('id') id: string,
    @Param('n') n: string,
    @Body() body: unknown,
  ) {
    const caller = await this.api.caller(h, cid);
    await this.api.service.putPart(caller, id, partNumber(n), partBytes(body));
  }

  @Post(':id/complete')
  @HttpCode(202)
  @ApiOperation({ operationId: 'completeUpload', summary: 'Assemble the parts into an ingest job' })
  async complete(@Headers() h: HeaderMap, @Correlation() cid: string, @Param('id') id: string) {
    return wire(await this.api.service.complete(await this.api.caller(h, cid), id));
  }
}

@ApiExcludeController()
@UseGuards(InternalSignatureGuard)
@Controller('internal/v1')
export class InternalController {
  constructor(private readonly api: RimApi) {}

  @Post('captures/:id/upload')
  async startCaptureUpload(@Param('id') id: string, @Body() body: unknown) {
    return await this.api.service.startCaptureUpload(id, parseStartUpload(body));
  }

  @Get('uploads/:id')
  async status(@Param('id') id: string) {
    return await this.api.service.captureUploadStatus(id);
  }

  @Put('uploads/:id/parts/:n')
  @HttpCode(204)
  async putPart(@Param('id') id: string, @Param('n') n: string, @Body() body: unknown) {
    const part = partNumber(n);
    await this.api.service.putCapturePart(id, part, partBytes(body));
  }

  @Post('uploads/:id/complete')
  @HttpCode(202)
  async complete(@Param('id') id: string) {
    return wire(await this.api.service.completeCaptureUpload(id));
  }
}

// --- the queue and the review (EP-15.6) -------------------------------------------------------------

@ApiTags('ingest')
@Controller('api/v1/ingest')
export class IngestController {
  constructor(private readonly api: RimApi) {}

  @Get('queue')
  @ApiOperation({ operationId: 'getIngestQueue', summary: 'The ingest queue' })
  async queue(@Headers() h: HeaderMap, @Correlation() cid: string, @Query() query: Q) {
    const caller = await this.api.caller(h, cid);
    const page = await this.api.service.queue(caller, parseQueue(query));
    return { ...page, items: page.items.map(wire) };
  }

  @Get(':id')
  @ApiOperation({ operationId: 'getIngestJob', summary: 'One ingest job' })
  async job(@Headers() h: HeaderMap, @Correlation() cid: string, @Param('id') id: string) {
    return wire(await this.api.service.job(await this.api.caller(h, cid), id));
  }

  @Post(':id/accept')
  @HttpCode(200)
  @ApiOperation({ operationId: 'acceptIngest', summary: 'Release a held job' })
  async accept(@Headers() h: HeaderMap, @Correlation() cid: string, @Param('id') id: string) {
    return wire(await this.api.service.acceptJob(await this.api.caller(h, cid), id));
  }

  @Post(':id/reject')
  @HttpCode(200)
  @ApiOperation({ operationId: 'rejectIngest', summary: 'Reject a held job, with a reason' })
  async reject(
    @Headers() h: HeaderMap,
    @Correlation() cid: string,
    @Param('id') id: string,
    @Body() body: unknown,
  ) {
    const caller = await this.api.caller(h, cid);
    const reason = (body as { reason?: unknown } | undefined)?.reason;
    if (typeof reason !== 'string') throw new ValidationError('reason is required');
    return wire(await this.api.service.rejectJob(caller, id, reason));
  }
}

// --- the acceptance rules (EP-15.3) -------------------------------------------------------------------

@ApiTags('acceptance')
@Controller('api/v1/acceptance-rules')
export class AcceptanceRulesController {
  constructor(private readonly api: RimApi) {}

  @Get()
  @ApiOperation({ operationId: 'listAcceptanceRules', summary: 'Acceptance rule sets' })
  async list(@Headers() h: HeaderMap, @Correlation() cid: string) {
    return await this.api.service.ruleSets(await this.api.caller(h, cid));
  }

  @Post()
  @ApiOperation({ operationId: 'createAcceptanceRules', summary: 'Create a rule set' })
  async create(@Headers() h: HeaderMap, @Correlation() cid: string, @Body() body: unknown) {
    const caller = await this.api.caller(h, cid);
    return await this.api.service.createRuleSet(caller, parseRuleSetInput(body));
  }

  @Get(':id')
  @ApiOperation({ operationId: 'getAcceptanceRules', summary: 'One rule set' })
  async get(@Headers() h: HeaderMap, @Correlation() cid: string, @Param('id') id: string) {
    return await this.api.service.ruleSet(await this.api.caller(h, cid), id);
  }

  @Put(':id')
  @ApiOperation({ operationId: 'replaceAcceptanceRules', summary: 'Replace a rule set' })
  async replace(
    @Headers() h: HeaderMap,
    @Correlation() cid: string,
    @Param('id') id: string,
    @Body() body: unknown,
  ) {
    const caller = await this.api.caller(h, cid);
    return await this.api.service.replaceRuleSet(caller, id, parseRuleSetInput(body));
  }

  @Delete(':id')
  @HttpCode(204)
  @ApiOperation({ operationId: 'deleteAcceptanceRules', summary: 'Delete a rule set' })
  async remove(@Headers() h: HeaderMap, @Correlation() cid: string, @Param('id') id: string) {
    await this.api.service.deleteRuleSet(await this.api.caller(h, cid), id);
  }
}

// --- folder watchers (EP-15.2). No DELETE: jobs name their watcher as source — disable it instead ----

@ApiTags('watchers')
@Controller('api/v1/watchers')
export class WatchersController {
  constructor(private readonly api: RimApi) {}

  @Get()
  @ApiOperation({ operationId: 'listWatchers', summary: 'Folder watchers' })
  async list(@Headers() h: HeaderMap, @Correlation() cid: string) {
    return await this.api.service.watchers(await this.api.caller(h, cid));
  }

  @Post()
  @ApiOperation({ operationId: 'createWatcher', summary: 'Create a folder watcher' })
  async create(@Headers() h: HeaderMap, @Correlation() cid: string, @Body() body: unknown) {
    const caller = await this.api.caller(h, cid);
    return await this.api.service.createWatcher(caller, parseWatcherInput(body));
  }

  @Get(':id')
  @ApiOperation({ operationId: 'getWatcher', summary: 'One folder watcher' })
  async get(@Headers() h: HeaderMap, @Correlation() cid: string, @Param('id') id: string) {
    return await this.api.service.watcher(await this.api.caller(h, cid), id);
  }

  @Put(':id')
  @ApiOperation({ operationId: 'replaceWatcher', summary: 'Replace a folder watcher' })
  async replace(
    @Headers() h: HeaderMap,
    @Correlation() cid: string,
    @Param('id') id: string,
    @Body() body: unknown,
  ) {
    const caller = await this.api.caller(h, cid);
    return await this.api.service.replaceWatcher(caller, id, parseWatcherInput(body));
  }
}

// --- recorders (EP-39; ADR-0007). No DELETE: the files a recorder made name it — disable it -----------

@ApiTags('recorders')
@Controller('api/v1/recorders')
export class RecordersController {
  constructor(private readonly api: RimApi) {}

  @Get()
  @ApiOperation({ operationId: 'listRecorders', summary: 'Recorders' })
  async list(@Headers() h: HeaderMap, @Correlation() cid: string) {
    return await this.api.service.recorders(await this.api.caller(h, cid));
  }

  @Post()
  @ApiOperation({ operationId: 'createRecorder', summary: 'Create a recorder' })
  async create(@Headers() h: HeaderMap, @Correlation() cid: string, @Body() body: unknown) {
    const caller = await this.api.caller(h, cid);
    return await this.api.service.createRecorder(caller, parseRecorderInput(body));
  }

  /** A static segment: `status` is never read as a recorder id. */
  @Get('status')
  @ApiOperation({ operationId: 'listRecorderStatus', summary: "Every recorder's live status" })
  async status(@Headers() h: HeaderMap, @Correlation() cid: string) {
    return await this.api.service.recorderStatus(await this.api.caller(h, cid));
  }

  @Get(':id')
  @ApiOperation({ operationId: 'getRecorder', summary: 'One recorder' })
  async get(@Headers() h: HeaderMap, @Correlation() cid: string, @Param('id') id: string) {
    return await this.api.service.recorder(await this.api.caller(h, cid), id);
  }

  @Put(':id')
  @ApiOperation({ operationId: 'replaceRecorder', summary: 'Replace a recorder' })
  async replace(
    @Headers() h: HeaderMap,
    @Correlation() cid: string,
    @Param('id') id: string,
    @Body() body: unknown,
  ) {
    const caller = await this.api.caller(h, cid);
    return await this.api.service.replaceRecorder(caller, id, parseRecorderInput(body));
  }

  @Get(':id/captures')
  @ApiOperation({ operationId: 'listRecorderCaptures', summary: "A recorder's captures" })
  async captures(
    @Headers() h: HeaderMap,
    @Correlation() cid: string,
    @Param('id') id: string,
    @Query() query: { from?: string; limit?: string },
  ) {
    const caller = await this.api.caller(h, cid);
    const { from, limit } = query;
    if (from !== undefined && Number.isNaN(Date.parse(from))) {
      throw new ValidationError('from must be a date-time');
    }
    return await this.api.service.recorderCaptures(caller, id, {
      ...(from !== undefined ? { from } : {}),
      ...(limit !== undefined ? { limit: Number(limit) } : {}),
    });
  }
}

@Module({})
export class RimModule {
  static forRoot(options: Resolved): DynamicModule {
    return {
      module: RimModule,
      controllers: [
        UploadsController,
        InternalController,
        IngestController,
        AcceptanceRulesController,
        WatchersController,
        RecordersController,
      ],
      providers: [{ provide: RIM_OPTIONS, useValue: options }, RimApi],
    };
  }
}

export async function buildRimApp(options: RimAppOptions): Promise<NestFastifyApplication> {
  // ONE registry for the shell's signals and this service's own counters, so /metrics has both.
  const metrics = options.metrics ?? new MetricRegistry();
  return createServiceApp(RimModule.forRoot({ ...options, metrics }), {
    service: 'rim',
    // An EMPTY body with a JSON content type is no body (undefined), as it always was here; the
    // bytes as sent stay on req.rawBody, which an internal request's signature covers.
    lenientJson: true,
    emptyJsonBody: 'none',
    metrics,
    // The raw bytes of a part, as a Buffer. The gateway forwards them verbatim (it parses nothing
    // and re-serialises nothing — api-gateway app.ts), so what lands here is what the client sent.
    // Capped at the part size: a larger body is refused by Fastify before it is read.
    configure: (fastify) =>
      fastify.addContentTypeParser(
        'application/octet-stream',
        { parseAs: 'buffer', bodyLimit: options.partSizeBytes },
        (_req, body, done) => done(null, body),
      ),
    // Fastify enforces the part cap itself and raises FST_ERR_CTP_BODY_TOO_LARGE. Mapped by status
    // alone it would be a 413 with Fastify's words; it says what the cap is instead.
    mapError: (err) =>
      (err as { code?: string } | null)?.code === 'FST_ERR_CTP_BODY_TOO_LARGE'
        ? new PayloadTooLarge(`a part is at most ${options.partSizeBytes} bytes`)
        : err,
    ...(options.health ? { health: options.health } : {}),
    ...(options.tracer ? { tracer: options.tracer } : {}),
    ...(options.onAccessLog ? { onAccessLog: options.onAccessLog } : {}),
    ...(options.accessLogPolicy ? { accessLogPolicy: options.accessLogPolicy } : {}),
    ...(options.onError ? { onError: options.onError } : {}),
  });
}

// The MTS service's HTTP surface: a NestJS module on the shared shell (ADR-0014).
//
// `buildMtsApp` builds the application with everything injected — no globals, no environment — so
// a test constructs one in memory and drives it with `app.inject()`. `main.ts` is the only place
// that reads config and talks to real infrastructure.
//
// What every service shares (correlation, tracing, golden signals, access log, the problem
// document, the probes, the served OpenAPI document) is `@atlas/service-nest`'s shell. What this
// service does is `MtsService` (service.ts); the controllers below hand each request to it.
//
// Contracts first (AGENTS.md §5.1): the OpenAPI stub in docs/architecture/openapi/mts.yaml is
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
  type DynamicModule,
} from '@nestjs/common';
import { ApiOperation, ApiTags } from '@nestjs/swagger';
import type { NestFastifyApplication } from '@nestjs/platform-fastify';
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
import type { ProfileInput } from './profile.ts';
import type { MtsService } from './service.ts';

// The caller, as the gateway established them: the shell's, re-exported because tests and the
// service's public surface have always reached them from here.
export { callerOf, INTERNAL_HEADERS, type Caller } from '@atlas/service-nest';

export interface MtsAppOptions {
  service: MtsService;
  /** Resolves the caller's compiled policy — `PolicyClient` against IAM in production. */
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
export const MTS_OPTIONS = Symbol('MtsAppOptions');

type HeaderMap = Record<string, string | string[] | undefined>;
type Query = Record<string, string | undefined>;

/**
 * The service, and the caller resolved for it.
 *
 * The caller is resolved INSIDE each handler, where the route did it before, rather than by a param
 * decorator: `POST /jobs` checks its body's shape first, and a port keeps that order.
 */
@Injectable()
export class MtsApi {
  readonly service: MtsService;
  private readonly policyFor: MtsAppOptions['policyFor'];

  constructor(@Inject(MTS_OPTIONS) options: MtsAppOptions) {
    this.service = options.service;
    this.policyFor = options.policyFor;
  }

  /**
   * The caller, their policy, and the correlation id this request already carries.
   *
   * A policy that cannot be established is 401, not an empty policy: "we could not determine your
   * permissions" must never degrade into "you have none, carry on" — the same rule MAM's is.
   */
  async caller(headers: HeaderMap, correlationId: string) {
    const who = callerOf(headers);
    const policy = await this.policyFor(who.userId);
    if (!policy) throw new Unauthorized('no policy for subject');
    return { ...who, policy, correlationId };
  }
}

/**
 * EP-29.3: the queue's depth, for KEDA's `metrics-api` trigger — in-cluster and unauthenticated like
 * `/metrics` beside it (the gateway routes no `/scaling`), and counts only: no job, channel or asset
 * is named. Any replica answers, because every replica reads the same table.
 */
@ApiTags('scaling')
@Controller('scaling')
export class ScalingController {
  constructor(private readonly api: MtsApi) {}

  @Get('depth')
  @ApiOperation({ operationId: 'getQueueDepth', summary: "The queue's depth, for KEDA" })
  async depth() {
    return await this.api.service.queueDepth();
  }
}

@ApiTags('jobs')
@Controller('api/v1/jobs')
export class JobsController {
  constructor(private readonly api: MtsApi) {}

  /**
   * Enqueue a transcode.
   *
   * **202, not 201**: the job is accepted, not done — mts.yaml says so, and it is the honest
   * status for work that a worker will pick up in a moment. The body is the job, so the caller
   * has the id to poll without a second request.
   *
   * Normally a command over the broker from BMS/RIM (`transcode.job.create`); this is the same
   * enqueue for an operator, a tool, or the smoke suite.
   */
  @Post()
  @HttpCode(202)
  @ApiOperation({ operationId: 'enqueueJob', summary: 'Enqueue a transcode' })
  async enqueue(@Headers() headers: HeaderMap, @Correlation() cid: string, @Body() raw: unknown) {
    const body = (raw ?? {}) as Record<string, unknown>;
    const presetIds = body['presetIds'];
    const inputFile = body['inputFile'];
    if (
      inputFile !== undefined &&
      (typeof inputFile !== 'object' ||
        inputFile === null ||
        typeof (inputFile as Record<string, unknown>)['kind'] !== 'string')
    ) {
      throw new ValidationError('inputFile must be { kind, variant? }');
    }
    const file = inputFile as { kind: string; variant?: unknown } | undefined;
    return await this.api.service.enqueue(await this.api.caller(headers, cid), {
      assetId: str(body['assetId'], 'assetId'),
      ...(body['inputPath'] !== undefined
        ? { inputPath: str(body['inputPath'], 'inputPath') }
        : {}),
      ...(file !== undefined
        ? {
            inputFile: {
              kind: file.kind,
              ...(typeof file.variant === 'string' ? { variant: file.variant } : {}),
            },
          }
        : {}),
      presetIds: Array.isArray(presetIds) ? presetIds.map((p, i) => str(p, `presetIds[${i}]`)) : [],
      ...(typeof body['priority'] === 'number' ? { priority: body['priority'] } : {}),
    });
  }

  /** A channel's jobs, optionally one asset's. */
  @Get()
  @ApiOperation({ operationId: 'listJobs', summary: "A channel's jobs" })
  async list(@Headers() headers: HeaderMap, @Correlation() cid: string, @Query() query: Query) {
    const limit = Number(query['limit'] ?? 50);
    return await this.api.service.list(await this.api.caller(headers, cid), {
      ...(query['assetId'] !== undefined ? { assetId: query['assetId'] } : {}),
      limit: Number.isFinite(limit) ? Math.min(Math.max(limit, 1), 200) : 50,
    });
  }

  /** One job: its state, its progress and — once it has them — its renditions. */
  @Get(':id')
  @ApiOperation({ operationId: 'getJob', summary: 'One job' })
  async get(@Headers() headers: HeaderMap, @Correlation() cid: string, @Param('id') id: string) {
    return await this.api.service.get(await this.api.caller(headers, cid), id);
  }
}

// --- the profile registry (EP-16.6) -------------------------------------------------------------
//
// Validation of the SHAPE is the grammar's (`profileErrors`), run by the service; the routes only
// pass the body through and read `scope`. `version` rides in the PUT body — it is the CAS.

const scopeOf = (query: Query): 'channel' | 'platform' => {
  const scope = query['scope'];
  if (scope === undefined || scope === 'channel') return 'channel';
  if (scope === 'platform') return 'platform';
  throw new ValidationError('scope must be channel or platform');
};

@ApiTags('profiles')
@Controller('api/v1/profiles')
export class ProfilesController {
  constructor(private readonly api: MtsApi) {}

  @Get()
  @ApiOperation({ operationId: 'listProfiles', summary: 'The profiles a channel may use' })
  async list(@Headers() headers: HeaderMap, @Correlation() cid: string) {
    return await this.api.service.listProfiles(await this.api.caller(headers, cid));
  }

  @Post()
  @ApiOperation({ operationId: 'createProfile', summary: 'Create a profile' })
  async create(@Headers() headers: HeaderMap, @Correlation() cid: string, @Body() body: unknown) {
    return await this.api.service.createProfile(
      await this.api.caller(headers, cid),
      (body ?? {}) as ProfileInput,
    );
  }

  @Get(':id')
  @ApiOperation({ operationId: 'getProfile', summary: 'One profile' })
  async get(
    @Headers() headers: HeaderMap,
    @Correlation() cid: string,
    @Param('id') id: string,
    @Query() query: Query,
  ) {
    return await this.api.service.getProfile(
      await this.api.caller(headers, cid),
      id,
      scopeOf(query),
    );
  }

  @Put(':id')
  @ApiOperation({ operationId: 'replaceProfile', summary: 'Replace a profile over its version' })
  async replace(
    @Headers() headers: HeaderMap,
    @Correlation() cid: string,
    @Param('id') id: string,
    @Query() query: Query,
    @Body() raw: unknown,
  ) {
    const body = (raw ?? {}) as ProfileInput & { version?: unknown };
    if (typeof body.version !== 'number') throw new ValidationError('version is required');
    return await this.api.service.replaceProfile(
      await this.api.caller(headers, cid),
      id,
      body as ProfileInput & { version: number },
      scopeOf(query),
    );
  }
}

@Module({})
export class MtsModule {
  static forRoot(options: MtsAppOptions): DynamicModule {
    return {
      module: MtsModule,
      controllers: [ScalingController, JobsController, ProfilesController],
      providers: [{ provide: MTS_OPTIONS, useValue: options }, MtsApi],
    };
  }
}

export async function buildMtsApp(options: MtsAppOptions): Promise<NestFastifyApplication> {
  return createServiceApp(MtsModule.forRoot(options), {
    service: 'mts',
    // An EMPTY body with a JSON content type is no body, not an error: a client that sets the
    // header by default (most do) would otherwise fail its first action with no body.
    lenientJson: true,
    ...(options.health ? { health: options.health } : {}),
    ...(options.metrics ? { metrics: options.metrics } : {}),
    ...(options.tracer ? { tracer: options.tracer } : {}),
    ...(options.onAccessLog ? { onAccessLog: options.onAccessLog } : {}),
    ...(options.accessLogPolicy ? { accessLogPolicy: options.accessLogPolicy } : {}),
    ...(options.onError ? { onError: options.onError } : {}),
  });
}

/** A required string field, or the 422 that names it. */
function str(value: unknown, field: string): string {
  if (typeof value !== 'string' || value === '') {
    throw new ValidationError(`${field} is required`);
  }
  return value;
}

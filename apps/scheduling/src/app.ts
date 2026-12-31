// The Scheduling service's HTTP surface: a NestJS module on the shared shell (ADR-0014).
//
// `buildSchedulingApp` builds the application with everything injected — no globals, no
// environment — so a test constructs one in memory and drives it with `app.inject()`. `main.ts` is
// the only place that reads config and talks to real infrastructure.
//
// What every service shares (correlation, tracing, golden signals, access log, the problem
// document, the probes, the served OpenAPI document) is `@atlas/service-nest`'s shell. What this
// service does is `SchedulingService` (service.ts); the controllers below parse each request and
// hand it over.
//
// Contracts first (AGENTS.md §5.1): the OpenAPI stub in docs/architecture/openapi/scheduling.yaml
// is written BEFORE or WITH a route, and each handler's `operationId` is the stub's; the test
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
  Patch,
  Post,
  Put,
  Query,
  type DynamicModule,
} from '@nestjs/common';
import { ApiOperation, ApiTags } from '@nestjs/swagger';
import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import type { EffectivePolicy } from '@atlas/policy';
import {
  MetricRegistry,
  NotFound,
  Unauthorized,
  ValidationError,
  type AccessLogPolicy,
  type AccessRecord,
  type Counter,
  type HealthRegistry,
  type Tracer,
} from '@atlas/service-kit';
import { callerOf, Correlation, createServiceApp } from '@atlas/service-nest';
import { parseCopyRequest } from './copy.ts';
import { parseExportProfileInput } from './export-profiles.ts';
import { parseRightsWindowInput } from './rights.ts';
import { exportRecordView, parseSendToAir } from './sending.ts';
import {
  parseCreateSchedule,
  parseItemInput,
  parseUpdateSchedule,
  type ScheduleItemInput,
} from './schedule.ts';
import type { SchedulingService, Caller as ServiceCaller } from './service.ts';

// The caller, as the gateway established them: the shell's, re-exported because tests and the
// service's public surface have always reached them from here.
export { callerOf, INTERNAL_HEADERS, type Caller } from '@atlas/service-nest';

export interface SchedulingAppOptions {
  service: SchedulingService;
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

/** The options `main.ts` (or a test) wires, as one provider, with the registry the shell exposes. */
export const SCHEDULING_OPTIONS = Symbol('SchedulingAppOptions');

type HeaderMap = Record<string, string | string[] | undefined>;
type Q = Record<string, string | undefined>;

/** The version a compare-and-set write was read at, from `?version=`. */
const versionOf = (query: Q): number => {
  const v = Number(query['version']);
  if (!Number.isInteger(v) || v < 1) {
    throw new ValidationError(
      'version is required — the version you read, for the compare-and-set',
    );
  }
  return v;
};

/** A settings row's version: none for the first write of a level. */
const settingVersion = (query: Q): number | undefined => {
  const v = query['version'];
  if (v === undefined) return undefined;
  if (!/^[1-9]\d*$/.test(v)) throw new ValidationError('version must be a positive integer');
  return Number(v);
};

/**
 * The service, and the caller resolved for it.
 *
 * The gateway authenticated; this service authorizes, with the caller's compiled policy and the
 * full resource context. Every route resolves the caller FIRST, before it reads its body, as it
 * always has.
 */
@Injectable()
export class SchedulingApi {
  readonly service: SchedulingService;
  readonly validations: Counter;
  readonly validationIssues: Counter;
  private readonly policyFor: SchedulingAppOptions['policyFor'];

  constructor(
    @Inject(SCHEDULING_OPTIONS) options: SchedulingAppOptions & { metrics: MetricRegistry },
  ) {
    this.service = options.service;
    this.policyFor = options.policyFor;
    // EP-31: on-demand validation is advisory — the report is the answer, whatever it finds — and
    // these say what the schedules fail on.
    this.validations = options.metrics.counter({
      name: 'atlas_scheduling_validations_total',
      help: 'Schedule validation runs, by outcome (valid = no critical issue).',
      labelNames: ['valid'],
    });
    this.validationIssues = options.metrics.counter({
      name: 'atlas_scheduling_validation_issues_total',
      help: 'Issues found by schedule validation, by kind — the causes the schedules fail on.',
      labelNames: ['kind'],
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

// --- the program table (EP-18 v0) ------------------------------------------------------------------

@ApiTags('schedules')
@Controller('api/v1/schedules')
export class SchedulesController {
  constructor(private readonly api: SchedulingApi) {}

  @Get()
  @ApiOperation({ operationId: 'listSchedules', summary: "A channel's schedules" })
  async list(@Headers() h: HeaderMap, @Correlation() cid: string, @Query() query: Q) {
    const caller = await this.api.caller(h, cid);
    return await this.api.service.list(caller, {
      ...(query['broadcastDate'] !== undefined ? { broadcastDate: query['broadcastDate'] } : {}),
      ...(query['after'] !== undefined ? { after: query['after'] } : {}),
      ...(query['limit'] !== undefined ? { limit: Number(query['limit']) } : {}),
    });
  }

  @Post()
  @ApiOperation({ operationId: 'createSchedule', summary: 'Create a schedule' })
  async create(@Headers() h: HeaderMap, @Correlation() cid: string, @Body() body: unknown) {
    const caller = await this.api.caller(h, cid);
    return await this.api.service.create(caller, parseCreateSchedule(body));
  }

  @Get(':id')
  @ApiOperation({ operationId: 'getSchedule', summary: 'A schedule, with its items' })
  async get(@Headers() h: HeaderMap, @Correlation() cid: string, @Param('id') id: string) {
    const caller = await this.api.caller(h, cid);
    const schedule = await this.api.service.get(caller, id);
    const items = await this.api.service.items(caller, id);
    return { ...schedule, items };
  }

  @Patch(':id')
  @ApiOperation({ operationId: 'updateSchedule', summary: "Change a schedule's fields" })
  async update(
    @Headers() h: HeaderMap,
    @Correlation() cid: string,
    @Param('id') id: string,
    @Body() body: unknown,
  ) {
    const caller = await this.api.caller(h, cid);
    return await this.api.service.update(caller, id, parseUpdateSchedule(body));
  }

  @Get(':id/items')
  @ApiOperation({ operationId: 'listScheduleItems', summary: "A schedule's items, in reel order" })
  async items(@Headers() h: HeaderMap, @Correlation() cid: string, @Param('id') id: string) {
    return await this.api.service.items(await this.api.caller(h, cid), id);
  }

  /** The editor's save: the whole reel, as given (the thin write path — §3.4, §3.6). */
  @Put(':id/items')
  @ApiOperation({ operationId: 'replaceScheduleItems', summary: 'Replace the whole reel' })
  async replaceItems(
    @Headers() h: HeaderMap,
    @Correlation() cid: string,
    @Param('id') id: string,
    @Body() body: unknown,
  ) {
    const caller = await this.api.caller(h, cid);
    if (!Array.isArray(body)) throw new ValidationError('body must be an array of items');
    const inputs: ScheduleItemInput[] = body.map((item, i) =>
      parseItemInput(item, `items[${i}]: `),
    );
    return await this.api.service.replaceItems(caller, id, inputs);
  }

  @Post(':id/items')
  @ApiOperation({ operationId: 'addScheduleItem', summary: 'Add one item' })
  async addItem(
    @Headers() h: HeaderMap,
    @Correlation() cid: string,
    @Param('id') id: string,
    @Body() body: unknown,
  ) {
    const caller = await this.api.caller(h, cid);
    return await this.api.service.addItem(caller, id, parseItemInput(body));
  }

  @Patch(':id/items/:itemId')
  @ApiOperation({ operationId: 'updateScheduleItem', summary: 'Change one item' })
  async updateItem(
    @Headers() h: HeaderMap,
    @Correlation() cid: string,
    @Param('id') id: string,
    @Param('itemId') itemId: string,
    @Body() body: unknown,
  ) {
    const caller = await this.api.caller(h, cid);
    // A patch is a partial item: validate the fields that are present by parsing them over the
    // current row, so every rule that applies to a whole item applies to the merged one.
    const current = (await this.api.service.items(caller, id)).find((i) => i.id === itemId);
    if (!current) throw new NotFound(`item ${itemId}`);
    if (typeof body !== 'object' || body === null || Array.isArray(body)) {
      throw new ValidationError('body must be an object');
    }
    const { end: _end, id: _id, scheduleId: _s, ...base } = current;
    void _end;
    void _id;
    void _s;
    const merged = parseItemInput({ ...base, ...(body as Record<string, unknown>) });
    const { id: _mid, ...patch } = merged;
    void _mid;
    return await this.api.service.updateItem(caller, id, itemId, patch);
  }

  @Delete(':id/items/:itemId')
  @HttpCode(204)
  @ApiOperation({ operationId: 'removeScheduleItem', summary: 'Remove one item' })
  async removeItem(
    @Headers() h: HeaderMap,
    @Correlation() cid: string,
    @Param('id') id: string,
    @Param('itemId') itemId: string,
  ): Promise<void> {
    await this.api.service.removeItem(await this.api.caller(h, cid), id, itemId);
  }

  /** EP-31: copy a range of this reel onto another (or itself) — §3.7, FR-SCH-13. */
  @Post(':id/copy')
  @HttpCode(200)
  @ApiOperation({ operationId: 'copySchedule', summary: 'Copy a range onto another reel' })
  async copy(
    @Headers() h: HeaderMap,
    @Correlation() cid: string,
    @Param('id') id: string,
    @Body() body: unknown,
  ) {
    const caller = await this.api.caller(h, cid);
    return await this.api.service.copy(caller, id, parseCopyRequest(body));
  }

  /** EP-31: on-demand validation. Advisory — the report is the answer, whatever it finds. */
  @Post(':id/validate')
  @HttpCode(200)
  @ApiOperation({ operationId: 'validateSchedule', summary: 'Validate a schedule' })
  async validate(@Headers() h: HeaderMap, @Correlation() cid: string, @Param('id') id: string) {
    const report = await this.api.service.validate(await this.api.caller(h, cid), id);
    this.api.validations.inc({ valid: String(report.valid) });
    for (const issue of report.issues) this.api.validationIssues.inc({ kind: issue.kind });
    return report;
  }

  /** EP-31.7 ◆: the schedule, at the version named, to a control room. 202: HSM delivers it. */
  @Post(':id/send-to-air')
  @HttpCode(202)
  @ApiOperation({ operationId: 'sendToAir', summary: 'Send a schedule to a control room' })
  async sendToAir(
    @Headers() h: HeaderMap,
    @Correlation() cid: string,
    @Param('id') id: string,
    @Body() body: unknown,
  ) {
    const caller = await this.api.caller(h, cid);
    return exportRecordView(await this.api.service.sendToAir(caller, id, parseSendToAir(body)));
  }

  @Get(':id/exports')
  @ApiOperation({ operationId: 'listScheduleExports', summary: "A schedule's sendings" })
  async exports(@Headers() h: HeaderMap, @Correlation() cid: string, @Param('id') id: string) {
    const records = await this.api.service.exportsOf(await this.api.caller(h, cid), id);
    return records.map(exportRecordView);
  }
}

// --- settings (EP-33.2's machinery): what the channel's playout is ---------------------------------

@ApiTags('settings')
@Controller('api/v1/settings/scheduling')
export class SettingsController {
  constructor(private readonly api: SchedulingApi) {}

  @Get()
  @ApiOperation({ operationId: 'getSchedulingSettings', summary: "Scheduling's settings" })
  async list(@Headers() h: HeaderMap, @Correlation() cid: string) {
    return await this.api.service.settingsView(await this.api.caller(h, cid));
  }

  @Put(':key')
  @ApiOperation({ operationId: 'putSchedulingSetting', summary: 'Set a setting at a level' })
  async put(
    @Headers() h: HeaderMap,
    @Correlation() cid: string,
    @Param('key') key: string,
    @Query() query: Q,
    @Body() body: unknown,
  ) {
    const caller = await this.api.caller(h, cid);
    if (typeof body !== 'object' || body === null || Array.isArray(body)) {
      throw new ValidationError('the body is { level, scopeId?, value }');
    }
    return await this.api.service.putSetting(
      caller,
      key,
      body as Record<string, unknown>,
      settingVersion(query),
    );
  }

  @Delete(':key')
  @ApiOperation({ operationId: 'resetSchedulingSetting', summary: 'Reset a setting at a level' })
  async reset(
    @Headers() h: HeaderMap,
    @Correlation() cid: string,
    @Param('key') key: string,
    @Query() query: Q,
  ) {
    const caller = await this.api.caller(h, cid);
    const level = query['level'];
    if (level === undefined) throw new ValidationError('level is required');
    return await this.api.service.resetSetting(caller, key, level, settingVersion(query));
  }
}

// --- rights windows (EP-31): when the channel may air an asset or a category ---------------------

@ApiTags('rights')
@Controller('api/v1/rights-windows')
export class RightsWindowsController {
  constructor(private readonly api: SchedulingApi) {}

  @Get()
  @ApiOperation({ operationId: 'listRightsWindows', summary: 'Rights windows' })
  async list(@Headers() h: HeaderMap, @Correlation() cid: string, @Query() query: Q) {
    const caller = await this.api.caller(h, cid);
    return await this.api.service.listRightsWindows(caller, {
      ...(query['assetId'] !== undefined ? { assetId: query['assetId'] } : {}),
      ...(query['categoryId'] !== undefined ? { categoryId: query['categoryId'] } : {}),
    });
  }

  @Post()
  @ApiOperation({ operationId: 'createRightsWindow', summary: 'Create a rights window' })
  async create(@Headers() h: HeaderMap, @Correlation() cid: string, @Body() body: unknown) {
    const caller = await this.api.caller(h, cid);
    return await this.api.service.createRightsWindow(caller, parseRightsWindowInput(body));
  }

  @Get(':id')
  @ApiOperation({ operationId: 'getRightsWindow', summary: 'One rights window' })
  async get(@Headers() h: HeaderMap, @Correlation() cid: string, @Param('id') id: string) {
    return await this.api.service.getRightsWindow(await this.api.caller(h, cid), id);
  }

  @Put(':id')
  @ApiOperation({ operationId: 'updateRightsWindow', summary: 'Replace a rights window' })
  async update(
    @Headers() h: HeaderMap,
    @Correlation() cid: string,
    @Param('id') id: string,
    @Query() query: Q,
    @Body() body: unknown,
  ) {
    const caller = await this.api.caller(h, cid);
    return await this.api.service.updateRightsWindow(
      caller,
      id,
      versionOf(query),
      parseRightsWindowInput(body),
    );
  }

  @Delete(':id')
  @HttpCode(204)
  @ApiOperation({ operationId: 'deleteRightsWindow', summary: 'Delete a rights window' })
  async remove(
    @Headers() h: HeaderMap,
    @Correlation() cid: string,
    @Param('id') id: string,
    @Query() query: Q,
  ): Promise<void> {
    const caller = await this.api.caller(h, cid);
    await this.api.service.deleteRightsWindow(caller, id, versionOf(query));
  }
}

// --- export profiles (EP-31.10): read by whoever sends to air, written by the channel's admin ------

@ApiTags('export')
@Controller('api/v1/export-profiles')
export class ExportProfilesController {
  constructor(private readonly api: SchedulingApi) {}

  @Get()
  @ApiOperation({ operationId: 'listExportProfiles', summary: 'Export profiles' })
  async list(@Headers() h: HeaderMap, @Correlation() cid: string) {
    return await this.api.service.listExportProfiles(await this.api.caller(h, cid));
  }

  @Post()
  @ApiOperation({ operationId: 'createExportProfile', summary: 'Create an export profile' })
  async create(@Headers() h: HeaderMap, @Correlation() cid: string, @Body() body: unknown) {
    const caller = await this.api.caller(h, cid);
    return await this.api.service.createExportProfile(caller, parseExportProfileInput(body));
  }

  @Get(':id')
  @ApiOperation({ operationId: 'getExportProfile', summary: 'One export profile' })
  async get(@Headers() h: HeaderMap, @Correlation() cid: string, @Param('id') id: string) {
    return await this.api.service.getExportProfile(await this.api.caller(h, cid), id);
  }

  @Put(':id')
  @ApiOperation({ operationId: 'updateExportProfile', summary: 'Replace an export profile' })
  async update(
    @Headers() h: HeaderMap,
    @Correlation() cid: string,
    @Param('id') id: string,
    @Query() query: Q,
    @Body() body: unknown,
  ) {
    const caller = await this.api.caller(h, cid);
    return await this.api.service.updateExportProfile(
      caller,
      id,
      versionOf(query),
      parseExportProfileInput(body),
    );
  }

  @Delete(':id')
  @HttpCode(204)
  @ApiOperation({ operationId: 'deleteExportProfile', summary: 'Delete an export profile' })
  async remove(
    @Headers() h: HeaderMap,
    @Correlation() cid: string,
    @Param('id') id: string,
    @Query() query: Q,
  ): Promise<void> {
    const caller = await this.api.caller(h, cid);
    await this.api.service.deleteExportProfile(caller, id, versionOf(query));
  }
}

@Module({})
export class SchedulingModule {
  static forRoot(options: SchedulingAppOptions & { metrics: MetricRegistry }): DynamicModule {
    return {
      module: SchedulingModule,
      controllers: [
        SchedulesController,
        RightsWindowsController,
        ExportProfilesController,
        SettingsController,
      ],
      providers: [{ provide: SCHEDULING_OPTIONS, useValue: options }, SchedulingApi],
    };
  }
}

export async function buildSchedulingApp(
  options: SchedulingAppOptions,
): Promise<NestFastifyApplication> {
  // ONE registry for the shell's signals and this service's own counters, so /metrics has both.
  const metrics = options.metrics ?? new MetricRegistry();
  return createServiceApp(SchedulingModule.forRoot({ ...options, metrics }), {
    service: 'scheduling',
    // An EMPTY body with a JSON content type is no body (undefined), as it always was here.
    lenientJson: true,
    emptyJsonBody: 'none',
    metrics,
    ...(options.health ? { health: options.health } : {}),
    ...(options.tracer ? { tracer: options.tracer } : {}),
    ...(options.onAccessLog ? { onAccessLog: options.onAccessLog } : {}),
    ...(options.accessLogPolicy ? { accessLogPolicy: options.accessLogPolicy } : {}),
    ...(options.onError ? { onError: options.onError } : {}),
  });
}

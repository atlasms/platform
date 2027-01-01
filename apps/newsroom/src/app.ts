// The Newsroom service's HTTP surface: a NestJS module on the shared shell (ADR-0014).
//
// `buildNewsroomApp` builds the application with everything injected — no globals, no environment —
// so a test constructs one in memory and drives it with `app.inject()`. `main.ts` is the only place
// that reads config and talks to real infrastructure.
//
// What every service shares (correlation, tracing, golden signals, access log, the problem document,
// the probes, the served OpenAPI document) is `@atlas/service-nest`'s shell. What this service does is
// `NewsroomService` (service.ts); the controllers parse each request and hand it over.
//
// Contracts first (AGENTS.md §5.1): docs/architecture/openapi/newsroom.yaml is written BEFORE or
// WITH a route, and each handler's `operationId` is the stub's; a test holds the two together.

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
  Unauthorized,
  ValidationError,
  type AccessLogPolicy,
  type AccessRecord,
  type HealthRegistry,
  type MetricRegistry,
  type Tracer,
} from '@atlas/service-kit';
import { callerOf, Correlation, createServiceApp } from '@atlas/service-nest';
import { bodyOf, day, id as idField, text, versionOf } from './fields.ts';
import {
  parseCreateRundown,
  parseOrderRundown,
  parseUpdateRundown,
  RUNDOWN_STATES,
} from './rundown.ts';
import type { Caller as ServiceCaller } from './caller.ts';
import { parseAddParagraph, parseAnnouncePresence, parseUpdateParagraph } from './script.ts';
import type { NewsroomService } from './service.ts';
import { parseReplaceTemplate, parseTemplate } from './template.ts';
import { parsePromoteWire } from './wire.ts';
import { parseCreateStory, parseMoveStory, parseUpdateStory, STORY_STATUSES } from './story.ts';

// The caller, as the gateway established them: the shell's, re-exported so tests and the
// service's public surface reach them from here.
export { callerOf, INTERNAL_HEADERS } from '@atlas/service-nest';

export interface NewsroomAppOptions {
  service: NewsroomService;
  /**
   * Resolves the caller's compiled policy — `PolicyClient` against IAM in production, a stub in
   * tests. Fails closed: `undefined` is a 401, never an empty policy.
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
export const NEWSROOM_OPTIONS = Symbol('NewsroomAppOptions');

type HeaderMap = Record<string, string | string[] | undefined>;
type Q = Record<string, string | undefined>;

// --- the query string: text, all of it ---------------------------------------------------------------

const wholeNumber = (query: Q, name: string): number | undefined => {
  const v = query[name];
  if (v === undefined) return undefined;
  if (!/^[1-9]\d{0,8}$/.test(v)) throw new ValidationError(`${name} must be a positive integer`);
  return Number(v);
};

const versionIn = (query: Q): number => {
  const version = wholeNumber(query, 'version');
  if (version === undefined) {
    throw new ValidationError('version is required (the one you read, for the compare-and-set)');
  }
  return version;
};

const flag = (query: Q, name: string): boolean | undefined => {
  const v = query[name];
  if (v === undefined) return undefined;
  if (v !== 'true' && v !== 'false') throw new ValidationError(`${name} must be true or false`);
  return v === 'true';
};

function oneOf<T extends string>(query: Q, name: string, values: readonly T[]): T | undefined {
  const v = query[name];
  if (v === undefined) return undefined;
  if (!values.includes(v as T)) {
    throw new ValidationError(`${name} must be one of ${values.join(', ')}`);
  }
  return v as T;
}

/** The entries that say something: a filter left out is absent, not `undefined`. */
const given = <T extends object>(o: T): { [K in keyof T]?: Exclude<T[K], undefined> } =>
  Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined)) as {
    [K in keyof T]?: Exclude<T[K], undefined>;
  };

/** What is looked for. An empty search box is no search. */
const searched = (query: Q): string | undefined =>
  query['q']?.trim() ? text(query['q'], 'q', 200) : undefined;

/** The service, and the caller resolved for it: FIRST, before a request's body is read. */
@Injectable()
export class NewsroomApi {
  readonly service: NewsroomService;
  private readonly policyFor: NewsroomAppOptions['policyFor'];

  constructor(@Inject(NEWSROOM_OPTIONS) options: NewsroomAppOptions) {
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

@ApiTags('rundowns')
@Controller('api/v1/rundowns')
export class RundownsController {
  constructor(private readonly api: NewsroomApi) {}

  @Get()
  @ApiOperation({ operationId: 'listRundowns', summary: "The channel's rundowns" })
  async list(@Headers() h: HeaderMap, @Correlation() cid: string, @Query() query: Q) {
    const caller = await this.api.caller(h, cid);
    return await this.api.service.listRundowns(
      caller,
      given({
        date: day(query['date'], 'date'),
        state: oneOf(query, 'state', RUNDOWN_STATES),
        after: query['after'],
        limit: wholeNumber(query, 'limit'),
      }),
    );
  }

  @Post()
  @ApiOperation({ operationId: 'createRundown', summary: 'Create a rundown' })
  async create(@Headers() h: HeaderMap, @Correlation() cid: string, @Body() body: unknown) {
    const caller = await this.api.caller(h, cid);
    return await this.api.service.createRundown(caller, parseCreateRundown(body));
  }

  @Get(':id')
  @ApiOperation({ operationId: 'getRundown', summary: 'One rundown, its stories and its timing' })
  async get(@Headers() h: HeaderMap, @Correlation() cid: string, @Param('id') id: string) {
    return await this.api.service.getRundown(await this.api.caller(h, cid), id);
  }

  @Patch(':id')
  @ApiOperation({ operationId: 'updateRundown', summary: 'Change a rundown' })
  async update(
    @Headers() h: HeaderMap,
    @Correlation() cid: string,
    @Param('id') id: string,
    @Body() body: unknown,
  ) {
    const caller = await this.api.caller(h, cid);
    return await this.api.service.updateRundown(caller, id, parseUpdateRundown(body));
  }

  @Delete(':id')
  @HttpCode(204)
  @ApiOperation({ operationId: 'deleteRundown', summary: 'Delete a draft' })
  async remove(
    @Headers() h: HeaderMap,
    @Correlation() cid: string,
    @Param('id') id: string,
    @Query() query: Q,
  ): Promise<void> {
    const caller = await this.api.caller(h, cid);
    await this.api.service.deleteRundown(caller, id, versionIn(query));
  }

  @Patch(':id/order')
  @ApiOperation({ operationId: 'orderRundown', summary: 'Set the running order' })
  async order(
    @Headers() h: HeaderMap,
    @Correlation() cid: string,
    @Param('id') id: string,
    @Body() body: unknown,
  ) {
    const caller = await this.api.caller(h, cid);
    return await this.api.service.orderRundown(caller, id, parseOrderRundown(body));
  }

  @Post(':id/handoff')
  @HttpCode(202)
  @ApiOperation({ operationId: 'handOffRundown', summary: 'Hand it to Scheduling' })
  async handOff(
    @Headers() h: HeaderMap,
    @Correlation() cid: string,
    @Param('id') id: string,
    @Body() body: unknown,
  ) {
    const caller = await this.api.caller(h, cid);
    const { version } = bodyOf(body, ['version']);
    return await this.api.service.handOffRundown(caller, id, versionOf(version));
  }
}

@ApiTags('stories')
@Controller('api/v1/stories')
export class StoriesController {
  constructor(private readonly api: NewsroomApi) {}

  @Get()
  @ApiOperation({ operationId: 'listStories', summary: "The channel's stories" })
  async list(@Headers() h: HeaderMap, @Correlation() cid: string, @Query() query: Q) {
    const caller = await this.api.caller(h, cid);
    const rundownId = query['rundownId'];
    return await this.api.service.listStories(
      caller,
      given({
        rundownId: rundownId === 'none' ? null : idField(rundownId, 'rundownId'),
        status: oneOf(query, 'status', STORY_STATUSES),
        assignee:
          query['assignee'] === 'me' ? caller.userId : idField(query['assignee'], 'assignee'),
        q: searched(query),
        after: idField(query['after'], 'after'),
        limit: wholeNumber(query, 'limit'),
      }),
    );
  }

  @Post()
  @ApiOperation({ operationId: 'createStory', summary: 'Create a story' })
  async create(@Headers() h: HeaderMap, @Correlation() cid: string, @Body() body: unknown) {
    const caller = await this.api.caller(h, cid);
    const { fields, rundownId } = parseCreateStory(body);
    return await this.api.service.createStory(caller, fields, rundownId);
  }

  @Get(':id')
  @ApiOperation({ operationId: 'getStory', summary: 'One story' })
  async get(@Headers() h: HeaderMap, @Correlation() cid: string, @Param('id') id: string) {
    return await this.api.service.getStory(await this.api.caller(h, cid), id);
  }

  @Patch(':id')
  @ApiOperation({ operationId: 'updateStory', summary: 'Change a story' })
  async update(
    @Headers() h: HeaderMap,
    @Correlation() cid: string,
    @Param('id') id: string,
    @Body() body: unknown,
  ) {
    const caller = await this.api.caller(h, cid);
    return await this.api.service.updateStory(caller, id, parseUpdateStory(body));
  }

  @Post(':id/status')
  @HttpCode(200)
  @ApiOperation({ operationId: 'moveStory', summary: 'Move a story along' })
  async move(
    @Headers() h: HeaderMap,
    @Correlation() cid: string,
    @Param('id') id: string,
    @Body() body: unknown,
  ) {
    const caller = await this.api.caller(h, cid);
    return await this.api.service.moveStory(caller, id, parseMoveStory(body));
  }

  @Delete(':id')
  @HttpCode(204)
  @ApiOperation({ operationId: 'deleteStory', summary: 'Delete a story' })
  async remove(
    @Headers() h: HeaderMap,
    @Correlation() cid: string,
    @Param('id') id: string,
    @Query() query: Q,
  ): Promise<void> {
    const caller = await this.api.caller(h, cid);
    await this.api.service.deleteStory(caller, id, versionIn(query));
  }
}

@ApiTags('scripts')
@Controller('api/v1/scripts/:storyId')
export class ScriptsController {
  constructor(private readonly api: NewsroomApi) {}

  @Get()
  @ApiOperation({ operationId: 'getScript', summary: 'A script, its timing and who is in it' })
  async get(
    @Headers() h: HeaderMap,
    @Correlation() cid: string,
    @Param('storyId') storyId: string,
  ) {
    return await this.api.service.scripts.get(await this.api.caller(h, cid), storyId);
  }

  @Post('paragraphs')
  @ApiOperation({ operationId: 'addParagraph', summary: 'Add a paragraph' })
  async add(
    @Headers() h: HeaderMap,
    @Correlation() cid: string,
    @Param('storyId') storyId: string,
    @Body() body: unknown,
  ) {
    const caller = await this.api.caller(h, cid);
    const { input, afterId } = parseAddParagraph(body);
    return await this.api.service.scripts.add(caller, storyId, input, afterId);
  }

  @Patch('paragraphs/:id')
  @ApiOperation({ operationId: 'updateParagraph', summary: 'Change or move a paragraph' })
  async update(
    @Headers() h: HeaderMap,
    @Correlation() cid: string,
    @Param('storyId') storyId: string,
    @Param('id') id: string,
    @Body() body: unknown,
  ) {
    const caller = await this.api.caller(h, cid);
    return await this.api.service.scripts.update(caller, storyId, id, parseUpdateParagraph(body));
  }

  @Delete('paragraphs/:id')
  @HttpCode(204)
  @ApiOperation({ operationId: 'removeParagraph', summary: 'Remove a paragraph' })
  async remove(
    @Headers() h: HeaderMap,
    @Correlation() cid: string,
    @Param('storyId') storyId: string,
    @Param('id') id: string,
    @Query() query: Q,
  ): Promise<void> {
    const caller = await this.api.caller(h, cid);
    await this.api.service.scripts.remove(caller, storyId, id, versionIn(query));
  }

  @Post('presence')
  @HttpCode(200)
  @ApiOperation({ operationId: 'announcePresence', summary: 'Say you are here; who else is' })
  async presence(
    @Headers() h: HeaderMap,
    @Correlation() cid: string,
    @Param('storyId') storyId: string,
    @Body() body: unknown,
  ) {
    const caller = await this.api.caller(h, cid);
    return await this.api.service.scripts.announce(caller, storyId, parseAnnouncePresence(body));
  }
}

@ApiTags('wires')
@Controller('api/v1/wires')
export class WiresController {
  constructor(private readonly api: NewsroomApi) {}

  @Get()
  @ApiOperation({ operationId: 'listWires', summary: 'Incoming wire items' })
  async list(@Headers() h: HeaderMap, @Correlation() cid: string, @Query() query: Q) {
    const caller = await this.api.caller(h, cid);
    return await this.api.service.wires.list(
      caller,
      given({
        source: idField(query['source'], 'source'),
        q: searched(query),
        unused: flag(query, 'unused'),
        after: query['after'],
        limit: wholeNumber(query, 'limit'),
      }),
    );
  }

  @Get(':id')
  @ApiOperation({ operationId: 'getWire', summary: 'One wire item' })
  async get(@Headers() h: HeaderMap, @Correlation() cid: string, @Param('id') id: string) {
    return await this.api.service.wires.get(await this.api.caller(h, cid), id);
  }

  @Post(':id/promote')
  @ApiOperation({ operationId: 'promoteWire', summary: 'Make a story from a wire item' })
  async promote(
    @Headers() h: HeaderMap,
    @Correlation() cid: string,
    @Param('id') id: string,
    @Body() body: unknown,
  ) {
    const caller = await this.api.caller(h, cid);
    return await this.api.service.promoteWire(caller, id, parsePromoteWire(body));
  }
}

@ApiTags('templates')
@Controller('api/v1/rundown-templates')
export class TemplatesController {
  constructor(private readonly api: NewsroomApi) {}

  @Get()
  @ApiOperation({ operationId: 'listRundownTemplates', summary: "The channel's rundown templates" })
  async list(@Headers() h: HeaderMap, @Correlation() cid: string) {
    return await this.api.service.templates.list(await this.api.caller(h, cid));
  }

  @Post()
  @ApiOperation({ operationId: 'createRundownTemplate', summary: 'Define a template' })
  async create(@Headers() h: HeaderMap, @Correlation() cid: string, @Body() body: unknown) {
    const caller = await this.api.caller(h, cid);
    return await this.api.service.templates.create(caller, parseTemplate(body));
  }

  @Get(':id')
  @ApiOperation({ operationId: 'getRundownTemplate', summary: 'One template' })
  async get(@Headers() h: HeaderMap, @Correlation() cid: string, @Param('id') id: string) {
    return await this.api.service.templates.get(await this.api.caller(h, cid), id);
  }

  @Put(':id')
  @ApiOperation({ operationId: 'replaceRundownTemplate', summary: 'Replace a template' })
  async replace(
    @Headers() h: HeaderMap,
    @Correlation() cid: string,
    @Param('id') id: string,
    @Body() body: unknown,
  ) {
    const caller = await this.api.caller(h, cid);
    const { version, input } = parseReplaceTemplate(body);
    return await this.api.service.templates.replace(caller, id, version, input);
  }

  @Delete(':id')
  @HttpCode(204)
  @ApiOperation({ operationId: 'deleteRundownTemplate', summary: 'Remove a template' })
  async remove(
    @Headers() h: HeaderMap,
    @Correlation() cid: string,
    @Param('id') id: string,
    @Query() query: Q,
  ) {
    const caller = await this.api.caller(h, cid);
    await this.api.service.templates.remove(caller, id, versionIn(query));
  }
}

@ApiTags('settings')
@Controller('api/v1/settings/newsroom')
export class SettingsController {
  constructor(private readonly api: NewsroomApi) {}

  @Get()
  @ApiOperation({ operationId: 'getNewsroomSettings', summary: "Newsroom's settings" })
  async list(@Headers() h: HeaderMap, @Correlation() cid: string) {
    return await this.api.service.settings.view(await this.api.caller(h, cid));
  }

  @Put(':key')
  @ApiOperation({ operationId: 'putNewsroomSetting', summary: 'Set a setting at a level' })
  async put(
    @Headers() h: HeaderMap,
    @Correlation() cid: string,
    @Param('key') key: string,
    @Query() query: Q,
    @Body() body: unknown,
  ) {
    const caller = await this.api.caller(h, cid);
    const input = bodyOf(body, ['level', 'scopeId', 'value']);
    return await this.api.service.settings.put(caller, key, input, wholeNumber(query, 'version'));
  }

  @Delete(':key')
  @ApiOperation({ operationId: 'resetNewsroomSetting', summary: 'Reset a setting at a level' })
  async reset(
    @Headers() h: HeaderMap,
    @Correlation() cid: string,
    @Param('key') key: string,
    @Query() query: Q,
  ) {
    const caller = await this.api.caller(h, cid);
    const level = query['level'];
    if (level === undefined) throw new ValidationError('level is required');
    return await this.api.service.settings.reset(caller, key, level, wholeNumber(query, 'version'));
  }
}

@Module({})
export class NewsroomModule {
  static forRoot(options: NewsroomAppOptions): DynamicModule {
    return {
      module: NewsroomModule,
      controllers: [
        RundownsController,
        TemplatesController,
        StoriesController,
        ScriptsController,
        WiresController,
        SettingsController,
      ],
      providers: [{ provide: NEWSROOM_OPTIONS, useValue: options }, NewsroomApi],
    };
  }
}

export async function buildNewsroomApp(
  options: NewsroomAppOptions,
): Promise<NestFastifyApplication> {
  return createServiceApp(NewsroomModule.forRoot(options), {
    service: 'newsroom',
    // An EMPTY body with a JSON content type is no body, not Fastify's 400: a client that sets the
    // header by default (most do) would otherwise fail its first action with no body.
    lenientJson: true,
    emptyJsonBody: 'none',
    ...(options.health ? { health: options.health } : {}),
    ...(options.metrics ? { metrics: options.metrics } : {}),
    ...(options.tracer ? { tracer: options.tracer } : {}),
    ...(options.onAccessLog ? { onAccessLog: options.onAccessLog } : {}),
    ...(options.accessLogPolicy ? { accessLogPolicy: options.accessLogPolicy } : {}),
    ...(options.onError ? { onError: options.onError } : {}),
  });
}

// The Notifications service's HTTP surface: a NestJS module on the shared shell (ADR-0014).
//
// `buildNotificationsApp` builds the application with everything injected — no globals, no
// environment — so a test constructs one in memory and drives it with `app.inject()`. `main.ts` is
// the only place that reads config and talks to real infrastructure.
//
// What every service shares (correlation, tracing, golden signals, access log, the problem
// document, the probes, the served OpenAPI document) is `@atlas/service-nest`'s shell. What this
// service does is in `service.ts`, `task-actions.ts`, `messages.ts`, `pipeline.ts` and
// `preferences.ts`; `NotificationsApi` below resolves the caller and hands each request to them.
//
// Contracts first (AGENTS.md §5.1): the OpenAPI stub in docs/architecture/openapi/notifications.yaml
// is written BEFORE or WITH a route, and each handler's `operationId` is the stub's; the test
// `the served document is held to the stub` fails when they part.

import {
  Body,
  Controller,
  Get,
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
import { isUlid } from '@atlas/contracts';
import type { EffectivePolicy } from '@atlas/policy';
import {
  Unauthorized,
  Unavailable,
  ValidationError,
  type AccessLogPolicy,
  type AccessRecord,
  type HealthRegistry,
  type MetricRegistry,
  type Tracer,
} from '@atlas/service-kit';
import { CallerOf, Correlation, createServiceApp, type Caller } from '@atlas/service-nest';
import { parseNewMessage, type Messages } from './messages.ts';
import type { NotificationPipeline } from './pipeline.ts';
import type { PreferencesService } from './preferences.ts';
import type { NotificationsService } from './service.ts';
import {
  parseAssignee,
  type ActingCaller,
  type NewTask,
  type TaskActions,
} from './task-actions.ts';

// The caller, as the gateway established them: the shell's, re-exported because tests and the
// service's public surface have always reached them from here.
export { callerOf, INTERNAL_HEADERS, type Caller } from '@atlas/service-nest';

export interface NotificationsAppOptions {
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
  /** The inbox. Omitted (the scaffold's own tests), its routes answer 503. */
  service?: NotificationsService;
  /** What people do with tasks (EP-25.2). Omitted, those routes answer 503. */
  tasks?: TaskActions;
  /** Chat messages (EP-25.4). Omitted, those routes answer 503. */
  messages?: Messages;
  /** The notification-type registry (EP-25.5). Omitted, those routes answer 503. */
  pipeline?: NotificationPipeline;
  /** A person's notification preferences (EP-25.6). Omitted, those routes answer 503. */
  preferences?: PreferencesService;
  /** The caller's compiled policy, from IAM — task actions are authorized with it. */
  policyFor?: (
    userId: string,
  ) => Promise<EffectivePolicy | undefined> | EffectivePolicy | undefined;
}

/** The options `main.ts` (or a test) wires, as one provider. */
export const NOTIFICATIONS_OPTIONS = Symbol('NotificationsAppOptions');

type Query = Record<string, string | undefined>;

/** A body that must be an object when there is one. No body is `{}`. */
const objectBody = (body: unknown): Record<string, unknown> => {
  if (body === undefined) return {};
  if (typeof body !== 'object' || body === null || Array.isArray(body))
    throw new ValidationError('body must be an object');
  return body as Record<string, unknown>;
};

/**
 * The parts of the service a request needs, each answering 503 when the deployment did not wire it.
 *
 * The gateway authenticated; this service authorizes, with the caller's compiled policy. "We could
 * not determine your permissions" never degrades into "you have none, carry on".
 */
@Injectable()
export class NotificationsApi {
  constructor(@Inject(NOTIFICATIONS_OPTIONS) private readonly options: NotificationsAppOptions) {}

  async acting(caller: Caller, correlationId: string): Promise<ActingCaller> {
    if (!this.options.policyFor) throw new Unavailable('authorization is not configured');
    const policy = await this.options.policyFor(caller.userId);
    if (!policy) throw new Unauthorized('no policy for subject');
    return { ...caller, policy, correlationId };
  }
  get tasks(): TaskActions {
    if (!this.options.tasks) throw new Unavailable('tasks are not configured');
    return this.options.tasks;
  }
  get messages(): Messages {
    if (!this.options.messages) throw new Unavailable('messages are not configured');
    return this.options.messages;
  }
  get pipeline(): NotificationPipeline {
    if (!this.options.pipeline) throw new Unavailable('notification types are not configured');
    return this.options.pipeline;
  }
  get preferences(): PreferencesService {
    if (!this.options.preferences) throw new Unavailable('preferences are not configured');
    return this.options.preferences;
  }
  get inbox(): NotificationsService {
    if (!this.options.service) throw new Unavailable('the inbox store is not configured');
    return this.options.service;
  }
}

// --- tasks (EP-25.2) ------------------------------------------------------------------------------

@ApiTags('tasks')
@Controller('api/v1/tasks')
export class TasksController {
  constructor(private readonly api: NotificationsApi) {}

  @Post()
  @ApiOperation({ operationId: 'createTask', summary: 'Create a task' })
  async create(@CallerOf() caller: Caller, @Correlation() id: string, @Body() body: unknown) {
    const acting = await this.api.acting(caller, id);
    const input = parseNewTask(objectBody(body));
    return await this.api.tasks.create(acting, input);
  }

  @Get(':id')
  @ApiOperation({ operationId: 'getTask', summary: 'One task' })
  async get(@CallerOf() caller: Caller, @Correlation() cid: string, @Param('id') id: string) {
    return await this.api.tasks.get(await this.api.acting(caller, cid), id);
  }

  @Post(':id/claim')
  @HttpCode(200)
  @ApiOperation({ operationId: 'claimTask', summary: 'Claim a task' })
  async claim(@CallerOf() caller: Caller, @Correlation() cid: string, @Param('id') id: string) {
    return await this.api.tasks.claim(await this.api.acting(caller, cid), id);
  }

  @Post(':id/forward')
  @HttpCode(200)
  @ApiOperation({ operationId: 'forwardTask', summary: 'Forward a task to another assignee' })
  async forward(
    @CallerOf() caller: Caller,
    @Correlation() cid: string,
    @Param('id') id: string,
    @Body() body: unknown,
  ) {
    const acting = await this.api.acting(caller, cid);
    return await this.api.tasks.forward(acting, id, parseAssignee(objectBody(body)));
  }

  @Post(':id/complete')
  @HttpCode(200)
  @ApiOperation({ operationId: 'completeTask', summary: 'Complete a task, with an outcome' })
  async complete(
    @CallerOf() caller: Caller,
    @Correlation() cid: string,
    @Param('id') id: string,
    @Body() body: unknown,
  ) {
    const acting = await this.api.acting(caller, cid);
    const outcome = objectBody(body)['outcome'];
    if (outcome !== undefined && (typeof outcome !== 'string' || outcome.length > 100))
      throw new ValidationError('outcome must be a string of at most 100 characters');
    return await this.api.tasks.complete(acting, id, outcome);
  }

  @Post(':id/cancel')
  @HttpCode(200)
  @ApiOperation({ operationId: 'cancelTask', summary: 'Cancel a task' })
  async cancel(@CallerOf() caller: Caller, @Correlation() cid: string, @Param('id') id: string) {
    return await this.api.tasks.cancel(await this.api.acting(caller, cid), id);
  }
}

// --- messages (EP-25.4) ------------------------------------------------------------------------

@ApiTags('messages')
@Controller('api/v1/messages')
export class MessagesController {
  constructor(private readonly api: NotificationsApi) {}

  @Post()
  @ApiOperation({ operationId: 'sendMessage', summary: 'Send a message' })
  async send(@CallerOf() caller: Caller, @Correlation() cid: string, @Body() body: unknown) {
    const acting = await this.api.acting(caller, cid);
    return await this.api.messages.send(acting, parseNewMessage(objectBody(body)));
  }

  /** The caller's own messages — there is no parameter that names a user. */
  @Get()
  @ApiOperation({ operationId: 'listMessages', summary: "The caller's messages" })
  async list(@CallerOf() caller: Caller, @Query() query: Query) {
    const after = query['after'];
    if (after !== undefined && !isUlid(after))
      throw new ValidationError('after must be a message id');
    const limit = query['limit'];
    if (limit !== undefined && !/^\d+$/.test(limit))
      throw new ValidationError('limit must be a positive integer');
    return await this.api.messages.list(caller, {
      ...(after !== undefined ? { after } : {}),
      ...(limit !== undefined ? { limit: Number(limit) } : {}),
    });
  }
}

// --- notification types (EP-25.5) and a notification's read state -----------------------------

@ApiTags('notifications')
@Controller('api/v1')
export class NotificationsController {
  constructor(private readonly api: NotificationsApi) {}

  /** Every authenticated caller reads the channel's types — what their preferences are about. */
  @Get('notification-types')
  @ApiOperation({
    operationId: 'listNotificationTypes',
    summary: "The channel's notification types",
  })
  async types(@CallerOf() caller: Caller) {
    return { items: await this.api.pipeline.types(caller.channelId) };
  }

  @Put('notification-types/:key')
  @ApiOperation({ operationId: 'putNotificationType', summary: 'Override a notification type' })
  async putType(
    @CallerOf() caller: Caller,
    @Correlation() cid: string,
    @Param('key') key: string,
    @Query() query: Query,
    @Body() body: unknown,
  ) {
    const version = query['version'];
    if (version === undefined || !/^\d+$/.test(version))
      throw new ValidationError('version (the override you read, 0 for the first) is required');
    return await this.api.pipeline.putType(
      await this.api.acting(caller, cid),
      key,
      Number(version),
      objectBody(body),
    );
  }

  @Patch('notifications/:id')
  @HttpCode(204)
  @ApiOperation({
    operationId: 'updateNotification',
    summary: 'Mark a notification read or unread',
  })
  async markRead(@CallerOf() caller: Caller, @Param('id') id: string, @Body() body: unknown) {
    const inbox = this.api.inbox;
    const read = objectBody(body)['read'];
    if (typeof read !== 'boolean') throw new ValidationError('read must be true or false');
    await inbox.markRead(caller, id, read);
  }

  // --- preferences (EP-25.6): the caller's own, no parameter names a user -------------------------

  @Get('preferences')
  @ApiOperation({ operationId: 'getPreferences', summary: "The caller's preferences" })
  async preferences(@CallerOf() caller: Caller) {
    return await this.api.preferences.get(caller);
  }

  @Put('preferences')
  @ApiOperation({ operationId: 'putPreferences', summary: "Replace the caller's preferences" })
  async putPreferences(
    @CallerOf() caller: Caller,
    @Correlation() correlationId: string,
    @Query() query: Query,
    @Body() body: unknown,
  ) {
    const version = query['version'];
    if (version === undefined || !/^\d+$/.test(version))
      throw new ValidationError('version (the preferences you read, 0 for the first) is required');
    return await this.api.preferences.put(
      { ...caller, correlationId },
      Number(version),
      objectBody(body),
    );
  }

  /**
   * The caller's own inbox (notifications.yaml getInbox): any authenticated caller, never anyone
   * else's — there is no parameter that names a user.
   */
  @Get('inbox')
  @ApiOperation({ operationId: 'getInbox', summary: "The caller's inbox" })
  async inbox(@CallerOf() caller: Caller, @Query() query: Query) {
    const inbox = this.api.inbox;
    const overdue = query['overdue'];
    if (overdue !== undefined && overdue !== 'true' && overdue !== 'false')
      throw new ValidationError('overdue must be true or false');
    return await inbox.inbox(caller, { overdue: overdue === 'true' });
  }
}

@Module({})
export class NotificationsModule {
  static forRoot(options: NotificationsAppOptions): DynamicModule {
    return {
      module: NotificationsModule,
      controllers: [TasksController, MessagesController, NotificationsController],
      providers: [{ provide: NOTIFICATIONS_OPTIONS, useValue: options }, NotificationsApi],
    };
  }
}

export async function buildNotificationsApp(
  options: NotificationsAppOptions = {},
): Promise<NestFastifyApplication> {
  return createServiceApp(NotificationsModule.forRoot(options), {
    service: 'notifications',
    // An EMPTY body with a JSON content type is no body, not an error. Fastify's default parser
    // refuses it (FST_ERR_CTP_EMPTY_JSON_BODY), which turned every body-less `POST /…/claim` sent
    // with `content-type: application/json` into a failure — a client that sets the header by
    // default (most do) hit it on the first action with no body.
    lenientJson: true,
    ...(options.health ? { health: options.health } : {}),
    ...(options.metrics ? { metrics: options.metrics } : {}),
    ...(options.tracer ? { tracer: options.tracer } : {}),
    ...(options.onAccessLog ? { onAccessLog: options.onAccessLog } : {}),
    ...(options.accessLogPolicy ? { accessLogPolicy: options.accessLogPolicy } : {}),
    ...(options.onError ? { onError: options.onError } : {}),
  });
}

const TASK_KINDS = new Set(['approve', 'edit', 'review', 'generic']);

/** `POST /tasks`'s body, as notifications.yaml says it is. */
function parseNewTask(body: Record<string, unknown>): NewTask {
  const known = new Set(['assignee', 'assigneeKind', 'kind', 'subjectRef', 'dueAt', 'title']);
  for (const key of Object.keys(body))
    if (!known.has(key)) throw new ValidationError(`unknown field ${key}`);
  const { assignee, assigneeKind } = parseAssignee(body);
  const kind = body['kind'];
  if (kind !== undefined && (typeof kind !== 'string' || !TASK_KINDS.has(kind)))
    throw new ValidationError('kind must be approve, edit, review or generic');
  const ref = body['subjectRef'] as { entityType?: unknown; entityId?: unknown } | undefined;
  if (
    ref !== undefined &&
    (typeof ref !== 'object' ||
      ref === null ||
      typeof ref.entityType !== 'string' ||
      typeof ref.entityId !== 'string' ||
      Object.keys(ref).length !== 2)
  )
    throw new ValidationError('subjectRef must be { entityType, entityId }');
  const dueAt = body['dueAt'];
  if (dueAt !== undefined && (typeof dueAt !== 'string' || Number.isNaN(Date.parse(dueAt))))
    throw new ValidationError('dueAt must be a date-time');
  const title = body['title'];
  if (title !== undefined && (typeof title !== 'string' || title.length > 200))
    throw new ValidationError('title must be a string of at most 200 characters');
  return {
    assignee,
    assigneeKind,
    ...(kind !== undefined ? { kind: kind as NewTask['kind'] & string } : {}),
    ...(ref !== undefined
      ? { subjectRef: { entityType: ref.entityType as string, entityId: ref.entityId as string } }
      : {}),
    ...(dueAt !== undefined ? { dueAt: new Date(dueAt as string).toISOString() } : {}),
    ...(title !== undefined ? { title: title as string } : {}),
  };
}

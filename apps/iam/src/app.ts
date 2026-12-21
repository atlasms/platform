// IAM's HTTP surface: a NestJS module on the shared shell (ADR-0014). Thin: every decision lives in
// IamService and the admin modules, so the controllers are transport only.
// Spec: docs/architecture/services/iam.md · contract: docs/architecture/openapi/iam.yaml
//
// What every service shares (correlation, tracing, golden signals, access log, the problem
// document, the probes, the served OpenAPI document) is `@atlas/service-nest`'s shell. Each
// handler's `operationId` is the stub's; the test `the served document is held to the stub` fails
// when they part.

import {
  Body,
  Controller,
  Delete,
  Get,
  Header,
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
  Req,
  Res,
  UseGuards,
  type CanActivate,
  type DynamicModule,
  type ExecutionContext,
} from '@nestjs/common';
import { ApiOperation, ApiTags } from '@nestjs/swagger';
import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import type { FastifyReply, FastifyRequest } from 'fastify';
import {
  INTERNAL_SIGNATURE_HEADER,
  Unauthorized,
  ValidationError,
  verifyInternal,
  type AccessLogPolicy,
  type AccessRecord,
  type HealthRegistry,
  type Tracer,
} from '@atlas/service-kit';
import { Correlation, createServiceApp } from '@atlas/service-nest';
import { IamAdmin, type AdminCaller } from './admin.ts';
import { parseClientSecretRequest, parseTokenRequest } from './client-secrets.ts';
import { StudioSettings } from './studio-settings.ts';
import { Workspaces } from './workspaces.ts';
import type { IamService } from './service.ts';
import type { KeyRing } from './tokens.ts';

export interface IamAppOptions {
  service: IamService;
  keyRing: KeyRing;
  /** The admin surface (EP-10.4). Built from the service when omitted. */
  admin?: IamAdmin;
  /** The `studio` settings area (EP-30.5). Built from the service when omitted. */
  studioSettings?: StudioSettings;
  /** People's Studio workspaces (EP-30.7). Built from the service's store when omitted. */
  workspaces?: Workspaces;
  health?: HealthRegistry;
  /**
   * Per-request access log (#245). Omit and nothing is logged — this service emitted no access
   * record at all before, so the default must not suddenly triple anyone's log volume.
   *
   * The POLICY decides what is worth a line; see `access-log.ts`. Non-2xx and slow requests are
   * always logged, the rest is sampled and defaults to off, because a fast successful request is
   * already fully described by the golden signals.
   */
  onAccessLog?: (record: AccessRecord) => void;
  accessLogPolicy?: AccessLogPolicy;
  /**
   * Tracer (EP-04.7). Omit and no spans are produced. Unlike the gateway, IAM **adopts** the
   * inbound `traceparent`: the caller is the gateway, which is trusted, and re-deciding sampling
   * here would leave holes in the middle of traces.
   */
  tracer?: Tracer;
  /**
   * The keys a READER signs with (`iam-read-keys`, ADR-0008; EP-25.3): they open the read-only
   * principals route and nothing else. Empty — the default — and that route refuses everyone.
   */
  readKeys?: readonly string[];
  /** A refused internal request, with why — a misconfigured reader, or someone probing. */
  onInternalRefused?: (reason: string, context: { correlationId: string; url: string }) => void;
  /** The clock signatures are judged against. Injected for the suites. */
  now?: () => Date;
}

/** What the controllers use: the options, with the admin modules built from the service. */
interface Resolved extends IamAppOptions {
  admin: IamAdmin;
  studioSettings: StudioSettings;
  workspaces: Workspaces;
}

export const IAM_OPTIONS = Symbol('IamAppOptions');

interface Credentials {
  username?: string;
  password?: string;
}
interface RefreshBody {
  refreshToken?: string;
  allSessions?: boolean;
}

type HeaderMap = Record<string, string | string[] | undefined>;
type Q = Record<string, string | undefined>;

/**
 * The administering caller: the gateway-established header, never a re-parsed JWT. The channel is
 * optional here, unlike every other service: a platform administrator acts across channels.
 */
function adminCallerOf(headers: HeaderMap, correlationId: string): AdminCaller {
  const userId = headers['x-atlas-user'];
  if (typeof userId !== 'string' || userId === '')
    throw new Unauthorized('no authenticated subject');
  const channelId = headers['x-atlas-channel'];
  return {
    userId,
    ...(typeof channelId === 'string' && channelId !== '' ? { channelId } : {}),
    correlationId,
  };
}

/** Behind the gateway the client address is the first x-forwarded-for entry; else the socket's. */
const clientIp = (req: FastifyRequest): string | undefined => {
  const forwarded = req.headers['x-forwarded-for'];
  return typeof forwarded === 'string' ? (forwarded.split(',')[0]?.trim() ?? req.ip) : req.ip;
};

const objectBody = (body: unknown): Record<string, unknown> => {
  if (typeof body !== 'object' || body === null || Array.isArray(body)) {
    throw new ValidationError('body must be an object');
  }
  return body as Record<string, unknown>;
};

const str = (v: unknown, name: string, required = false): string | undefined => {
  if (v === undefined || v === null) {
    if (required) throw new ValidationError(`${name} is required`);
    return undefined;
  }
  if (typeof v !== 'string') throw new ValidationError(`${name} must be a string`);
  return v;
};

const versionOf = (query: { version?: string }): number | undefined => {
  const { version } = query;
  if (version === undefined) return undefined;
  if (!/^[1-9]\d{0,9}$/.test(version))
    throw new ValidationError('version must be a positive integer');
  return Number(version);
};

const groupInput = (b: Record<string, unknown>) => {
  const channelId = b['channelId'];
  if (channelId !== undefined && channelId !== null && typeof channelId !== 'string') {
    throw new ValidationError('channelId must be a string or null');
  }
  const roleIds = b['roleIds'];
  if (
    roleIds !== undefined &&
    (!Array.isArray(roleIds) || !roleIds.every((r) => typeof r === 'string'))
  ) {
    throw new ValidationError('roleIds must be an array of strings');
  }
  return {
    ...(channelId !== undefined ? { channelId: channelId as string | null } : {}),
    ...(b['name'] !== undefined ? { name: str(b['name'], 'name') as string } : {}),
    ...(b['description'] !== undefined
      ? { description: str(b['description'], 'description') as string }
      : {}),
    ...(b['rules'] !== undefined ? { rules: b['rules'] as never } : {}),
    ...(roleIds !== undefined ? { roleIds: roleIds as string[] } : {}),
  };
};

/** The options, as one provider every controller and the guard read. */
@Injectable()
export class IamApi {
  readonly options: Resolved;

  constructor(@Inject(IAM_OPTIONS) options: Resolved) {
    this.options = options;
  }

  get service(): IamService {
    return this.options.service;
  }
  get admin(): IamAdmin {
    return this.options.admin;
  }
}

/**
 * The internal read (ADR-0008; EP-25.3): signed with a READ key that opens this route alone; the
 * gateway never routes `/internal/`. A refusal is a bare 401 — which check failed is the log's.
 */
@Injectable()
export class ReadKeyGuard implements CanActivate {
  constructor(private readonly api: IamApi) {}

  canActivate(context: ExecutionContext): boolean {
    const req = context.switchToHttp().getRequest<FastifyRequest>();
    const { readKeys, onInternalRefused, now } = this.api.options;
    const signature = req.headers[INTERNAL_SIGNATURE_HEADER];
    const verdict = verifyInternal(
      readKeys ?? [],
      { method: 'GET', path: req.url, body: '' },
      typeof signature === 'string' ? signature : undefined,
      (now ?? (() => new Date()))(),
    );
    if (!verdict.ok) {
      onInternalRefused?.(verdict.reason, { correlationId: req.correlationId, url: req.url });
      throw new Unauthorized('not an internal request');
    }
    return true;
  }
}

// --- authentication: public, before any token exists ------------------------------------------

@ApiTags('auth')
@Controller()
export class AuthController {
  constructor(private readonly api: IamApi) {}

  /** Public: services fetch this to verify tokens locally, so it must never require a token. */
  @Get('.well-known/jwks.json')
  @Header('cache-control', 'public, max-age=300')
  @ApiOperation({ operationId: 'getJwks', summary: "IAM's public signing keys" })
  async jwks() {
    return await this.api.options.keyRing.jwks();
  }

  @Post('auth/login')
  @HttpCode(200)
  @ApiOperation({ operationId: 'login', summary: 'Sign in with a username and password' })
  async login(@Req() req: FastifyRequest, @Body() body: unknown) {
    const { username, password } = (body ?? {}) as Credentials;
    if (typeof username !== 'string' || typeof password !== 'string') {
      throw new Unauthorized('invalid username or password');
    }
    const ip = clientIp(req);
    const ua = req.headers['user-agent'];
    return await this.api.service.login(username, password, {
      ...(ip !== undefined ? { ip } : {}),
      ...(typeof ua === 'string' ? { userAgent: ua } : {}),
    });
  }

  /** ADR-0013: a service principal's token. A malformed body is a 422; every refusal a 401. */
  @Post('auth/token')
  @HttpCode(200)
  @ApiOperation({ operationId: 'serviceToken', summary: "A service principal's access token" })
  async token(@Req() req: FastifyRequest, @Body() body: unknown) {
    const { clientId, clientSecret, channelId } = parseTokenRequest(body);
    const ip = clientIp(req);
    return await this.api.service.serviceToken(clientId, clientSecret, channelId, {
      ...(ip !== undefined ? { ip } : {}),
    });
  }

  @Post('auth/refresh')
  @HttpCode(200)
  @ApiOperation({
    operationId: 'refresh',
    summary: 'Rotate a refresh token for a new access token',
  })
  async refresh(@Body() body: unknown) {
    const { refreshToken } = (body ?? {}) as RefreshBody;
    if (typeof refreshToken !== 'string') throw new Unauthorized('refreshToken is required');
    return await this.api.service.refresh(refreshToken);
  }

  /**
   * EP-30.4 (studio-frontend §3a, decided 2026-12-05): move the session to another channel — a
   * refresh whose new access token is for `channelId`, only where the person holds a grant. A
   * refusal (403, 422) consumes nothing: the refresh token still works.
   */
  @Post('auth/channel')
  @HttpCode(200)
  @ApiOperation({ operationId: 'switchChannel', summary: 'Move the session to another channel' })
  async channel(@Body() body: unknown) {
    const { refreshToken, channelId } = (body ?? {}) as RefreshBody & { channelId?: unknown };
    if (typeof refreshToken !== 'string') throw new Unauthorized('refreshToken is required');
    return await this.api.service.switchChannel(refreshToken, channelId);
  }

  /** Always 204: telling a caller whether the token existed is an oracle. */
  @Post('auth/logout')
  @HttpCode(204)
  @ApiOperation({ operationId: 'logout', summary: 'End a session, or all of them' })
  async logout(@Body() body: unknown): Promise<void> {
    const { refreshToken, allSessions } = (body ?? {}) as RefreshBody;
    if (typeof refreshToken === 'string') {
      await this.api.service.logout(refreshToken, {
        ...(allSessions === true ? { allSessions: true } : {}),
      });
    }
  }
}

// --- internal (ADR-0008) ---------------------------------------------------------------------------
//
// Who a user is as an addressee (EP-25.3): Notifications resolves a task offered to a group or a
// role when an inbox is read. Authority is the user named — the answer says only their groups and
// roles.

@ApiTags('internal')
@UseGuards(ReadKeyGuard)
@Controller('internal/v1')
export class InternalController {
  constructor(private readonly api: IamApi) {}

  @Get('users/:id/principals')
  @ApiOperation({
    operationId: 'userPrincipals',
    summary: "A user's groups and roles, as an addressee",
  })
  async principals(@Param('id') id: string) {
    return await this.api.service.principals(id);
  }
}

// --- administration (EP-10.4) ----------------------------------------------------------------------
//
// Behind the gateway. Every decision is the admin module's; these routes parse, call, and answer.

@ApiTags('users')
@Controller('api/v1/users')
export class UsersController {
  constructor(private readonly api: IamApi) {}

  @Get()
  @ApiOperation({ operationId: 'listUsers', summary: 'Users' })
  async list(@Headers() h: HeaderMap, @Correlation() cid: string, @Query() query: Q) {
    const caller = adminCallerOf(h, cid);
    return await this.api.admin.listUsers(caller, {
      ...(query['channelId'] !== undefined ? { channelId: query['channelId'] } : {}),
      ...(query['after'] !== undefined ? { after: query['after'] } : {}),
      ...(query['limit'] !== undefined ? { limit: Number(query['limit']) } : {}),
    });
  }

  @Post()
  @ApiOperation({ operationId: 'createUser', summary: 'Create a user or a service principal' })
  async create(@Headers() h: HeaderMap, @Correlation() cid: string, @Body() raw: unknown) {
    const caller = adminCallerOf(h, cid);
    const b = objectBody(raw);
    const channelId = b['channelId'];
    if (channelId !== undefined && channelId !== null && typeof channelId !== 'string') {
      throw new ValidationError('channelId must be a string or null');
    }
    const state = str(b['state'], 'state');
    if (state !== undefined && state !== 'active' && state !== 'invited') {
      throw new ValidationError('state must be active or invited');
    }
    const kind = str(b['kind'], 'kind');
    if (kind !== undefined && kind !== 'user' && kind !== 'service') {
      throw new ValidationError('kind must be user or service');
    }
    return await this.api.admin.createUser(caller, {
      username: str(b['username'], 'username', true) as string,
      ...(kind !== undefined ? { kind } : {}),
      ...(b['password'] !== undefined
        ? { password: str(b['password'], 'password') as string }
        : {}),
      ...(b['name'] !== undefined ? { name: str(b['name'], 'name') as string } : {}),
      ...(channelId !== undefined ? { channelId: channelId as string | null } : {}),
      ...(state !== undefined ? { state } : {}),
    });
  }

  // --- the caller's own workspace (EP-30.7): no permission, nobody else's. Static paths, so `me`
  // is never read as a user id.

  @Get('me/workspace')
  @ApiOperation({ operationId: 'getMyWorkspace', summary: "The caller's Studio workspace" })
  async workspace(@Headers() h: HeaderMap, @Correlation() cid: string) {
    return await this.api.options.workspaces.get(adminCallerOf(h, cid));
  }

  @Put('me/workspace')
  @ApiOperation({ operationId: 'putMyWorkspace', summary: "Save the caller's Studio workspace" })
  async putWorkspace(
    @Headers() h: HeaderMap,
    @Correlation() cid: string,
    @Query() query: { version?: string },
    @Body() body: unknown,
  ) {
    const caller = adminCallerOf(h, cid);
    const { version } = query;
    if (version === undefined || !/^(0|[1-9]\d{0,9})$/.test(version)) {
      throw new ValidationError('version is required: 0 for a first save, else the one read');
    }
    return await this.api.options.workspaces.put(caller, body, Number(version));
  }

  @Get(':id')
  @ApiOperation({ operationId: 'getUser', summary: 'One user' })
  async get(@Headers() h: HeaderMap, @Correlation() cid: string, @Param('id') id: string) {
    return await this.api.admin.getUser(adminCallerOf(h, cid), id);
  }

  @Patch(':id')
  @ApiOperation({ operationId: 'updateUser', summary: "Change a user's name, state or password" })
  async update(
    @Headers() h: HeaderMap,
    @Correlation() cid: string,
    @Param('id') id: string,
    @Body() raw: unknown,
  ) {
    const caller = adminCallerOf(h, cid);
    const b = objectBody(raw);
    const state = str(b['state'], 'state');
    if (state !== undefined && state !== 'active' && state !== 'disabled') {
      throw new ValidationError('state must be active or disabled');
    }
    return await this.api.admin.updateUser(caller, id, {
      ...(b['name'] !== undefined ? { name: str(b['name'], 'name') as string } : {}),
      ...(state !== undefined ? { state } : {}),
      ...(b['password'] !== undefined
        ? { password: str(b['password'], 'password') as string }
        : {}),
    });
  }

  /**
   * The compiled policy. `me` is the caller; anyone else needs user:admin in the user's channel.
   * Cached against permVersion by every consumer, so it carries a validator.
   */
  @Get(':id/effective-permissions')
  @ApiOperation({ operationId: 'getEffectivePermissions', summary: "A user's compiled policy" })
  async effective(
    @Headers() h: HeaderMap,
    @Correlation() cid: string,
    @Param('id') raw: string,
    @Res({ passthrough: true }) reply: FastifyReply,
  ) {
    const caller = adminCallerOf(h, cid);
    const id = raw === 'me' ? caller.userId : raw;
    const policy = await this.api.admin.effectivePolicyOf(caller, id);
    void reply.header('etag', `W/"pv-${policy.permVersion}"`);
    return policy;
  }

  // ADR-0013: a service principal's client secrets. The issue answer is the one that carries a
  // secret: no cache, no proxy, no browser may keep it.

  @Get(':id/client-secrets')
  @ApiOperation({ operationId: 'listClientSecrets', summary: "A service principal's secrets" })
  async secrets(@Headers() h: HeaderMap, @Correlation() cid: string, @Param('id') id: string) {
    return await this.api.admin.listClientSecrets(adminCallerOf(h, cid), id);
  }

  @Post(':id/client-secrets')
  @Header('cache-control', 'no-store')
  @ApiOperation({ operationId: 'issueClientSecret', summary: 'Issue a client secret, shown once' })
  async issueSecret(
    @Headers() h: HeaderMap,
    @Correlation() cid: string,
    @Param('id') id: string,
    @Body() body: unknown,
  ) {
    const caller = adminCallerOf(h, cid);
    return await this.api.admin.issueClientSecret(caller, id, parseClientSecretRequest(body));
  }

  @Post(':id/client-secrets/:secretId/revoke')
  @HttpCode(200)
  @ApiOperation({ operationId: 'revokeClientSecret', summary: 'Revoke a client secret' })
  async revokeSecret(
    @Headers() h: HeaderMap,
    @Correlation() cid: string,
    @Param('id') id: string,
    @Param('secretId') secretId: string,
  ) {
    return await this.api.admin.revokeClientSecret(adminCallerOf(h, cid), id, secretId);
  }

  @Get(':id/assignments')
  @ApiOperation({ operationId: 'listAssignments', summary: "A user's assignments" })
  async assignments(@Headers() h: HeaderMap, @Correlation() cid: string, @Param('id') id: string) {
    return await this.api.admin.listAssignments(adminCallerOf(h, cid), id);
  }

  @Post(':id/assignments')
  @ApiOperation({ operationId: 'createAssignment', summary: 'Assign a role or a rule' })
  async assign(
    @Headers() h: HeaderMap,
    @Correlation() cid: string,
    @Param('id') id: string,
    @Body() raw: unknown,
  ) {
    const caller = adminCallerOf(h, cid);
    const b = objectBody(raw);
    if (b['roleId'] !== undefined) {
      return await this.api.admin.createAssignment(caller, id, {
        roleId: str(b['roleId'], 'roleId') as string,
      });
    }
    if (b['rule'] !== undefined) {
      return await this.api.admin.createAssignment(caller, id, { rule: b['rule'] as never });
    }
    throw new ValidationError('an assignment names a roleId or carries a rule');
  }

  @Delete(':id/assignments/:assignmentId')
  @HttpCode(204)
  @ApiOperation({ operationId: 'deleteAssignment', summary: 'Remove an assignment' })
  async unassign(
    @Headers() h: HeaderMap,
    @Correlation() cid: string,
    @Param('id') id: string,
    @Param('assignmentId') assignmentId: string,
  ): Promise<void> {
    await this.api.admin.deleteAssignment(adminCallerOf(h, cid), id, assignmentId);
  }
}

@ApiTags('groups')
@Controller('api/v1/groups')
export class GroupsController {
  constructor(private readonly api: IamApi) {}

  @Get()
  @ApiOperation({ operationId: 'listGroups', summary: 'Groups' })
  async list(@Headers() h: HeaderMap, @Correlation() cid: string, @Query() query: Q) {
    const caller = adminCallerOf(h, cid);
    return await this.api.admin.listGroups(caller, {
      ...(query['channelId'] !== undefined ? { channelId: query['channelId'] } : {}),
    });
  }

  @Post()
  @ApiOperation({ operationId: 'createGroup', summary: 'Create a group' })
  async create(@Headers() h: HeaderMap, @Correlation() cid: string, @Body() body: unknown) {
    const caller = adminCallerOf(h, cid);
    return await this.api.admin.createGroup(caller, groupInput(objectBody(body)));
  }

  @Get(':id')
  @ApiOperation({ operationId: 'getGroup', summary: 'One group' })
  async get(@Headers() h: HeaderMap, @Correlation() cid: string, @Param('id') id: string) {
    return await this.api.admin.getGroup(adminCallerOf(h, cid), id);
  }

  @Patch(':id')
  @ApiOperation({ operationId: 'updateGroup', summary: 'Change a group' })
  async update(
    @Headers() h: HeaderMap,
    @Correlation() cid: string,
    @Param('id') id: string,
    @Body() body: unknown,
  ) {
    const caller = adminCallerOf(h, cid);
    return await this.api.admin.updateGroup(caller, id, groupInput(objectBody(body)));
  }

  @Delete(':id')
  @HttpCode(204)
  @ApiOperation({ operationId: 'deleteGroup', summary: 'Delete a group' })
  async remove(
    @Headers() h: HeaderMap,
    @Correlation() cid: string,
    @Param('id') id: string,
  ): Promise<void> {
    await this.api.admin.deleteGroup(adminCallerOf(h, cid), id);
  }

  @Get(':id/members')
  @ApiOperation({ operationId: 'listGroupMembers', summary: "A group's members" })
  async members(@Headers() h: HeaderMap, @Correlation() cid: string, @Param('id') id: string) {
    return await this.api.admin.listMembers(adminCallerOf(h, cid), id);
  }

  @Post(':id/members')
  @HttpCode(204)
  @ApiOperation({ operationId: 'addGroupMember', summary: 'Add a member' })
  async addMember(
    @Headers() h: HeaderMap,
    @Correlation() cid: string,
    @Param('id') id: string,
    @Body() body: unknown,
  ): Promise<void> {
    const caller = adminCallerOf(h, cid);
    await this.api.admin.addMember(
      caller,
      id,
      str(objectBody(body)['userId'], 'userId', true) as string,
    );
  }

  @Delete(':id/members')
  @HttpCode(204)
  @ApiOperation({ operationId: 'removeGroupMember', summary: 'Remove a member' })
  async removeMember(
    @Headers() h: HeaderMap,
    @Correlation() cid: string,
    @Param('id') id: string,
    @Query() query: Q,
  ): Promise<void> {
    const caller = adminCallerOf(h, cid);
    const userId = query['userId'];
    if (userId === undefined || userId === '') throw new ValidationError('userId is required');
    await this.api.admin.removeMember(caller, id, userId);
  }
}

@ApiTags('roles')
@Controller('api/v1/roles')
export class RolesController {
  constructor(private readonly api: IamApi) {}

  @Get()
  @ApiOperation({ operationId: 'listRoles', summary: 'Roles' })
  async list(@Headers() h: HeaderMap, @Correlation() cid: string, @Query() query: Q) {
    const caller = adminCallerOf(h, cid);
    return await this.api.admin.listRoles(caller, {
      ...(query['channelId'] !== undefined ? { channelId: query['channelId'] } : {}),
    });
  }

  @Post()
  @ApiOperation({ operationId: 'createRole', summary: 'Create a role' })
  async create(@Headers() h: HeaderMap, @Correlation() cid: string, @Body() body: unknown) {
    const caller = adminCallerOf(h, cid);
    const b = objectBody(body);
    return await this.api.admin.createRole(caller, {
      ...groupInput(b),
      ...(b['id'] !== undefined ? { id: str(b['id'], 'id') as string } : {}),
    });
  }

  @Get(':id')
  @ApiOperation({ operationId: 'getRole', summary: 'One role' })
  async get(@Headers() h: HeaderMap, @Correlation() cid: string, @Param('id') id: string) {
    return await this.api.admin.getRole(adminCallerOf(h, cid), id);
  }

  @Patch(':id')
  @ApiOperation({ operationId: 'updateRole', summary: 'Change a role' })
  async update(
    @Headers() h: HeaderMap,
    @Correlation() cid: string,
    @Param('id') id: string,
    @Body() body: unknown,
  ) {
    const caller = adminCallerOf(h, cid);
    return await this.api.admin.updateRole(caller, id, groupInput(objectBody(body)));
  }

  @Delete(':id')
  @HttpCode(204)
  @ApiOperation({ operationId: 'deleteRole', summary: 'Delete a role' })
  async remove(
    @Headers() h: HeaderMap,
    @Correlation() cid: string,
    @Param('id') id: string,
  ): Promise<void> {
    await this.api.admin.deleteRole(adminCallerOf(h, cid), id);
  }

  @Get(':id/holders')
  @ApiOperation({ operationId: 'listRoleHolders', summary: 'Who holds a role' })
  async holders(@Headers() h: HeaderMap, @Correlation() cid: string, @Param('id') id: string) {
    return await this.api.admin.roleHolders(adminCallerOf(h, cid), id);
  }
}

// --- settings (EP-33.2's machinery, EP-30.5): `/settings/studio`, routed to IAM ---------------
// Open to read — every value is presentation Studio needs at sign-in — and written as any area.

@ApiTags('settings')
@Controller('api/v1/settings/studio')
export class StudioSettingsController {
  constructor(private readonly api: IamApi) {}

  @Get()
  @ApiOperation({ operationId: 'getStudioSettings', summary: "Studio's settings" })
  async view(@Headers() h: HeaderMap, @Correlation() cid: string) {
    return await this.api.options.studioSettings.view(adminCallerOf(h, cid));
  }

  @Put(':key')
  @ApiOperation({ operationId: 'putStudioSetting', summary: 'Set a Studio setting at a level' })
  async put(
    @Headers() h: HeaderMap,
    @Correlation() cid: string,
    @Param('key') key: string,
    @Query() query: { version?: string },
    @Body() body: unknown,
  ) {
    const caller = adminCallerOf(h, cid);
    return await this.api.options.studioSettings.put(
      caller,
      key,
      objectBody(body),
      versionOf(query),
    );
  }

  @Delete(':key')
  @ApiOperation({ operationId: 'resetStudioSetting', summary: 'Reset a Studio setting at a level' })
  async reset(
    @Headers() h: HeaderMap,
    @Correlation() cid: string,
    @Param('key') key: string,
    @Query() query: { level?: string; version?: string },
  ) {
    const caller = adminCallerOf(h, cid);
    const { level } = query;
    if (level === undefined) throw new ValidationError('level is required');
    return await this.api.options.studioSettings.reset(caller, key, level, versionOf(query));
  }
}

@Module({})
export class IamModule {
  static forRoot(options: Resolved): DynamicModule {
    return {
      module: IamModule,
      controllers: [
        AuthController,
        InternalController,
        UsersController,
        GroupsController,
        RolesController,
        StudioSettingsController,
      ],
      providers: [{ provide: IAM_OPTIONS, useValue: options }, IamApi],
    };
  }
}

export async function buildIamApp(options: IamAppOptions): Promise<NestFastifyApplication> {
  const { service } = options;
  const resolved: Resolved = {
    ...options,
    admin: options.admin ?? new IamAdmin({ service, store: service.store }),
    studioSettings: options.studioSettings ?? new StudioSettings({ service, store: service.store }),
    workspaces: options.workspaces ?? new Workspaces({ store: service.store }),
  };
  return createServiceApp(IamModule.forRoot(resolved), {
    service: 'iam',
    // The service's registry, not one of the app's own: IamService records the auth counters (#205)
    // and /metrics has to expose the SAME registry or half the signals would be unscrapeable.
    metrics: service.metrics,
    // An EMPTY body with a JSON content type is no body (undefined), as it always was here.
    lenientJson: true,
    emptyJsonBody: 'none',
    ...(options.health ? { health: options.health } : {}),
    ...(options.tracer ? { tracer: options.tracer } : {}),
    ...(options.onAccessLog ? { onAccessLog: options.onAccessLog } : {}),
    ...(options.accessLogPolicy ? { accessLogPolicy: options.accessLogPolicy } : {}),
  });
}

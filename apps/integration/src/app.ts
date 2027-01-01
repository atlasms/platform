// The Integration service's HTTP surface: a NestJS module on the shared shell (ADR-0014).
//
// `buildIntegrationApp` builds the application with everything injected — no globals, no
// environment — so a test constructs one in memory and drives it with `app.inject()`. `main.ts` is
// the only place that reads config and talks to real infrastructure.
//
// What every service shares (correlation, tracing, golden signals, access log, the problem
// document, the probes, the served OpenAPI document) is `@atlas/service-nest`'s shell. What this
// service does is `IntegrationService` (service.ts); the controllers below parse each request and
// hand it over.
//
// Contracts first (AGENTS.md §5.1): the OpenAPI stub in
// docs/architecture/openapi/integration-feeds.yaml is written BEFORE or WITH a route, and each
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
  Post,
  Put,
  Query,
  Req,
  Res,
  type DynamicModule,
} from '@nestjs/common';
import { ApiOperation, ApiTags } from '@nestjs/swagger';
import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import type { FastifyReply, FastifyRequest } from 'fastify';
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
import {
  callerOf,
  Correlation,
  createServiceApp,
  INTERNAL_HEADERS as SHELL_HEADERS,
} from '@atlas/service-nest';
import {
  parseInboundFeedInput,
  parseInboundFeedReplace,
  parsePreviewRequest,
  PREVIEW_ITEMS,
} from './feed.ts';
import { DELIVERY_STATUSES, type DeliveryStatus } from './run.ts';
import { RECEIPT_KINDS, type ReceiptKind } from './receipt.ts';
import { parseWebTargetInput, parseWebTargetReplace } from './web-target.ts';
import { PUBLICATION_STATES, type PublicationState } from './web.ts';
import { parseKeyRequest, parseOutboundFeedInput, parseOutboundFeedReplace } from './outbound.ts';
import type { IntegrationService, ServiceCaller } from './service.ts';

// The caller, as the gateway established them: the shell's, re-exported because tests and the
// service's public surface have always reached them from here.
export { callerOf, type Caller } from '@atlas/service-nest';

/** Header names the gateway establishes and this service trusts. It never sees a token. */
export const INTERNAL_HEADERS = {
  ...SHELL_HEADERS,
  /** EP-37.5: the outbound feed key the gateway forwards from a partner's bearer, on `/pub/` only. */
  feedKey: 'x-atlas-feed-key',
} as const;

export interface IntegrationAppOptions {
  /** What the routes call. */
  service: IntegrationService;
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
export const INTEGRATION_OPTIONS = Symbol('IntegrationAppOptions');

type HeaderMap = Record<string, string | string[] | undefined>;

/** `?limit=` as a whole number from 1 to `max`. `\d`, not `d`: a `d` made ?limit=50 a 422 (#631). */
const limitOf = (limit: string | undefined, max: number): number | undefined => {
  if (limit === undefined) return undefined;
  if (!/^[1-9]\d{0,2}$/.test(limit) || Number(limit) > max) {
    throw new ValidationError(`limit must be a whole number from 1 to ${max}`);
  }
  return Number(limit);
};

/**
 * The service, and the caller resolved for it.
 *
 * The gateway authenticated; this service authorizes, with the caller's compiled policy. Every
 * user-facing route resolves the caller FIRST, before it reads its query or body, as it always has.
 */
@Injectable()
export class IntegrationApi {
  readonly service: IntegrationService;
  private readonly policyFor: IntegrationAppOptions['policyFor'];

  constructor(@Inject(INTEGRATION_OPTIONS) options: IntegrationAppOptions) {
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

/** Who the gateway says is calling: the scaffold's identity probe, outside the contract. */
@ApiTags('integration')
@Controller('api/v1/integration')
export class WhoamiController {
  @Get('whoami')
  whoami(@Headers() h: HeaderMap) {
    return { service: 'integration', ...callerOf(h) };
  }
}

// --- the pull endpoint (EP-37.5; §13.11): a PARTNER, not a user — the feed key is the credential --

@ApiTags('pub')
@Controller('pub')
export class PubController {
  constructor(private readonly api: IntegrationApi) {}

  /**
   * The reply is written by hand (`@Res()`): its type and cache policy are the feed's. A refusal is
   * the shell's problem document, with the `WWW-Authenticate` challenge a 401 owes a bearer client.
   * Fastify answers HEAD from this GET route; the receipt says which was asked (§13.15).
   */
  @Get(':slug')
  @ApiOperation({ operationId: 'pullFeed', summary: 'A partner pulls a feed with its key' })
  async pull(
    @Req() req: FastifyRequest,
    @Res() reply: FastifyReply,
    @Param('slug') slug: string,
    @Query() query: { from?: string; to?: string },
  ) {
    try {
      const key = req.headers[INTERNAL_HEADERS.feedKey];
      const { from, to } = query;
      const out = await this.api.service.pull(
        slug,
        typeof key === 'string' ? key : undefined,
        { ...(from !== undefined ? { from } : {}), ...(to !== undefined ? { to } : {}) },
        { method: req.method === 'HEAD' ? 'HEAD' : 'GET', correlationId: req.correlationId },
      );
      // Private: a partner's copy, never a shared cache's — the key opened it. How long, the kind
      // decides: an EPG for a minute, a launcher's now/next for seconds (§13.16).
      return reply
        .code(200)
        .header('cache-control', out.cacheControl)
        .type(out.contentType)
        .send(out.body);
    } catch (err) {
      if ((err as { status?: unknown } | null)?.status === 401) {
        void reply.header('www-authenticate', 'Bearer realm="atlas-pub"');
      }
      throw err;
    }
  }
}

// --- the inbound feed registry (EP-32.1; §13.1), its runs (EP-32.4) and delivery log (EP-32.6) ----

@ApiTags('feeds')
@Controller('api/v1/feeds')
export class InboundFeedsController {
  constructor(private readonly api: IntegrationApi) {}

  @Get('in')
  @ApiOperation({ operationId: 'listInboundFeeds', summary: 'Inbound feeds' })
  async list(@Headers() h: HeaderMap, @Correlation() cid: string) {
    return await this.api.service.listInboundFeeds(await this.api.caller(h, cid));
  }

  @Post('in')
  @ApiOperation({ operationId: 'createInboundFeed', summary: 'Define an inbound feed' })
  async create(@Headers() h: HeaderMap, @Correlation() cid: string, @Body() body: unknown) {
    const caller = await this.api.caller(h, cid);
    return await this.api.service.createInboundFeed(caller, parseInboundFeedInput(body));
  }

  @Post('in/preview')
  @HttpCode(200)
  @ApiOperation({ operationId: 'previewInboundMapping', summary: 'Preview a mapping' })
  async preview(@Headers() h: HeaderMap, @Correlation() cid: string, @Body() body: unknown) {
    const caller = await this.api.caller(h, cid);
    return await this.api.service.previewMapping(caller, parsePreviewRequest(body), PREVIEW_ITEMS);
  }

  // Before `in/:id`, which would take it for a feed's id.
  @Get('in/templates')
  @ApiOperation({ operationId: 'listFeedTemplates', summary: 'The ready-made mappings' })
  async templates(@Headers() h: HeaderMap, @Correlation() cid: string) {
    return this.api.service.feedTemplates(await this.api.caller(h, cid));
  }

  @Get('in/:id')
  @ApiOperation({ operationId: 'getInboundFeed', summary: 'One inbound feed' })
  async get(@Headers() h: HeaderMap, @Correlation() cid: string, @Param('id') id: string) {
    return await this.api.service.getInboundFeed(await this.api.caller(h, cid), id);
  }

  @Put('in/:id')
  @ApiOperation({ operationId: 'replaceInboundFeed', summary: 'Replace an inbound feed' })
  async replace(
    @Headers() h: HeaderMap,
    @Correlation() cid: string,
    @Param('id') id: string,
    @Body() body: unknown,
  ) {
    const caller = await this.api.caller(h, cid);
    return await this.api.service.replaceInboundFeed(caller, id, parseInboundFeedReplace(body));
  }

  @Post(':id/run')
  @HttpCode(202)
  @ApiOperation({ operationId: 'runFeed', summary: 'Run an inbound feed now' })
  async run(@Headers() h: HeaderMap, @Correlation() cid: string, @Param('id') id: string) {
    return await this.api.service.requestRun(await this.api.caller(h, cid), id);
  }

  @Get(':id/runs')
  @ApiOperation({ operationId: 'listFeedRuns', summary: "An inbound feed's runs" })
  async runs(
    @Headers() h: HeaderMap,
    @Correlation() cid: string,
    @Param('id') id: string,
    @Query() query: { limit?: string },
  ) {
    const caller = await this.api.caller(h, cid);
    return await this.api.service.listRuns(caller, id, limitOf(query.limit, 100) ?? 20);
  }

  @Get(':id/deliveries')
  @ApiOperation({ operationId: 'getFeedDeliveries', summary: "An inbound feed's delivery log" })
  async deliveries(
    @Headers() h: HeaderMap,
    @Correlation() cid: string,
    @Param('id') id: string,
    @Query() query: { limit?: string; status?: string; runId?: string; cursor?: string },
  ) {
    const caller = await this.api.caller(h, cid);
    const { status, runId, cursor } = query;
    const limit = limitOf(query.limit, 200);
    if (status !== undefined && !(DELIVERY_STATUSES as readonly string[]).includes(status)) {
      throw new ValidationError(`status must be one of ${DELIVERY_STATUSES.join(', ')}`);
    }
    if (runId !== undefined && !isUlid(runId)) throw new ValidationError('runId must be a run id');
    return await this.api.service.listDeliveries(caller, id, {
      limit: limit ?? 50,
      ...(status !== undefined ? { status: status as DeliveryStatus } : {}),
      ...(runId !== undefined ? { runId } : {}),
      ...(cursor !== undefined ? { cursor } : {}),
    });
  }
}

// --- the outbound feed registry, its keys (EP-37.4; §13.8), push (EP-37.6) and receipts (EP-37.7) --

@ApiTags('feeds')
@Controller('api/v1/feeds/out')
export class OutboundFeedsController {
  constructor(private readonly api: IntegrationApi) {}

  @Get()
  @ApiOperation({ operationId: 'listOutboundFeeds', summary: 'Outbound feeds' })
  async list(@Headers() h: HeaderMap, @Correlation() cid: string) {
    return await this.api.service.listOutboundFeeds(await this.api.caller(h, cid));
  }

  @Post()
  @ApiOperation({ operationId: 'createOutboundFeed', summary: 'Define an outbound feed' })
  async create(@Headers() h: HeaderMap, @Correlation() cid: string, @Body() body: unknown) {
    const caller = await this.api.caller(h, cid);
    return await this.api.service.createOutboundFeed(caller, parseOutboundFeedInput(body));
  }

  @Get(':id')
  @ApiOperation({ operationId: 'getOutboundFeed', summary: 'One outbound feed' })
  async get(@Headers() h: HeaderMap, @Correlation() cid: string, @Param('id') id: string) {
    return await this.api.service.getOutboundFeed(await this.api.caller(h, cid), id);
  }

  @Put(':id')
  @ApiOperation({ operationId: 'replaceOutboundFeed', summary: 'Replace an outbound feed' })
  async replace(
    @Headers() h: HeaderMap,
    @Correlation() cid: string,
    @Param('id') id: string,
    @Body() body: unknown,
  ) {
    const caller = await this.api.caller(h, cid);
    return await this.api.service.replaceOutboundFeed(caller, id, parseOutboundFeedReplace(body));
  }

  @Get(':id/push')
  @ApiOperation({ operationId: 'getPushState', summary: "A feed's push state" })
  async pushState(@Headers() h: HeaderMap, @Correlation() cid: string, @Param('id') id: string) {
    return await this.api.service.getPushState(await this.api.caller(h, cid), id);
  }

  @Post(':id/push')
  @HttpCode(202)
  @ApiOperation({ operationId: 'pushNow', summary: 'Push the feed now' })
  async pushNow(@Headers() h: HeaderMap, @Correlation() cid: string, @Param('id') id: string) {
    return await this.api.service.requestPush(await this.api.caller(h, cid), id);
  }

  /** The signing secret, shown once: no cache, no proxy, no browser may keep it. */
  @Post(':id/push/secret')
  @Header('cache-control', 'no-store')
  @ApiOperation({ operationId: 'issuePushSecret', summary: "Issue the feed's push signing secret" })
  async pushSecret(@Headers() h: HeaderMap, @Correlation() cid: string, @Param('id') id: string) {
    return await this.api.service.issuePushSecret(await this.api.caller(h, cid), id);
  }

  /** The feed's delivery receipts — `feed:admin`, as its keys are (§13.15). */
  @Get(':id/deliveries')
  @ApiOperation({ operationId: 'listFeedReceipts', summary: "An outbound feed's receipts" })
  async receipts(
    @Headers() h: HeaderMap,
    @Correlation() cid: string,
    @Param('id') id: string,
    @Query() query: { limit?: string; kind?: string; keyId?: string; cursor?: string },
  ) {
    const caller = await this.api.caller(h, cid);
    const { kind, keyId, cursor } = query;
    const limit = limitOf(query.limit, 200);
    if (kind !== undefined && !(RECEIPT_KINDS as readonly string[]).includes(kind)) {
      throw new ValidationError(`kind must be one of ${RECEIPT_KINDS.join(', ')}`);
    }
    if (keyId !== undefined && !isUlid(keyId)) throw new ValidationError('keyId must be a key id');
    return await this.api.service.listReceipts(caller, id, {
      limit: limit ?? 50,
      ...(kind !== undefined ? { kind: kind as ReceiptKind } : {}),
      ...(keyId !== undefined ? { keyId } : {}),
      ...(cursor !== undefined ? { cursor } : {}),
    });
  }

  @Get(':id/keys')
  @ApiOperation({ operationId: 'listFeedKeys', summary: "A feed's keys" })
  async keys(@Headers() h: HeaderMap, @Correlation() cid: string, @Param('id') id: string) {
    return await this.api.service.listFeedKeys(await this.api.caller(h, cid), id);
  }

  /** The one answer that carries a key's secret: no cache, no proxy, no browser may keep it. */
  @Post(':id/keys')
  @Header('cache-control', 'no-store')
  @ApiOperation({ operationId: 'issueFeedKey', summary: 'Issue a feed key' })
  async issueKey(
    @Headers() h: HeaderMap,
    @Correlation() cid: string,
    @Param('id') id: string,
    @Body() body: unknown,
  ) {
    const caller = await this.api.caller(h, cid);
    return await this.api.service.issueFeedKey(caller, id, parseKeyRequest(body));
  }

  @Post(':id/keys/:keyId/revoke')
  @HttpCode(200)
  @ApiOperation({ operationId: 'revokeFeedKey', summary: 'Revoke a feed key' })
  async revokeKey(
    @Headers() h: HeaderMap,
    @Correlation() cid: string,
    @Param('id') id: string,
    @Param('keyId') keyId: string,
  ) {
    return await this.api.service.revokeFeedKey(await this.api.caller(h, cid), id, keyId);
  }
}

// --- the web connector (EP-37.10, §13.19): its sites and its publications -------------------------

@ApiTags('connectors')
@Controller('api/v1/connectors')
export class WebConnectorController {
  constructor(private readonly api: IntegrationApi) {}

  @Get('web-targets')
  @ApiOperation({ operationId: 'listWebTargets', summary: 'The web sites' })
  async targets(@Headers() h: HeaderMap, @Correlation() cid: string) {
    return await this.api.service.listWebTargets(await this.api.caller(h, cid));
  }

  @Post('web-targets')
  @ApiOperation({ operationId: 'createWebTarget', summary: 'Register a web site' })
  async createTarget(@Headers() h: HeaderMap, @Correlation() cid: string, @Body() body: unknown) {
    const caller = await this.api.caller(h, cid);
    return await this.api.service.createWebTarget(caller, parseWebTargetInput(body));
  }

  @Get('web-targets/:id')
  @ApiOperation({ operationId: 'getWebTarget', summary: 'One web site' })
  async target(@Headers() h: HeaderMap, @Correlation() cid: string, @Param('id') id: string) {
    return await this.api.service.getWebTarget(await this.api.caller(h, cid), id);
  }

  @Put('web-targets/:id')
  @ApiOperation({ operationId: 'replaceWebTarget', summary: 'Replace a web site' })
  async replaceTarget(
    @Headers() h: HeaderMap,
    @Correlation() cid: string,
    @Param('id') id: string,
    @Body() body: unknown,
  ) {
    const caller = await this.api.caller(h, cid);
    return await this.api.service.replaceWebTarget(caller, id, parseWebTargetReplace(body));
  }

  /** The site's signing secret, shown once: never cached. */
  @Post('web-targets/:id/secret')
  @Header('cache-control', 'no-store')
  @ApiOperation({ operationId: 'issueWebTargetSecret', summary: "Issue a site's signing secret" })
  async targetSecret(@Headers() h: HeaderMap, @Correlation() cid: string, @Param('id') id: string) {
    return await this.api.service.issueWebTargetSecret(await this.api.caller(h, cid), id);
  }

  @Get('web-publications')
  @ApiOperation({ operationId: 'listWebPublications', summary: 'Web publications' })
  async publications(
    @Headers() h: HeaderMap,
    @Correlation() cid: string,
    @Query() query: { state?: string; limit?: string },
  ) {
    const caller = await this.api.caller(h, cid);
    const { state } = query;
    if (state !== undefined && !(PUBLICATION_STATES as readonly string[]).includes(state)) {
      throw new ValidationError(`state must be one of ${PUBLICATION_STATES.join(', ')}`);
    }
    const limit = limitOf(query.limit, 200);
    return await this.api.service.listWebPublications(caller, {
      ...(state !== undefined ? { state: state as PublicationState } : {}),
      ...(limit !== undefined ? { limit } : {}),
    });
  }

  @Post('web-publications')
  @HttpCode(202)
  @ApiOperation({ operationId: 'publishToWeb', summary: 'Publish an asset to its sites now' })
  async publish(@Headers() h: HeaderMap, @Correlation() cid: string, @Body() body: unknown) {
    const caller = await this.api.caller(h, cid);
    const assetId = (body as { assetId?: unknown } | undefined)?.assetId;
    if (typeof assetId !== 'string' || !isUlid(assetId)) {
      throw new ValidationError('assetId: is required, an asset id');
    }
    return await this.api.service.publishToWeb(caller, assetId);
  }

  @Post('web-publications/:id/withdraw')
  @HttpCode(202)
  @ApiOperation({ operationId: 'withdrawFromWeb', summary: 'Withdraw a publication now' })
  async withdraw(@Headers() h: HeaderMap, @Correlation() cid: string, @Param('id') id: string) {
    return await this.api.service.withdrawFromWeb(await this.api.caller(h, cid), id);
  }
}

// --- settings (EP-33.2's machinery): `/settings/<area>`, routed to Integration alone ---------------

const versionOf = (query: { version?: string }): number | undefined => {
  const { version } = query;
  if (version === undefined) return undefined;
  if (!/^[1-9]\d*$/.test(version)) throw new ValidationError('version must be a positive integer');
  return Number(version);
};

@ApiTags('settings')
@Controller('api/v1/settings/integration')
export class SettingsController {
  constructor(private readonly api: IntegrationApi) {}

  @Get()
  @ApiOperation({ operationId: 'getIntegrationSettings', summary: "Integration's settings" })
  async view(@Headers() h: HeaderMap, @Correlation() cid: string) {
    return await this.api.service.settingsView(await this.api.caller(h, cid));
  }

  @Put(':key')
  @ApiOperation({ operationId: 'putIntegrationSetting', summary: 'Set a setting at a level' })
  async put(
    @Headers() h: HeaderMap,
    @Correlation() cid: string,
    @Param('key') key: string,
    @Query() query: { version?: string },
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
      versionOf(query),
    );
  }

  @Delete(':key')
  @ApiOperation({ operationId: 'resetIntegrationSetting', summary: 'Reset a setting at a level' })
  async reset(
    @Headers() h: HeaderMap,
    @Correlation() cid: string,
    @Param('key') key: string,
    @Query() query: { level?: string; version?: string },
  ) {
    const caller = await this.api.caller(h, cid);
    const { level } = query;
    if (level === undefined) throw new ValidationError('level is required');
    return await this.api.service.resetSetting(caller, key, level, versionOf(query));
  }
}

@Module({})
export class IntegrationModule {
  static forRoot(options: IntegrationAppOptions): DynamicModule {
    return {
      module: IntegrationModule,
      controllers: [
        WhoamiController,
        PubController,
        InboundFeedsController,
        OutboundFeedsController,
        WebConnectorController,
        SettingsController,
      ],
      providers: [{ provide: INTEGRATION_OPTIONS, useValue: options }, IntegrationApi],
    };
  }
}

export async function buildIntegrationApp(
  options: IntegrationAppOptions,
): Promise<NestFastifyApplication> {
  return createServiceApp(IntegrationModule.forRoot(options), {
    service: 'integration',
    // An EMPTY body with a JSON content type is no body (undefined), as it always was here.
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

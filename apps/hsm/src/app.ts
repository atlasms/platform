// The HSM service's HTTP surface: a NestJS module on the shared shell (ADR-0014).
//
// `buildHsmApp` builds the application with everything injected — no globals, no environment — so
// a test constructs one in memory and drives it with `app.inject()`. `main.ts` is the only place
// that reads config and talks to real infrastructure.
//
// ⚠️ Correctness-critical (AGENTS.md §5.7): HSM's file operations need two reviewers and pairing.
// This module is TRANSPORT: every decision is the service's (service.ts), and each route below
// keeps the order of its checks, its statuses and its headers as they were on bare Fastify. The
// streamed placement, the signed media reads and the content read write their replies by hand
// (`@Res()`), exactly as before; the shell's one filter writes every refusal.
//
// Contracts first (AGENTS.md §5.1): the OpenAPI stub in docs/architecture/openapi/hsm.yaml is
// written BEFORE or WITH a route, and each handler's `operationId` is the stub's; the test `the
// served document is held to the stub` fails when they part.

import { Readable } from 'node:stream';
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
  Forbidden,
  INTERNAL_SIGNATURE_HEADER,
  MetricRegistry,
  NotFound,
  preflightInternal,
  PROBLEM_CONTENT_TYPE,
  toProblem,
  Unauthorized,
  ValidationError,
  verifyInternal,
  verifyInternalDigest,
  verifyMediaUrl,
  type AccessLogPolicy,
  type AccessRecord,
  type Counter,
  type HealthRegistry,
  type Tracer,
} from '@atlas/service-kit';
import { callerOf, Correlation, createServiceApp } from '@atlas/service-nest';
import {
  CHANNEL,
  FILE_KINDS,
  fileView,
  parseAvailability,
  parsePlacement,
  type FileKind,
} from './file.ts';
import { EXPORT_BODY_LIMIT, exportView, parseExportRequest } from './export.ts';
import { destinationViews } from './export-destinations.ts';
import { parsePlayoutFiles } from './playout.ts';
import { loggablePath, parseRange, SANDBOX_CSP } from './media.ts';
import { operationView, OPERATION_KINDS, type OperationKind } from './operation.ts';
import { acceptedView, restoreView, RESTORE_STATES, type RestoreState } from './restore.ts';
import type { Caller as ServiceCaller, HsmService } from './service.ts';
import { parseTargetInput } from './targets.ts';
import { parseTierPolicyInput } from './tiering.ts';

// The caller, as the gateway established them: the shell's, re-exported because tests and the
// service's public surface have always reached them from here.
export { callerOf, INTERNAL_HEADERS, type Caller } from '@atlas/service-nest';

export interface HsmAppOptions {
  service: HsmService;
  /** Resolves the caller's compiled policy; `undefined` is a 401, never an empty policy. */
  policyFor: (userId: string) => Promise<EffectivePolicy | undefined> | EffectivePolicy | undefined;
  /** Keys a producer signs internal requests with (ADR-0008/0009). None: every one is refused. */
  internalKeys?: readonly string[];
  /**
   * Keys a READER signs with (EP-31: Scheduling asking what is online). Accepted on the read-only
   * routes ONLY — availability, the export destinations, a playout's files — alongside
   * `internalKeys`, so a reader's leaked key places, moves and deletes nothing.
   */
  readKeys?: readonly string[];
  /**
   * Keys Scheduling signs an export with (`hsm-export-keys`; EP-31.7). Accepted on that one route,
   * and nothing else is: a producer's key puts no playlist in front of a playout, and this one
   * places, moves and deletes nothing. None: every export is refused.
   */
  exportKeys?: readonly string[];
  /**
   * Keys a media URL is signed with (`media-url-keys`; ADR-0012) — MAM signs, HSM verifies. None:
   * every `/media/` request is refused.
   */
  mediaKeys?: readonly string[];
  /** Why a media URL was refused — the log's business; the path is logged, never the query. */
  onMediaRefused?: (reason: string, context: { correlationId: string; path: string }) => void;
  /** Why an internal request was refused — the log's business, never the caller's. */
  onInternalRefused?: (reason: string, context: { correlationId: string; url: string }) => void;
  /** An fs target's root must lie under this — the storage mounted into HSM (targets.ts). */
  fsBase: string;
  now?: () => Date;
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

type Resolved = HsmAppOptions & { metrics: MetricRegistry };

export const HSM_OPTIONS = Symbol('HsmAppOptions');

const EXPORTS_ROUTE = 'playout/exports';

type HeaderMap = Record<string, string | string[] | undefined>;
type Q = Record<string, string | undefined>;

const versionOf = (q: Q): number => {
  const v = Number(q['version']);
  if (!Number.isInteger(v) || v < 1) {
    throw new ValidationError(
      'version is required — the version you read, for the compare-and-set',
    );
  }
  return v;
};

const settingVersion = (q: Q): number | undefined => {
  const v = q['version'];
  if (v === undefined) return undefined;
  if (!/^[1-9]\d*$/.test(v)) throw new ValidationError('version must be a positive integer');
  return Number(v);
};

/** The body of a restore request: nothing, or `{ kinds }`. */
const restoreKinds = (body: unknown): FileKind[] | undefined => {
  if (body === undefined || body === null || body === '') return undefined;
  if (typeof body !== 'object' || Array.isArray(body)) {
    throw new ValidationError('the body is { kinds? }');
  }
  const { kinds, ...rest } = body as Record<string, unknown>;
  const unknown = Object.keys(rest);
  if (unknown.length > 0) throw new ValidationError(`${unknown.join(', ')} is not a restore field`);
  if (kinds === undefined) return undefined;
  if (
    !Array.isArray(kinds) ||
    kinds.length === 0 ||
    !kinds.every((k) => (FILE_KINDS as readonly unknown[]).includes(k))
  ) {
    throw new ValidationError(`kinds must be a non-empty list of ${FILE_KINDS.join(', ')}`);
  }
  return kinds as FileKind[];
};

const restoreFilter = (q: Q): { state?: RestoreState; limit: number } => {
  const state = q['state'];
  if (state !== undefined && !(RESTORE_STATES as readonly string[]).includes(state)) {
    throw new ValidationError(`state must be one of ${RESTORE_STATES.join(', ')}`);
  }
  const limit = q['limit'] === undefined ? 50 : Number(q['limit']);
  if (!Number.isInteger(limit) || limit < 1 || limit > 200) {
    throw new ValidationError('limit must be a whole number from 1 to 200');
  }
  return { ...(state !== undefined ? { state: state as RestoreState } : {}), limit };
};

const signatureOf = (req: FastifyRequest): string | undefined => {
  const h = req.headers[INTERNAL_SIGNATURE_HEADER];
  return typeof h === 'string' ? h : undefined;
};

/** The service, its keys and its counters: one instance, which every controller reads. */
@Injectable()
export class HsmApi {
  readonly service: HsmService;
  readonly options: Resolved;
  readonly internalKeys: readonly string[];
  /** The internal keys and the READ keys: the read-only routes accept either. */
  readonly availabilityKeys: readonly string[];
  readonly exportKeys: readonly string[];
  readonly mediaKeys: readonly string[];
  readonly refused: Counter;
  readonly placements: Counter;
  readonly placedBytes: Counter;
  readonly mediaRefused: Counter;
  readonly mediaBytes: Counter;

  constructor(@Inject(HSM_OPTIONS) options: Resolved) {
    this.service = options.service;
    this.options = options;
    this.internalKeys = options.internalKeys ?? [];
    this.availabilityKeys = [...this.internalKeys, ...(options.readKeys ?? [])];
    this.exportKeys = options.exportKeys ?? [];
    this.mediaKeys = options.mediaKeys ?? [];
    const { metrics } = options;
    this.refused = metrics.counter({
      name: 'atlas_hsm_internal_refused_total',
      help: 'Internal (signed) requests refused — a misconfigured producer, or someone probing.',
    });
    this.placements = metrics.counter({
      name: 'atlas_hsm_placements_total',
      help: 'Files placed by producers, by outcome (created, replaced, unchanged).',
      labelNames: ['outcome'],
    });
    this.placedBytes = metrics.counter({
      name: 'atlas_hsm_placed_bytes_total',
      help: 'Bytes written to storage by placements.',
    });
    this.mediaRefused = metrics.counter({
      name: 'atlas_hsm_media_refused_total',
      help: 'Media URL requests refused — expired, tampered, or signed with no current key.',
    });
    this.mediaBytes = metrics.counter({
      name: 'atlas_hsm_media_bytes_total',
      help: 'Bytes served to browsers through signed media URLs (ADR-0012).',
    });
  }

  now(): Date {
    return this.options.now?.() ?? new Date();
  }

  async caller(headers: HeaderMap, correlationId: string): Promise<ServiceCaller> {
    const caller = callerOf(headers);
    const policy = await this.options.policyFor(caller.userId);
    // "We could not determine your permissions" must never degrade into "you have none, carry on".
    if (!policy) throw new Unauthorized('no policy for subject');
    return { ...caller, policy, correlationId };
  }

  /** A refused internal request: counted, its reason logged, and one bare 401 to the caller. */
  refuse(req: FastifyRequest, reason: string): never {
    this.refused.inc();
    this.options.onInternalRefused?.(reason, { correlationId: req.correlationId, url: req.url });
    throw new Unauthorized('not an internal request');
  }

  /** A signed request with a small body (JSON or none): verified over the bytes as sent. */
  verifySmall(req: FastifyRequest, keys: readonly string[] = this.internalKeys): void {
    const verdict = verifyInternal(
      keys,
      { method: req.method, path: req.url, body: req.rawBody ?? '' },
      signatureOf(req),
      this.now(),
    );
    if (!verdict.ok) this.refuse(req, verdict.reason);
  }
}

// --- through the gateway: location, operations, storage targets, settings ------------------------

@ApiTags('hsm')
@Controller('api/v1')
export class HsmController {
  constructor(private readonly api: HsmApi) {}

  /**
   * Location (EP-14.6): where an asset's files are, through the gateway. The gateway sends
   * `/api/v1/assets/{id}/location` here and the rest of `/api/v1/assets` to MAM (a suffix route).
   */
  @Get('assets/:id/location')
  @ApiOperation({ operationId: 'getAssetLocation', summary: "Where an asset's files are" })
  async location(@Headers() h: HeaderMap, @Correlation() cid: string, @Param('id') id: string) {
    const caller = await this.api.caller(h, cid);
    return (await this.api.service.location(caller, id)).map(({ file, replicas }) =>
      fileView(file, replicas),
    );
  }

  /**
   * Restore (EP-36.1): the asset's files below online, back online. 202 with the ETA; 200 when there
   * is nothing to restore. The gateway sends `/api/v1/assets/{id}/restore` here (a suffix route).
   */
  @Post('assets/:id/restore')
  @HttpCode(202)
  @ApiOperation({ operationId: 'requestRestore', summary: "Bring an asset's files back online" })
  async requestRestore(
    @Headers() h: HeaderMap,
    @Correlation() cid: string,
    @Param('id') id: string,
    @Body() body: unknown,
    @Res({ passthrough: true }) reply: FastifyReply,
  ) {
    const kinds = restoreKinds(body);
    const caller = await this.api.caller(h, cid);
    const request = await this.api.service.requestRestore(caller, id, kinds);
    if (!request) reply.status(200);
    return acceptedView(request, this.api.now());
  }

  @Get('restores')
  @ApiOperation({ operationId: 'listRestores', summary: "The channel's restore requests" })
  async restores(@Headers() h: HeaderMap, @Correlation() cid: string, @Query() query: Q) {
    const caller = await this.api.caller(h, cid);
    return (await this.api.service.restores(caller, restoreFilter(query))).map(restoreView);
  }

  @Get('restores/:id')
  @ApiOperation({ operationId: 'getRestore', summary: 'One restore request' })
  async restore(@Headers() h: HeaderMap, @Correlation() cid: string, @Param('id') id: string) {
    const caller = await this.api.caller(h, cid);
    return restoreView(await this.api.service.restoreFor(caller, id));
  }

  @Get('operations/:id')
  @ApiOperation({ operationId: 'getOperation', summary: 'One file operation' })
  async operation(@Headers() h: HeaderMap, @Correlation() cid: string, @Param('id') id: string) {
    const caller = await this.api.caller(h, cid);
    return operationView(await this.api.service.operationFor(caller, id));
  }

  // Storage targets (EP-14.2): storage:admin; `?scope=platform` for a platform-wide one.

  @Get('storage-targets')
  @ApiOperation({ operationId: 'listStorageTargets', summary: 'Storage targets' })
  async targets(@Headers() h: HeaderMap, @Correlation() cid: string) {
    return await this.api.service.targets(await this.api.caller(h, cid));
  }

  @Post('storage-targets')
  @ApiOperation({ operationId: 'createStorageTarget', summary: 'Register a storage target' })
  async createTarget(
    @Headers() h: HeaderMap,
    @Correlation() cid: string,
    @Query() query: Q,
    @Body() body: unknown,
  ) {
    const caller = await this.api.caller(h, cid);
    return await this.api.service.createTarget(
      caller,
      parseTargetInput(body, this.api.options.fsBase),
      query['scope'] === 'platform',
    );
  }

  @Get('storage-targets/:id')
  @ApiOperation({ operationId: 'getStorageTarget', summary: 'One storage target' })
  async target(@Headers() h: HeaderMap, @Correlation() cid: string, @Param('id') id: string) {
    return await this.api.service.target(await this.api.caller(h, cid), id);
  }

  @Put('storage-targets/:id')
  @ApiOperation({ operationId: 'updateStorageTarget', summary: 'Replace a storage target' })
  async updateTarget(
    @Headers() h: HeaderMap,
    @Correlation() cid: string,
    @Param('id') id: string,
    @Query() query: Q,
    @Body() body: unknown,
  ) {
    const caller = await this.api.caller(h, cid);
    return await this.api.service.updateTarget(
      caller,
      id,
      versionOf(query),
      parseTargetInput(body, this.api.options.fsBase),
    );
  }

  // Tier policies (EP-36.3): storage:admin in the channel.

  @Get('tier-policies')
  @ApiOperation({ operationId: 'listTierPolicies', summary: "The channel's tier policies" })
  async tierPolicies(@Headers() h: HeaderMap, @Correlation() cid: string) {
    return await this.api.service.tierPolicies(await this.api.caller(h, cid));
  }

  @Post('tier-policies')
  @ApiOperation({ operationId: 'createTierPolicy', summary: 'Create a tier policy' })
  async createTierPolicy(
    @Headers() h: HeaderMap,
    @Correlation() cid: string,
    @Body() body: unknown,
  ) {
    const caller = await this.api.caller(h, cid);
    return await this.api.service.createTierPolicy(caller, parseTierPolicyInput(body));
  }

  @Get('tier-policies/:id')
  @ApiOperation({ operationId: 'getTierPolicy', summary: 'One tier policy' })
  async tierPolicy(@Headers() h: HeaderMap, @Correlation() cid: string, @Param('id') id: string) {
    return await this.api.service.tierPolicy(await this.api.caller(h, cid), id);
  }

  @Put('tier-policies/:id')
  @ApiOperation({ operationId: 'updateTierPolicy', summary: 'Replace a tier policy' })
  async updateTierPolicy(
    @Headers() h: HeaderMap,
    @Correlation() cid: string,
    @Param('id') id: string,
    @Query() query: Q,
    @Body() body: unknown,
  ) {
    const caller = await this.api.caller(h, cid);
    return await this.api.service.updateTierPolicy(
      caller,
      id,
      versionOf(query),
      parseTierPolicyInput(body),
    );
  }

  // HSM's settings (EP-33.2's machinery): `export.destinations` (EP-31.10) is the first.

  @Get('settings/hsm')
  @ApiOperation({ operationId: 'getHsmSettings', summary: "HSM's settings" })
  async settings(@Headers() h: HeaderMap, @Correlation() cid: string) {
    return await this.api.service.settingsView(await this.api.caller(h, cid));
  }

  @Put('settings/hsm/:key')
  @ApiOperation({ operationId: 'putHsmSetting', summary: 'Set a setting at a level' })
  async putSetting(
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

  @Delete('settings/hsm/:key')
  @ApiOperation({ operationId: 'resetHsmSetting', summary: 'Reset a setting at a level' })
  async resetSetting(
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

  /** Who the gateway says is calling: the scaffold's identity probe, outside the contract. */
  @Get('hsm/whoami')
  whoami(@Headers() h: HeaderMap) {
    return { service: 'hsm', ...callerOf(h) };
  }
}

// --- internal: producers and services (ADR-0009). Never routed by the gateway. -----------------

@ApiTags('internal')
@Controller('internal/v1')
export class InternalController {
  constructor(private readonly api: HsmApi) {}

  /**
   * A producer's file, streamed. The signature's shape, key and time are checked BEFORE the body is
   * read; its MAC is checked AFTER, against the digest HSM computed of the bytes it wrote — so the
   * checksum in the ledger is HSM's own AND the producer's. The channel, the variant and the
   * provenance come from the query string, which the signature covers; headers are not signed.
   * The body is the request's STREAM (the octet-stream parser reads nothing). 201 for a new file,
   * 200 for a replaced or unchanged one, so the reply is written by hand.
   */
  @Put('assets/:assetId/files/:kind')
  @ApiOperation({ operationId: 'placeFile', summary: "A producer's file, streamed and signed" })
  async place(
    @Req() req: FastifyRequest,
    @Res() reply: FastifyReply,
    @Param('assetId') assetId: string,
    @Param('kind') kind: string,
    @Query() query: Q,
  ) {
    const arrived = this.api.now();
    const signature = signatureOf(req);
    const { internalKeys } = this.api;
    const pre = preflightInternal(internalKeys, signature, arrived);
    if (!pre.ok) this.api.refuse(req, pre.reason);
    if (!(req.body instanceof Readable)) {
      throw new ValidationError('a file is sent as application/octet-stream');
    }
    const input = parsePlacement(assetId, kind, query);
    const { file, outcome } = await this.api.service.place(
      input,
      req.body,
      (sha256) => {
        const verdict = verifyInternalDigest(
          internalKeys,
          { method: req.method, path: req.url, bodySha256: sha256 },
          signature,
          arrived,
        );
        if (!verdict.ok) {
          this.api.refused.inc();
          this.api.options.onInternalRefused?.(verdict.reason, {
            correlationId: req.correlationId,
            url: req.url,
          });
        }
        return verdict.ok;
      },
      req.correlationId,
    );
    this.api.placements.inc({ outcome });
    if (outcome !== 'unchanged') this.api.placedBytes.inc({}, file.sizeBytes);
    return reply.code(outcome === 'created' ? 201 : 200).send(fileView(file));
  }

  /** A live file's bytes, for a producer reading an input (MTS). The digest rides in a header. */
  @Get('assets/:assetId/files/:kind/content')
  @ApiOperation({ operationId: 'readFileContent', summary: "A live file's bytes, for a producer" })
  async content(
    @Req() req: FastifyRequest,
    @Res() reply: FastifyReply,
    @Param('assetId') assetId: string,
    @Param('kind') kind: string,
    @Query() query: Q,
  ) {
    const verdict = verifyInternal(
      this.api.internalKeys,
      { method: req.method, path: req.url, body: '' },
      signatureOf(req),
      this.api.now(),
    );
    if (!verdict.ok) this.api.refuse(req, verdict.reason);
    // The requesting job's channel rides in the query, so the signature (over the whole path)
    // covers it; HSM serves bytes only to the channel that owns the file (#577).
    const channelId = query['channelId'];
    if (channelId === undefined || !CHANNEL.test(channelId)) {
      throw new ValidationError('channelId is required: letters, digits, _ and -');
    }
    const { file, stream } = await this.api.service.content(
      channelId,
      assetId,
      kind as FileKind,
      query['variant'],
    );
    return reply
      .code(200)
      .type('application/octet-stream')
      .header('content-length', String(file.sizeBytes))
      .header('x-atlas-sha256', file.checksum.value)
      .header('x-atlas-file-id', file.id)
      .send(stream);
  }

  /**
   * Which renditions are where (EP-31): for each (asset, kind, variant) asked, the live file's
   * channel, tier and status, or that there is none. Read-only, so a READ key is enough. The answer
   * carries the file's channel and the caller compares it with its own resource's — authority from
   * the resource, never from a channel in the request (ADR-0008).
   */
  @Post('availability')
  @HttpCode(200)
  @ApiOperation({ operationId: 'fileAvailability', summary: 'Which renditions are where' })
  async availability(@Req() req: FastifyRequest, @Body() body: unknown) {
    this.api.verifySmall(req, this.api.availabilityKeys);
    return { files: await this.api.service.availability(parseAvailability(body)) };
  }

  /**
   * The control-room export destinations (EP-31.10): each name and the channels that may use it,
   * for Scheduling to check a profile against. Never the root — where HSM writes stays here. A
   * READ key is enough. The caller holds a profile's channel to the answer (authority from the
   * resource), so nothing here is filtered by a channel in the request.
   */
  @Get('export-destinations')
  @ApiOperation({ operationId: 'exportDestinations', summary: 'The export destinations' })
  async exportDestinations(@Req() req: FastifyRequest) {
    this.api.verifySmall(req, this.api.availabilityKeys);
    return { destinations: destinationViews(await this.api.service.exportDestinations()) };
  }

  /**
   * What a playlist may say of each file (EP-31.8): its path from the playout host's side, under
   * the profile's rewrite, and what MTS measured. Read-only, so a READ key is enough. The path is
   * the playout's; the directory HSM writes to stays here.
   */
  @Post('playout/files')
  @HttpCode(200)
  @ApiOperation({ operationId: 'playoutFiles', summary: 'Files as a playout will find them' })
  async playoutFiles(@Req() req: FastifyRequest, @Body() body: unknown) {
    this.api.verifySmall(req, this.api.availabilityKeys);
    return { files: await this.api.service.playoutFiles(parsePlayoutFiles(body)) };
  }

  /**
   * Carry a schedule's playlist and files to a control room (EP-31.7). The caller's `id` makes a
   * retry the same export. Signed with an export key, which nothing else accepts.
   */
  @Post(EXPORTS_ROUTE)
  @HttpCode(202)
  @ApiOperation({ operationId: 'createPlayoutExport', summary: 'Send a playlist and its files' })
  async createPlayoutExport(@Req() req: FastifyRequest, @Body() body: unknown) {
    this.api.verifySmall(req, this.api.exportKeys);
    return exportView(
      await this.api.service.requestExport(parseExportRequest(body), req.correlationId),
    );
  }

  /** Copy, move or delete (EP-14.3), queued; the caller's `id` makes a retry the same request. */
  @Post('files/operations')
  @HttpCode(202)
  @ApiOperation({ operationId: 'requestFileOperation', summary: 'Queue a copy, move or delete' })
  async requestOperation(@Req() req: FastifyRequest, @Body() raw: unknown) {
    this.api.verifySmall(req);
    const body = raw as Record<string, unknown> | undefined;
    if (typeof body !== 'object' || body === null)
      throw new ValidationError('body must be an object');
    const kind = body['kind'];
    if (typeof kind !== 'string' || !(OPERATION_KINDS as readonly string[]).includes(kind)) {
      throw new ValidationError('kind must be copy, move or delete');
    }
    const fileId = body['fileId'];
    if (typeof fileId !== 'string' || !isUlid(fileId))
      throw new ValidationError('fileId must be a ULID');
    const id = body['id'];
    if (id !== undefined && (typeof id !== 'string' || !isUlid(id))) {
      throw new ValidationError('id must be a ULID');
    }
    const requestedBy = body['requestedBy'];
    const to = body['toTargetId'];
    return operationView(
      await this.api.service.requestOperation(
        {
          kind: kind as OperationKind,
          fileId,
          ...(typeof id === 'string' ? { id } : {}),
          ...(typeof to === 'string' ? { toTargetId: to } : {}),
        },
        typeof requestedBy === 'string' ? requestedBy.slice(0, 64) : 'service',
        req.correlationId,
      ),
    );
  }

  @Get('operations/:id')
  @ApiOperation({
    operationId: 'getOperationInternal',
    summary: 'One file operation, for a producer',
  })
  async operation(@Req() req: FastifyRequest, @Param('id') id: string) {
    this.api.verifySmall(req);
    const op = await this.api.service.operation(id).catch(() => undefined);
    if (!op) throw new NotFound(`operation ${id}`);
    return operationView(op);
  }
}

// --- the browser's read (ADR-0012) ----------------------------------------------------------------

@ApiTags('media')
@Controller('media/v1')
export class MediaController {
  constructor(private readonly api: HsmApi) {}

  /**
   * A file's bytes for a BROWSER, through a signed media URL (ADR-0012). No bearer and no gateway
   * identity: the signature is the credential — MAM authorized `asset:read` on the files group when
   * it signed one file of one asset in one channel, as one content type, until a time. Every request
   * is verified, and the ledger re-checked (the file live, in the SIGNED channel, online), so an
   * expired URL stops mid-playback and a moved or deleted file is not served from a stale grant.
   *
   * Served with `Accept-Ranges: bytes` — one range is a 206, anything else the whole file, past the
   * end a 416 — and headers that keep a URL on the platform's origin from ever being a page:
   * `nosniff`, a sandboxing CSP, `inline`. The query (the signature) never reaches a log. Fastify
   * answers HEAD from this GET route; the headers are the same and the body is not sent.
   */
  @Get(':assetId/:kind')
  @ApiOperation({ operationId: 'readMedia', summary: "A file's bytes, through a signed media URL" })
  async read(
    @Req() req: FastifyRequest,
    @Res() reply: FastifyReply,
    @Param('assetId') assetId: string,
    @Param('kind') kind: string,
    @Query() query: Record<string, string>,
  ) {
    const verdict = verifyMediaUrl(this.api.mediaKeys, { assetId, kind, query }, this.api.now());
    if (!verdict.ok) {
      this.api.mediaRefused.inc();
      this.api.options.onMediaRefused?.(verdict.reason, {
        correlationId: req.correlationId,
        path: loggablePath(req.url),
      });
      throw new Forbidden('this media URL is not valid');
    }
    const { grant } = verdict;
    if (!(FILE_KINDS as readonly string[]).includes(grant.kind)) {
      throw new NotFound(`no ${grant.kind} file for asset ${grant.assetId}`);
    }
    const { file, open } = await this.api.service.mediaFile(
      grant.channelId,
      grant.assetId,
      grant.kind as FileKind,
      grant.variant,
    );
    const etag = `"${file.checksum.value}"`;
    const left = Math.max(0, grant.exp - Math.floor(this.api.now().getTime() / 1000));
    void reply
      .header('accept-ranges', 'bytes')
      .header('content-type', grant.contentType)
      .header('x-content-type-options', 'nosniff')
      .header('content-security-policy', SANDBOX_CSP)
      .header('content-disposition', 'inline')
      .header('cache-control', `private, max-age=${left}`)
      .header('etag', etag);
    if (req.headers['if-none-match'] === etag) return reply.code(304).send();
    // `If-Range` naming another version of the file: the client's cached part is stale, so it
    // gets the whole of this one rather than a slice that would not join what it holds.
    const ifRange = req.headers['if-range'];
    const asked = ifRange === undefined || ifRange === etag ? req.headers.range : undefined;
    const answer = parseRange(asked, file.sizeBytes);
    if (answer.kind === 'unsatisfiable') {
      return reply
        .code(416)
        .header('content-range', `bytes */${file.sizeBytes}`)
        .type(PROBLEM_CONTENT_TYPE)
        .send(
          toProblem(
            new ValidationError(`the range lies outside the file's ${file.sizeBytes} bytes`),
            req.correlationId,
          ),
        );
    }
    if (answer.kind === 'partial') {
      const { start, end } = answer.range;
      this.api.mediaBytes.inc({}, end - start + 1);
      return reply
        .code(206)
        .header('content-range', `bytes ${start}-${end}/${file.sizeBytes}`)
        .header('content-length', String(end - start + 1))
        .send(req.method === 'HEAD' ? undefined : await open(answer.range));
    }
    this.api.mediaBytes.inc({}, file.sizeBytes);
    return reply
      .code(200)
      .header('content-length', String(file.sizeBytes))
      .send(req.method === 'HEAD' ? undefined : await open());
  }
}

@Module({})
export class HsmModule {
  static forRoot(options: Resolved): DynamicModule {
    return {
      module: HsmModule,
      controllers: [HsmController, InternalController, MediaController],
      providers: [{ provide: HSM_OPTIONS, useValue: options }, HsmApi],
    };
  }
}

export async function buildHsmApp(options: HsmAppOptions): Promise<NestFastifyApplication> {
  // ONE registry for the shell's signals and this service's own counters, so /metrics has both.
  const metrics = options.metrics ?? new MetricRegistry();
  return createServiceApp(HsmModule.forRoot({ ...options, metrics }), {
    service: 'hsm',
    // An EMPTY body with a JSON content type is no body (undefined), as it always was here; the
    // bytes as sent stay on req.rawBody, which an internal request's signature covers.
    lenientJson: true,
    emptyJsonBody: 'none',
    metrics,
    // A file's bytes (ADR-0009 §3): handed to the route AS THE STREAM, never read into memory — a
    // master is gigabytes. No body limit applies to a parser that does not read.
    configure: (fastify) => {
      fastify.addContentTypeParser('application/octet-stream', (_req, payload, done) =>
        done(null, payload),
      );
      // A day's playlist is about Fastify's default limit, a megabyte. This route alone takes more.
      fastify.addHook('onRoute', (route) => {
        if (route.url.endsWith(`/${EXPORTS_ROUTE}`)) route.bodyLimit = EXPORT_BODY_LIMIT;
      });
    },
    // A media URL's query is its signature: a 5xx report carries the path, never the query.
    loggableUrl: loggablePath,
    ...(options.health ? { health: options.health } : {}),
    ...(options.tracer ? { tracer: options.tracer } : {}),
    ...(options.onAccessLog ? { onAccessLog: options.onAccessLog } : {}),
    ...(options.accessLogPolicy ? { accessLogPolicy: options.accessLogPolicy } : {}),
    ...(options.onError ? { onError: options.onError } : {}),
  });
}

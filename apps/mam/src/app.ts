// MAM's HTTP surface ([mam.md §4](../../../docs/architecture/services/mam.md#4-public-api)): a
// NestJS module on the shared shell (ADR-0014).
//
// Identity arrives as the internal headers the gateway establishes; this service never parses a
// JWT. The gateway authenticates, MAM authorizes — and MAM's decision is the one that counts.
//
// What every service shares (correlation, tracing, golden signals, access log, the problem
// document, the probes, the served OpenAPI document) is `@atlas/service-nest`'s shell. Each
// handler's `operationId` is the stub's (docs/architecture/openapi/mam.yaml); the test `the served
// document is held to the stub` fails when they part. Where a route checks its query or body
// before it resolves the caller, it still does, in the same order.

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
  Req,
  Res,
  type DynamicModule,
} from '@nestjs/common';
import { ApiOperation, ApiTags } from '@nestjs/swagger';
import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import type { FastifyReply, FastifyRequest } from 'fastify';
import type { EffectivePolicy } from '@atlas/policy';
import {
  INTERNAL_SIGNATURE_HEADER,
  serveSnapshot,
  Unauthorized,
  ValidationError,
  verifyInternal,
  type AccessLogPolicy,
  type AccessRecord,
  type HealthRegistry,
  type MetricRegistry,
  type Tracer,
} from '@atlas/service-kit';
import { Correlation, createServiceApp } from '@atlas/service-nest';
import { ASSET_STATES, type AssetState, type LifecycleAction } from './lifecycle.ts';
import type { MamService, Caller, ReadOptions, TransitionOptions } from './service.ts';

export interface MamAppOptions {
  service: MamService;
  /** Resolves the caller's compiled policy — {@link PolicyClient} against IAM in production. */
  policyFor: (userId: string) => Promise<EffectivePolicy | undefined> | EffectivePolicy | undefined;
  health?: HealthRegistry;
  metrics?: MetricRegistry;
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
   * Tracer (EP-04.7). Omit and no spans are produced. MAM **adopts** the inbound `traceparent` —
   * its caller is the gateway, which is trusted, and re-deciding sampling here would leave holes
   * in the middle of traces.
   */
  tracer?: Tracer;
  /**
   * Called for any error that becomes a 5xx.
   *
   * A 500 tells the caller nothing on purpose — the message is deliberately opaque so an internal
   * failure cannot leak a query, a path or a stack. That makes it invisible to the operator too
   * unless it is logged HERE, with the same correlation id the caller was given. Without this, an
   * unexpected failure in a deployed service is a bare "Internal error" and nothing to search for.
   */
  onError?: (err: unknown, context: { correlationId: string; method: string; url: string }) => void;
  /**
   * Keys a READER signs with (`mam-read-keys`; ADR-0008, EP-34.2: RIM asking whether a person may
   * ingest into a category). They open `/internal/v1/ingest-category` and nothing else. None: the
   * route refuses everything.
   */
  readKeys?: readonly string[];
  /** Why an internal request was refused — the log's business, never the caller's. */
  onInternalRefused?: (reason: string, context: { correlationId: string; url: string }) => void;
}

export const MAM_OPTIONS = Symbol('MamAppOptions');

type HeaderMap = Record<string, string | string[] | undefined>;
type Q = Record<string, string | undefined>;

/** `Cache-Control: no-cache` (or `no-store`) → read through the cache (EP-17.7). */
const readOptions = (headers: HeaderMap): ReadOptions => {
  const control = headers['cache-control'];
  const value = Array.isArray(control) ? control.join(',') : (control ?? '');
  return /(^|[\s,])no-(cache|store)(?=$|[\s,])/i.test(value) ? { fresh: true } : {};
};

/** `?version=` as the version a compare-and-set write was read at; `what` names the resource. */
const casVersion = (query: Q, what: string): number => {
  const version = Number(query['version']);
  if (!Number.isInteger(version) || version < 1) {
    throw new ValidationError(`version is required — the version of the ${what} as read`);
  }
  return version;
};

/** `?version=` for a settings write: optional, a positive integer when given. */
const versionOf = (query: Q): number | undefined => {
  const { version } = query;
  if (version === undefined) return undefined;
  if (!/^[1-9]\d*$/.test(version)) throw new ValidationError('version must be a positive integer');
  return Number(version);
};

const includeDeprecated = (query: Q): { includeDeprecated: boolean } => ({
  includeDeprecated: query['includeDeprecated'] === 'true',
});

/** The service, and the caller rebuilt from the gateway's headers. */
@Injectable()
export class MamApi {
  readonly service: MamService;
  readonly options: MamAppOptions;

  constructor(@Inject(MAM_OPTIONS) options: MamAppOptions) {
    this.service = options.service;
    this.options = options;
  }

  /** Rebuild the caller from the gateway's headers. Missing identity is 401, never a default. */
  async caller(headers: HeaderMap, correlationId: string): Promise<Caller> {
    const userId = headers['x-atlas-user'];
    const channelId = headers['x-atlas-channel'];
    if (typeof userId !== 'string') throw new Unauthorized('no authenticated subject');
    if (typeof channelId !== 'string') throw new Unauthorized('no channel scope');

    // A policy that cannot be established is 401, not an empty policy. "We could not determine
    // your permissions" must never degrade into "you have none, carry on" — the two are
    // indistinguishable to a caller who legitimately has none, and only one of them is safe.
    const policy = await this.options.policyFor(userId);
    if (!policy) throw new Unauthorized('no policy for subject');
    return { userId, channelId, policy, correlationId };
  }
}

// --- assets -------------------------------------------------------------------------------------

@ApiTags('assets')
@Controller('api/v1/assets')
export class AssetsController {
  constructor(private readonly api: MamApi) {}

  /**
   * Paginated, and the response is an object rather than a bare array — `{ items, nextCursor }`.
   * A bare array has nowhere to put the cursor, and the alternative (a header) is the version
   * every client forgets to read, which turns "there is more" into "there is nothing".
   */
  @Get()
  @ApiOperation({ operationId: 'listAssets', summary: "A channel's assets, a page at a time" })
  async list(@Headers() h: HeaderMap, @Correlation() cid: string, @Query() query: Q) {
    const { limit, cursor, order, categoryId, subtree, state } = query;
    // `state=ready,expired` — the review queue (EP-24.9). A state that does not exist is a 422,
    // not an empty page: a typo would otherwise read as "nothing to review".
    const states = state === undefined ? undefined : state.split(',').map((s) => s.trim());
    for (const s of states ?? [])
      if (!(ASSET_STATES as readonly string[]).includes(s))
        throw new ValidationError(`state must be among ${ASSET_STATES.join(', ')}`);
    const parsed = limit === undefined ? undefined : Number(limit);
    if (parsed !== undefined && !Number.isInteger(parsed)) {
      throw new ValidationError('limit must be an integer');
    }
    // Rejected rather than coerced: silently treating `order=newest` as ascending would serve
    // the OLDEST assets under a heading that says Recent, which is worse than a 422.
    if (order !== undefined && order !== 'asc' && order !== 'desc') {
      throw new ValidationError("order must be 'asc' or 'desc'");
    }
    return await this.api.service.list(await this.api.caller(h, cid), {
      ...(parsed === undefined ? {} : { limit: parsed }),
      ...(cursor === undefined ? {} : { cursor }),
      ...(order === undefined ? {} : { order }),
      ...(categoryId === undefined ? {} : { categoryId }),
      ...(subtree === 'true' ? { subtree: true } : {}),
      ...(states === undefined ? {} : { states: states as AssetState[] }),
    });
  }

  @Post()
  @ApiOperation({ operationId: 'createAsset', summary: 'Create an asset' })
  async create(@Headers() h: HeaderMap, @Correlation() cid: string, @Body() body: unknown) {
    return await this.api.service.create(await this.api.caller(h, cid), body as never);
  }

  /** A static segment, never read as an asset id — a test asks for the counts to prove it. */
  @Get('counts')
  @ApiOperation({ operationId: 'getAssetStateCounts', summary: 'How many assets in each state' })
  async counts(@Headers() h: HeaderMap, @Correlation() cid: string) {
    return { counts: await this.api.service.counts(await this.api.caller(h, cid)) };
  }

  /**
   * EP-17.7: `Cache-Control: no-cache` on the request reads through the asset cache — HTTP's own
   * word for "do not answer this from a cache", and what a client refetching on a live event says.
   */
  @Get(':id')
  @ApiOperation({ operationId: 'getAsset', summary: 'One asset' })
  async get(@Headers() h: HeaderMap, @Correlation() cid: string, @Param('id') id: string) {
    return await this.api.service.get(await this.api.caller(h, cid), id, readOptions(h));
  }

  @Patch(':id')
  @ApiOperation({ operationId: 'updateAsset', summary: "Change an asset's metadata" })
  async update(
    @Headers() h: HeaderMap,
    @Correlation() cid: string,
    @Param('id') id: string,
    @Body() body: unknown,
  ) {
    return await this.api.service.update(await this.api.caller(h, cid), id, body as never);
  }

  /** EP-28.2: what the asset inherits from its category chain — live, with each value's origin. */
  @Get(':id/inherited')
  @ApiOperation({ operationId: 'getAssetInherited', summary: 'What the asset inherits' })
  async inherited(@Headers() h: HeaderMap, @Correlation() cid: string, @Param('id') id: string) {
    return await this.api.service.inherited(await this.api.caller(h, cid), id);
  }

  /** EP-17.8: the asset's files as mirrored from HSM/MTS — asset:read on the `files` group. */
  @Get(':id/files')
  @ApiOperation({ operationId: 'listAssetFiles', summary: "The asset's files" })
  async files(@Headers() h: HeaderMap, @Correlation() cid: string, @Param('id') id: string) {
    return await this.api.service.files(await this.api.caller(h, cid), id);
  }

  /** ADR-0012: a short-lived URL a browser reads one file through (HSM serves it, with Range). */
  @Get(':id/files/:kind/url')
  @ApiOperation({ operationId: 'getAssetMediaUrl', summary: 'A signed URL to read one file' })
  async mediaUrl(
    @Headers() h: HeaderMap,
    @Correlation() cid: string,
    @Param('id') id: string,
    @Param('kind') kind: string,
    @Query() query: Q,
  ) {
    const { variant } = query;
    return await this.api.service.mediaUrl(
      await this.api.caller(h, cid),
      id,
      kind,
      variant !== undefined && variant !== '' ? variant : undefined,
    );
  }

  /**
   * The retained verdict history (EP-24.4), newest first. A page, so the shape can grow a cursor
   * without breaking a client — an asset's verdicts are few, so today it is all of them.
   */
  @Get(':id/verdicts')
  @ApiOperation({ operationId: 'listVerdicts', summary: "The asset's verdicts" })
  async verdicts(@Headers() h: HeaderMap, @Correlation() cid: string, @Param('id') id: string) {
    return { items: await this.api.service.verdicts(await this.api.caller(h, cid), id) };
  }

  /**
   * Extensible metadata (EP-17.2). A separate resource from the asset, not a nested object on it:
   * it is governed by its own schema, authorized on its own, and can grow without bound — so a
   * catalogue listing should never carry it.
   */
  @Get(':id/extended')
  @ApiOperation({ operationId: 'getAssetExtended', summary: "The asset's extended metadata" })
  async extended(@Headers() h: HeaderMap, @Correlation() cid: string, @Param('id') id: string) {
    return await this.api.service.extended(await this.api.caller(h, cid), id, readOptions(h));
  }

  @Patch(':id/extended')
  @ApiOperation({ operationId: 'updateAssetExtended', summary: 'Change extended metadata' })
  async updateExtended(
    @Headers() h: HeaderMap,
    @Correlation() cid: string,
    @Param('id') id: string,
    @Body() body: unknown,
  ) {
    return await this.api.service.updateExtended(
      await this.api.caller(h, cid),
      id,
      (body ?? {}) as Record<string, unknown>,
    );
  }

  /** The shot list (EP-27.3): read under the `shotlist` field group, replaced whole. */
  @Get(':id/shotlist')
  @ApiOperation({ operationId: 'getAssetShotList', summary: "The asset's shot list" })
  async shotlist(@Headers() h: HeaderMap, @Correlation() cid: string, @Param('id') id: string) {
    return await this.api.service.shotlist(await this.api.caller(h, cid), id);
  }

  @Put(':id/shotlist')
  @ApiOperation({ operationId: 'putAssetShotList', summary: 'Replace the shot list' })
  async setShotlist(
    @Headers() h: HeaderMap,
    @Correlation() cid: string,
    @Param('id') id: string,
    @Body() raw: unknown,
  ) {
    const body = (raw ?? {}) as { items?: unknown };
    // An absent `items` is refused, not read as "clear it": an empty list is said by `[]`.
    if (!Array.isArray(body.items)) throw new ValidationError('body must carry an `items` array');
    return await this.api.service.setShotlist(await this.api.caller(h, cid), id, body.items);
  }

  /** EP-27.5: drop a value held beside a field a person set (taking it is a PATCH of the field). */
  @Delete(':id/derived/:field')
  @ApiOperation({ operationId: 'dismissAssetDerived', summary: 'Drop a derived value' })
  async dismissDerived(
    @Headers() h: HeaderMap,
    @Correlation() cid: string,
    @Param('id') id: string,
    @Param('field') field: string,
  ) {
    return await this.api.service.dismissDerived(await this.api.caller(h, cid), id, field);
  }

  /**
   * EP-27.6: the version chain — make another asset (the new media) this one's next version, and
   * read the chain. 201: the new version, as it now stands.
   */
  @Post(':id/versions')
  @ApiOperation({
    operationId: 'createAssetVersion',
    summary: "Make another asset this one's next version",
  })
  async createVersion(
    @Headers() h: HeaderMap,
    @Correlation() cid: string,
    @Param('id') id: string,
    @Body() body: unknown,
  ) {
    return await this.api.service.createVersion(await this.api.caller(h, cid), id, body);
  }

  @Get(':id/versions')
  @ApiOperation({ operationId: 'listAssetVersions', summary: "The asset's version chain" })
  async versions(@Headers() h: HeaderMap, @Correlation() cid: string, @Param('id') id: string) {
    return { items: await this.api.service.versions(await this.api.caller(h, cid), id) };
  }

  /**
   * The media editor (EP-26.2): an EditProject is a re-openable timeline over one asset's
   * renditions. Created over the asset (201); then loaded, saved (compare-and-set on ?version), and
   * rendered (202 — the result arrives later as a new version via transcode.completed, EP-26.6).
   */
  @Post(':id/edit-projects')
  @ApiOperation({
    operationId: 'createEditProject',
    summary: 'Open an edit project over the asset',
  })
  async createEditProject(
    @Headers() h: HeaderMap,
    @Correlation() cid: string,
    @Param('id') id: string,
  ) {
    return await this.api.service.createEditProject(await this.api.caller(h, cid), id);
  }

  @Get(':id/edit-projects')
  @ApiOperation({ operationId: 'listEditProjects', summary: "The asset's edit projects" })
  async editProjects(@Headers() h: HeaderMap, @Correlation() cid: string, @Param('id') id: string) {
    return { items: await this.api.service.editProjectsOf(await this.api.caller(h, cid), id) };
  }

  /**
   * Free-form tags (EP-17.3). PUT, not PATCH: the body is the asset's complete tag set, which is
   * what a tag input hands back — there is no partial form of "these are the keywords".
   */
  @Get(':id/tags')
  @ApiOperation({ operationId: 'listAssetTags', summary: "The asset's tags" })
  async tags(@Headers() h: HeaderMap, @Correlation() cid: string, @Param('id') id: string) {
    return await this.api.service.tags(await this.api.caller(h, cid), id, readOptions(h));
  }

  @Put(':id/tags')
  @ApiOperation({ operationId: 'setAssetTags', summary: "Replace the asset's tags" })
  async setTags(
    @Headers() h: HeaderMap,
    @Correlation() cid: string,
    @Param('id') id: string,
    @Body() raw: unknown,
  ) {
    const body = (raw ?? {}) as { tags?: unknown };
    // An absent `tags` is rejected rather than read as "remove them all". A client that forgot
    // the field, or sent `{}` from an empty form, must not silently strip an asset's keywords.
    if (!Array.isArray(body.tags)) throw new ValidationError('body must carry a `tags` array');
    return await this.api.service.setTags(await this.api.caller(h, cid), id, body.tags);
  }

  // Lifecycle transitions are their own endpoints, not a PATCH of `state`. The verb is the point:
  // approving is a distinct permission, emits a distinct event, and is refused from a state a
  // metadata edit would happily have overwritten.

  private async transition(
    h: HeaderMap,
    cid: string,
    id: string,
    action: LifecycleAction,
    body: unknown,
  ) {
    return await this.api.service.transition(
      await this.api.caller(h, cid),
      id,
      action,
      (body ?? {}) as TransitionOptions,
    );
  }

  @Post(':id/process')
  @HttpCode(200)
  @ApiOperation({ operationId: 'startAssetProcessing', summary: 'Start processing' })
  async process(
    @Headers() h: HeaderMap,
    @Correlation() cid: string,
    @Param('id') id: string,
    @Body() body: unknown,
  ) {
    return await this.transition(h, cid, id, 'startProcessing', body);
  }

  @Post(':id/ready')
  @HttpCode(200)
  @ApiOperation({ operationId: 'markAssetReady', summary: 'Mark ready for review' })
  async ready(
    @Headers() h: HeaderMap,
    @Correlation() cid: string,
    @Param('id') id: string,
    @Body() body: unknown,
  ) {
    return await this.transition(h, cid, id, 'markReady', body);
  }

  @Post(':id/approve')
  @HttpCode(200)
  @ApiOperation({ operationId: 'approveAsset', summary: 'Approve an asset for air' })
  async approve(
    @Headers() h: HeaderMap,
    @Correlation() cid: string,
    @Param('id') id: string,
    @Body() body: unknown,
  ) {
    return await this.transition(h, cid, id, 'approve', body);
  }

  @Post(':id/reject')
  @HttpCode(200)
  @ApiOperation({ operationId: 'rejectAsset', summary: 'Reject an asset' })
  async reject(
    @Headers() h: HeaderMap,
    @Correlation() cid: string,
    @Param('id') id: string,
    @Body() body: unknown,
  ) {
    return await this.transition(h, cid, id, 'reject', body);
  }
}

// --- edit projects (EP-26.2) --------------------------------------------------------------------

@ApiTags('edit')
@Controller('api/v1/edit-projects')
export class EditProjectsController {
  constructor(private readonly api: MamApi) {}

  @Get(':id')
  @ApiOperation({ operationId: 'getEditProject', summary: 'One edit project' })
  async get(@Headers() h: HeaderMap, @Correlation() cid: string, @Param('id') id: string) {
    return await this.api.service.editProject(await this.api.caller(h, cid), id);
  }

  @Patch(':id')
  @ApiOperation({
    operationId: 'updateEditProject',
    summary: 'Save an edit project over its version',
  })
  async update(
    @Headers() h: HeaderMap,
    @Correlation() cid: string,
    @Param('id') id: string,
    @Query() query: Q,
    @Body() body: unknown,
  ) {
    const version = casVersion(query, 'edit project');
    return await this.api.service.updateEditProject(
      await this.api.caller(h, cid),
      id,
      version,
      body,
    );
  }

  @Post(':id/render')
  @HttpCode(202)
  @ApiOperation({
    operationId: 'renderEditProject',
    summary: 'Render the project into a new version',
  })
  async render(
    @Headers() h: HeaderMap,
    @Correlation() cid: string,
    @Param('id') id: string,
    @Body() body: unknown,
  ) {
    return await this.api.service.renderEditProject(await this.api.caller(h, cid), id, body);
  }
}

// --- the category tree (#260; data-model.md §2.6) -------------------------------------------------

@ApiTags('taxonomy')
@Controller('api/v1/categories')
export class CategoriesController {
  constructor(private readonly api: MamApi) {}

  @Get()
  @ApiOperation({ operationId: 'listCategories', summary: 'The category tree' })
  async list(@Headers() h: HeaderMap, @Correlation() cid: string, @Query() query: Q) {
    return await this.api.service.categories(
      await this.api.caller(h, cid),
      includeDeprecated(query),
    );
  }

  @Post()
  @ApiOperation({ operationId: 'createCategory', summary: 'Create a category' })
  async create(@Headers() h: HeaderMap, @Correlation() cid: string, @Body() body: unknown) {
    return await this.api.service.createCategory(
      await this.api.caller(h, cid),
      (body ?? {}) as never,
    );
  }

  @Get(':id')
  @ApiOperation({ operationId: 'getCategory', summary: 'One category' })
  async get(@Headers() h: HeaderMap, @Correlation() cid: string, @Param('id') id: string) {
    return await this.api.service.category(await this.api.caller(h, cid), id);
  }

  @Patch(':id')
  @ApiOperation({ operationId: 'updateCategory', summary: 'Change a category over its version' })
  async update(
    @Headers() h: HeaderMap,
    @Correlation() cid: string,
    @Param('id') id: string,
    @Query() query: Q,
    @Body() body: unknown,
  ) {
    const version = casVersion(query, 'category');
    return await this.api.service.updateCategory(
      await this.api.caller(h, cid),
      id,
      version,
      (body ?? {}) as never,
    );
  }

  /** EP-28.2: what the category inherits from its ancestors, each value with its origin. */
  @Get(':id/inherited')
  @ApiOperation({ operationId: 'getCategoryInherited', summary: 'What the category inherits' })
  async inherited(@Headers() h: HeaderMap, @Correlation() cid: string, @Param('id') id: string) {
    return await this.api.service.categoryInherited(await this.api.caller(h, cid), id);
  }

  @Post(':id/move')
  @HttpCode(200)
  @ApiOperation({ operationId: 'moveCategory', summary: 'Move a category under another' })
  async move(
    @Headers() h: HeaderMap,
    @Correlation() cid: string,
    @Param('id') id: string,
    @Body() body: unknown,
  ) {
    return await this.api.service.moveCategory(
      await this.api.caller(h, cid),
      id,
      (body ?? {}) as never,
    );
  }
}

// --- EP-28.5: the people register — a name and an optional image reference (FR-PPL-2) -----------

@ApiTags('taxonomy')
@Controller('api/v1/people')
export class PeopleController {
  constructor(private readonly api: MamApi) {}

  @Get()
  @ApiOperation({ operationId: 'listPeople', summary: 'The people register' })
  async list(@Headers() h: HeaderMap, @Correlation() cid: string, @Query() query: Q) {
    return await this.api.service.people(await this.api.caller(h, cid), includeDeprecated(query));
  }

  @Post()
  @ApiOperation({ operationId: 'createPerson', summary: 'Add a person' })
  async create(@Headers() h: HeaderMap, @Correlation() cid: string, @Body() body: unknown) {
    return await this.api.service.createPerson(
      await this.api.caller(h, cid),
      (body ?? {}) as never,
    );
  }

  @Get(':id')
  @ApiOperation({ operationId: 'getPerson', summary: 'One person' })
  async get(@Headers() h: HeaderMap, @Correlation() cid: string, @Param('id') id: string) {
    return await this.api.service.person(await this.api.caller(h, cid), id);
  }

  @Patch(':id')
  @ApiOperation({ operationId: 'updatePerson', summary: 'Change a person over their version' })
  async update(
    @Headers() h: HeaderMap,
    @Correlation() cid: string,
    @Param('id') id: string,
    @Query() query: Q,
    @Body() body: unknown,
  ) {
    const version = casVersion(query, 'person');
    return await this.api.service.updatePerson(
      await this.api.caller(h, cid),
      id,
      version,
      (body ?? {}) as never,
    );
  }
}

// --- EP-28.3: controlled vocabularies — stable id, mutable label, deprecate-not-delete, merge ------

@ApiTags('taxonomy')
@Controller('api/v1/vocabularies')
export class VocabulariesController {
  constructor(private readonly api: MamApi) {}

  @Get(':vocabulary')
  @ApiOperation({ operationId: 'listVocabularyTerms', summary: "A vocabulary's terms" })
  async terms(
    @Headers() h: HeaderMap,
    @Correlation() cid: string,
    @Param('vocabulary') vocabulary: string,
    @Query() query: Q,
  ) {
    return await this.api.service.terms(
      await this.api.caller(h, cid),
      vocabulary,
      includeDeprecated(query),
    );
  }

  @Post(':vocabulary')
  @ApiOperation({ operationId: 'createVocabularyTerm', summary: 'Add a term' })
  async create(
    @Headers() h: HeaderMap,
    @Correlation() cid: string,
    @Param('vocabulary') vocabulary: string,
    @Body() body: unknown,
  ) {
    return await this.api.service.createTerm(
      await this.api.caller(h, cid),
      vocabulary,
      (body ?? {}) as never,
    );
  }

  @Get(':vocabulary/:id')
  @ApiOperation({ operationId: 'getVocabularyTerm', summary: 'One term' })
  async term(
    @Headers() h: HeaderMap,
    @Correlation() cid: string,
    @Param('vocabulary') vocabulary: string,
    @Param('id') id: string,
  ) {
    return await this.api.service.term(await this.api.caller(h, cid), vocabulary, id);
  }

  @Patch(':vocabulary/:id')
  @ApiOperation({ operationId: 'updateVocabularyTerm', summary: 'Change a term over its version' })
  async update(
    @Headers() h: HeaderMap,
    @Correlation() cid: string,
    @Param('vocabulary') vocabulary: string,
    @Param('id') id: string,
    @Query() query: Q,
    @Body() body: unknown,
  ) {
    const version = casVersion(query, 'term');
    return await this.api.service.updateTerm(
      await this.api.caller(h, cid),
      vocabulary,
      id,
      version,
      (body ?? {}) as never,
    );
  }

  @Post(':vocabulary/:id/merge')
  @HttpCode(200)
  @ApiOperation({ operationId: 'mergeVocabularyTerm', summary: 'Merge a term into another' })
  async merge(
    @Headers() h: HeaderMap,
    @Correlation() cid: string,
    @Param('vocabulary') vocabulary: string,
    @Param('id') id: string,
    @Body() body: unknown,
  ) {
    return await this.api.service.mergeTerm(
      await this.api.caller(h, cid),
      vocabulary,
      id,
      (body ?? {}) as never,
    );
  }
}

// --- tags, search and the field schemas ------------------------------------------------------------

@ApiTags('search')
@Controller('api/v1')
export class SearchController {
  constructor(private readonly api: MamApi) {}

  /** The channel's tag cloud — what an autocomplete offers. Not the admin surface. */
  @Get('tags')
  @ApiOperation({ operationId: 'listTags', summary: "The channel's tags" })
  async tags(@Headers() h: HeaderMap, @Correlation() cid: string) {
    return await this.api.service.listTags(await this.api.caller(h, cid));
  }

  /** EP-28.6: faceted search over the projected effective values (AND across facets, OR within). */
  @Post('search')
  @HttpCode(200)
  @ApiOperation({ operationId: 'advancedSearch', summary: 'Faceted search' })
  async advanced(@Headers() h: HeaderMap, @Correlation() cid: string, @Body() raw: unknown) {
    const body = (raw ?? {}) as { q?: unknown; facets?: unknown; limit?: unknown };
    if (body.facets !== undefined && (typeof body.facets !== 'object' || body.facets === null)) {
      throw new ValidationError('facets must map a facet to a list of values');
    }
    return await this.api.service.advancedSearch(await this.api.caller(h, cid), {
      ...(typeof body.q === 'string' ? { q: body.q } : {}),
      ...(body.facets !== undefined ? { facets: body.facets as Record<string, unknown> } : {}),
      ...(typeof body.limit === 'number' ? { limit: body.limit } : {}),
    });
  }

  /**
   * Simple search (EP-17.4). A GET with the query in the URL, because a search result is a
   * shareable, bookmarkable, cacheable thing.
   */
  @Get('search')
  @ApiOperation({ operationId: 'simpleSearch', summary: 'Search by text' })
  async simple(@Headers() h: HeaderMap, @Correlation() cid: string, @Query() query: Q) {
    const { q, limit } = query;
    // An absent `q` is a 422, not "everything". A search box that submits empty must not become
    // an unpaginated dump of the channel.
    if (typeof q !== 'string' || q.trim() === '') throw new ValidationError('q is required');
    const parsed = limit === undefined ? undefined : Number(limit);
    if (parsed !== undefined && !Number.isInteger(parsed)) {
      throw new ValidationError('limit must be an integer');
    }
    return await this.api.service.search(
      await this.api.caller(h, cid),
      q,
      parsed === undefined ? {} : { limit: parsed },
    );
  }

  @Post('search/reindex')
  @HttpCode(200)
  @ApiOperation({ operationId: 'reindexSearch', summary: 'Rebuild the search index' })
  async reindex(@Headers() h: HeaderMap, @Correlation() cid: string) {
    return await this.api.service.reindex(await this.api.caller(h, cid));
  }

  @Get('field-schemas')
  @ApiOperation({ operationId: 'listFieldSchemas', summary: 'The extended-metadata schemas' })
  async schemas(@Headers() h: HeaderMap, @Correlation() cid: string) {
    return await this.api.service.schemas(await this.api.caller(h, cid));
  }

  /** `?version=` replaces exactly that version (EP-27.4); absent, the body is a new schema. */
  @Put('field-schemas')
  @ApiOperation({
    operationId: 'putFieldSchema',
    summary: 'Write a schema, or a new version of one',
  })
  async putSchema(
    @Headers() h: HeaderMap,
    @Correlation() cid: string,
    @Query() query: Q,
    @Body() body: unknown,
  ) {
    const { version } = query;
    if (version !== undefined && !/^[1-9]\d*$/.test(version))
      throw new ValidationError('version must be a positive integer');
    return await this.api.service.putSchema(
      await this.api.caller(h, cid),
      body as never,
      version === undefined ? undefined : Number(version),
    );
  }
}

// --- reference data: the snapshot (EP-04.8) and the media-type registry (EP-33.4) ------------------

@ApiTags('reference')
@Controller('api/v1')
export class ReferenceController {
  constructor(private readonly api: MamApi) {}

  /**
   * The versioned reference snapshot (EP-04.8, configuration-and-reference-data.md §5).
   *
   * Reference data is read from here, not queried row by row per request — which is what makes
   * "is this a known tag?" an in-memory set lookup in every service and in the browser. The ETag
   * is what keeps that cheap: holders revalidate constantly and almost always get a 304. The reply
   * is written by hand (`@Res()`), since its status depends on the request's validator.
   */
  @Get('reference')
  @ApiOperation({ operationId: 'getReferenceSnapshot', summary: 'The reference-data snapshot' })
  async snapshot(@Headers() h: HeaderMap, @Correlation() cid: string, @Res() reply: FastifyReply) {
    const snapshot = await this.api.service.referenceSnapshot(await this.api.caller(h, cid));
    const result = serveSnapshot(snapshot, h['if-none-match']);
    // The ETag goes on BOTH statuses. A 304 without one tells the client its cached entry has no
    // validator, so the next request is unconditional and the revalidation quietly stops working.
    void reply.header('etag', result.etag);
    if (result.status === 304) return reply.code(304).send();
    return reply.code(200).send(result.body);
  }

  /** Routed by the registry's own name: another owner's registry is another prefix. */
  @Get('registries/media-type')
  @ApiOperation({ operationId: 'getMediaTypeRegistry', summary: 'The media-type registry' })
  async mediaTypes(@Headers() h: HeaderMap, @Correlation() cid: string) {
    return await this.api.service.mediaTypeRegistry(await this.api.caller(h, cid));
  }

  @Post('registries/media-type')
  @ApiOperation({ operationId: 'createMediaType', summary: 'Add a media type' })
  async createMediaType(
    @Headers() h: HeaderMap,
    @Correlation() cid: string,
    @Body() body: unknown,
  ) {
    return await this.api.service.createMediaType(await this.api.caller(h, cid), body);
  }

  @Put('registries/media-type/:key')
  @ApiOperation({ operationId: 'replaceMediaType', summary: 'Replace a media type' })
  async replaceMediaType(
    @Headers() h: HeaderMap,
    @Correlation() cid: string,
    @Param('key') key: string,
    @Body() body: unknown,
  ) {
    return await this.api.service.replaceMediaType(await this.api.caller(h, cid), key, body);
  }
}

// --- settings (EP-33.2): `/settings/<area>`, so the gateway routes this prefix to MAM alone ----------

@ApiTags('settings')
@Controller('api/v1/settings/mam')
export class SettingsController {
  constructor(private readonly api: MamApi) {}

  @Get()
  @ApiOperation({ operationId: 'getMamSettings', summary: "MAM's settings" })
  async view(@Headers() h: HeaderMap, @Correlation() cid: string) {
    return await this.api.service.settingsView(await this.api.caller(h, cid));
  }

  @Put(':key')
  @ApiOperation({ operationId: 'putMamSetting', summary: 'Set a setting at a level' })
  async put(
    @Headers() h: HeaderMap,
    @Correlation() cid: string,
    @Param('key') key: string,
    @Query() query: Q,
    @Body() body: unknown,
  ) {
    if (typeof body !== 'object' || body === null || Array.isArray(body)) {
      throw new ValidationError('the body is { level, scopeId?, value }');
    }
    return await this.api.service.putSetting(
      await this.api.caller(h, cid),
      key,
      body as Record<string, unknown>,
      versionOf(query),
    );
  }

  @Delete(':key')
  @ApiOperation({ operationId: 'resetMamSetting', summary: 'Reset a setting at a level' })
  async reset(
    @Headers() h: HeaderMap,
    @Correlation() cid: string,
    @Param('key') key: string,
    @Query() query: Q,
  ) {
    const { level } = query;
    if (level === undefined) throw new ValidationError('level is required');
    return await this.api.service.resetSetting(
      await this.api.caller(h, cid),
      key,
      level,
      versionOf(query),
    );
  }
}

// --- internal (ADR-0008) -----------------------------------------------------------------------------

@ApiTags('internal')
@Controller('internal/v1')
export class InternalController {
  constructor(private readonly api: MamApi) {}

  /**
   * EP-34.2: may a person file what they ingest in a category? RIM asks, signed with a READ key —
   * never through the gateway (`/internal/` is not routed). 204 yes, 403 not this person, 422 not
   * a category that takes media here. Nothing is written. The signature covers the bytes as sent,
   * so it is checked over `req.rawBody`, before the body is read.
   */
  @Post('ingest-category')
  @HttpCode(204)
  @ApiOperation({
    operationId: 'checkIngestCategory',
    summary: 'May this person ingest into this category',
  })
  async ingestCategory(@Req() req: FastifyRequest, @Body() raw: unknown): Promise<void> {
    const { readKeys, onInternalRefused, policyFor } = this.api.options;
    const signature = req.headers[INTERNAL_SIGNATURE_HEADER];
    const verdict = verifyInternal(
      readKeys ?? [],
      { method: req.method, path: req.url, body: req.rawBody ?? '' },
      typeof signature === 'string' ? signature : undefined,
    );
    if (!verdict.ok) {
      onInternalRefused?.(verdict.reason, { correlationId: req.correlationId, url: req.url });
      throw new Unauthorized('not an internal request');
    }
    const body = raw as Record<string, unknown> | undefined;
    const field = (name: string): string => {
      const v = body?.[name];
      if (typeof v !== 'string' || v === '' || v.length > 200) {
        throw new ValidationError(`${name} is required`);
      }
      return v;
    };
    const input = {
      channelId: field('channelId'),
      categoryId: field('categoryId'),
      userId: field('userId'),
    };
    for (const key of Object.keys(body ?? {})) {
      if (!(key in input)) throw new ValidationError(`${key} is not an ingest-category field`);
    }
    await this.api.service.checkIngestCategory(input, await policyFor(input.userId));
  }
}

@Module({})
export class MamModule {
  static forRoot(options: MamAppOptions): DynamicModule {
    return {
      module: MamModule,
      controllers: [
        AssetsController,
        EditProjectsController,
        CategoriesController,
        PeopleController,
        VocabulariesController,
        SearchController,
        ReferenceController,
        SettingsController,
        InternalController,
      ],
      providers: [{ provide: MAM_OPTIONS, useValue: options }, MamApi],
    };
  }
}

export async function buildMamApp(options: MamAppOptions): Promise<NestFastifyApplication> {
  return createServiceApp(MamModule.forRoot(options), {
    service: 'mam',
    // Lifecycle transitions legitimately carry no body — `POST /assets/{id}/approve` with nothing
    // to say is the normal case — so an empty JSON body is `{}`, MAM's rule. The bytes as sent stay
    // on req.rawBody: an internal request's signature covers them, not the parsed object.
    lenientJson: true,
    ...(options.health ? { health: options.health } : {}),
    ...(options.metrics ? { metrics: options.metrics } : {}),
    ...(options.tracer ? { tracer: options.tracer } : {}),
    ...(options.onAccessLog ? { onAccessLog: options.onAccessLog } : {}),
    ...(options.accessLogPolicy ? { accessLogPolicy: options.accessLogPolicy } : {}),
    ...(options.onError ? { onError: options.onError } : {}),
  });
}

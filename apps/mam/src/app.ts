// MAM's HTTP surface ([mam.md §4](../../../docs/architecture/services/mam.md#4-public-api)).
//
// Identity arrives as the internal headers the gateway establishes; this service never parses a
// JWT. The gateway authenticates, MAM authorizes — and MAM's decision is the one that counts.

import Fastify, { type FastifyInstance, type FastifyReply, type FastifyRequest } from 'fastify';
import { ulid } from '@atlas/contracts';
import type { EffectivePolicy } from '@atlas/policy';
import {
  accessRecord,
  goldenSignals,
  INTERNAL_SIGNATURE_HEADER,
  isTraceable,
  HealthRegistry,
  MetricRegistry,
  runWithContext,
  shouldLogAccess,
  serveSnapshot,
  PROBLEM_CONTENT_TYPE,
  toProblem,
  Unauthorized,
  ValidationError,
  verifyInternal,
  type AccessLogPolicy,
  type AccessRecord,
  type Span,
  type Tracer,
} from '@atlas/service-kit';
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

export function buildMamApp(options: MamAppOptions): FastifyInstance {
  const app = Fastify({ logger: false });
  const health = options.health ?? new HealthRegistry();
  const metrics = options.metrics ?? new MetricRegistry();
  const signals = goldenSignals(metrics, 'mam');

  // Lifecycle transitions legitimately carry no body — `POST /assets/{id}/approve` with nothing to
  // say is the normal case. Fastify's default JSON parser rejects an empty body outright, which
  // would surface as a confusing 400 from the framework instead of the service's own answer.
  app.addContentTypeParser('application/json', { parseAs: 'string' }, (req, body, done) => {
    // The bytes as sent: an internal request's signature covers them, not the parsed object.
    (req as FastifyRequest & { rawBody?: string }).rawBody = typeof body === 'string' ? body : '';
    const raw = typeof body === 'string' ? body.trim() : '';
    if (raw === '') return done(null, {});
    try {
      done(null, JSON.parse(raw));
    } catch {
      // Malformed JSON is still the caller's error, and still a 400.
      done(new SyntaxError('body is not valid JSON'), undefined);
    }
  });

  app.addHook('onRequest', (req, _reply, done) => {
    const incoming = req.headers['x-correlation-id'];
    req.correlationId = typeof incoming === 'string' && incoming ? incoming : ulid();
    req.startedAt = Date.now();
    req.inFlight = true;
    signals.enter();
    runWithContext({ correlationId: req.correlationId }, () => {
      const route = (req as { routeOptions?: { url?: string } }).routeOptions?.url ?? req.url;
      // Probes and the scraper are not traced — see UNTRACED_ROUTES. Checked before the tracer so
      // an untraced request costs nothing at all, not even an id.
      if (!options.tracer || !isTraceable(route)) return done();
      // The span name is the route TEMPLATE, never the raw path — `GET /assets/01H2XK…` would be
      // one distinct operation per asset in every trace UI.
      options.tracer.server(
        `${req.method} ${route}`,
        req.headers,
        {
          adoptRemote: true,
          attributes: { 'http.request.method': req.method, 'http.route': route },
        },
        (span) => {
          req.span = span;
          done();
        },
      );
    });
  });

  // Saturation is decremented from BOTH exits: a client that closes the connection mid-request
  // fires onRequestAbort and NOT onResponse, so counting only responses makes the gauge climb
  // forever. The flag keeps the pair idempotent.
  const leave = (req: { inFlight?: boolean }): void => {
    if (req.inFlight !== true) return;
    req.inFlight = false;
    signals.exit();
  };
  app.addHook('onRequestAbort', (req, done) => {
    leave(req);
    done();
  });

  app.addHook('onResponse', (req, reply, done) => {
    leave(req);
    if (req.span) {
      req.span.setAttribute('http.response.status_code', reply.statusCode);
      // 5xx only: a 403 from the authorization layer is the system working as designed.
      if (reply.statusCode >= 500) req.span.setError(`HTTP ${reply.statusCode}`);
      req.span.end();
    }
    const template = (req as { routeOptions?: { url?: string } }).routeOptions?.url ?? req.url;
    signals.observe({
      method: req.method,
      route: template,
      status: reply.statusCode,
      duration: (Date.now() - req.startedAt) / 1000,
    });

    // The access record (#245). Probes and the scraper are excluded for the same reason they are
    // not traced: they are almost all the requests, and an operator reading this is looking for a
    // request somebody made.
    if (options.onAccessLog && isTraceable(template)) {
      const latencyMs = Date.now() - req.startedAt;
      if (shouldLogAccess({ status: reply.statusCode, latencyMs }, options.accessLogPolicy)) {
        const userId = req.headers['x-atlas-user'];
        options.onAccessLog(
          accessRecord({
            requestId: req.correlationId,
            method: req.method,
            // The TEMPLATE, never req.url — a ULID in a log field is the Loki version of the
            // cardinality trap the metrics already avoid, and it makes "how slow is
            // GET /assets/:id" unanswerable because every request is its own route.
            route: template,
            status: reply.statusCode,
            latencyMs,
            ...(typeof userId === 'string' ? { userId } : {}),
            ...(req.span ? { traceId: req.span.traceId } : {}),
          }),
        );
      }
    }
    done();
  });

  // Unauthenticated, like the health endpoints: a scraper is infrastructure, not a user.
  app.get('/metrics', async (_req, reply) =>
    reply.header('content-type', metrics.contentType).send(metrics.expose()),
  );
  app.get('/healthz', async () => health.liveness());
  app.get('/readyz', async (_req, reply) => {
    const report = await health.readiness();
    return reply.code(report.status === 'ready' ? 200 : 503).send(report);
  });

  /** `Cache-Control: no-cache` (or `no-store`) → read through the cache (EP-17.7). */
  const readOptions = (req: FastifyRequest): ReadOptions => {
    const control = req.headers['cache-control'];
    const value = Array.isArray(control) ? control.join(',') : (control ?? '');
    return /(^|[\s,])no-(cache|store)(?=$|[\s,])/i.test(value) ? { fresh: true } : {};
  };

  /** Rebuild the caller from the gateway's headers. Missing identity is 401, never a default. */
  const callerOf = async (req: FastifyRequest): Promise<Caller> => {
    const userId = req.headers['x-atlas-user'];
    const channelId = req.headers['x-atlas-channel'];
    if (typeof userId !== 'string') throw new Unauthorized('no authenticated subject');
    if (typeof channelId !== 'string') throw new Unauthorized('no channel scope');

    // A policy that cannot be established is 401, not an empty policy. "We could not determine
    // your permissions" must never degrade into "you have none, carry on" — the two are
    // indistinguishable to a caller who legitimately has none, and only one of them is safe.
    const policy = await options.policyFor(userId);
    if (!policy) throw new Unauthorized('no policy for subject');
    return { userId, channelId, policy, correlationId: req.correlationId };
  };

  const handle = async (
    req: FastifyRequest,
    reply: FastifyReply,
    fn: () => Promise<unknown>,
  ): Promise<unknown> => {
    try {
      // AWAITED inside the try. Returning the promise would settle it after the catch is out of
      // scope, so every rejection would escape to Fastify's default handler as a bare 500 — losing
      // the problem document, the status, and the correlation id.
      return await fn();
    } catch (err) {
      const problem = toProblem(err, req.correlationId);
      // Only 5xx. A 404 or a 409 is the service working correctly and saying no; logging those at
      // error level trains everyone to ignore the error log.
      if (problem.status >= 500) {
        options.onError?.(err, {
          correlationId: req.correlationId,
          method: req.method,
          url: req.url,
        });
      }
      return reply.code(problem.status).type(PROBLEM_CONTENT_TYPE).send(problem);
    }
  };

  // Paginated, and the response is an object rather than a bare array — `{ items, nextCursor }`.
  // A bare array has nowhere to put the cursor, and the alternative (a header) is the version
  // every client forgets to read, which turns "there is more" into "there is nothing".
  app.get('/api/v1/assets', async (req, reply) =>
    handle(req, reply, async () => {
      const { limit, cursor, order, categoryId, subtree, state } = req.query as {
        limit?: string;
        cursor?: string;
        order?: string;
        categoryId?: string;
        subtree?: string;
        state?: string;
      };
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
      return options.service.list(await callerOf(req), {
        ...(parsed === undefined ? {} : { limit: parsed }),
        ...(cursor === undefined ? {} : { cursor }),
        ...(order === undefined ? {} : { order }),
        ...(categoryId === undefined ? {} : { categoryId }),
        ...(subtree === 'true' ? { subtree: true } : {}),
        ...(states === undefined ? {} : { states: states as AssetState[] }),
      });
    }),
  );

  // The category tree (#260; data-model.md §2.6).
  app.get('/api/v1/categories', async (req, reply) =>
    handle(req, reply, async () => {
      const { includeDeprecated } = req.query as { includeDeprecated?: string };
      return options.service.categories(await callerOf(req), {
        includeDeprecated: includeDeprecated === 'true',
      });
    }),
  );
  app.post('/api/v1/categories', async (req, reply) =>
    handle(req, reply, async () => {
      const created = await options.service.createCategory(
        await callerOf(req),
        (req.body ?? {}) as never,
      );
      return reply.code(201).send(created);
    }),
  );
  app.get('/api/v1/categories/:id', async (req, reply) =>
    handle(req, reply, async () =>
      options.service.category(await callerOf(req), (req.params as { id: string }).id),
    ),
  );
  // EP-28.5: the people register — a name and an optional image reference (FR-PPL-2).
  app.get('/api/v1/people', async (req, reply) =>
    handle(req, reply, async () =>
      options.service.people(await callerOf(req), {
        includeDeprecated:
          (req.query as { includeDeprecated?: string }).includeDeprecated === 'true',
      }),
    ),
  );
  app.post('/api/v1/people', async (req, reply) =>
    handle(req, reply, async () => {
      const person = await options.service.createPerson(
        await callerOf(req),
        (req.body ?? {}) as never,
      );
      return reply.code(201).send(person);
    }),
  );
  app.get('/api/v1/people/:id', async (req, reply) =>
    handle(req, reply, async () =>
      options.service.person(await callerOf(req), (req.params as { id: string }).id),
    ),
  );
  app.patch('/api/v1/people/:id', async (req, reply) =>
    handle(req, reply, async () => {
      const version = Number((req.query as { version?: string }).version);
      if (!Number.isInteger(version) || version < 1) {
        throw new ValidationError('version is required — the version of the person as read');
      }
      return options.service.updatePerson(
        await callerOf(req),
        (req.params as { id: string }).id,
        version,
        (req.body ?? {}) as never,
      );
    }),
  );

  // EP-28.3: controlled vocabularies — stable id, mutable label, deprecate-not-delete, merge.
  type V = { vocabulary: string; id: string };
  app.get('/api/v1/vocabularies/:vocabulary', async (req, reply) =>
    handle(req, reply, async () =>
      options.service.terms(await callerOf(req), (req.params as V).vocabulary, {
        includeDeprecated:
          (req.query as { includeDeprecated?: string }).includeDeprecated === 'true',
      }),
    ),
  );
  app.post('/api/v1/vocabularies/:vocabulary', async (req, reply) =>
    handle(req, reply, async () => {
      const term = await options.service.createTerm(
        await callerOf(req),
        (req.params as V).vocabulary,
        (req.body ?? {}) as never,
      );
      return reply.code(201).send(term);
    }),
  );
  app.get('/api/v1/vocabularies/:vocabulary/:id', async (req, reply) =>
    handle(req, reply, async () =>
      options.service.term(await callerOf(req), (req.params as V).vocabulary, (req.params as V).id),
    ),
  );
  app.patch('/api/v1/vocabularies/:vocabulary/:id', async (req, reply) =>
    handle(req, reply, async () => {
      const version = Number((req.query as { version?: string }).version);
      if (!Number.isInteger(version) || version < 1) {
        throw new ValidationError('version is required — the version of the term as read');
      }
      return options.service.updateTerm(
        await callerOf(req),
        (req.params as V).vocabulary,
        (req.params as V).id,
        version,
        (req.body ?? {}) as never,
      );
    }),
  );
  app.post('/api/v1/vocabularies/:vocabulary/:id/merge', async (req, reply) =>
    handle(req, reply, async () =>
      options.service.mergeTerm(
        await callerOf(req),
        (req.params as V).vocabulary,
        (req.params as V).id,
        (req.body ?? {}) as never,
      ),
    ),
  );

  // EP-28.2: what the category inherits from its ancestors, each value with its origin.
  app.get('/api/v1/categories/:id/inherited', async (req, reply) =>
    handle(req, reply, async () =>
      options.service.categoryInherited(await callerOf(req), (req.params as { id: string }).id),
    ),
  );
  app.patch('/api/v1/categories/:id', async (req, reply) =>
    handle(req, reply, async () => {
      const version = Number((req.query as { version?: string }).version);
      if (!Number.isInteger(version) || version < 1) {
        throw new ValidationError('version is required — the version of the category as read');
      }
      return options.service.updateCategory(
        await callerOf(req),
        (req.params as { id: string }).id,
        version,
        (req.body ?? {}) as never,
      );
    }),
  );
  app.post('/api/v1/categories/:id/move', async (req, reply) =>
    handle(req, reply, async () =>
      options.service.moveCategory(
        await callerOf(req),
        (req.params as { id: string }).id,
        (req.body ?? {}) as never,
      ),
    ),
  );

  app.post('/api/v1/assets', async (req, reply) =>
    handle(req, reply, async () => {
      const asset = await options.service.create(await callerOf(req), req.body as never);
      return reply.code(201).send(asset);
    }),
  );

  // Declared before `/assets/:id` for readability, though not for correctness: Fastify's radix
  // router prefers a static segment over a parametric one regardless of registration order, so
  // `counts` cannot be swallowed as an id. Relying on that silently would be the fragile part —
  // hence a test that asks for the counts and asserts it is not answered with "asset not found".
  app.get('/api/v1/assets/counts', async (req, reply) =>
    handle(req, reply, async () => ({ counts: await options.service.counts(await callerOf(req)) })),
  );

  // EP-17.7: `Cache-Control: no-cache` on the request reads through the asset cache — HTTP's own
  // word for "do not answer this from a cache", and what a client refetching on a live event says.
  app.get('/api/v1/assets/:id', async (req, reply) =>
    handle(req, reply, async () =>
      options.service.get(await callerOf(req), (req.params as { id: string }).id, readOptions(req)),
    ),
  );

  // EP-28.2: what the asset inherits from its category chain — live, with each value's origin.
  app.get('/api/v1/assets/:id/inherited', async (req, reply) =>
    handle(req, reply, async () =>
      options.service.inherited(await callerOf(req), (req.params as { id: string }).id),
    ),
  );

  // EP-17.8: the asset's files as mirrored from HSM/MTS — asset:read on the `files` group.
  app.get('/api/v1/assets/:id/files', async (req, reply) =>
    handle(req, reply, async () =>
      options.service.files(await callerOf(req), (req.params as { id: string }).id),
    ),
  );

  // The retained verdict history (EP-24.4), newest first. A page, so the shape can grow a cursor
  // without breaking a client — an asset's verdicts are few, so today it is all of them.
  app.get('/api/v1/assets/:id/verdicts', async (req, reply) =>
    handle(req, reply, async () => ({
      items: await options.service.verdicts(await callerOf(req), (req.params as { id: string }).id),
    })),
  );

  app.patch('/api/v1/assets/:id', async (req, reply) =>
    handle(req, reply, async () =>
      options.service.update(
        await callerOf(req),
        (req.params as { id: string }).id,
        req.body as never,
      ),
    ),
  );

  // Extensible metadata (EP-17.2). A separate resource from the asset, not a nested object on it:
  // it is governed by its own schema, authorized on its own, and can grow without bound — so a
  // catalogue listing should never carry it.
  app.get('/api/v1/assets/:id/extended', async (req, reply) =>
    handle(req, reply, async () =>
      options.service.extended(
        await callerOf(req),
        (req.params as { id: string }).id,
        readOptions(req),
      ),
    ),
  );

  app.patch('/api/v1/assets/:id/extended', async (req, reply) =>
    handle(req, reply, async () =>
      options.service.updateExtended(
        await callerOf(req),
        (req.params as { id: string }).id,
        (req.body ?? {}) as Record<string, unknown>,
      ),
    ),
  );

  // The shot list (EP-27.3): read under the `shotlist` field group, replaced whole.
  app.get('/api/v1/assets/:id/shotlist', async (req, reply) =>
    handle(req, reply, async () =>
      options.service.shotlist(await callerOf(req), (req.params as { id: string }).id),
    ),
  );
  app.put('/api/v1/assets/:id/shotlist', async (req, reply) =>
    handle(req, reply, async () => {
      const body = (req.body ?? {}) as { items?: unknown };
      // An absent `items` is refused, not read as "clear it": an empty list is said by `[]`.
      if (!Array.isArray(body.items)) throw new ValidationError('body must carry an `items` array');
      return options.service.setShotlist(
        await callerOf(req),
        (req.params as { id: string }).id,
        body.items,
      );
    }),
  );

  // EP-27.5: drop a value held beside a field a person set (taking it is a PATCH of the field).
  app.delete('/api/v1/assets/:id/derived/:field', async (req, reply) =>
    handle(req, reply, async () => {
      const { id, field } = req.params as { id: string; field: string };
      return options.service.dismissDerived(await callerOf(req), id, field);
    }),
  );

  // EP-27.6: the version chain — make another asset (the new media) this one's next version, and
  // read the chain. 201: the new version, as it now stands.
  app.post('/api/v1/assets/:id/versions', async (req, reply) =>
    handle(req, reply, async () => {
      const { id } = req.params as { id: string };
      const version = await options.service.createVersion(await callerOf(req), id, req.body);
      return reply.code(201).send(version);
    }),
  );

  app.get('/api/v1/assets/:id/versions', async (req, reply) =>
    handle(req, reply, async () => ({
      items: await options.service.versions(await callerOf(req), (req.params as { id: string }).id),
    })),
  );

  // The media editor (EP-26.2): an EditProject is a re-openable timeline over one asset's
  // renditions. Create over the asset (201); then load, save (compare-and-set on ?version), and
  // render (202 — the result arrives later as a new version via transcode.completed, EP-26.6).
  app.post('/api/v1/assets/:id/edit-projects', async (req, reply) =>
    handle(req, reply, async () => {
      const project = await options.service.createEditProject(
        await callerOf(req),
        (req.params as { id: string }).id,
      );
      return reply.code(201).send(project);
    }),
  );
  // ADR-0012: a short-lived URL a browser reads one file through (HSM serves it, with Range).
  app.get('/api/v1/assets/:id/files/:kind/url', async (req, reply) =>
    handle(req, reply, async () => {
      const { id, kind } = req.params as { id: string; kind: string };
      const { variant } = req.query as { variant?: string };
      return options.service.mediaUrl(
        await callerOf(req),
        id,
        kind,
        variant !== undefined && variant !== '' ? variant : undefined,
      );
    }),
  );
  app.get('/api/v1/assets/:id/edit-projects', async (req, reply) =>
    handle(req, reply, async () => ({
      items: await options.service.editProjectsOf(
        await callerOf(req),
        (req.params as { id: string }).id,
      ),
    })),
  );
  app.get('/api/v1/edit-projects/:id', async (req, reply) =>
    handle(req, reply, async () =>
      options.service.editProject(await callerOf(req), (req.params as { id: string }).id),
    ),
  );
  app.patch('/api/v1/edit-projects/:id', async (req, reply) =>
    handle(req, reply, async () => {
      const version = Number((req.query as { version?: string }).version);
      if (!Number.isInteger(version) || version < 1) {
        throw new ValidationError('version is required — the version of the edit project as read');
      }
      return options.service.updateEditProject(
        await callerOf(req),
        (req.params as { id: string }).id,
        version,
        req.body,
      );
    }),
  );
  app.post('/api/v1/edit-projects/:id/render', async (req, reply) =>
    handle(req, reply, async () => {
      const project = await options.service.renderEditProject(
        await callerOf(req),
        (req.params as { id: string }).id,
        req.body,
      );
      return reply.code(202).send(project);
    }),
  );

  // Free-form tags (EP-17.3). PUT, not PATCH: the body is the asset's complete tag set, which is
  // what a tag input hands back — there is no partial form of "these are the keywords".
  app.get('/api/v1/assets/:id/tags', async (req, reply) =>
    handle(req, reply, async () =>
      options.service.tags(
        await callerOf(req),
        (req.params as { id: string }).id,
        readOptions(req),
      ),
    ),
  );

  app.put('/api/v1/assets/:id/tags', async (req, reply) =>
    handle(req, reply, async () => {
      const body = (req.body ?? {}) as { tags?: unknown };
      // An absent `tags` is rejected rather than read as "remove them all". A client that forgot
      // the field, or sent `{}` from an empty form, must not silently strip an asset's keywords.
      if (!Array.isArray(body.tags)) throw new ValidationError('body must carry a `tags` array');
      return options.service.setTags(
        await callerOf(req),
        (req.params as { id: string }).id,
        body.tags,
      );
    }),
  );

  /** The channel's tag cloud — what an autocomplete offers. Not the admin surface. */
  app.get('/api/v1/tags', async (req, reply) =>
    handle(req, reply, async () => options.service.listTags(await callerOf(req))),
  );

  // Simple search (EP-17.4). A GET with the query in the URL, because a search result is a
  // shareable, bookmarkable, cacheable thing — the faceted POST /search the catalogue describes
  // arrives with the structured filters that actually need a body.
  // EP-28.6: faceted search over the projected effective values (AND across facets, OR within).
  app.post('/api/v1/search', async (req, reply) =>
    handle(req, reply, async () => {
      const body = (req.body ?? {}) as { q?: unknown; facets?: unknown; limit?: unknown };
      if (body.facets !== undefined && (typeof body.facets !== 'object' || body.facets === null)) {
        throw new ValidationError('facets must map a facet to a list of values');
      }
      return options.service.advancedSearch(await callerOf(req), {
        ...(typeof body.q === 'string' ? { q: body.q } : {}),
        ...(body.facets !== undefined ? { facets: body.facets as Record<string, unknown> } : {}),
        ...(typeof body.limit === 'number' ? { limit: body.limit } : {}),
      });
    }),
  );

  app.get('/api/v1/search', async (req, reply) =>
    handle(req, reply, async () => {
      const { q, limit } = req.query as { q?: string; limit?: string };
      // An absent `q` is a 422, not "everything". A search box that submits empty must not become
      // an unpaginated dump of the channel.
      if (typeof q !== 'string' || q.trim() === '') {
        throw new ValidationError('q is required');
      }
      const parsed = limit === undefined ? undefined : Number(limit);
      if (parsed !== undefined && !Number.isInteger(parsed)) {
        throw new ValidationError('limit must be an integer');
      }
      return options.service.search(
        await callerOf(req),
        q,
        parsed === undefined ? {} : { limit: parsed },
      );
    }),
  );

  app.post('/api/v1/search/reindex', async (req, reply) =>
    handle(req, reply, async () => options.service.reindex(await callerOf(req))),
  );

  app.get('/api/v1/field-schemas', async (req, reply) =>
    handle(req, reply, async () => options.service.schemas(await callerOf(req))),
  );

  // `?version=` replaces exactly that version (EP-27.4); absent, the body is a new schema.
  app.put('/api/v1/field-schemas', async (req, reply) =>
    handle(req, reply, async () => {
      const { version } = req.query as { version?: string };
      if (version !== undefined && !/^[1-9]\d*$/.test(version))
        throw new ValidationError('version must be a positive integer');
      return options.service.putSchema(
        await callerOf(req),
        req.body as never,
        version === undefined ? undefined : Number(version),
      );
    }),
  );

  // --- settings (EP-33.2) --------------------------------------------------------
  // `/settings/<area>` — the area in the path, so the gateway routes this prefix to MAM alone.
  const versionOf = (req: { query: unknown }): number | undefined => {
    const { version } = req.query as { version?: string };
    if (version === undefined) return undefined;
    if (!/^[1-9]\d*$/.test(version))
      throw new ValidationError('version must be a positive integer');
    return Number(version);
  };

  // --- the media-type registry (EP-33.4; configuration-and-reference-data.md §12) ---------------
  // Routed by the registry's own name: another owner's registry is another prefix.

  app.get('/api/v1/registries/media-type', async (req, reply) =>
    handle(req, reply, async () => options.service.mediaTypeRegistry(await callerOf(req))),
  );

  app.post('/api/v1/registries/media-type', async (req, reply) =>
    handle(req, reply, async () => {
      const entry = await options.service.createMediaType(await callerOf(req), req.body);
      return reply.code(201).send(entry);
    }),
  );

  app.put('/api/v1/registries/media-type/:key', async (req, reply) =>
    handle(req, reply, async () =>
      options.service.replaceMediaType(
        await callerOf(req),
        (req.params as { key: string }).key,
        req.body,
      ),
    ),
  );

  // EP-34.2: may a person file what they ingest in a category? RIM asks, signed with a READ key —
  // never through the gateway (`/internal/` is not routed). 204 yes, 403 not this person, 422 not
  // a category that takes media here. Nothing is written.
  app.post('/internal/v1/ingest-category', async (req, reply) =>
    handle(req, reply, async () => {
      const signature = req.headers[INTERNAL_SIGNATURE_HEADER];
      const verdict = verifyInternal(
        options.readKeys ?? [],
        {
          method: req.method,
          path: req.url,
          body: (req as FastifyRequest & { rawBody?: string }).rawBody ?? '',
        },
        typeof signature === 'string' ? signature : undefined,
      );
      if (!verdict.ok) {
        options.onInternalRefused?.(verdict.reason, {
          correlationId: req.correlationId,
          url: req.url,
        });
        throw new Unauthorized('not an internal request');
      }
      const body = req.body as Record<string, unknown> | undefined;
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
      await options.service.checkIngestCategory(input, await options.policyFor(input.userId));
      return reply.code(204).send();
    }),
  );

  app.get('/api/v1/settings/mam', async (req, reply) =>
    handle(req, reply, async () => options.service.settingsView(await callerOf(req))),
  );

  app.put('/api/v1/settings/mam/:key', async (req, reply) =>
    handle(req, reply, async () => {
      const body = req.body;
      if (typeof body !== 'object' || body === null || Array.isArray(body)) {
        throw new ValidationError('the body is { level, scopeId?, value }');
      }
      return options.service.putSetting(
        await callerOf(req),
        (req.params as { key: string }).key,
        body as Record<string, unknown>,
        versionOf(req),
      );
    }),
  );

  app.delete('/api/v1/settings/mam/:key', async (req, reply) =>
    handle(req, reply, async () => {
      const { level } = req.query as { level?: string };
      if (level === undefined) throw new ValidationError('level is required');
      return options.service.resetSetting(
        await callerOf(req),
        (req.params as { key: string }).key,
        level,
        versionOf(req),
      );
    }),
  );

  // The versioned reference snapshot (EP-04.8, configuration-and-reference-data.md §5).
  //
  // Reference data is read from here, not queried row by row per request — which is what makes
  // "is this a known tag?" an in-memory set lookup in every service and in the browser. The ETag
  // is what keeps that cheap: holders revalidate constantly and almost always get a 304.
  app.get('/api/v1/reference', async (req, reply) =>
    handle(req, reply, async () => {
      const snapshot = await options.service.referenceSnapshot(await callerOf(req));
      const result = serveSnapshot(snapshot, req.headers['if-none-match']);
      // The ETag goes on BOTH statuses. A 304 without one tells the client its cached entry has no
      // validator, so the next request is unconditional and the revalidation quietly stops working.
      void reply.header('etag', result.etag);
      if (result.status === 304) return reply.code(304).send();
      return result.body;
    }),
  );

  // Lifecycle transitions are their own endpoints, not a PATCH of `state`. The verb is the point:
  // approving is a distinct permission, emits a distinct event, and is refused from a state a
  // metadata edit would happily have overwritten.
  const transitionRoute = (path: string, action: LifecycleAction): void => {
    app.post(`/api/v1/assets/:id/${path}`, async (req, reply) =>
      handle(req, reply, async () =>
        options.service.transition(
          await callerOf(req),
          (req.params as { id: string }).id,
          action,
          (req.body ?? {}) as TransitionOptions,
        ),
      ),
    );
  };

  transitionRoute('process', 'startProcessing');
  transitionRoute('ready', 'markReady');
  transitionRoute('approve', 'approve');
  transitionRoute('reject', 'reject');

  return app;
}

declare module 'fastify' {
  interface FastifyRequest {
    correlationId: string;
    startedAt: number;
    inFlight?: boolean;
    span?: Span;
  }
}

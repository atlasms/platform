// The Bms service's HTTP surface.
//
// `buildBmsApp` builds the Fastify app with everything injected — no globals, no
// environment — so a test constructs one in memory and drives it with `app.inject()`. `main.ts` is
// the only place that reads config and talks to real infrastructure.
//
// What is here is the shape every Atlas service shares (generated from it, and kept to it by the
// same tests). What a service DOES goes in `service.ts` and its routes below the marker.

import Fastify, { type FastifyInstance, type FastifyReply, type FastifyRequest } from 'fastify';
import { isUlid, ulid } from '@atlas/contracts';
import type { EffectivePolicy } from '@atlas/policy';
import type { BmsService, Caller as ServiceCaller } from './service.ts';
import { parseDraftInput, parseRevision, type WorkflowState } from './workflow.ts';

const WORKFLOW_STATES: readonly WorkflowState[] = ['draft', 'active', 'inactive', 'archived'];
import { INSTANCE_STATES, type InstanceState } from './instance.ts';
import { parseSignal, parseStartInstance } from './instance-input.ts';
import {
  accessRecord,
  goldenSignals,
  isTraceable,
  HealthRegistry,
  MetricRegistry,
  runWithContext,
  shouldLogAccess,
  PROBLEM_CONTENT_TYPE,
  toProblem,
  Unauthorized,
  ValidationError,
  type AccessLogPolicy,
  type AccessRecord,
  type Span,
  type Tracer,
} from '@atlas/service-kit';

export interface BmsAppOptions {
  service: BmsService;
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

/** Header names the gateway establishes and this service trusts. It never sees a token. */
export const INTERNAL_HEADERS = {
  user: 'x-atlas-user',
  channel: 'x-atlas-channel',
  scopes: 'x-atlas-scopes',
  permVersion: 'x-atlas-perm-version',
  correlation: 'x-correlation-id',
} as const;

/**
 * The caller, as the gateway established them.
 *
 * Both headers are required and neither is defaulted: every row and every message on this
 * platform is channel-scoped (AGENTS.md §5.3), so a request without a channel cannot be served.
 * The gateway strips these from client requests and sets them from verified claims — a request
 * that reaches this service without them did not come through the gateway, and is refused.
 */
export interface Caller {
  userId: string;
  channelId: string;
}

export function callerOf(headers: Record<string, string | string[] | undefined>): Caller {
  const userId = headers[INTERNAL_HEADERS.user];
  const channelId = headers[INTERNAL_HEADERS.channel];
  if (typeof userId !== 'string' || typeof channelId !== 'string') {
    throw new Unauthorized(
      'no authenticated caller — requests reach this service through the gateway',
    );
  }
  return { userId, channelId };
}

export async function buildBmsApp(options: BmsAppOptions): Promise<FastifyInstance> {
  const app = Fastify({ logger: false });
  const health = options.health ?? new HealthRegistry();
  const metrics = options.metrics ?? new MetricRegistry();
  const signals = goldenSignals(metrics, 'bms');

  // An EMPTY body with a JSON content type is `undefined`, not an error. Fastify's default parser
  // refuses it (FST_ERR_CTP_EMPTY_JSON_BODY), which turned every `DELETE` and every body-less
  // `POST /…/approve` sent with `content-type: application/json` into a 500 — a client that sets
  // the header by default (most do) hit it on the first action with no body. The gateway strips an
  // empty body before proxying, which is why this only shows up on a direct call — and in tests.
  app.addContentTypeParser('application/json', { parseAs: 'string' }, (_req, body, done) => {
    if (body === '' || body === undefined) return done(null, undefined);
    try {
      done(null, JSON.parse(body as string));
    } catch (err) {
      done(err as Error, undefined);
    }
  });

  // A BPMN file (EP-23.8) is the one body that is not JSON: taken as the text it is, and parsed by
  // the converter, which says what is wrong with it.
  app.addContentTypeParser(
    ['application/xml', 'text/xml'],
    { parseAs: 'string' },
    (_req, body, done) => done(null, body),
  );

  // --- correlation + tracing: issue or adopt, for every request including failures ---------------
  app.addHook('onRequest', (req, _reply, done) => {
    // A ULID, adopted only when the caller sent a well-formed one. Behind the gateway that caller
    // is the gateway, which already applied this rule (#306); applying it again here costs nothing
    // and means a direct call cannot put an arbitrary string into every log line of the request.
    const incoming = req.headers[INTERNAL_HEADERS.correlation];
    req.correlationId = typeof incoming === 'string' && isUlid(incoming) ? incoming : ulid();
    req.startedAt = Date.now();
    req.inFlight = true;
    signals.enter();
    // Everything downstream runs inside the context, so a log line from any handler carries the
    // same id without being passed one — the service-kit logger reads it.
    runWithContext({ correlationId: req.correlationId }, () => {
      const route = (req as { routeOptions?: { url?: string } }).routeOptions?.url ?? req.url;
      // Probes and the scraper are not traced — see UNTRACED_ROUTES. Checked before the tracer so
      // an untraced request costs nothing at all, not even an id.
      if (!options.tracer || !isTraceable(route)) return done();
      // The span name is the route TEMPLATE, never the raw path: `GET /x/01H2XK…` would be one
      // distinct operation per id in every trace UI — the cardinality trap, wearing a different hat.
      options.tracer.server(
        `${req.method} ${route}`,
        req.headers,
        {
          // Behind the gateway: continue the trace the gateway started rather than opening a new one.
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
      // 5xx only: a 403 or a 404 is the system working as designed.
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
    // not traced; and the POLICY decides what is worth a line — every non-2xx, every slow request,
    // and a sample of the rest, default 0, because the golden signals already describe a fast 200.
    if (options.onAccessLog && isTraceable(template)) {
      const latencyMs = Date.now() - req.startedAt;
      if (shouldLogAccess({ status: reply.statusCode, latencyMs }, options.accessLogPolicy)) {
        const userId = req.headers[INTERNAL_HEADERS.user];
        options.onAccessLog(
          accessRecord({
            requestId: req.correlationId,
            method: req.method,
            // The TEMPLATE, never req.url — a ULID in a log field is the Loki version of the
            // cardinality trap, and it makes "how slow is GET /x/:id" unanswerable.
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

  // --- errors: one document, and every 5xx logged where it is raised ------------------------------
  app.setErrorHandler((err: unknown, req, reply) => {
    // The platform's problem document — `{ code, status, message, correlationId }` — mapped by the
    // one function every service uses (@atlas/service-kit errors.ts).
    const problem = toProblem(err, req.correlationId);
    // 5xx only. A 404 or a 409 is the service saying no correctly; logging those at error level
    // trains everyone to ignore the error log. A 500 is deliberately opaque to the caller, which
    // makes it invisible to the operator too unless the service says so itself, here.
    if (problem.status >= 500) {
      options.onError?.(err, { correlationId: req.correlationId, url: req.url });
    }
    return reply.code(problem.status).type(PROBLEM_CONTENT_TYPE).send(problem);
  });

  // --- probes and the scraper -----------------------------------------------------------------------
  app.get('/metrics', async (_req, reply) =>
    reply.header('content-type', metrics.contentType).send(metrics.expose()),
  );
  // Liveness: is the process wedged. No dependencies, or a dependency outage becomes a restart loop.
  app.get('/healthz', async () => health.liveness());
  // Readiness: should traffic come here. This one DOES ask the dependencies.
  app.get('/readyz', async (_req, reply) => {
    const report = await health.readiness();
    return reply.code(report.status === 'ready' ? 200 : 503).send(report);
  });

  // --- routes ------------------------------------------------------------------------------------------
  //
  // Contracts first (AGENTS.md §5.1): the OpenAPI stub in docs/architecture/openapi/bms.yaml
  // is written BEFORE or WITH the route, and `npm run api:types` projects it for Studio. Every
  // handler `return await`s its work inside the try (a returned promise settles after the catch is
  // out of scope, so its rejection would escape the problem document — AGENTS.md §6).

  // --- workflow definitions (EP-22.2) ----------------------------------------------------------------
  //
  // The gateway authenticated; this service authorizes, with the caller's compiled policy.

  const withCaller = async (req: FastifyRequest): Promise<ServiceCaller> => {
    const caller = callerOf(req.headers);
    const policy = await options.policyFor(caller.userId);
    // "We could not determine your permissions" must never degrade into "you have none, carry on".
    if (!policy) throw new Unauthorized('no policy for subject');
    return { ...caller, policy, correlationId: req.correlationId };
  };

  const handle = async (
    req: FastifyRequest,
    reply: FastifyReply,
    status: number,
    fn: (caller: ServiceCaller) => Promise<unknown>,
  ): Promise<unknown> => {
    try {
      const result = await fn(await withCaller(req));
      return reply.code(status).send(result);
    } catch (err) {
      const problem = toProblem(err, req.correlationId);
      if (problem.status >= 500) {
        options.onError?.(err, { correlationId: req.correlationId, url: req.url });
      }
      return reply.code(problem.status).type(PROBLEM_CONTENT_TYPE).send(problem);
    }
  };

  const { service } = options;
  type Q = Record<string, string | undefined>;
  type P = { id: string; version: string };

  app.get<{ Querystring: Q }>('/api/v1/workflows', (req, reply) =>
    handle(req, reply, 200, (caller) => {
      const limit = req.query['limit'];
      if (limit !== undefined && !/^\d+$/.test(limit))
        throw new ValidationError('limit must be a positive integer');
      const state = req.query['state'];
      if (state !== undefined && !WORKFLOW_STATES.includes(state as WorkflowState))
        throw new ValidationError(`state must be one of ${WORKFLOW_STATES.join(', ')}`);
      const order = req.query['order'];
      if (order !== undefined && order !== 'asc' && order !== 'desc')
        throw new ValidationError('order must be asc or desc');
      return service.list(caller, {
        ...(state !== undefined ? { state: state as WorkflowState } : {}),
        ...(req.query['after'] !== undefined ? { after: req.query['after'] } : {}),
        ...(order !== undefined ? { order } : {}),
        ...(limit !== undefined ? { limit: Number(limit) } : {}),
      });
    }),
  );

  // The catalog every authenticated user's client loads at sign-in (EP-22.11): the caller is
  // established by the gateway, and no workflow permission is asked — an active workflow is
  // visible to everyone in its channel. ETag'd: an unchanged catalog is a 304 with no body.
  app.get('/api/v1/workflows/catalog', async (req, reply) => {
    try {
      const caller = callerOf(req.headers);
      const catalog = await service.catalog(caller);
      reply.header('etag', catalog.etag).header('cache-control', 'no-cache');
      if (req.headers['if-none-match'] === catalog.etag) return reply.code(304).send();
      return reply.code(200).send(catalog);
    } catch (err) {
      const problem = toProblem(err, req.correlationId);
      if (problem.status >= 500)
        options.onError?.(err, { correlationId: req.correlationId, url: req.url });
      return reply.code(problem.status).type(PROBLEM_CONTENT_TYPE).send(problem);
    }
  });

  for (const action of ['activate', 'deactivate', 'archive'] as const) {
    app.post<{ Params: P; Querystring: Q }>(`/api/v1/workflows/:id/${action}`, (req, reply) =>
      handle(req, reply, 200, (caller) =>
        service[action](caller, req.params.id, parseRevision(req.query['revision'])),
      ),
    );
  }

  app.post('/api/v1/workflows', (req, reply) =>
    handle(req, reply, 201, (caller) => service.create(caller, parseDraftInput(req.body))),
  );

  // BPMN 2.0 in and out (FR-BMS-10, EP-23.8; DSL doc §11).
  app.post('/api/v1/workflows/import', (req, reply) =>
    handle(req, reply, 201, (caller) => {
      if (typeof req.body !== 'string' || req.body.trim() === '')
        throw new ValidationError('the body is a BPMN 2.0 document, sent as application/xml');
      return service.importBpmn(caller, req.body);
    }),
  );

  // A copy as a new workflow's draft (FR-BMS-2, EP-34.4).
  app.post<{ Params: P; Querystring: Q }>('/api/v1/workflows/:id/duplicate', (req, reply) =>
    handle(req, reply, 201, (caller) => {
      const version = req.query['version'];
      if (version !== undefined && !/^[1-9]\d*$/.test(version))
        throw new ValidationError('version must be a positive integer');
      const body = (req.body ?? {}) as unknown;
      if (typeof body !== 'object' || body === null || Array.isArray(body))
        throw new ValidationError('the body is { name? }');
      for (const key of Object.keys(body)) {
        if (key !== 'name') throw new ValidationError(`${key} is not a duplicate field`);
      }
      const name = (body as { name?: unknown }).name;
      if (
        name !== undefined &&
        (typeof name !== 'string' || name.trim() === '' || name.length > 200)
      )
        throw new ValidationError('name is 1–200 characters');
      return service.duplicate(caller, req.params.id, {
        ...(version !== undefined ? { version: Number(version) } : {}),
        ...(typeof name === 'string' ? { name: name.trim() } : {}),
      });
    }),
  );

  app.get<{ Params: P; Querystring: Q }>('/api/v1/workflows/:id/export', (req, reply) => {
    // Set before the work: a failure's problem document replaces it (handle's catch).
    reply.type('application/xml; charset=utf-8');
    return handle(req, reply, 200, async (caller) => {
      const format = req.query['format'];
      if (format !== undefined && format !== 'bpmn')
        throw new ValidationError('format must be bpmn');
      const version = req.query['version'];
      if (version !== undefined && !/^[1-9]\d*$/.test(version))
        throw new ValidationError('version must be a positive integer');
      const out = await service.exportBpmn(
        caller,
        req.params.id,
        version === undefined ? undefined : Number(version),
      );
      return out.xml;
    });
  });

  app.get<{ Params: P }>('/api/v1/workflows/:id', (req, reply) =>
    handle(req, reply, 200, (caller) => service.get(caller, req.params.id)),
  );

  app.put<{ Params: P; Querystring: Q }>('/api/v1/workflows/:id/draft', (req, reply) =>
    handle(req, reply, 200, (caller) =>
      service.saveDraft(
        caller,
        req.params.id,
        parseRevision(req.query['revision']),
        parseDraftInput(req.body),
      ),
    ),
  );

  // The designer's palette (EP-23.1) — a static path, matched before `/workflows/:id`.
  app.get('/api/v1/workflows/palette', (req, reply) =>
    handle(req, reply, 200, async (caller) => service.palette(caller)),
  );

  app.post<{ Params: P }>('/api/v1/workflows/:id/validate', (req, reply) =>
    handle(req, reply, 200, (caller) =>
      service.validate(
        caller,
        req.params.id,
        req.body === undefined ? undefined : parseDraftInput(req.body),
      ),
    ),
  );

  app.post<{ Params: P; Querystring: Q }>('/api/v1/workflows/:id/publish', (req, reply) =>
    handle(req, reply, 200, (caller) =>
      service.publish(caller, req.params.id, parseRevision(req.query['revision'])),
    ),
  );

  // --- instances (EP-22.3) ------------------------------------------------------------------------

  app.get<{ Querystring: Q }>('/api/v1/instances', (req, reply) =>
    handle(req, reply, 200, (caller) => {
      const limit = req.query['limit'];
      if (limit !== undefined && !/^\d+$/.test(limit))
        throw new ValidationError('limit must be a positive integer');
      const state = req.query['state'];
      if (state !== undefined && !INSTANCE_STATES.includes(state as InstanceState))
        throw new ValidationError(`state must be one of ${INSTANCE_STATES.join(', ')}`);
      const assetId = req.query['assetId'];
      if (assetId !== undefined && !isUlid(assetId))
        throw new ValidationError('assetId must be a ULID');
      return service.listInstances(caller, {
        ...(req.query['workflowId'] !== undefined ? { workflowId: req.query['workflowId'] } : {}),
        ...(assetId !== undefined ? { assetId } : {}),
        ...(state !== undefined ? { state: state as InstanceState } : {}),
        ...(req.query['after'] !== undefined ? { after: req.query['after'] } : {}),
        ...(limit !== undefined ? { limit: Number(limit) } : {}),
      });
    }),
  );

  app.post('/api/v1/instances', (req, reply) =>
    handle(req, reply, 201, (caller) =>
      service.startInstance(caller, parseStartInstance(req.body)),
    ),
  );

  app.get<{ Params: P }>('/api/v1/instances/:id', (req, reply) =>
    handle(req, reply, 200, (caller) => service.getInstance(caller, req.params.id)),
  );

  app.post<{ Params: P }>('/api/v1/instances/:id/signal', (req, reply) =>
    handle(req, reply, 202, async (caller) => {
      const { stepId, payload } = parseSignal(req.body);
      await service.signalInstance(caller, req.params.id, stepId, payload);
      return { accepted: true };
    }),
  );

  app.get<{ Params: P }>('/api/v1/workflows/:id/versions/:version', (req, reply) =>
    handle(req, reply, 200, (caller) => {
      const version = Number(req.params.version);
      if (!Number.isSafeInteger(version) || version < 1)
        throw new ValidationError('version must be a positive integer');
      return service.version(caller, req.params.id, version);
    }),
  );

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

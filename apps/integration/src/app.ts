// The Integration service's HTTP surface.
//
// `buildIntegrationApp` builds the Fastify app with everything injected — no globals, no
// environment — so a test constructs one in memory and drives it with `app.inject()`. `main.ts` is
// the only place that reads config and talks to real infrastructure.
//
// What is here is the shape every Atlas service shares (generated from it, and kept to it by the
// same tests). What a service DOES goes in `service.ts` and its routes below the marker.

import Fastify, { type FastifyInstance, type FastifyReply, type FastifyRequest } from 'fastify';
import { isUlid, ulid } from '@atlas/contracts';
import type { EffectivePolicy } from '@atlas/policy';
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

/** Header names the gateway establishes and this service trusts. It never sees a token. */
export const INTERNAL_HEADERS = {
  user: 'x-atlas-user',
  channel: 'x-atlas-channel',
  scopes: 'x-atlas-scopes',
  permVersion: 'x-atlas-perm-version',
  correlation: 'x-correlation-id',
  /** EP-37.5: the outbound feed key the gateway forwards from a partner's bearer, on `/pub/` only. */
  feedKey: 'x-atlas-feed-key',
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

export async function buildIntegrationApp(
  options: IntegrationAppOptions,
): Promise<FastifyInstance> {
  const app = Fastify({ logger: false });
  const health = options.health ?? new HealthRegistry();
  const metrics = options.metrics ?? new MetricRegistry();
  const signals = goldenSignals(metrics, 'integration');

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
  // Contracts first (AGENTS.md §5.1): the OpenAPI stub in docs/architecture/openapi/integration-feeds.yaml
  // is written BEFORE or WITH the route, and `npm run api:types` projects it for Studio. Every
  // handler `return await`s its work inside the try (a returned promise settles after the catch is
  // out of scope, so its rejection would escape the problem document — AGENTS.md §6).

  /** Who the gateway says is calling. The first thing a real route does. */
  app.get('/api/v1/integration/whoami', async (req) => {
    const caller = callerOf(req.headers);
    return { service: 'integration', ...caller };
  });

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
  type P = { id: string };

  // --- the inbound feed registry (EP-32.1; integration-feeds.md §13.1) -----------------------------

  app.get('/api/v1/feeds/in', (req, reply) =>
    handle(req, reply, 200, (caller) => service.listInboundFeeds(caller)),
  );

  app.post('/api/v1/feeds/in', (req, reply) =>
    handle(req, reply, 201, (caller) =>
      service.createInboundFeed(caller, parseInboundFeedInput(req.body)),
    ),
  );

  // Registered before `/:id` reads as one: a static segment wins in Fastify's router either way,
  // but this keeps the file in the order a reader resolves it.
  app.post('/api/v1/feeds/in/preview', (req, reply) =>
    handle(req, reply, 200, (caller) =>
      service.previewMapping(caller, parsePreviewRequest(req.body), PREVIEW_ITEMS),
    ),
  );

  // --- the pull endpoint (EP-37.5; §13.11): a PARTNER, not a user — the feed key is the credential --

  app.get<{ Params: { slug: string }; Querystring: { from?: string; to?: string } }>(
    '/pub/:slug',
    async (req, reply) => {
      try {
        const key = req.headers[INTERNAL_HEADERS.feedKey];
        const { from, to } = req.query;
        const out = await service.pull(
          req.params.slug,
          typeof key === 'string' ? key : undefined,
          {
            ...(from !== undefined ? { from } : {}),
            ...(to !== undefined ? { to } : {}),
          },
          // Fastify answers HEAD from this GET route; the receipt says which was asked (§13.15).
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
        const problem = toProblem(err, req.correlationId);
        if (problem.status >= 500) {
          options.onError?.(err, { correlationId: req.correlationId, url: req.url });
        }
        if (problem.status === 401)
          void reply.header('www-authenticate', 'Bearer realm="atlas-pub"');
        return reply.code(problem.status).type(PROBLEM_CONTENT_TYPE).send(problem);
      }
    },
  );

  // --- the outbound feed registry and its keys (EP-37.4; §13.8) --------------------------------

  app.get('/api/v1/feeds/out', (req, reply) =>
    handle(req, reply, 200, (caller) => service.listOutboundFeeds(caller)),
  );

  app.post('/api/v1/feeds/out', (req, reply) =>
    handle(req, reply, 201, (caller) =>
      service.createOutboundFeed(caller, parseOutboundFeedInput(req.body)),
    ),
  );

  app.get<{ Params: P }>('/api/v1/feeds/out/:id', (req, reply) =>
    handle(req, reply, 200, (caller) => service.getOutboundFeed(caller, req.params.id)),
  );

  app.put<{ Params: P }>('/api/v1/feeds/out/:id', (req, reply) =>
    handle(req, reply, 200, (caller) =>
      service.replaceOutboundFeed(caller, req.params.id, parseOutboundFeedReplace(req.body)),
    ),
  );

  // EP-37.10 part 2 (§13.19): the web connector's sites. The secret's answer is never cached.
  app.get('/api/v1/connectors/web-targets', (req, reply) =>
    handle(req, reply, 200, (caller) => service.listWebTargets(caller)),
  );
  app.post('/api/v1/connectors/web-targets', (req, reply) =>
    handle(req, reply, 201, (caller) =>
      service.createWebTarget(caller, parseWebTargetInput(req.body)),
    ),
  );
  app.get<{ Params: P }>('/api/v1/connectors/web-targets/:id', (req, reply) =>
    handle(req, reply, 200, (caller) => service.getWebTarget(caller, req.params.id)),
  );
  app.put<{ Params: P }>('/api/v1/connectors/web-targets/:id', (req, reply) =>
    handle(req, reply, 200, (caller) =>
      service.replaceWebTarget(caller, req.params.id, parseWebTargetReplace(req.body)),
    ),
  );
  app.post<{ Params: P }>('/api/v1/connectors/web-targets/:id/secret', (req, reply) => {
    reply.header('cache-control', 'no-store');
    return handle(req, reply, 201, (caller) => service.issueWebTargetSecret(caller, req.params.id));
  });

  // EP-37.10 part 3 (§13.19): the web connector's publications — listed, published and withdrawn by hand.
  app.get<{ Querystring: { state?: string; limit?: string } }>(
    '/api/v1/connectors/web-publications',
    (req, reply) =>
      handle(req, reply, 200, (caller) => {
        const { state, limit } = req.query;
        if (state !== undefined && !(PUBLICATION_STATES as readonly string[]).includes(state)) {
          throw new ValidationError(`state must be one of ${PUBLICATION_STATES.join(', ')}`);
        }
        if (limit !== undefined && (!/^[1-9]\d{0,2}$/.test(limit) || Number(limit) > 200)) {
          throw new ValidationError('limit must be a whole number from 1 to 200');
        }
        return service.listWebPublications(caller, {
          ...(state !== undefined ? { state: state as PublicationState } : {}),
          ...(limit !== undefined ? { limit: Number(limit) } : {}),
        });
      }),
  );
  app.post('/api/v1/connectors/web-publications', (req, reply) =>
    handle(req, reply, 202, (caller) => {
      const assetId = (req.body as { assetId?: unknown } | undefined)?.assetId;
      if (typeof assetId !== 'string' || !isUlid(assetId)) {
        throw new ValidationError('assetId: is required, an asset id');
      }
      return service.publishToWeb(caller, assetId);
    }),
  );
  app.post<{ Params: P }>('/api/v1/connectors/web-publications/:id/withdraw', (req, reply) =>
    handle(req, reply, 202, (caller) => service.withdrawFromWeb(caller, req.params.id)),
  );

  // EP-37.6 (§13.18): push delivery — the state, a push-now, and the signing secret (shown once).
  app.get<{ Params: P }>('/api/v1/feeds/out/:id/push', (req, reply) =>
    handle(req, reply, 200, (caller) => service.getPushState(caller, req.params.id)),
  );
  app.post<{ Params: P }>('/api/v1/feeds/out/:id/push', (req, reply) =>
    handle(req, reply, 202, (caller) => service.requestPush(caller, req.params.id)),
  );
  app.post<{ Params: P }>('/api/v1/feeds/out/:id/push/secret', (req, reply) => {
    reply.header('cache-control', 'no-store');
    return handle(req, reply, 201, (caller) => service.issuePushSecret(caller, req.params.id));
  });

  // EP-37.7 (§13.15): the feed's delivery receipts — `feed:admin`, as its keys are.
  app.get<{
    Params: P;
    Querystring: { limit?: string; kind?: string; keyId?: string; cursor?: string };
  }>('/api/v1/feeds/out/:id/deliveries', (req, reply) =>
    handle(req, reply, 200, (caller) => {
      const { limit, kind, keyId, cursor } = req.query;
      if (limit !== undefined && (!/^[1-9]\d{0,2}$/.test(limit) || Number(limit) > 200)) {
        throw new ValidationError('limit must be a whole number from 1 to 200');
      }
      if (kind !== undefined && !(RECEIPT_KINDS as readonly string[]).includes(kind)) {
        throw new ValidationError(`kind must be one of ${RECEIPT_KINDS.join(', ')}`);
      }
      if (keyId !== undefined && !isUlid(keyId)) {
        throw new ValidationError('keyId must be a key id');
      }
      return service.listReceipts(caller, req.params.id, {
        limit: limit === undefined ? 50 : Number(limit),
        ...(kind !== undefined ? { kind: kind as ReceiptKind } : {}),
        ...(keyId !== undefined ? { keyId } : {}),
        ...(cursor !== undefined ? { cursor } : {}),
      });
    }),
  );

  app.get<{ Params: P }>('/api/v1/feeds/out/:id/keys', (req, reply) =>
    handle(req, reply, 200, (caller) => service.listFeedKeys(caller, req.params.id)),
  );

  // The one answer that carries a secret: no cache, no proxy, no browser may keep it.
  app.post<{ Params: P }>('/api/v1/feeds/out/:id/keys', (req, reply) => {
    reply.header('cache-control', 'no-store');
    return handle(req, reply, 201, (caller) =>
      service.issueFeedKey(caller, req.params.id, parseKeyRequest(req.body)),
    );
  });

  app.post<{ Params: P & { keyId: string } }>(
    '/api/v1/feeds/out/:id/keys/:keyId/revoke',
    (req, reply) =>
      handle(req, reply, 200, (caller) =>
        service.revokeFeedKey(caller, req.params.id, req.params.keyId),
      ),
  );

  // --- runs (EP-32.4; §13.3) ---------------------------------------------------------------------

  app.post<{ Params: P }>('/api/v1/feeds/:id/run', (req, reply) =>
    handle(req, reply, 202, (caller) => service.requestRun(caller, req.params.id)),
  );

  app.get<{ Params: P; Querystring: { limit?: string } }>('/api/v1/feeds/:id/runs', (req, reply) =>
    handle(req, reply, 200, (caller) => {
      const { limit } = req.query;
      // `\d`, not `d`: a `d` made ?limit=50 a 422 (the bug #631 fixed in MAM, copied here).
      if (limit !== undefined && (!/^[1-9]\d{0,2}$/.test(limit) || Number(limit) > 100)) {
        throw new ValidationError('limit must be a whole number from 1 to 100');
      }
      return service.listRuns(caller, req.params.id, limit === undefined ? 20 : Number(limit));
    }),
  );

  // --- the delivery log (EP-32.6; §13.5) --------------------------------------------------------

  app.get<{
    Params: P;
    Querystring: { limit?: string; status?: string; runId?: string; cursor?: string };
  }>('/api/v1/feeds/:id/deliveries', (req, reply) =>
    handle(req, reply, 200, (caller) => {
      const { limit, status, runId, cursor } = req.query;
      if (limit !== undefined && (!/^[1-9]\d{0,2}$/.test(limit) || Number(limit) > 200)) {
        throw new ValidationError('limit must be a whole number from 1 to 200');
      }
      if (status !== undefined && !(DELIVERY_STATUSES as readonly string[]).includes(status)) {
        throw new ValidationError(`status must be one of ${DELIVERY_STATUSES.join(', ')}`);
      }
      if (runId !== undefined && !isUlid(runId)) {
        throw new ValidationError('runId must be a run id');
      }
      return service.listDeliveries(caller, req.params.id, {
        limit: limit === undefined ? 50 : Number(limit),
        ...(status !== undefined ? { status: status as DeliveryStatus } : {}),
        ...(runId !== undefined ? { runId } : {}),
        ...(cursor !== undefined ? { cursor } : {}),
      });
    }),
  );

  // --- settings (EP-33.2's machinery): `/settings/<area>`, routed to Integration alone ---------------

  const versionOf = (query: unknown): number | undefined => {
    const { version } = query as { version?: string };
    if (version === undefined) return undefined;
    if (!/^[1-9]\d*$/.test(version)) {
      throw new ValidationError('version must be a positive integer');
    }
    return Number(version);
  };

  app.get('/api/v1/settings/integration', (req, reply) =>
    handle(req, reply, 200, (caller) => service.settingsView(caller)),
  );

  app.put<{ Params: { key: string } }>('/api/v1/settings/integration/:key', (req, reply) =>
    handle(req, reply, 200, (caller) => {
      const body = req.body;
      if (typeof body !== 'object' || body === null || Array.isArray(body)) {
        throw new ValidationError('the body is { level, scopeId?, value }');
      }
      return service.putSetting(
        caller,
        req.params.key,
        body as Record<string, unknown>,
        versionOf(req.query),
      );
    }),
  );

  app.delete<{ Params: { key: string } }>('/api/v1/settings/integration/:key', (req, reply) =>
    handle(req, reply, 200, (caller) => {
      const { level } = req.query as { level?: string };
      if (level === undefined) throw new ValidationError('level is required');
      return service.resetSetting(caller, req.params.key, level, versionOf(req.query));
    }),
  );

  app.get<{ Params: P }>('/api/v1/feeds/in/:id', (req, reply) =>
    handle(req, reply, 200, (caller) => service.getInboundFeed(caller, req.params.id)),
  );

  app.put<{ Params: P }>('/api/v1/feeds/in/:id', (req, reply) =>
    handle(req, reply, 200, (caller) =>
      service.replaceInboundFeed(caller, req.params.id, parseInboundFeedReplace(req.body)),
    ),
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

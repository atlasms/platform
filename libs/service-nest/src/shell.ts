// The shell every Nest service runs in (ADR-0014).
//
// Until ADR-0014 each service's `app.ts` carried a copy of the same 200 lines: correlation, tracing,
// the golden signals, the access log, the problem document, the probes. They live here now, once.
// `createServiceApp` builds a NestJS application on the Fastify adapter and installs all of it
// before Nest registers the service's own controllers.
//
// This file uses NO decorator syntax. Libraries have no build step and load under Node's
// strip-only TypeScript, which cannot run a decorator; the services that use them are compiled
// with SWC (ADR-0014 §4). Nest's APIs are called as plain functions here instead.

import 'reflect-metadata';
import {
  HttpException,
  type ArgumentsHost,
  type DynamicModule,
  type ExceptionFilter,
  type Type,
} from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { FastifyAdapter, type NestFastifyApplication } from '@nestjs/platform-fastify';
import { DocumentBuilder, SwaggerModule } from '@nestjs/swagger';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { isUlid, ulid } from '@atlas/contracts';
import {
  accessRecord,
  AppError,
  goldenSignals,
  HealthRegistry,
  isTraceable,
  MetricRegistry,
  PROBLEM_CONTENT_TYPE,
  problemOf,
  runWithContext,
  shouldLogAccess,
  toProblem,
  type AccessLogPolicy,
  type AccessRecord,
  type ErrorCode,
  type Problem,
  type Span,
  type Tracer,
} from '@atlas/service-kit';
import { INTERNAL_HEADERS } from './caller.ts';

export interface ServiceShellOptions {
  /** The service's name: the golden signals' `service` label and the document's title. */
  service: string;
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
  onError?: (err: unknown, context: { correlationId: string; method: string; url: string }) => void;
  /**
   * Parse `application/json` leniently: an empty body is `{}`, not Fastify's 400, and the bytes as
   * sent stay on `req.rawBody` (an internal request's signature covers them, not the parsed object).
   * A lifecycle transition with nothing to say is the normal case for most services.
   */
  lenientJson?: boolean;
  /**
   * What an empty JSON body is under `lenientJson`: `{}` (the default, MAM's rule) or no body at all
   * (`undefined`, the rule the generated services had). A port keeps the rule its service had, since
   * a body parser that expects an object words its refusal differently for the two.
   */
  emptyJsonBody?: 'object' | 'none';
  /**
   * Translate an error before it is mapped, for a framework error the service words itself: RIM's
   * oversized part is "a part is at most N bytes", not Fastify's generic 413 text.
   */
  mapError?: (err: unknown) => unknown;
  /**
   * What of a request's URL a 5xx report may carry. The default is all of it; HSM's media URLs
   * carry their signature in the query, which must never reach a log (`loggablePath`).
   */
  loggableUrl?: (url: string) => string;
  /** For what the shell does not cover: another content-type parser, a hook. Runs before init. */
  configure?: (fastify: FastifyInstance) => void;
  /** The served OpenAPI document's version. The contract is the stub; this is its projection. */
  version?: string;
}

/** Routes neither traced nor access-logged: the probes and the scraper, and the served document. */
const quiet = (route: string): boolean => !isTraceable(route) || route.startsWith('/docs');

/** A 4xx from the framework (a parser, the body limit, an unknown route), as the platform's code. */
const CODE_OF_STATUS: Record<number, ErrorCode> = {
  400: 'VALIDATION',
  401: 'UNAUTHORIZED',
  403: 'FORBIDDEN',
  404: 'NOT_FOUND',
  409: 'CONFLICT',
  413: 'PAYLOAD_TOO_LARGE',
  429: 'RATE_LIMITED',
  503: 'UNAVAILABLE',
};

/**
 * Any error, as the platform's problem document.
 *
 * Domain code throws `AppError`s (service-kit's taxonomy), and those map exactly as before. Errors
 * the framework raises are mapped by their status: Nest's `HttpException` (an unknown route is a
 * `NotFoundException`) and Fastify's own errors, which carry a `statusCode` (a malformed body, a
 * body over the limit, an unsupported media type). A 4xx keeps its message, since it describes
 * the caller's request. Anything else is a 500 and deliberately opaque.
 */
export function problemOfError(err: unknown, correlationId: string): Problem {
  if (err instanceof AppError) return toProblem(err, correlationId);
  const status =
    err instanceof HttpException
      ? err.getStatus()
      : typeof (err as { statusCode?: unknown } | null)?.statusCode === 'number'
        ? (err as { statusCode: number }).statusCode
        : 500;
  if (status >= 400 && status < 500) {
    return problemOf({
      code: CODE_OF_STATUS[status] ?? 'VALIDATION',
      status,
      message: (err as Error).message,
      correlationId,
    });
  }
  return toProblem(err, correlationId);
}

/**
 * The one exception filter. It carries no `@Catch()`, and a filter without one catches everything:
 * a controller's throw, a param decorator's, a parser's and an unknown route's all end here.
 */
class ProblemFilter implements ExceptionFilter {
  private readonly onError: ServiceShellOptions['onError'];
  private readonly mapError: (err: unknown) => unknown;
  private readonly loggableUrl: (url: string) => string;

  constructor(options: ServiceShellOptions) {
    this.onError = options.onError;
    this.mapError = options.mapError ?? ((err) => err);
    this.loggableUrl = options.loggableUrl ?? ((url) => url);
  }

  catch(exception: unknown, host: ArgumentsHost): void {
    const http = host.switchToHttp();
    const req = http.getRequest<FastifyRequest>();
    const reply = http.getResponse<FastifyReply>();
    // A request that failed before the onRequest hook (rare: a malformed URL) has no id yet.
    const correlationId = req.correlationId ?? ulid();
    const problem = problemOfError(this.mapError(exception), correlationId);
    // 5xx only. A 404 or a 409 is the service saying no correctly; logging those at error level
    // trains everyone to ignore the error log. A 500 is deliberately opaque to the caller, which
    // makes it invisible to the operator too unless the service says so itself, here.
    if (problem.status >= 500) {
      this.onError?.(exception, {
        correlationId,
        method: req.method,
        url: this.loggableUrl(req.url),
      });
    }
    void reply.code(problem.status).type(PROBLEM_CONTENT_TYPE).send(problem);
  }
}

/**
 * A service's HTTP application: its Nest module on Fastify, inside the shared shell, initialised
 * and ready for `inject()` (tests) or `listen()` (`main.ts`).
 */
export async function createServiceApp(
  module: Type<unknown> | DynamicModule,
  options: ServiceShellOptions,
): Promise<NestFastifyApplication> {
  const app = await NestFactory.create<NestFastifyApplication>(
    module,
    new FastifyAdapter({ logger: false }),
    {
      // The service logs through service-kit's structured logger; Nest's own would be a second
      // format in the same stream.
      logger: false,
      // A wiring error (a provider Nest cannot resolve) must THROW, with its message, out of
      // create() and so out of main.ts. Nest's default calls process.exit(1), and with the logger
      // off that exit says nothing at all.
      abortOnError: false,
      // The shell decides how JSON is parsed (lenientJson), not Nest.
      bodyParser: false,
    },
  );
  const fastify = app.getHttpAdapter().getInstance();
  const health = options.health ?? new HealthRegistry();
  const metrics = options.metrics ?? new MetricRegistry();
  const signals = goldenSignals(metrics, options.service);

  if (options.lenientJson) {
    fastify.removeContentTypeParser('application/json');
    fastify.addContentTypeParser('application/json', { parseAs: 'string' }, (req, body, done) => {
      req.rawBody = typeof body === 'string' ? body : '';
      const raw = typeof body === 'string' ? body.trim() : '';
      if (raw === '') return done(null, options.emptyJsonBody === 'none' ? undefined : {});
      try {
        done(null, JSON.parse(raw));
      } catch {
        // Malformed JSON is still the caller's error, and still a 400.
        const err = new SyntaxError('body is not valid JSON') as SyntaxError & {
          statusCode: number;
        };
        err.statusCode = 400;
        done(err, undefined);
      }
    });
  }

  // --- correlation + tracing: issue or adopt, for every request including failures ---------------
  fastify.addHook('onRequest', (req, _reply, done) => {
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
      const route = req.routeOptions.url ?? req.url;
      // Checked before the tracer, so an untraced request costs nothing at all, not even an id.
      if (!options.tracer || quiet(route)) return done();
      // The span name is the route TEMPLATE, never the raw path: `GET /x/01H2XK…` would be one
      // distinct operation per id in every trace UI — the cardinality trap.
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
  fastify.addHook('onRequestAbort', (req, done) => {
    leave(req);
    done();
  });

  fastify.addHook('onResponse', (req, reply, done) => {
    leave(req);
    if (req.span) {
      req.span.setAttribute('http.response.status_code', reply.statusCode);
      // 5xx only: a 403 or a 404 is the system working as designed.
      if (reply.statusCode >= 500) req.span.setError(`HTTP ${reply.statusCode}`);
      req.span.end();
    }
    const template = req.routeOptions.url ?? req.url;
    signals.observe({
      method: req.method,
      route: template,
      status: reply.statusCode,
      duration: (Date.now() - req.startedAt) / 1000,
    });
    // The access record (#245). The POLICY decides what is worth a line: every non-2xx, every slow
    // request, and a sample of the rest, default 0, because the golden signals already describe a
    // fast 200.
    if (options.onAccessLog && !quiet(template)) {
      const latencyMs = Date.now() - req.startedAt;
      if (shouldLogAccess({ status: reply.statusCode, latencyMs }, options.accessLogPolicy)) {
        const userId = req.headers[INTERNAL_HEADERS.user];
        options.onAccessLog(
          accessRecord({
            requestId: req.correlationId,
            method: req.method,
            // The TEMPLATE, never req.url — a ULID in a log field is the cardinality trap again.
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
  app.useGlobalFilters(new ProblemFilter(options));

  // --- probes and the scraper -----------------------------------------------------------------------
  fastify.get('/metrics', async (_req, reply) =>
    reply.header('content-type', metrics.contentType).send(metrics.expose()),
  );
  // Liveness: is the process wedged. No dependencies, or a dependency outage becomes a restart loop.
  fastify.get('/healthz', async () => health.liveness());
  // Readiness: should traffic come here. This one DOES ask the dependencies.
  fastify.get('/readyz', async (_req, reply) => {
    const report = await health.readiness();
    return reply.code(report.status === 'ready' ? 200 : 503).send(report);
  });

  options.configure?.(fastify);

  // --- the served document (ADR-0014 §5) -----------------------------------------------------------
  //
  // A projection of the controllers, at /docs (the UI) and /docs-json. The contract is still the
  // stub in docs/architecture/openapi: `contractDrift` (./contract.ts) holds this to it in tests.
  const document = SwaggerModule.createDocument(
    app,
    new DocumentBuilder()
      .setTitle(`Atlas ${options.service}`)
      .setVersion(options.version ?? '0.1.0')
      .build(),
  );
  SwaggerModule.setup('docs', app, document);

  await app.init();
  await fastify.ready();
  return app;
}

declare module 'fastify' {
  interface FastifyRequest {
    correlationId: string;
    startedAt: number;
    inFlight?: boolean;
    span?: Span;
    rawBody?: string;
  }
}

// Who is calling, as the gateway established them, for a Nest handler.

import { createParamDecorator, type ExecutionContext } from '@nestjs/common';
import type { FastifyRequest } from 'fastify';
import { Unauthorized } from '@atlas/service-kit';

/** Header names the gateway establishes and a service trusts. A service never sees a token. */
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
 * Both headers are required and neither is defaulted: every row and every message on this platform
 * is channel-scoped (AGENTS.md §5.3), so a request without a channel cannot be served. The gateway
 * strips these from client requests and sets them from verified claims; a request that reaches a
 * service without them did not come through the gateway, and is refused.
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

const requestOf = (ctx: ExecutionContext): FastifyRequest => ctx.switchToHttp().getRequest();

/**
 * `@CallerOf() caller: Caller` — the gateway's caller, or a 401 before the handler runs.
 *
 * A param decorator's throw reaches the shell's one exception filter like a handler's does, so the
 * refusal is the same problem document either way.
 */
export const CallerOf = createParamDecorator((_data: unknown, ctx: ExecutionContext): Caller =>
  callerOf(requestOf(ctx).headers),
);

/** `@Correlation() correlationId: string` — the request's id, issued or adopted by the shell. */
export const Correlation = createParamDecorator(
  (_data: unknown, ctx: ExecutionContext): string => requestOf(ctx).correlationId,
);

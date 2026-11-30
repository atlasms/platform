// The gateway, as the CLI calls it: the same public API Studio uses, with a bearer token. An
// import is therefore a run of ORDINARY admin writes — authorized by the owning service, audited
// with a field-level delta, announced as config.changed — and never a side door into a database.

export type Fetch = typeof fetch;

export class GatewayError extends Error {
  readonly status: number;
  readonly code: string | undefined;

  constructor(status: number, message: string, code?: string) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

export interface Gateway {
  readonly baseUrl: string;
  request<T>(
    method: string,
    path: string,
    options?: { query?: Record<string, string | number | boolean | undefined>; body?: unknown },
  ): Promise<T>;
}

async function problem(res: Response): Promise<GatewayError> {
  const text = await res.text();
  try {
    const body = JSON.parse(text) as { message?: string; detail?: string; code?: string };
    return new GatewayError(res.status, body.message ?? body.detail ?? text, body.code);
  } catch {
    return new GatewayError(res.status, text || res.statusText);
  }
}

export function gateway(options: { baseUrl: string; token: string; fetch?: Fetch }): Gateway {
  const doFetch = options.fetch ?? fetch;
  return {
    baseUrl: options.baseUrl,
    async request<T>(
      method: string,
      path: string,
      init: { query?: Record<string, string | number | boolean | undefined>; body?: unknown } = {},
    ): Promise<T> {
      const url = new URL(path, options.baseUrl);
      for (const [k, v] of Object.entries(init.query ?? {})) {
        if (v !== undefined) url.searchParams.set(k, String(v));
      }
      const res = await doFetch(url, {
        method,
        headers: {
          authorization: `Bearer ${options.token}`,
          ...(init.body === undefined ? {} : { 'content-type': 'application/json' }),
        },
        ...(init.body === undefined ? {} : { body: JSON.stringify(init.body) }),
      });
      if (!res.ok) throw await problem(res);
      if (res.status === 204) return undefined as T;
      return (await res.json()) as T;
    },
  };
}

/** Sign in through the gateway (IAM's `/auth/login`) and answer the access token. */
export async function login(
  baseUrl: string,
  username: string,
  password: string,
  doFetch: Fetch = fetch,
): Promise<string> {
  const res = await doFetch(new URL('/auth/login', baseUrl), {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ username, password }),
  });
  if (!res.ok) throw await problem(res);
  const body = (await res.json()) as { accessToken?: string };
  if (!body.accessToken) throw new GatewayError(res.status, 'the login answered no accessToken');
  return body.accessToken;
}

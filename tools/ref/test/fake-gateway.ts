// A stateful stand-in for the gateway: the four owners' routes the areas call, each with the
// owner's compare-and-set — a stale or missing version is a 409, as the real services answer it.
// One fake per ENVIRONMENT, so a test can export from one and import into another.

let seq = 0;
const ulid = (): string => `01J${String(++seq).padStart(23, '0')}`;

export interface Term {
  id: string;
  vocabulary: string;
  key: string;
  labels: Record<string, string>;
  sortOrder: number;
  version: number;
  deprecatedAt?: string;
  replacedById?: string;
  [field: string]: unknown;
}

export class FakeEnvironment {
  readonly token = 'tok';
  settings = new Map<string, { value: unknown; set: boolean; version: number }>();
  readonly settingKeys = ['review.rejectedRetention', 'search.pageSize'];
  terms: Term[] = [];
  overrides = new Map<string, { version: number; [field: string]: unknown }>();
  readonly builtInTypes = ['asset.approved', 'transcode.failed'];
  profiles = new Map<
    string,
    { id: string; channelId: string | null; version: number; [f: string]: unknown }
  >();
  /** Every write, as `METHOD path` — what an import actually did. */
  writes: string[] = [];

  readonly fetch = async (
    input: string | URL | Request,
    init: RequestInit = {},
  ): Promise<Response> => {
    const url = new URL(String(input));
    const method = init.method ?? 'GET';
    const body = init.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : undefined;
    if (url.pathname === '/auth/login') {
      return body?.['password'] === 'pw'
        ? json(200, { accessToken: this.token })
        : json(401, { message: 'no' });
    }
    if (new Headers(init.headers).get('authorization') !== `Bearer ${this.token}`) {
      return json(401, { code: 'UNAUTHORIZED', message: 'no token' });
    }
    if (method !== 'GET') this.writes.push(`${method} ${url.pathname}`);
    try {
      return this.route(method, url, body);
    } catch (err) {
      const e = err as { status?: number; message: string };
      return json(e.status ?? 500, { message: e.message });
    }
  };

  private route(method: string, url: URL, body: Record<string, unknown> | undefined): Response {
    const p = url.pathname;
    const version = url.searchParams.has('version')
      ? Number(url.searchParams.get('version'))
      : undefined;
    let m: RegExpMatchArray | null;

    if (p === '/api/v1/settings/mam' && method === 'GET') {
      return json(200, {
        area: 'mam',
        configVersion: 1,
        settings: this.settingKeys.map((key) => ({
          key,
          levels: Object.fromEntries(
            ['deployment', 'channel']
              .filter((l) => this.settings.has(`${key}@${l}`))
              .map((l) => {
                const row = this.settings.get(`${key}@${l}`)!;
                return [
                  l,
                  {
                    ...(row.set ? { value: row.value } : {}),
                    set: row.set,
                    version: row.version,
                    updatedBy: 'x',
                    updatedAt: 'x',
                  },
                ];
              }),
          ),
        })),
      });
    }
    if ((m = p.match(/^\/api\/v1\/settings\/mam\/([^/]+)$/)) && method === 'PUT') {
      const key = decodeURIComponent(m[1]!);
      if (!this.settingKeys.includes(key)) throw { status: 404, message: 'no such setting' };
      const id = `${key}@${String(body!['level'])}`;
      const row = this.settings.get(id);
      if ((row?.version ?? undefined) !== version) throw { status: 409, message: 'stale' };
      this.settings.set(id, { value: body!['value'], set: true, version: (row?.version ?? 0) + 1 });
      return json(200, {});
    }

    if ((m = p.match(/^\/api\/v1\/vocabularies\/([a-z-]+)$/))) {
      const vocabulary = m[1]!;
      if (method === 'GET') {
        const all = url.searchParams.get('includeDeprecated') === 'true';
        return json(
          200,
          this.terms.filter((t) => t.vocabulary === vocabulary && (all || !t.deprecatedAt)),
        );
      }
      if (this.terms.some((t) => t.vocabulary === vocabulary && t.key === body!['key'])) {
        throw { status: 409, message: 'key exists' };
      }
      const term: Term = {
        id: ulid(),
        vocabulary,
        sortOrder: 0,
        version: 1,
        ...(body as { key: string; labels: Record<string, string> }),
      };
      this.terms.push(term);
      return json(201, term);
    }
    if ((m = p.match(/^\/api\/v1\/vocabularies\/([a-z-]+)\/([0-9A-Z]+)(\/merge)?$/))) {
      const term = this.terms.find((t) => t.id === m![2]);
      if (!term) throw { status: 404, message: 'no term' };
      if (m[3]) {
        if (term.version !== body!['version']) throw { status: 409, message: 'stale' };
        term.replacedById = String(body!['into']);
        term.deprecatedAt = 'now';
      } else {
        if (term.version !== version) throw { status: 409, message: 'stale' };
        const { deprecated, ...rest } = body!;
        Object.assign(term, rest);
        if (deprecated === true) term.deprecatedAt = 'now';
        if (deprecated === false) delete term.deprecatedAt;
      }
      term.version += 1;
      return json(200, term);
    }

    if (p === '/api/v1/notification-types' && method === 'GET') {
      return json(200, {
        items: this.builtInTypes.map((key) => {
          const o = this.overrides.get(key);
          return o
            ? { key, event: key, recipients: 'x', vars: [], origin: 'channel', ...o }
            : {
                key,
                event: key,
                recipients: 'x',
                vars: [],
                severity: 'info',
                enabled: true,
                defaultOn: true,
                mandatory: false,
                title: { en: key },
                origin: 'built-in',
                version: 0,
              };
        }),
      });
    }
    if ((m = p.match(/^\/api\/v1\/notification-types\/(.+)$/)) && method === 'PUT') {
      const key = decodeURIComponent(m[1]!);
      if (!this.builtInTypes.includes(key)) throw { status: 422, message: 'UNKNOWN_TYPE' };
      const current = this.overrides.get(key)?.version ?? 0;
      if (current !== version) throw { status: 409, message: 'stale' };
      this.overrides.set(key, {
        severity: 'info',
        enabled: true,
        defaultOn: true,
        mandatory: false,
        title: { en: key },
        ...body,
        version: current + 1,
      });
      return json(200, {});
    }

    if (p === '/api/v1/profiles') {
      if (method === 'GET') return json(200, [...this.profiles.values()]);
      const channelId = body!['channelId'] === null ? null : 'ch12';
      const id = `${channelId ?? 'platform'}/${String(body!['id'])}`;
      if (this.profiles.has(id)) throw { status: 409, message: 'exists' };
      this.profiles.set(id, { ...body, id: String(body!['id']), channelId, version: 1 });
      return json(201, this.profiles.get(id));
    }
    if ((m = p.match(/^\/api\/v1\/profiles\/(.+)$/)) && method === 'PUT') {
      const scope = url.searchParams.get('scope') ?? 'channel';
      const id = `${scope === 'platform' ? 'platform' : 'ch12'}/${decodeURIComponent(m[1]!)}`;
      const current = this.profiles.get(id);
      if (!current) throw { status: 404, message: 'no profile' };
      if (current.version !== body!['version']) throw { status: 409, message: 'stale' };
      const { version: _v, ...rest } = body!;
      this.profiles.set(id, {
        ...rest,
        id: current.id,
        channelId: current.channelId,
        version: current.version + 1,
      });
      return json(200, this.profiles.get(id));
    }
    throw { status: 404, message: `no route ${method} ${p}` };
  }
}

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

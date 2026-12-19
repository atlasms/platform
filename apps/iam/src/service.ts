// EP-10.2 — login / refresh / logout. CORRECTNESS-CRITICAL.
// EP-10.5 — the compiled effective policy.
// EP-10.8 — the login-event audit trail.

import { SERVICE_TOKEN_TTL, clientSecretMatches, hashClientSecret } from './client-secrets.ts';
import { ulid } from '@atlas/contracts';
import {
  Forbidden,
  MetricRegistry,
  NotFound,
  Unauthorized,
  ValidationError,
} from '@atlas/service-kit';
import { compile, type EffectivePolicy, type Rule, type Role } from '@atlas/policy';
import { authSignals, type AuthSignals, type LoginOutcome } from './auth-signals.ts';
import {
  clearFailures,
  clearLock,
  DEFAULT_LOCKOUT,
  lockExpired,
  nextFailure,
  type LockoutPolicy,
} from './lockout.ts';
import { hashPassword, needsRehash, verifyPassword } from './passwords.ts';
import { hashRefreshToken, mintRefreshToken, signAccessToken, type KeyRing } from './tokens.ts';
import { sqliteIamStore } from './store-sqlite.ts';
import type { IamStore, IamTx, LoginEvent, User } from './store.ts';

export interface IamOptions {
  keyRing: KeyRing;
  /** `pgIamStore` in production; omitted, an in-memory sqlite double — tests and the walking skeleton. */
  store?: IamStore;
  issuer?: string;
  audience?: string;
  accessTokenTtl?: string;
  refreshTokenTtlMs?: number;
  /**
   * Registry backing `/metrics`. Omit and the service makes its own, which `buildIamApp` then
   * exposes — so metrics cannot be forgotten by leaving a wiring step out. There is exactly ONE
   * place to inject a registry into IAM, and it is here.
   */
  metrics?: MetricRegistry;
  /** Failed-attempt lockout thresholds (#240). Defaults to {@link DEFAULT_LOCKOUT}. */
  lockout?: Partial<LockoutPolicy>;
  /** Injected so tests are deterministic. */
  now?: () => number;
}

export interface LoginContext {
  ip?: string;
  userAgent?: string;
}

export interface TokenPair {
  accessToken: string;
  refreshToken: string;
  expiresIn: string;
  permVersion: number;
}

const DAY = 24 * 60 * 60 * 1000;

/** A channel id as IAM accepts one to switch to: what grants and rows name channels by. */
const CHANNEL_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

/**
 * Why a person may NOT move their session into `channelId` — or `undefined` when they may
 * (EP-30.4; authorization-model §5b). The token's channel IS tenant isolation: every service
 * compares a resource's channel with it, and a rule with no `channelIds` (every role assignment
 * and group role today) matches whatever channel that is. So a switch must never carry such a
 * rule somewhere new:
 *
 * - the HOME channel is always allowed — the session's first channel, nothing changes;
 * - a principal with NO home channel is platform-wide by intent: its unscoped rules already reach
 *   every channel, and a token for one of them widens nothing;
 * - otherwise only a channel a rule NAMES, and only when NONE of the person's rules is unscoped —
 *   an unscoped role assigned for ch12 would otherwise become a grant in ch99.
 *
 * Scopes are read exactly as @atlas/policy matches them: `channelIds: []` names no channel.
 */
export function channelSwitchRefusal(
  home: string | undefined,
  rules: readonly Rule[],
  channelId: string,
): string | undefined {
  if (channelId === home || home === undefined) return undefined;
  if (rules.some((r) => r.scope?.channelIds === undefined)) {
    return `your grants are not bounded to channels — an unscoped rule would apply in ${channelId} too; ask an administrator to scope them by channel`;
  }
  if (!rules.some((r) => r.scope?.channelIds?.includes(channelId))) {
    return `no grant in channel ${channelId}`;
  }
  return undefined;
}

export class IamService {
  readonly store: IamStore;
  /** Exposed so `buildIamApp` can serve it — see {@link IamOptions.metrics}. */
  readonly metrics: MetricRegistry;
  #signals: AuthSignals;
  #lockout: LockoutPolicy;
  #ring: KeyRing;
  #opts: Required<Pick<IamOptions, 'accessTokenTtl' | 'refreshTokenTtlMs'>> & IamOptions;
  #now: () => number;

  constructor(options: IamOptions) {
    this.store = options.store ?? sqliteIamStore();
    this.metrics = options.metrics ?? new MetricRegistry();
    this.#signals = authSignals(this.metrics);
    this.#lockout = { ...DEFAULT_LOCKOUT, ...options.lockout };
    this.#ring = options.keyRing;
    this.#now = options.now ?? Date.now;
    this.#opts = {
      ...options,
      accessTokenTtl: options.accessTokenTtl ?? '15m',
      refreshTokenTtlMs: options.refreshTokenTtlMs ?? 30 * DAY,
    };
  }

  // --- users ---------------------------------------------------------------

  async createUser(input: {
    username: string;
    kind?: User['kind'];
    password?: string;
    name?: string;
    channelId?: string;
    state?: User['state'];
  }): Promise<User> {
    const now = new Date(this.#now()).toISOString();
    const user: User = {
      id: ulid(),
      username: input.username,
      ...(input.kind === 'service' ? { kind: 'service' as const } : {}),
      state: input.state ?? 'active',
      permVersion: 1,
      version: 1,
      createdAt: now,
      ...(input.name !== undefined ? { name: input.name } : {}),
      ...(input.channelId !== undefined ? { channelId: input.channelId } : {}),
    };
    // The hash is computed before the transaction: argon2 takes ~100 ms and a connection should
    // not be held for it.
    const hash = input.password !== undefined ? await hashPassword(input.password) : undefined;
    if (hash !== undefined) user.lastPasswordChange = now;
    await this.store.transaction(async (tx) => {
      await tx.putUser(user); // a taken username is a Conflict, decided by the store
      if (hash !== undefined) await tx.putCredential({ userId: user.id, hash, updatedAt: now });
    });
    return user;
  }

  // --- authentication ------------------------------------------------------

  /**
   * Verify credentials and issue a token pair.
   *
   * Every outcome is recorded as a LoginEvent (EP-10.8), and every failure returns the SAME
   * message — an unknown username and a wrong password must be indistinguishable, or the
   * endpoint becomes an account-enumeration oracle.
   */
  async login(username: string, password: string, ctx: LoginContext = {}): Promise<TokenPair> {
    // The outcome is passed in at each call site rather than parsed back out of `reason`: `reason`
    // is prose for a human reading the audit trail, `outcome` is a closed label set (#205). Deriving
    // one from the other would make an edit to the wording silently fork a time series.
    const fail = async (
      outcome: LoginOutcome,
      reason: string,
      user?: User,
      result: LoginEvent['result'] = 'failure',
    ): Promise<never> => {
      this.#signals.login(outcome);
      await this.store.transaction((tx) =>
        this.#audit(tx, { username, result, reason, ctx, ...(user ? { userId: user.id } : {}) }),
      );
      throw new Unauthorized('invalid username or password');
    };

    const user = await this.store.userByUsername(username);
    const cred = user ? await this.store.credential(user.id) : undefined;

    // ONE argon2 verification on every path, before any branch — including the ones that will
    // refuse for a reason that has nothing to do with the password.
    //
    // The unknown-user case already did this. The others did not, and they returned in microseconds
    // while a wrong password cost ~100ms, so timing alone said "this account exists and is not
    // active". Lockout turns that from a leak into a tool: an attacker could DELIBERATELY lock an
    // account and then read the timing to confirm the username is real. Same work, every path.
    const passwordOk = await verifyPassword(password, cred?.hash ?? DUMMY_HASH);

    if (!user) return fail('unknown_user', 'unknown username');

    // An automatic lock lifts itself. Checked BEFORE the state test, so the very next attempt after
    // the window is an ordinary login rather than needing an operator (#240). The lift is written
    // with whatever this attempt decides, in the one transaction below.
    if (lockExpired(user, this.#now())) clearLock(user);

    if (user.state !== 'active') {
      // `user.state` is the outcome, narrowed to the non-active states — which is exactly what
      // LoginOutcome accepts, so a new UserState cannot reach here unlabelled.
      return fail(
        user.state,
        `account is ${user.state}`,
        user,
        user.state === 'locked' ? 'locked' : 'failure',
      );
    }

    if (!cred) return fail('no_credential', 'no password credential (SSO-only user)', user);
    // ADR-0013: a service principal never signs in with a password, whatever the store holds.
    if (user.kind === 'service')
      return fail('no_credential', 'a service principal has no password', user);

    if (!passwordOk) {
      // The run and the event, together: a crash between them would either lose a failure the
      // policy should count or record a lock the user record does not show.
      this.#signals.login('bad_password');
      await this.store.transaction(async (tx) => {
        await this.#recordFailure(tx, user);
        await this.#audit(tx, {
          username,
          userId: user.id,
          result: 'failure',
          reason: 'bad password',
          ctx,
        });
      });
      throw new Unauthorized('invalid username or password');
    }

    // Opportunistic upgrade: the only moment the plaintext is available.
    const rehash = needsRehash(cred.hash) ? await hashPassword(password) : undefined;

    const now = new Date(this.#now()).toISOString();
    user.lastLogin = now;
    if (ctx.ip !== undefined) user.lastIp = ctx.ip;
    // A correct password ends the run, however long it had grown. Nine failures then a success
    // must not leave the account one mistake from a lock a week later.
    clearFailures(user);
    this.#signals.login('success');

    // One unit of work: the user record (lock lift, run cleared, last login), the rehash, the
    // event, and the refresh token the pair is minted against.
    return this.store.transaction(async (tx) => {
      await tx.putUser(user);
      if (rehash !== undefined) {
        await tx.putCredential({ userId: user.id, hash: rehash, updatedAt: now });
      }
      await this.#audit(tx, { username, userId: user.id, result: 'success', ctx });
      // A session starts in the user's home channel (studio-frontend §3a).
      return this.#issue(tx, user, ulid(), undefined, user.channelId);
    });
  }

  /**
   * A SERVICE principal's token (ADR-0013; iam.md §13f): its id, a live client secret and the
   * channel it acts in, for a five-minute access token with `kind: 'service'` and no refresh token.
   *
   * Every refusal is the SAME 401 — unknown id, a person's id, a wrong or revoked secret, a
   * principal not active, no grant in the channel — so the route confirms nothing. Every live
   * secret's hash is compared, in constant time each, and an unknown principal still pays for one
   * comparison. Each answer is a LoginEvent, so the login history shows services too.
   */
  async serviceToken(
    clientId: string,
    clientSecret: string,
    channelId: string,
    ctx: LoginContext = {},
  ): Promise<{ accessToken: string; expiresIn: string; permVersion: number }> {
    const user = await this.store.user(clientId);
    const secrets = user?.kind === 'service' ? await this.store.clientSecrets(user.id) : [];
    let matched = false;
    for (const s of secrets) {
      if (s.revokedAt === undefined && clientSecretMatches(clientSecret, s.hash)) matched = true;
    }
    if (secrets.length === 0) clientSecretMatches(clientSecret, DUMMY_SECRET_HASH);

    const refuse = async (reason: string): Promise<never> => {
      await this.store.transaction((tx) =>
        this.#audit(tx, {
          username: user?.username ?? clientId,
          ...(user ? { userId: user.id } : {}),
          result: 'failure',
          reason: `client credentials: ${reason}`,
          ctx,
        }),
      );
      throw new Unauthorized('invalid client credentials');
    };
    if (!user || user.kind !== 'service') return refuse('not a service principal');
    if (!matched) return refuse('no live secret matches');
    if (user.state !== 'active') return refuse(`principal is ${user.state}`);

    const policy = await this.#compile(user);
    // A grant in the channel, or one bounded by no channel (which reaches every channel).
    const granted = policy.rules.some(
      (r) => r.scope?.channelIds === undefined || r.scope.channelIds.includes(channelId),
    );
    if (!granted) return refuse(`no grant in channel ${channelId}`);

    const permissions = [...new Set(policy.rules.flatMap((r) => r.permissions))].sort();
    const accessToken = await signAccessToken(this.#ring, {
      subject: user.id,
      permissions,
      permVersion: user.permVersion,
      channelId,
      kind: 'service',
      expiresIn: SERVICE_TOKEN_TTL,
      ...(this.#opts.issuer !== undefined ? { issuer: this.#opts.issuer } : {}),
      ...(this.#opts.audience !== undefined ? { audience: this.#opts.audience } : {}),
    });
    await this.store.transaction((tx) =>
      this.#audit(tx, {
        username: user.username,
        userId: user.id,
        result: 'success',
        reason: 'client credentials',
        ctx,
      }),
    );
    this.#signals.issued('client_credentials');
    return { accessToken, expiresIn: SERVICE_TOKEN_TTL, permVersion: user.permVersion };
  }

  /**
   * Rotate a refresh token.
   *
   * **Reuse of an already-rotated token revokes the entire family.** A refresh token is
   * single-use; seeing one twice means either a replay or a stolen token, and the safe response
   * is to invalidate every descendant of that login rather than guess which holder is genuine.
   */
  async refresh(refreshToken: string): Promise<TokenPair> {
    return this.#rotate(refreshToken);
  }

  /**
   * Move the session to another channel (EP-30.4; decided 2026-12-05): a refresh that mints the new
   * access token for `channelId` — same session, same refresh family, the token rotated as a
   * refresh rotates it. Only where {@link channelSwitchRefusal} allows — never by carrying an
   * unscoped rule into a channel it was not granted for; refused BEFORE the token is consumed, so
   * a refused switch leaves the session as it was. The gateway keeps trusting only signed claims:
   * nothing a client sends names a channel.
   */
  async switchChannel(refreshToken: string, channelId: unknown): Promise<TokenPair> {
    if (typeof channelId !== 'string' || !CHANNEL_ID.test(channelId)) {
      throw new ValidationError(
        'channelId: is required — letters, digits, dot, dash or underscore, at most 64',
      );
    }
    return this.#rotate(refreshToken, async (user) => {
      const policy = await this.#compile(user);
      const refused = channelSwitchRefusal(user.channelId, policy.rules, channelId);
      if (refused !== undefined) throw new Forbidden(refused);
      return channelId;
    });
  }

  /**
   * Rotate a refresh token: refuse a reused, expired or inactive one (a reuse revokes the family),
   * claim it, and issue the next pair — in the session's channel, or in the one `chooseChannel`
   * returns (which may refuse, before anything is claimed).
   */
  async #rotate(
    refreshToken: string,
    chooseChannel?: (user: User) => Promise<string>,
  ): Promise<TokenPair> {
    const hash = hashRefreshToken(refreshToken);
    const record = await this.store.refreshTokenByHash(hash);

    if (!record) {
      this.#signals.refresh('unknown_token');
      throw new Unauthorized('invalid refresh token');
    }

    // Breach signal: revoke the whole family, not just this token. Counted by the store, so the
    // metric reports tokens this event actually killed — a second replay of the same token revokes
    // nothing and must not look like a second breach.
    const revokeFamily = async (): Promise<never> => {
      const at = new Date(this.#now()).toISOString();
      const family = await this.store.family(record.familyId);
      const sessions = await this.store.transaction((tx) =>
        tx.revokeTokens(
          family.map((r) => r.id),
          at,
        ),
      );
      this.#signals.refresh('reuse_detected');
      this.#signals.revoked('reuse', sessions);
      throw new Unauthorized('refresh token reuse detected; session family revoked');
    };

    if (record.revokedAt !== undefined) return revokeFamily();

    if (Date.parse(record.expiresAt) <= this.#now()) {
      this.#signals.refresh('expired');
      throw new Unauthorized('refresh token expired');
    }

    const user = await this.store.user(record.userId);
    if (!user || user.state !== 'active') {
      this.#signals.refresh('inactive_account');
      throw new Unauthorized('account is not active');
    }

    // Claim the token by revoking it, and let the database count. Two concurrent refreshes with
    // the same token both read it unrevoked above; only one UPDATE lands, and the other sees 0 —
    // which is a reuse, and is handled as one.
    // The session's channel, carried forward — or the one asked for, checked before the claim.
    const channelId = chooseChannel
      ? await chooseChannel(user)
      : (record.channelId ?? user.channelId);
    const pair = await this.store.transaction(async (tx) => {
      const claimed = await tx.revokeTokens([record.id], new Date(this.#now()).toISOString());
      if (claimed === 0) return undefined;
      return this.#issue(tx, user, record.familyId, record.id, channelId);
    });
    if (pair === undefined) return revokeFamily();
    this.#signals.refresh('success');
    return pair;
  }

  /**
   * Lift a lock, automatic or administrative, and start the user clean (#240).
   *
   * The escape hatch the time bound is not: an operator must be able to give someone their account
   * back now, and must be able to clear a lock they set themselves for cause.
   */
  async unlock(userId: string): Promise<User> {
    const user = await this.store.user(userId);
    if (!user) throw new Unauthorized('unknown user');
    clearLock(user);
    await this.store.transaction((tx) => tx.putUser(user));
    return user;
  }

  /** Revoke one session, or every session for the user. */
  async logout(refreshToken: string, options: { allSessions?: boolean } = {}): Promise<void> {
    const hash = hashRefreshToken(refreshToken);
    const record = await this.store.refreshTokenByHash(hash);
    if (!record) return; // idempotent: logging out twice is not an error

    const at = new Date(this.#now()).toISOString();
    const targets = options.allSessions
      ? await this.store.userTokens(record.userId)
      : await this.store.family(record.familyId);

    const sessions = await this.store.transaction((tx) =>
      tx.revokeTokens(
        targets.map((r) => r.id),
        at,
      ),
    );
    // Logging out twice is idempotent, so the second call revokes nothing and records nothing.
    this.#signals.revoked('logout', sessions);
  }

  // --- authorization -------------------------------------------------------

  /**
   * The compiled effective policy: the union of the user's own rules and all their groups'
   * rules, flattened through roles. Compiled once per `permVersion`, not per request.
   */
  async effectivePolicy(userId: string): Promise<EffectivePolicy> {
    const user = await this.store.user(userId);
    if (!user) throw new Unauthorized('unknown user');
    return this.#compile(user);
  }

  /**
   * Who a user is as an ADDRESSEE (EP-25.3): their groups, and every role they hold — assigned
   * directly or carried by a group. Notifications asks when an inbox is read, so a task offered to
   * a role reaches whoever holds it NOW (decided 2026-10-16). A disabled user is addressed as
   * nobody; a locked one is still themselves.
   */
  async principals(
    userId: string,
  ): Promise<{ userId: string; groups: string[]; roles: string[]; permVersion: number }> {
    const user = await this.store.user(userId);
    if (!user || user.state === 'disabled') throw new NotFound(`user ${userId}`);
    const roles = new Set<string>();
    for (const a of await this.store.assignments(user.id)) if (a.roleId) roles.add(a.roleId);
    const groups: string[] = [];
    for (const m of await this.store.memberships(user.id)) {
      const g = await this.store.group(m.groupId);
      if (!g) continue;
      groups.push(g.id);
      for (const r of g.roleIds ?? []) roles.add(r);
    }
    return {
      userId: user.id,
      groups: groups.sort(),
      roles: [...roles].sort(),
      permVersion: user.permVersion,
    };
  }

  async #compile(user: User): Promise<EffectivePolicy> {
    const roleById = new Map((await this.store.roles()).map((r) => [r.id, r]));
    const rules: Rule[] = [];
    const roles: Role[] = [];
    for (const a of await this.store.assignments(user.id)) {
      if (a.rule) rules.push(a.rule);
      if (a.roleId) {
        const role = roleById.get(a.roleId);
        if (role) roles.push(role);
      }
    }

    const groups: { id: string; rules?: Rule[]; roles?: Role[] }[] = [];
    for (const m of await this.store.memberships(user.id)) {
      const g = await this.store.group(m.groupId);
      if (!g) continue;
      const groupRoles = (g.roleIds ?? [])
        .map((id) => roleById.get(id))
        .filter((r): r is NonNullable<typeof r> => r !== undefined);
      groups.push({
        id: g.id,
        ...(g.rules ? { rules: g.rules } : {}),
        ...(groupRoles.length > 0 ? { roles: groupRoles } : {}),
      });
    }

    const started = performance.now();
    const policy = compile({
      subjectId: user.id,
      permVersion: user.permVersion,
      rules,
      roles,
      groups,
    });
    this.#signals.policyCompiled((performance.now() - started) / 1000);
    return policy;
  }

  /**
   * Bump the user's permission version. Any access token issued before this is refused at the
   * edge, so revocation lands within one access-token TTL rather than waiting for expiry.
   */
  async bumpPermVersion(userId: string): Promise<number> {
    const user = await this.store.user(userId);
    if (!user) throw new Unauthorized('unknown user');
    user.permVersion += 1;
    await this.store.transaction((tx) => tx.putUser(user));
    return user.permVersion;
  }

  // --- internals -----------------------------------------------------------

  async #issue(
    tx: IamTx,
    user: User,
    familyId: string,
    rotatedFrom: string | undefined,
    channelId: string | undefined,
  ): Promise<TokenPair> {
    const policy = await this.#compile(user);
    const permissions = [...new Set(policy.rules.flatMap((r) => r.permissions))].sort();

    const accessToken = await signAccessToken(this.#ring, {
      subject: user.id,
      permissions,
      permVersion: user.permVersion,
      expiresIn: this.#opts.accessTokenTtl,
      ...(channelId !== undefined ? { channelId } : {}),
      ...(this.#opts.issuer !== undefined ? { issuer: this.#opts.issuer } : {}),
      ...(this.#opts.audience !== undefined ? { audience: this.#opts.audience } : {}),
    });

    const refreshToken = mintRefreshToken();
    const id = ulid();
    await tx.putRefreshToken({
      id,
      userId: user.id,
      tokenHash: hashRefreshToken(refreshToken),
      familyId,
      createdAt: new Date(this.#now()).toISOString(),
      expiresAt: new Date(this.#now() + this.#opts.refreshTokenTtlMs).toISOString(),
      ...(rotatedFrom !== undefined ? { rotatedFrom } : {}),
      ...(channelId !== undefined ? { channelId } : {}),
    });

    // Both grants land here, and `rotatedFrom` is what distinguishes them — a rotation always
    // names the token it replaced. Recorded after the store write, so the count is of pairs that
    // actually exist rather than of attempts.
    this.#signals.issued(rotatedFrom === undefined ? 'password' : 'refresh');

    return {
      accessToken,
      refreshToken,
      expiresIn: this.#opts.accessTokenTtl,
      permVersion: user.permVersion,
    };
  }

  /**
   * Fold one wrong password into the user's run, and lock the account if it trips the threshold.
   *
   * The attempt that trips it is still reported as `bad_password` — that is what happened, and the
   * lock applies from the NEXT attempt. Reporting it as `locked` would make the two counters
   * double-count one event and would tell the attacker precisely which guess closed the door.
   */
  async #recordFailure(tx: IamTx, user: User): Promise<void> {
    const now = this.#now();
    const next = nextFailure(user, now, this.#lockout);
    user.failedAttempts = next.failedAttempts;
    user.firstFailedAt = next.firstFailedAt;
    if (next.locked) {
      user.state = 'locked';
      user.lockedUntil = new Date(now + this.#lockout.durationMs).toISOString();
    }
    await tx.putUser(user);
    if (!next.locked) return;

    this.#signals.lockedOut();
    await this.#audit(tx, {
      username: user.username,
      userId: user.id,
      result: 'locked',
      reason: `locked after ${next.failedAttempts} consecutive failures, until ${user.lockedUntil}`,
      ctx: {},
    });
  }

  #audit(
    tx: IamTx,
    input: {
      username: string;
      userId?: string;
      result: LoginEvent['result'];
      reason?: string;
      ctx: LoginContext;
    },
  ): Promise<void> {
    return tx.appendLoginEvent({
      id: ulid(),
      username: input.username,
      at: new Date(this.#now()).toISOString(),
      result: input.result,
      ...(input.userId !== undefined ? { userId: input.userId } : {}),
      ...(input.reason !== undefined ? { reason: input.reason } : {}),
      ...(input.ctx.ip !== undefined ? { ip: input.ctx.ip } : {}),
      ...(input.ctx.userAgent !== undefined ? { userAgent: input.ctx.userAgent } : {}),
    });
  }
}

/** The SHA-256 of a secret nobody holds: what an unknown principal's attempt is compared with. */
const DUMMY_SECRET_HASH = hashClientSecret(`asc_${'0'.repeat(43)}-unheld`);

/**
 * A real argon2id hash of a value nobody knows, verified against when the username is unknown so
 * the failure path costs the same as a genuine one. Generated once at module load.
 */
const DUMMY_HASH =
  '$argon2id$v=19$m=19456,t=2,p=1$AAAAAAAAAAAAAAAAAAAAAA$' +
  'ZGVsaWJlcmF0ZWx5LWludmFsaWQtdGFnLXZhbHVlLS0tLS0';

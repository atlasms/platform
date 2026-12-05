// EP-30.4 — switching channel in Studio: the offer mirrors IAM's rule (an unscoped grant pins the
// session home), the switch rides the refresh single-flight slot, a refusal leaves the session as
// it was, and only IAM's new token moves it.

import { TestBed } from '@angular/core/testing';
import { provideHttpClient, withInterceptors } from '@angular/common/http';
import { HttpTestingController, provideHttpClientTesting } from '@angular/common/http/testing';
import { beforeEach, describe, expect, it } from 'vitest';
import { authInterceptor } from './auth.interceptor.ts';
import { AuthService } from './auth.service.ts';
import { switchableChannels } from './channels.ts';
import { SessionStore } from './session.store.ts';

const settle = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0));

function fakeJwt(claims: Record<string, unknown>): string {
  const b64 = (o: unknown) =>
    btoa(JSON.stringify(o)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  return `${b64({ alg: 'RS256' })}.${b64(claims)}.sig`;
}

const at = (channelId: string, n = 1) => fakeJwt({ sub: 'u1', channelId, permVersion: n });

describe('switchableChannels', () => {
  it('home and every channel a rule names — unless a rule is unscoped; no list without a home', () => {
    const named = (id: string, ...channelIds: string[]) => ({
      id,
      permissions: ['asset:read'],
      scope: { channelIds },
    });
    expect(switchableChannels('ch12', [named('a', 'ch99', 'ch12'), named('b', 'ch50')])).toEqual([
      'ch12',
      'ch50',
      'ch99',
    ]);
    expect(
      switchableChannels('ch12', [named('a', 'ch99'), { id: 'u', permissions: ['asset:write'] }]),
    ).toEqual(['ch12']);
    expect(switchableChannels(null, [named('a', 'ch99')])).toBeNull();
  });
});

describe('AuthService.switchChannel', () => {
  let auth: AuthService;
  let session: SessionStore;
  let http: HttpTestingController;

  beforeEach(async () => {
    TestBed.resetTestingModule();
    TestBed.configureTestingModule({
      providers: [
        provideHttpClient(withInterceptors([authInterceptor])),
        provideHttpClientTesting(),
      ],
    });
    auth = TestBed.inject(AuthService);
    session = TestBed.inject(SessionStore);
    http = TestBed.inject(HttpTestingController);
    const done = auth.signIn('sam', 'pw');
    http
      .expectOne('/auth/login')
      .flush({ accessToken: at('ch12'), refreshToken: 'r1', expiresIn: '15m', permVersion: 1 });
    await settle();
    http.expectOne('/api/v1/users/me/effective-permissions').flush({
      subjectId: 'u1',
      permVersion: 1,
      rules: [{ id: 'r', permissions: ['asset:read'], scope: { channelIds: ['ch12', 'ch99'] } }],
    });
    await done;
  });

  it("moves the session on IAM's new token; the next refresh presents the rotated one", async () => {
    expect(session.homeChannelId()).toBe('ch12');
    const moving = auth.switchChannel('ch99');
    const req = http.expectOne('/auth/channel');
    expect(req.request.body).toEqual({ refreshToken: 'r1', channelId: 'ch99' });
    req.flush({ accessToken: at('ch99'), refreshToken: 'r2', expiresIn: '15m', permVersion: 1 });
    await moving;
    expect(session.channelId()).toBe('ch99');
    // Home stays where the session began.
    expect(session.homeChannelId()).toBe('ch12');
    expect(auth.token()).toBe(at('ch99'));

    const refreshing = auth.refresh();
    expect(http.expectOne('/auth/refresh').request.body).toEqual({ refreshToken: 'r2' });
    http.verify({ ignoreCancelled: true });
    void refreshing;
  });

  it('never rotates alongside a refresh: one in flight is awaited first', async () => {
    const refreshing = auth.refresh();
    const moving = auth.switchChannel('ch99');
    await settle();
    // Only the refresh is out: the switch waits for its rotated token.
    const refresh = http.expectOne('/auth/refresh');
    http.expectNone('/auth/channel');
    refresh.flush({
      accessToken: at('ch12', 2),
      refreshToken: 'r2',
      expiresIn: '15m',
      permVersion: 2,
    });
    await refreshing;
    await settle();
    const req = http.expectOne('/auth/channel');
    expect(req.request.body).toEqual({ refreshToken: 'r2', channelId: 'ch99' });
    req.flush({ accessToken: at('ch99'), refreshToken: 'r3', expiresIn: '15m', permVersion: 2 });
    await moving;
    expect(session.channelId()).toBe('ch99');
  });

  it('a refusal leaves the session as it was; a 401 ends it', async () => {
    const refused = auth.switchChannel('ch50');
    http
      .expectOne('/auth/channel')
      .flush({ detail: 'no grant in channel ch50' }, { status: 403, statusText: 'Forbidden' });
    await expect(refused).rejects.toMatchObject({ status: 403 });
    expect(session.channelId()).toBe('ch12');
    expect(auth.token()).toBe(at('ch12'));

    const over = auth.switchChannel('ch99');
    http.expectOne('/auth/channel').flush({}, { status: 401, statusText: 'Unauthorized' });
    await expect(over).rejects.toMatchObject({ status: 401 });
    expect(session.isAuthenticated()).toBe(false);
  });
});

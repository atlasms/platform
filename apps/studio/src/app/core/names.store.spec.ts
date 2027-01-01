import { TestBed } from '@angular/core/testing';
import { Subject } from 'rxjs';
import { beforeEach, describe, expect, it } from 'vitest';
import type { User } from './generated/iam.types.ts';
import { NamesStore } from './names.store.ts';
import { SessionStore } from './session.store.ts';
import { UsersService } from './users.service.ts';

const user = (id: string, over: Partial<User> = {}): User => ({
  id,
  username: id + '-login',
  state: 'active',
  permVersion: 1,
  version: 1,
  createdAt: 'T',
  ...over,
});

function setup(permissions = ['user:admin']) {
  const asked: { query: unknown; answer: Subject<{ items: User[]; nextCursor?: string }> }[] = [];
  TestBed.configureTestingModule({
    providers: [
      {
        provide: UsersService,
        useValue: {
          list: (query: unknown) => {
            const answer = new Subject<{ items: User[]; nextCursor?: string }>();
            asked.push({ query, answer });
            return answer;
          },
        },
      },
    ],
  });
  const session = TestBed.inject(SessionStore);
  const signIn = (userId: string, granted: string[], channelId = 'ch12') =>
    session.signIn({
      userId,
      channelId,
      policy: { subjectId: userId, permVersion: 1, rules: [{ id: 'r', permissions: granted }] },
    });
  signIn('u1', permissions);
  return { asked, signIn, names: TestBed.inject(NamesStore) };
}

describe('who a user id is (EP-38.9)', () => {
  beforeEach(() => TestBed.resetTestingModule());

  it('whoever administers users reads the names, once, and services are not people', () => {
    const t = setup();
    t.names.load();
    t.names.load();
    expect(t.asked).toHaveLength(1);
    t.asked[0]!.answer.next({
      items: [user('u3', { name: 'Zoe' }), user('u2'), user('bot', { kind: 'service' })],
    });
    expect(t.names.nameOf('u3')).toBe('Zoe');
    expect(t.names.nameOf('u2')).toBe('u2-login');
    expect(t.names.nameOf('bot')).toBeNull();
    expect(t.names.people().map((p) => p.name)).toEqual(['u2-login', 'Zoe']);
  });

  it('reads every page', () => {
    const t = setup();
    t.names.load();
    t.asked[0]!.answer.next({ items: [user('a')], nextCursor: 'a' });
    expect(t.asked[1]!.query).toEqual({ limit: 200, after: 'a' });
    t.asked[1]!.answer.next({ items: [user('b')] });
    expect(t.names.people()).toHaveLength(2);
    expect(t.asked).toHaveLength(2);
  });

  it('for anybody else an id stays an id, except their own', () => {
    const t = setup(['news:write']);
    t.names.load();
    expect(t.asked).toHaveLength(0);
    expect(t.names.nameOf('u2')).toBeNull();
    expect(t.names.isMe('u1')).toBe(true);
    expect(t.names.isMe('u2')).toBe(false);
  });

  it('the next person in this window does not see the last one’s', () => {
    const t = setup();
    t.names.load();
    const first = t.asked[0]!.answer;
    first.next({ items: [user('u2')], nextCursor: 'u2' });
    t.signIn('u5', ['news:read']);
    t.names.load();
    expect(t.names.people()).toEqual([]);
    t.asked[1]!.answer.next({ items: [user('u3')] }); // the last one's second page, late
    expect(t.names.people()).toEqual([]);
  });

  it('a reading that failed is tried again by the next screen', () => {
    const t = setup();
    t.names.load();
    t.asked[0]!.answer.error(new Error('down'));
    t.names.load();
    expect(t.asked).toHaveLength(2);
  });
});

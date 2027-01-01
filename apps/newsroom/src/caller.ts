// Who is asking, and what every operation checks first.

import { canEnforce, type EffectivePolicy } from '@atlas/policy';
import { Conflict, Forbidden, NotFound } from '@atlas/service-kit';
import { mustBeOpen, type Rundown } from './rundown.ts';
import type { NewsroomStore } from './store.ts';
import type { Story } from './story.ts';

export interface Caller {
  userId: string;
  channelId: string;
  policy: EffectivePolicy;
  correlationId?: string;
}

/** Who a change is by: a person or, with no `userId`, this service on a message's account. */
export interface Author {
  channelId: string;
  userId?: string;
  correlationId?: string;
  /** The message that caused it. */
  causationId?: string;
}

export function authorize(caller: Caller, permission: string): void {
  const decision = canEnforce(caller.policy, permission, { channelId: caller.channelId });
  if (!decision.allowed) throw new Forbidden(decision.reason ?? `missing ${permission}`);
}

/** Another channel's is "not found", not "forbidden": a 403 would confirm it exists. */
export async function rundownOf(
  store: NewsroomStore,
  caller: Caller,
  id: string,
): Promise<Rundown> {
  const rundown = await store.rundown(id);
  if (rundown?.channelId !== caller.channelId) throw new NotFound(`rundown ${id}`);
  return rundown;
}

/** Open, and at the version the caller read. */
export async function rundownToChange(
  store: NewsroomStore,
  caller: Caller,
  id: string,
  version: number,
): Promise<Rundown> {
  const rundown = await rundownOf(store, caller, id);
  mustBeOpen(rundown);
  mustBeAt(rundown, version, `rundown ${rundown.title}`);
  return rundown;
}

/** As `rundownOf`. */
export async function storyOf(store: NewsroomStore, caller: Caller, id: string): Promise<Story> {
  const story = await store.story(id);
  if (story?.channelId !== caller.channelId) throw new NotFound(`story ${id}`);
  return story;
}

/** The caller's compare-and-set. */
export function mustBeAt(row: { version: number }, version: number, what: string): void {
  if (row.version !== version) {
    throw new Conflict(`${what} is at version ${row.version}, not ${version}: reload it`, {
      version: row.version,
    });
  }
}

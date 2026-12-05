// EP-30.7 — a person's Studio workspace, kept server-side per channel (FR-UI-3; decided 2026-12-05:
// per user and channel, not audited). Open tabs, editor groups, the side bar: a document Studio
// writes and IAM keeps without reading it, so it restores at the next sign-in on any device.
//
// It is the caller's own, always — `/users/me/workspace`, keyed by the token's subject and channel —
// so it needs no permission and reaches nobody else's. Presentation state, so no `audit.recorded`
// and no event: every tab opened would otherwise be a line in the audit log, and nothing consumes
// it. The one guard is compare-and-set on its version, so two tabs of one person cannot overwrite
// each other unseen.

import { Conflict, ValidationError } from '@atlas/service-kit';
import type { AdminCaller } from './admin.ts';
import type { IamStore } from './store.ts';

/** The most a workspace may weigh, serialized — generous for tabs, small for a store. */
export const WORKSPACE_MAX_BYTES = 64 * 1024;

export interface WorkspaceView {
  /** `null` until the person's first save in this channel. */
  layout: Record<string, unknown> | null;
  /** 0 until the first save; send it back as `?version=`. */
  version: number;
  updatedAt?: string;
}

export class Workspaces {
  private readonly store: IamStore;
  private readonly now: () => number;

  constructor(options: { store: IamStore; now?: () => number }) {
    this.store = options.store;
    this.now = options.now ?? Date.now;
  }

  async get(caller: AdminCaller): Promise<WorkspaceView> {
    const found = await this.store.workspace(caller.userId, caller.channelId ?? '');
    return found
      ? { layout: found.layout, version: found.version, updatedAt: found.updatedAt }
      : { layout: null, version: 0 };
  }

  /** Replace the workspace; `version` is the one read (0 for none yet). A mismatch is a 409. */
  async put(caller: AdminCaller, body: unknown, version: number): Promise<WorkspaceView> {
    if (typeof body !== 'object' || body === null || Array.isArray(body)) {
      throw new ValidationError('the body is { layout }');
    }
    const layout = (body as { layout?: unknown }).layout;
    if (typeof layout !== 'object' || layout === null || Array.isArray(layout)) {
      throw new ValidationError('layout must be an object');
    }
    const bytes = new TextEncoder().encode(JSON.stringify(layout)).length;
    if (bytes > WORKSPACE_MAX_BYTES) {
      throw new ValidationError(`layout is ${bytes} bytes; at most ${WORKSPACE_MAX_BYTES}`);
    }
    const channelId = caller.channelId ?? '';
    const next = {
      userId: caller.userId,
      channelId,
      layout: layout as Record<string, unknown>,
      version: version + 1,
      updatedAt: new Date(this.now()).toISOString(),
    };
    const written = await this.store.transaction((tx) => tx.putWorkspace(next, version));
    if (!written) {
      // Read after the failed write, outside it: what the caller must name next time.
      const current = (await this.store.workspace(caller.userId, channelId))?.version ?? 0;
      throw new Conflict(`the workspace is at version ${current}, not ${version}`, {
        version: current,
      });
    }
    return { layout: next.layout, version: next.version, updatedAt: next.updatedAt };
  }
}

import { Injectable, inject } from '@angular/core';
import { ApiClient } from './api-client.ts';
import type {
  CreateRundown,
  CreateStory,
  Rundown,
  RundownDetail,
  RundownPage,
  RundownState,
  RundownTemplate,
  Story,
  StoryPage,
  StoryStatus,
  UpdateRundown,
} from './generated/newsroom.types.ts';
import { NewsroomOperations as ops } from './generated/newsroom.operations.ts';

/**
 * Newsroom, through the gateway (EP-38.8; docs/architecture/services/newsroom.md). Types and
 * operations come from `generated/`, projected from `docs/architecture/openapi/newsroom.yaml`.
 *
 * Every write is over the version that was read, and a change made meanwhile is a 409. Who may do
 * what is Newsroom's to decide: `news:write`, `news:approve`, `news:send`.
 */
@Injectable({ providedIn: 'root' })
export class NewsroomService {
  private readonly api = inject(ApiClient);

  /** The channel's rundowns, the latest slot first; `date` narrows to one broadcast day. */
  rundowns(options: { date?: string; state?: RundownState; after?: string; limit?: number } = {}) {
    return this.api.call(ops.listRundowns, { query: { ...options } }).as<RundownPage>();
  }

  /** With its stories in running order, and its timing. */
  rundown(id: string) {
    return this.api.call(ops.getRundown, { params: { id } }).as<RundownDetail>();
  }

  createRundown(body: CreateRundown) {
    return this.api.call(ops.createRundown, { body }).as<Rundown>();
  }

  updateRundown(id: string, body: UpdateRundown) {
    return this.api.call(ops.updateRundown, { params: { id }, body }).as<Rundown>();
  }

  /** A draft only. Its stories stay, in no rundown. */
  deleteRundown(id: string, version: number) {
    return this.api.call(ops.deleteRundown, { params: { id }, query: { version } }).as<void>();
  }

  /**
   * The whole running order as it should be: a story it adds comes in, one it leaves out goes to no
   * rundown. A 409 with `details.rundownId` is a story that is in another rundown.
   */
  order(id: string, version: number, orderedStoryIds: readonly string[]) {
    return this.api
      .call(ops.orderRundown, { params: { id }, body: { version, orderedStoryIds } })
      .as<RundownDetail>();
  }

  /**
   * Send it to Scheduling. The answer says only that it is on its way: what Scheduling did with it
   * comes later, on `handoff`. A 409 with `details.problems` is everything that stops it.
   */
  handOff(id: string, version: number) {
    return this.api.call(ops.handOffRundown, { params: { id }, body: { version } }).as<Rundown>();
  }

  /** `rundownId: 'none'` is the stories in no rundown; `assignee: 'me'` the caller's own. */
  stories(
    options: {
      rundownId?: string;
      status?: StoryStatus;
      assignee?: string;
      q?: string;
      after?: string;
      limit?: number;
    } = {},
  ) {
    return this.api.call(ops.listStories, { query: { ...options } }).as<StoryPage>();
  }

  /** At the end of `rundownId`, or in no rundown. */
  createStory(body: CreateStory) {
    return this.api.call(ops.createStory, { body }).as<Story>();
  }

  /** The channel's rundown templates, by name. */
  templates() {
    return this.api.call(ops.listRundownTemplates, {}).as<RundownTemplate[]>();
  }
}

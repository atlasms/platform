import { Injectable, inject } from '@angular/core';
import { ApiClient } from './api-client.ts';
import type {
  AddParagraph,
  AnnouncePresence,
  CreateRundown,
  CreateStory,
  MoveStory,
  Paragraph,
  Presence,
  PromoteWire,
  Rundown,
  RundownDetail,
  RundownPage,
  RundownState,
  RundownTemplate,
  RundownTemplateInput,
  RundownTemplateReplace,
  Script,
  Story,
  StoryPage,
  StoryStatus,
  UpdateParagraph,
  UpdateRundown,
  UpdateStory,
  WireItem,
  WirePage,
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

  story(id: string) {
    return this.api.call(ops.getStory, { params: { id } }).as<Story>();
  }

  /** Its fields. Its status moves with {@link moveStory}, its rundown with {@link order}. */
  updateStory(id: string, body: UpdateStory) {
    return this.api.call(ops.updateStory, { params: { id }, body }).as<Story>();
  }

  /** One that has not aired; it leaves its rundown, and its script goes with it. */
  deleteStory(id: string, version: number) {
    return this.api.call(ops.deleteStory, { params: { id }, query: { version } }).as<void>();
  }

  /**
   * To Writing, Review or Ready. Back to Writing takes a reason, and Ready the version of the script
   * that was read: one that was changed since is a 409.
   */
  moveStory(id: string, body: MoveStory) {
    return this.api.call(ops.moveStory, { params: { id }, body }).as<Story>();
  }

  /** A story's script: its paragraphs, its timing, its clips' troubles and who has it open. */
  script(storyId: string) {
    return this.api.call(ops.getScript, { params: { storyId } }).as<Script>();
  }

  addParagraph(storyId: string, body: AddParagraph) {
    return this.api.call(ops.addParagraph, { params: { storyId }, body }).as<Paragraph>();
  }

  /** One paragraph, changed or moved. A 409 carries it as it is now, in `details.current`. */
  updateParagraph(storyId: string, id: string, body: UpdateParagraph) {
    return this.api.call(ops.updateParagraph, { params: { storyId, id }, body }).as<Paragraph>();
  }

  removeParagraph(storyId: string, id: string, version: number) {
    return this.api
      .call(ops.removeParagraph, { params: { storyId, id }, query: { version } })
      .as<void>();
  }

  /** "I am here": answers with everyone who has the script open. */
  present(storyId: string, body: AnnouncePresence) {
    return this.api.call(ops.announcePresence, { params: { storyId }, body }).as<Presence[]>();
  }

  /** What the agencies sent, the newest first. `q` is looked for in the headline and the text. */
  wires(
    options: { source?: string; q?: string; unused?: boolean; after?: string; limit?: number } = {},
  ) {
    return this.api.call(ops.listWires, { query: { ...options } }).as<WirePage>();
  }

  wire(id: string) {
    return this.api.call(ops.getWire, { params: { id } }).as<WireItem>();
  }

  /**
   * A story from a wire: its headline is the slug unless one is given, its text the first paragraphs.
   * A 409 with `details.storyId` alone is the story that somebody made from it first.
   */
  promoteWire(id: string, body: PromoteWire) {
    return this.api.call(ops.promoteWire, { params: { id }, body }).as<Story>();
  }

  /** The channel's rundown templates, by name. */
  templates() {
    return this.api.call(ops.listRundownTemplates, {}).as<RundownTemplate[]>();
  }

  /** `config:admin`, like the two below: a template is configuration. */
  createTemplate(body: RundownTemplateInput) {
    return this.api.call(ops.createRundownTemplate, { body }).as<RundownTemplate>();
  }

  /** The whole template. The rundowns that were made from it stay as they are. */
  replaceTemplate(id: string, body: RundownTemplateReplace) {
    return this.api
      .call(ops.replaceRundownTemplate, { params: { id }, body })
      .as<RundownTemplate>();
  }

  deleteTemplate(id: string, version: number) {
    return this.api
      .call(ops.deleteRundownTemplate, { params: { id }, query: { version } })
      .as<void>();
  }
}

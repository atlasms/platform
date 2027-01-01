// The service's public surface — what a test imports, and what `main.ts` wires.
export {
  buildNewsroomApp,
  callerOf,
  INTERNAL_HEADERS,
  NewsroomApi,
  NewsroomModule,
  RundownsController,
  ScriptsController,
  SettingsController,
  StoriesController,
  TemplatesController,
  WiresController,
  type NewsroomAppOptions,
} from './app.ts';
export {
  NewsroomService,
  type NewsroomServiceOptions,
  type RundownDetail,
  type RundownView,
} from './service.ts';
export type { Author, Caller } from './caller.ts';
export { Clips, MEDIA_EVENTS_PATTERN, type MediaOutcome } from './clips.ts';
export { startConsumer, type ConsumerOptions } from './events.ts';
export type { Handoff, HandoffProblem, HandoffView, Placement } from './handoff.ts';
export { ANSWER_PATTERNS, Handoffs, SCHEDULES_PATTERN, type AnswerOutcome } from './handoffs.ts';
export type { Page } from './page.ts';
export type { ClipIssue, ClipIssueKind, MediaState } from './media.ts';
export type { MediaRef, Paragraph, ParagraphKind, Presence, Script } from './script.ts';
export type { ScriptView } from './scripts.ts';
export type { Rundown, RundownState, Timing } from './rundown.ts';
export type { NewsroomStore, NewsroomTx } from './store.ts';
export { pgMigrations, pgNewsroomStore } from './store-pg.ts';
export { sqliteMigrations, sqliteNewsroomStore } from './store-sqlite.ts';
export type { Story, StoryStatus, StoryView } from './story.ts';
export type { RundownTemplate, StandingStory, TemplateInput } from './template.ts';
export { Templates } from './templates.ts';
export type { WireItem, WireView } from './wire.ts';
export { FEED_ITEMS_PATTERN, Wires, type WireOutcome } from './wires.ts';

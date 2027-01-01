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
  type NewsroomAppOptions,
} from './app.ts';
export {
  NewsroomService,
  type NewsroomServiceOptions,
  type Page,
  type RundownDetail,
} from './service.ts';
export type { Caller } from './caller.ts';
export { Clips, MEDIA_EVENTS_PATTERN, startMediaConsumer, type MediaOutcome } from './clips.ts';
export type { ClipIssue, ClipIssueKind, MediaState } from './media.ts';
export type { MediaRef, Paragraph, ParagraphKind, Presence, Script } from './script.ts';
export type { ScriptView } from './scripts.ts';
export type { Rundown, RundownState, Timing } from './rundown.ts';
export type { NewsroomStore, NewsroomTx } from './store.ts';
export { pgMigrations, pgNewsroomStore } from './store-pg.ts';
export { sqliteMigrations, sqliteNewsroomStore } from './store-sqlite.ts';
export type { Story, StoryStatus, StoryView } from './story.ts';

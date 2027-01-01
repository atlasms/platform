// The service's public surface — what a test imports, and what `main.ts` wires.
export {
  buildNewsroomApp,
  callerOf,
  INTERNAL_HEADERS,
  NewsroomApi,
  NewsroomModule,
  RundownsController,
  StoriesController,
  type NewsroomAppOptions,
} from './app.ts';
export {
  NewsroomService,
  type Caller,
  type NewsroomServiceOptions,
  type Page,
  type RundownDetail,
  type StoryView,
} from './service.ts';
export type { Rundown, RundownState, Timing } from './rundown.ts';
export type { NewsroomStore, NewsroomTx } from './store.ts';
export { pgMigrations, pgNewsroomStore } from './store-pg.ts';
export { sqliteMigrations, sqliteNewsroomStore } from './store-sqlite.ts';
export type { Story, StoryStatus } from './story.ts';

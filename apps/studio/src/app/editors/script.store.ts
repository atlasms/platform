import { computed, DestroyRef, inject, Injectable, signal } from '@angular/core';
import { tap, type Observable } from 'rxjs';
import type {
  AddParagraph,
  Paragraph,
  ParagraphKind,
  Presence,
  Script,
} from '../core/generated/newsroom.types.ts';
import { LivePause } from '../core/live-pause.ts';
import { newsroomRefusal, type NewsroomRefusal } from '../core/newsroom-refusal.ts';
import { NewsroomService } from '../core/newsroom.service.ts';
import { ulid } from '../core/ulid.ts';
import {
  mediaRefOf,
  overTheirs,
  paragraphChanges,
  paragraphDraftOf,
  sameParagraphDraft,
  scriptClosed,
  secondsOf,
  type ParagraphDraft,
} from './story.model.ts';

/** A paragraph is saved this long after the last key pressed in it, and when it is left. */
export const SAVE_AFTER_MS = 1500;
/** An open script says it is here this often; Newsroom forgets it after three times as long. */
export const PRESENT_EVERY_MS = 15_000;

/**
 * Where a paragraph on screen stands:
 * - `saved`: what is on screen is what is stored.
 * - `typed`: it will be saved in a moment.
 * - `saving`: on its way.
 * - `unfinished`: it cannot be saved as it is (a clip with no end).
 * - `failed`: Newsroom refused it, or did not answer.
 * - `conflict`: somebody else changed the same thing. Nothing is saved until a person decides.
 * - `removed`: somebody else removed it while something unsaved was in it.
 */
export type RowState =
  'saved' | 'typed' | 'saving' | 'unfinished' | 'failed' | 'conflict' | 'removed';

export interface Row {
  readonly id: string;
  /** The paragraph as stored that the draft is over. */
  readonly base: Paragraph;
  readonly draft: ParagraphDraft;
  readonly state: RowState;
  /** With `conflict`: the paragraph as it is now. */
  readonly theirs?: Paragraph;
  /** With `unfinished`: what it lacks. */
  readonly lacks?: 'points' | 'order';
  /** With `failed`: Newsroom's reason, when it gave one. */
  readonly message?: string;
}

const settled = (p: Paragraph): Row => ({
  id: p.id,
  base: p,
  draft: paragraphDraftOf(p),
  state: 'saved',
});

/** The row with nothing left over from the state it was in. */
const as = (row: Row, state: RowState, more: Partial<Row> = {}): Row => ({
  id: row.id,
  base: row.base,
  draft: row.draft,
  state,
  ...more,
});

const WINDOW_KEY = 'atlas.window';
/**
 * The same after a reload: one that changed would leave the person "also here" beside themselves
 * until the old one is forgotten.
 */
function windowId(): string {
  const known = sessionStorage.getItem(WINDOW_KEY);
  if (known !== null) return known;
  const id = ulid();
  sessionStorage.setItem(WINDOW_KEY, id);
  return id;
}

/**
 * An open script (EP-38.9; newsroom.md §6.2), written by several people at once. Two rules hold
 * everything here together:
 *
 * - **Nothing typed is lost, and nothing is written over unseen.** Each paragraph is saved over the
 *   version it was read at. What somebody else changed meanwhile is taken in where nobody typed,
 *   joined where the two changed different things, and shown beside what was typed where they
 *   changed the same.
 * - **One request at a time.** Each is made from what is there when its turn comes, so a move never
 *   races the save of the same paragraph. A reading that was asked for before a write was answered
 *   does not know of it, so it is dropped and asked for again.
 *
 * One store for one open script: the editor provides it, and it goes with the editor.
 */
@Injectable()
export class ScriptStore {
  private readonly api = inject(NewsroomService);
  private readonly pause = inject(LivePause);

  readonly script = signal<Script | null>(null);
  readonly rows = signal<readonly Row[]>([]);
  readonly loadError = signal(false);
  readonly gone = signal(false);
  /** Why the last paragraph was not added, moved or removed. */
  readonly error = signal<NewsroomRefusal | null>(null);
  /** The paragraph that was just added here: the editor puts the focus in it. */
  readonly added = signal<string | null>(null);
  /** Everybody else who has it open. */
  readonly others = signal<readonly Presence[]>([]);

  /** Something on screen is not stored yet. */
  readonly unsaved = computed(() => this.rows().some((r) => r.state !== 'saved'));
  /** Something on screen will not be stored by itself: closing the editor would lose it. */
  readonly stuck = computed(() =>
    this.rows().some((r) => !['saved', 'typed', 'saving'].includes(r.state)),
  );
  readonly closed = computed(() => scriptClosed(this.script()?.status ?? 'assigned'));
  /** As it is on screen, typed or stored. */
  readonly lengthSec = computed(() => {
    const speed = this.script()?.readingSpeed;
    return speed === undefined
      ? 0
      : this.rows().reduce((sum, r) => sum + secondsOf(r.draft, speed), 0);
  });

  private storyId = '';
  /** This window, among everyone's. */
  readonly sessionId = windowId();
  private at: string | undefined;
  private beat: ReturnType<typeof setInterval> | undefined;
  private readonly timers = new Map<string, ReturnType<typeof setTimeout>>();

  constructor() {
    inject(DestroyRef).onDestroy(() => this.leave());
  }

  /** Open a story's script, and say so to the others. */
  open(storyId: string): void {
    this.storyId = storyId;
    this.load();
    this.sayHere();
    this.beat = setInterval(() => this.sayHere(), PRESENT_EVERY_MS);
  }

  // --- reading --------------------------------------------------------------------------------------

  private reading = false;
  private readAgain = false;
  /** Goes up as a write leaves and as it is answered: a reading that saw it move is out of date. */
  private writes = 0;

  load(): void {
    if (this.gone()) return;
    if (this.reading || this.writing) {
      this.readAgain = true;
      return;
    }
    this.reading = true;
    this.readAgain = false;
    const before = this.writes;
    this.api.script(this.storyId).subscribe({
      next: (script) => {
        this.reading = false;
        this.loadError.set(false);
        if (this.writes !== before) this.readAgain = true;
        else this.adopt(script);
        this.readIfAsked();
      },
      error: (err: unknown) => {
        this.reading = false;
        if (newsroomRefusal(err).kind === 'gone') this.gone.set(true);
        // What is on screen stays: the next event, or the poll, asks again.
        else if (this.script() === null) this.loadError.set(true);
      },
    });
  }

  private readIfAsked(): void {
    if (this.readAgain && !this.writing) this.load();
  }

  private adopt(script: Script): void {
    this.script.set(script);
    this.hear(script.present);
    this.rows.update((rows) => this.merge(rows, script.paragraphs));
  }

  /** The stored paragraphs in their order, with what was typed here over them. */
  private merge(rows: readonly Row[], stored: readonly Paragraph[]): readonly Row[] {
    const known = new Map(rows.map((r) => [r.id, r]));
    const next = stored.map((p) => {
      const row = known.get(p.id);
      return row === undefined ? settled(p) : this.over(row, p);
    });
    // One that somebody removed goes, unless something unsaved is in it: that stays where it was.
    const there = new Set(stored.map((p) => p.id));
    rows.forEach((row, i) => {
      if (there.has(row.id) || row.state === 'saved') return;
      const before = rows
        .slice(0, i)
        .reverse()
        .find((r) => next.some((n) => n.id === r.id));
      const place = before ? next.findIndex((n) => n.id === before.id) + 1 : 0;
      next.splice(place, 0, as(row, 'removed'));
    });
    return next;
  }

  /** What was typed in this row, over the paragraph as it is stored now. */
  private over(row: Row, p: Paragraph): Row {
    if (row.state === 'saved') return p.version === row.base.version ? row : settled(p);
    if (p.version === row.base.version) return row.state === 'removed' ? as(row, 'typed') : row;
    const both = overTheirs(row.base, p, row.draft);
    if (both === null) return as(row, 'conflict', { theirs: p });
    if (sameParagraphDraft(both, paragraphDraftOf(p))) return settled(p);
    this.saveSoon(row.id);
    return { id: row.id, base: p, draft: both, state: 'typed' };
  }

  // --- writing in a paragraph -----------------------------------------------------------------------

  type(id: string, change: Partial<ParagraphDraft>): void {
    this.change(id, (row) => {
      const draft = { ...row.draft, ...change };
      if (row.state === 'conflict' || row.state === 'removed' || row.state === 'saving') {
        return { ...row, draft };
      }
      const back = sameParagraphDraft(draft, paragraphDraftOf(row.base));
      return as({ ...row, draft }, back ? 'saved' : 'typed');
    });
    this.saveSoon(id);
  }

  private saveSoon(id: string): void {
    clearTimeout(this.timers.get(id));
    this.timers.set(
      id,
      setTimeout(() => this.save(id), SAVE_AFTER_MS),
    );
  }

  /** Now: the paragraph was left, or the person asked. */
  save(id: string): void {
    clearTimeout(this.timers.get(id));
    this.timers.delete(id);
    if (this.canSave(id)) this.write(() => this.saving(id));
  }

  /** Everything that is waiting for its moment: the page is being hidden, or the editor closed. */
  saveTyped(): void {
    for (const row of this.rows()) if (row.state === 'typed') this.save(row.id);
  }

  private canSave(id: string): boolean {
    const state = this.row(id)?.state;
    return state === 'typed' || state === 'failed' || state === 'unfinished';
  }

  private saving(id: string): Observable<unknown> | null {
    const row = this.row(id);
    if (!row || !this.canSave(id)) return null;
    const read = paragraphChanges(row.base, row.draft);
    if ('invalid' in read) {
      this.change(id, (r) => as(r, 'unfinished', { lacks: read.invalid }));
      return null;
    }
    if (Object.keys(read.changes).length === 0) {
      this.change(id, (r) => settled(r.base));
      return null;
    }
    this.change(id, (r) => as(r, 'saving'));
    const sent = row.draft;
    return this.answered(
      this.api.updateParagraph(this.storyId, id, { version: row.base.version, ...read.changes }),
      (p) => this.saved(id, sent, p),
      (refusal) => this.refused(id, refusal),
    );
  }

  private saved(id: string, sent: ParagraphDraft, p: Paragraph): void {
    this.change(id, (row) =>
      sameParagraphDraft(row.draft, sent)
        ? settled(p)
        : { id, base: p, draft: row.draft, state: 'typed' },
    );
    if (this.row(id)?.state === 'typed') this.saveSoon(id);
  }

  private refused(id: string, refusal: NewsroomRefusal): void {
    if (refusal.kind === 'changed') {
      const row = this.row(id);
      const both = row ? overTheirs(row.base, refusal.current, row.draft) : null;
      this.change(id, (r) =>
        both === null
          ? as(r, 'conflict', { theirs: refusal.current })
          : { id, base: refusal.current, draft: both, state: 'typed' },
      );
      if (both !== null) this.save(id);
      return;
    }
    if (refusal.kind === 'gone') {
      // The paragraph, or the whole story: reading it again tells.
      this.change(id, (r) => as(r, 'removed'));
      this.readAgain = true;
      return;
    }
    const message = refusal.kind === 'message' ? refusal.message : null;
    this.change(id, (r) => as(r, 'failed', message ? { message } : {}));
    this.readAgain = true; // it may have passed review meanwhile, which closes it
  }

  // --- what a person decides --------------------------------------------------------------------------

  /** What was typed here, over what somebody else wrote: both have been seen. */
  keepMine(id: string): void {
    const theirs = this.row(id)?.theirs;
    if (theirs === undefined) return;
    this.change(id, (r) => ({ id, base: theirs, draft: r.draft, state: 'typed' }));
    this.save(id);
  }

  takeTheirs(id: string): void {
    this.change(id, (r) => (r.theirs === undefined ? r : settled(r.theirs)));
  }

  /** A paragraph that somebody removed, added again with what was typed in it. */
  putBack(id: string): void {
    const row = this.row(id);
    if (row?.state !== 'removed') return;
    this.adding(row.draft, id, (p) =>
      this.rows.update((rows) => rows.map((r) => (r.id === id ? settled(p) : r))),
    );
  }

  /** Let go of what was typed: the paragraph as stored, or none where it was removed. */
  drop(id: string): void {
    const row = this.row(id);
    if (!row) return;
    if (row.state === 'removed') this.rows.update((rows) => rows.filter((r) => r.id !== id));
    else this.change(id, (r) => settled(r.theirs ?? r.base));
  }

  // --- the paragraphs ---------------------------------------------------------------------------------

  /** A new one after `afterId`, or first. */
  add(kind: ParagraphKind, afterId: string | null): void {
    const empty = { kind, text: '', presenterId: '', assetId: '', in: '', out: '' };
    this.adding(empty, afterId, (p) => {
      this.rows.update((rows) => {
        const place = afterId === null ? 0 : rows.findIndex((r) => r.id === afterId) + 1;
        const at = afterId !== null && place === 0 ? rows.length : place;
        return [...rows.slice(0, at), settled(p), ...rows.slice(at)];
      });
      this.added.set(p.id);
    });
  }

  private adding(draft: ParagraphDraft, place: string | null, done: (p: Paragraph) => void): void {
    this.error.set(null);
    this.write(() => {
      const body = { ...newParagraph(draft), afterId: place === null ? null : this.stored(place) };
      return this.answered(
        this.api.addParagraph(this.storyId, body),
        (p) => done(p),
        (refusal) => this.failed(refusal),
      );
    });
  }

  /** The nearest paragraph at or before this one that is stored; null for the first place. */
  private stored(id: string): string | null {
    const rows = this.rows();
    const upTo = rows.slice(0, rows.findIndex((r) => r.id === id) + 1);
    return upTo.reverse().find((r) => r.state !== 'removed')?.id ?? null;
  }

  /** One place up or down. */
  move(id: string, by: -1 | 1): void {
    const from = this.rows().findIndex((r) => r.id === id);
    const to = from + by;
    if (from === -1 || to < 0 || to >= this.rows().length) return;
    this.error.set(null);
    this.rows.update((rows) => {
      const rest = rows.filter((r) => r.id !== id);
      return [...rest.slice(0, to), rows[from]!, ...rest.slice(to)];
    });
    this.write(() => {
      const row = this.row(id);
      if (!row || row.state === 'removed') return null;
      const at = this.rows().findIndex((r) => r.id === id);
      const before = this.rows()[at - 1];
      const afterId = before === undefined ? null : this.stored(before.id);
      return this.answered(
        this.api.updateParagraph(this.storyId, id, { version: row.base.version, afterId }),
        // Moving leaves its version, and what is being typed in it is over that one still.
        () => undefined,
        (refusal) => {
          // Changed by somebody else: the next reading has the change and the order.
          this.readAgain = true;
          if (refusal.kind !== 'changed') this.failed(refusal);
        },
      );
    });
  }

  remove(id: string): void {
    const row = this.row(id);
    if (!row) return;
    if (row.state === 'removed') return this.drop(id);
    this.error.set(null);
    this.write(() => {
      const now = this.row(id);
      if (!now) return null;
      const out = () => this.rows.update((rows) => rows.filter((r) => r.id !== id));
      return this.answered(
        this.api.removeParagraph(this.storyId, id, now.base.version),
        out,
        // Somebody removed it first: it is gone all the same.
        (refusal) => (refusal.kind === 'gone' ? out() : this.failed(refusal)),
      );
    });
  }

  private failed(refusal: NewsroomRefusal): void {
    this.error.set(refusal);
    this.readAgain = true;
  }

  // --- one request at a time ----------------------------------------------------------------------------

  private writing = false;
  private readonly queue: (() => Observable<unknown> | null)[] = [];

  private write(request: () => Observable<unknown> | null): void {
    this.queue.push(request);
    this.next();
  }

  private next(): void {
    while (!this.writing) {
      const request = this.queue.shift();
      if (request === undefined) return this.readIfAsked();
      const sent = request();
      if (sent === null) continue;
      this.writing = true;
      this.writes++;
      const over = () => {
        this.writing = false;
        this.writes++;
        this.next();
      };
      sent.subscribe({ next: over, error: over });
    }
  }

  /** The request with what its answer does, done before the next one leaves. */
  private answered<T>(
    request: Observable<T>,
    done: (value: T) => void,
    refused: (refusal: NewsroomRefusal) => void,
  ): Observable<T> {
    return request.pipe(
      tap({ next: done, error: (err: unknown) => refused(newsroomRefusal(err)) }),
    );
  }

  // --- who is here ----------------------------------------------------------------------------------------

  /** The paragraph this person is in, or none. Said at once: that is what the others look at. */
  enter(id: string | undefined): void {
    if (this.at === id) return;
    this.at = id;
    this.sayHere();
  }

  hear(present: readonly Presence[]): void {
    this.others.set(present.filter((p) => p.sessionId !== this.sessionId));
  }

  private sayHere(): void {
    if (this.storyId === '' || this.gone()) return;
    const at = this.at !== undefined && this.row(this.at) ? { paragraphId: this.at } : {};
    this.api.present(this.storyId, { sessionId: this.sessionId, ...at }).subscribe({
      // Paused, the others stay as they were shown, as everything does (EP-45.10).
      next: (present) => {
        if (!this.pause.on()) this.hear(present);
      },
      // A courtesy: the next time will do.
      error: () => undefined,
    });
  }

  /** Closed. What was typed and not saved yet leaves now; nothing waits for its answer. */
  private leave(): void {
    clearInterval(this.beat);
    this.saveTyped();
    for (const timer of this.timers.values()) clearTimeout(timer);
    if (this.storyId === '' || this.gone()) return;
    this.api
      .present(this.storyId, { sessionId: this.sessionId, leaving: true })
      .subscribe({ error: () => undefined });
  }

  private row(id: string): Row | undefined {
    return this.rows().find((r) => r.id === id);
  }

  private change(id: string, how: (row: Row) => Row): void {
    this.rows.update((rows) => rows.map((r) => (r.id === id ? how(r) : r)));
  }
}

/** What a new paragraph is made of; what of it cannot be read yet is left out. */
function newParagraph(draft: ParagraphDraft): Omit<AddParagraph, 'afterId'> {
  const ref = mediaRefOf(draft);
  return {
    kind: draft.kind,
    text: draft.text,
    ...(draft.kind === 'read' && draft.presenterId ? { presenterId: draft.presenterId } : {}),
    ...(ref ? { mediaRef: ref } : {}),
  };
}

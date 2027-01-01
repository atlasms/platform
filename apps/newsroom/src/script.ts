// A script: a story's paragraphs, in order (newsroom.md §3, §6.2).
//
// Each paragraph is saved on its own, at the version it was read at. The script has a version too,
// one more with every change of any of them: what its history counts by, and what says that the
// script somebody approves is the one they read.

import { ValidationError } from '@atlas/service-kit';
import { bodyOf, clearable, id, prose, required, versionOf } from './fields.ts';

export type ParagraphKind = 'read' | 'clip' | 'note';
export const PARAGRAPH_KINDS: readonly ParagraphKind[] = ['read', 'clip', 'note'];

/** Bounds on a row and on one audit record, past anything a bulletin says. */
export const MAX_PARAGRAPHS = 200;
export const MAX_PARAGRAPH_TEXT = 20_000;
export const MAX_SCRIPT_TEXT = 100_000;

/** What a clip plays: a part of an asset. */
export interface MediaRef {
  assetId: string;
  inSec: number;
  outSec: number;
}

export interface Paragraph {
  id: string;
  storyId: string;
  channelId: string;
  kind: ParagraphKind;
  /** Plain text. Spoken when the paragraph is read; beside a clip or in a note it is for the desk. */
  text: string;
  /** Who reads it; on a read paragraph only. */
  presenterId?: string;
  /** What it plays; on a clip only, and absent until it is chosen. */
  mediaRef?: MediaRef;
  version: number;
  updatedBy: string;
  updatedAt: string;
}

export interface Script {
  storyId: string;
  channelId: string;
  /** In order. */
  paragraphs: Paragraph[];
  version: number;
}

// --- how long it is (§6.4) -------------------------------------------------------------------------

const WORDS = new Intl.Segmenter('en', { granularity: 'word' });

/** Words by Unicode's rules: not every script parts them with a space, and Persian has words with a joiner inside. */
export const wordsIn = (text: string): number =>
  [...WORDS.segment(text)].filter((s) => s.isWordLike === true).length;

/** What is said and what is played. Words and not seconds: the channel's reading speed can change. */
export interface ScriptSize {
  words: number;
  clipSec: number;
}

export const sizeOf = (p: Paragraph): ScriptSize => ({
  words: p.kind === 'read' ? wordsIn(p.text) : 0,
  clipSec: p.mediaRef === undefined ? 0 : p.mediaRef.outSec - p.mediaRef.inSec,
});

/** In seconds, to a tenth. Nothing to say or play has no length, which is not a length of zero. */
export function secondsOf(
  { words, clipSec }: ScriptSize,
  readingSpeed: number,
): number | undefined {
  if (words === 0 && clipSec === 0) return undefined;
  return Math.round(((words * 60) / readingSpeed + clipSec) * 10) / 10;
}

export type ParagraphView = Paragraph & { durationSec?: number };

export function paragraphView(p: Paragraph, readingSpeed: number): ParagraphView {
  const durationSec = secondsOf(sizeOf(p), readingSpeed);
  return { ...p, ...(durationSec !== undefined ? { durationSec } : {}) };
}

/** What the change history compares: each paragraph's fields under its id, and the order. */
export const auditedFields = (script: Script): Record<string, unknown> => ({
  orderedParagraphIds: script.paragraphs.map((p) => p.id),
  ...Object.fromEntries(
    script.paragraphs.flatMap((p) =>
      (['kind', 'text', 'presenterId', 'mediaRef'] as const)
        .filter((field) => p[field] !== undefined)
        .map((field) => [`paragraphs.${p.id}.${field}`, p[field]]),
    ),
  ),
});

/**
 * `paragraphs` with one of them after `afterId`: `null` is the first place, and `undefined` the one
 * it has, or the last for one that is new.
 */
export function withParagraph(
  paragraphs: readonly Paragraph[],
  one: Paragraph,
  afterId: string | null | undefined,
): Paragraph[] {
  const at = paragraphs.findIndex((p) => p.id === one.id);
  if (afterId === undefined) {
    return at === -1 ? [...paragraphs, one] : paragraphs.map((p) => (p.id === one.id ? one : p));
  }
  if (afterId === one.id) throw new ValidationError('a paragraph cannot follow itself');
  const others = paragraphs.filter((p) => p.id !== one.id);
  const before = afterId === null ? -1 : others.findIndex((p) => p.id === afterId);
  if (afterId !== null && before === -1) {
    throw new ValidationError(`afterId ${afterId} is not a paragraph of this script`);
  }
  return others.toSpliced(before + 1, 0, one);
}

// --- what a request says ---------------------------------------------------------------------------

export interface ParagraphInput {
  kind: ParagraphKind;
  text: string;
  presenterId?: string;
  mediaRef?: MediaRef;
}

export interface ParagraphPatch {
  kind?: ParagraphKind;
  text?: string;
  /** `null` clears it. */
  presenterId?: string | null;
  mediaRef?: MediaRef | null;
}

const text = (v: unknown) => prose(v, 'text', MAX_PARAGRAPH_TEXT);
const presenterId = (v: unknown) => id(v, 'presenterId');
const afterIdOf = (v: unknown) => clearable(v, (x) => id(x, 'afterId'));

function kindOf(value: unknown): ParagraphKind | undefined {
  if (value === undefined) return undefined;
  if (!PARAGRAPH_KINDS.includes(value as ParagraphKind)) {
    throw new ValidationError(`kind must be one of ${PARAGRAPH_KINDS.join(', ')}`);
  }
  return value as ParagraphKind;
}

function seconds(value: unknown, name: string): number {
  if (typeof value !== 'number' || !(value >= 0 && value <= 86_400)) {
    throw new ValidationError(`${name} must be a number of seconds from 0 to 86400`);
  }
  return value;
}

function mediaRef(value: unknown): MediaRef | undefined {
  if (value === undefined) return undefined;
  const b = bodyOf(value, ['assetId', 'inSec', 'outSec'], 'mediaRef');
  const ref = {
    assetId: required(id(b['assetId'], 'mediaRef.assetId'), 'mediaRef.assetId'),
    inSec: seconds(b['inSec'], 'mediaRef.inSec'),
    outSec: seconds(b['outSec'], 'mediaRef.outSec'),
  };
  if (ref.outSec <= ref.inSec) throw new ValidationError('mediaRef.outSec must be after inSec');
  return ref;
}

/** What belongs to one kind is refused on another. */
function suits({ kind, presenterId: who, mediaRef: what }: ParagraphPatch): void {
  if (kind !== 'read' && who != null) {
    throw new ValidationError('presenterId is who reads it: only a read paragraph has one');
  }
  if (kind !== 'clip' && what != null) {
    throw new ValidationError('mediaRef is what a clip plays: only a clip has one');
  }
}

export function parseAddParagraph(value: unknown): {
  input: ParagraphInput;
  afterId?: string | null;
} {
  const b = bodyOf(value, ['kind', 'text', 'presenterId', 'mediaRef', 'afterId']);
  const who = presenterId(b['presenterId']);
  const what = mediaRef(b['mediaRef']);
  const afterId = afterIdOf(b['afterId']);
  const input = {
    kind: required(kindOf(b['kind']), 'kind'),
    text: text(b['text']) ?? '',
    ...(who !== undefined ? { presenterId: who } : {}),
    ...(what !== undefined ? { mediaRef: what } : {}),
  };
  suits(input);
  return { input, ...(afterId !== undefined ? { afterId } : {}) };
}

export interface ParagraphChange {
  version: number;
  patch: ParagraphPatch;
  afterId?: string | null;
}

export function parseUpdateParagraph(value: unknown): ParagraphChange {
  const b = bodyOf(value, ['version', 'kind', 'text', 'presenterId', 'mediaRef', 'afterId']);
  const fields = {
    kind: kindOf(b['kind']),
    text: text(b['text']),
    presenterId: clearable(b['presenterId'], presenterId),
    mediaRef: clearable(b['mediaRef'], mediaRef),
  };
  const afterId = afterIdOf(b['afterId']);
  return {
    version: versionOf(b['version']),
    patch: Object.fromEntries(
      Object.entries(fields).filter(([, v]) => v !== undefined),
    ) as ParagraphPatch,
    ...(afterId !== undefined ? { afterId } : {}),
  };
}

/**
 * The paragraph with the patch over it. A presenter goes when it stops being read and a clip's media
 * when it stops being a clip; one the patch itself names for the wrong kind is a mistake, and refused.
 */
export function revised(p: Paragraph, patch: ParagraphPatch): Paragraph {
  const { presenterId: who, mediaRef: what, ...rest } = p;
  const kind = patch.kind ?? p.kind;
  suits({ ...patch, kind });
  const presenter = patch.presenterId === undefined && kind === 'read' ? who : patch.presenterId;
  const media = patch.mediaRef === undefined && kind === 'clip' ? what : patch.mediaRef;
  return {
    ...rest,
    kind,
    text: patch.text ?? p.text,
    ...(presenter != null ? { presenterId: presenter } : {}),
    ...(media != null ? { mediaRef: media } : {}),
  };
}

// --- who is in it ----------------------------------------------------------------------------------

/** Said every 15 seconds, and forgotten after 45 (§6.2). */
export const PRESENT_FOR_MS = 45_000;

export interface Presence {
  userId: string;
  sessionId: string;
  paragraphId?: string;
  at: string;
}

export interface Announcement {
  sessionId: string;
  paragraphId?: string;
  leaving: boolean;
}

export function parseAnnouncePresence(value: unknown): Announcement {
  const b = bodyOf(value, ['sessionId', 'paragraphId', 'leaving']);
  const sessionId = b['sessionId'];
  if (typeof sessionId !== 'string' || !/^[A-Za-z0-9_-]{8,64}$/.test(sessionId)) {
    throw new ValidationError('sessionId must be 8 to 64 letters, digits, - or _');
  }
  const leaving = b['leaving'] ?? false;
  if (typeof leaving !== 'boolean') throw new ValidationError('leaving must be true or false');
  const paragraphId = id(b['paragraphId'], 'paragraphId');
  return { sessionId, leaving, ...(paragraphId !== undefined ? { paragraphId } : {}) };
}

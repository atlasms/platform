import type {
  ExportProfile,
  ExportProfileInput,
  PathRewrite,
} from '../../../core/generated/scheduling.types.ts';

/** An export profile as the form holds it (EP-31.12). */
export interface ProfileDraft {
  readonly name: string;
  readonly destination: string;
  readonly playoutRoot: string;
}

export const EMPTY_PROFILE_DRAFT: ProfileDraft = { name: '', destination: '', playoutRoot: '' };

export const draftOf = (p: ExportProfile): ProfileDraft => ({
  name: p.name,
  destination: p.destination,
  playoutRoot: p.pathRewrite.playoutRoot,
});

/**
 * Whose paths a root is written in. The form does not ask: an absolute path of one style is never
 * one of the other (`/air` against `\\host\share` or `D:\air`), so the root says it already, and
 * asking would only make a wrong answer possible.
 */
export const pathStyleOf = (root: string): PathRewrite['pathStyle'] =>
  root.trim().startsWith('/') ? 'posix' : 'windows';

/** Trimmed, and without the separator a pasted path may end in: the same folder, and Scheduling refuses it. */
export function rootOf(typed: string): string {
  const root = typed.trim();
  const isRoot = root === '/' || /^[a-zA-Z]:\\$/.test(root);
  return isRoot ? root : root.replace(pathStyleOf(root) === 'posix' ? /\/$/ : /\\$/, '');
}

/** The body Scheduling is sent. It judges the rest: the root's grammar, and the destination with HSM. */
export function inputOf(
  d: ProfileDraft,
  format: ExportProfileInput['format'] = 'mcrlist',
): ExportProfileInput {
  const playoutRoot = rootOf(d.playoutRoot);
  return {
    name: d.name.trim(),
    format,
    destination: d.destination.trim(),
    pathRewrite: { playoutRoot, pathStyle: pathStyleOf(playoutRoot) },
  };
}

export const draftComplete = (d: ProfileDraft): boolean =>
  [d.name, d.destination, d.playoutRoot].every((v) => v.trim() !== '');

/**
 * The folder the playout will open this channel's files in: HSM puts every file and the playlist
 * under the channel's id (hsm.md §13e), and the profile's root goes before it. A root that already
 * ends in its separator (`D:\`) keeps the one.
 */
export function playoutFolder(root: string, channelId: string): string {
  const r = rootOf(root);
  if (r === '') return '';
  const separator = pathStyleOf(r) === 'posix' ? '/' : '\\';
  return `${r.endsWith(separator) ? r : r + separator}${channelId}`;
}

/** Which control a field Scheduling names in a 422 belongs under. */
export const FIELD_CONTROL: Readonly<Record<string, keyof ProfileDraft>> = {
  name: 'name',
  destination: 'destination',
  pathRewrite: 'playoutRoot',
  'pathRewrite.playoutRoot': 'playoutRoot',
  'pathRewrite.pathStyle': 'playoutRoot',
};

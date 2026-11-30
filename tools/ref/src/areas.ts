// The areas a bundle carries, one adapter each: how to read the live entries in PORTABLE form (no
// ULIDs, versions, timestamps or channel ids — nothing that differs between two environments
// holding the same data), and how to write one back through its owner's own API.
//
// Every write is the owner's compare-and-set: the version read is sent back, so an import racing
// an administrator gets a 409 for that entry rather than silently overwriting them.

import { sameJson } from './bundle.ts';
import type { AreaEntries, Json } from './bundle.ts';
import { GatewayError } from './client.ts';
import type { Gateway } from './client.ts';

export interface Change {
  id: string;
  value: Json;
  /** Live already holds this id (an update), or not (a create). */
  existing: boolean;
}

export interface ApplyResult {
  id: string;
  ok: boolean;
  error?: string;
}

export interface LiveArea {
  entries: AreaEntries;
  /** Write these changes, in the order the area needs; one failing does not stop the rest. */
  apply(changes: readonly Change[]): Promise<ApplyResult[]>;
}

export interface Area {
  name: string;
  /** What it holds, for `--help` and the README. */
  describe: string;
  read(api: Gateway): Promise<LiveArea>;
}

type Obj = { [key: string]: Json };

const failure = (id: string, err: unknown): ApplyResult => ({
  id,
  ok: false,
  error:
    err instanceof GatewayError
      ? `${err.status}${err.code ? ` ${err.code}` : ''}: ${err.message}`
      : (err as Error).message,
});

/** Keep only the defined fields of `source` named in `keys`, in that order. */
function pick(source: Record<string, unknown>, keys: readonly string[]): Obj {
  const out: Obj = {};
  for (const key of keys) if (source[key] !== undefined) out[key] = source[key] as Json;
  return out;
}

async function each(
  changes: readonly Change[],
  write: (change: Change) => Promise<void>,
): Promise<ApplyResult[]> {
  const results: ApplyResult[] = [];
  for (const change of changes) {
    try {
      await write(change);
      results.push({ id: change.id, ok: true });
    } catch (err) {
      results.push(failure(change.id, err));
    }
  }
  return results;
}

// --- Tier-3 settings (EP-33.2) -------------------------------------------------------------------

interface SettingLevelValue {
  value?: Json;
  set: boolean;
  version: number;
  redacted?: boolean;
}
interface SettingsView {
  settings: { key: string; levels: Partial<Record<string, SettingLevelValue>> }[];
}

/** The levels a bundle carries. `user` is a person's own, and not reference data. */
const SETTING_LEVELS = ['deployment', 'channel'] as const;

/**
 * An owner's settings, `/settings/<area>`. Entry id `<key>@<level>`; a `channel` entry means the
 * IMPORTING caller's channel, so a bundle moves between channels. A sensitive value is never
 * exported (the service redacts it) and therefore never imported.
 */
function settingsArea(owner: string): Area {
  const path = `/api/v1/settings/${owner}`;
  return {
    name: `settings.${owner}`,
    describe: `${owner.toUpperCase()}'s settings, at the deployment and channel levels`,
    async read(api) {
      const view = await api.request<SettingsView>('GET', path);
      const entries: AreaEntries = {};
      const versions = new Map<string, number>();
      for (const s of view.settings) {
        for (const level of SETTING_LEVELS) {
          const row = s.levels[level];
          if (!row) continue;
          versions.set(`${s.key}@${level}`, row.version);
          if (row.set && !row.redacted && row.value !== undefined) {
            entries[`${s.key}@${level}`] = row.value;
          }
        }
      }
      return {
        entries,
        apply: (changes) =>
          each(changes, async ({ id, value }) => {
            const at = id.lastIndexOf('@');
            const key = id.slice(0, at);
            const level = id.slice(at + 1);
            if (at < 1 || !(SETTING_LEVELS as readonly string[]).includes(level)) {
              throw new Error(`"${id}" is not <key>@deployment or <key>@channel`);
            }
            await api.request('PUT', `${path}/${encodeURIComponent(key)}`, {
              query: { version: versions.get(id) },
              body: { level, value },
            });
          }),
      };
    },
  };
}

// --- Tier-2 vocabularies (EP-28.3, EP-33.1) ------------------------------------------------------

/** MAM's vocabularies (mam.yaml VocabularyName) — the set is Tier 0, the terms are data. */
export const VOCABULARIES = [
  'structure',
  'genre',
  'supply-type',
  'production-group',
  'classification',
  'subject',
  'cast-role',
] as const;

interface Term {
  id: string;
  key: string;
  version: number;
  deprecatedAt?: string;
  replacedById?: string;
  [field: string]: unknown;
}

const TERM_FIELDS = ['labels', 'description', 'sortOrder', 'colour', 'external', 'roleClass'];

/**
 * MAM's controlled vocabularies. Entry id `<vocabulary>/<key>` — the key is fixed at creation and
 * unique per vocabulary and channel, which is exactly what makes it portable. A merge is carried as
 * `replacedBy: <key>`, and applied after every create, so the term it points at exists. A merge
 * cannot be undone (mam.yaml), so a bundle that would un-merge a term is refused for that term.
 */
const vocabulariesArea: Area = {
  name: 'vocabularies',
  describe: "MAM's controlled vocabularies — every term, deprecated and merged included",
  async read(api) {
    const terms = new Map<string, Term>();
    const entries: AreaEntries = {};
    for (const vocabulary of VOCABULARIES) {
      const list = await api.request<Term[]>('GET', `/api/v1/vocabularies/${vocabulary}`, {
        query: { includeDeprecated: true },
      });
      const keyOf = new Map(list.map((t) => [t.id, t.key]));
      for (const term of list) {
        const id = `${vocabulary}/${term.key}`;
        terms.set(id, term);
        const replacedBy = term.replacedById ? keyOf.get(term.replacedById) : undefined;
        entries[id] = {
          ...pick(term, TERM_FIELDS),
          deprecated: term.deprecatedAt !== undefined,
          ...(replacedBy === undefined ? {} : { replacedBy }),
        };
      }
    }

    const fields = (value: Obj): Obj => pick(value, TERM_FIELDS);

    return {
      entries,
      async apply(changes) {
        const results: ApplyResult[] = [];
        const merges: Change[] = [];
        for (const change of changes) {
          const [vocabulary, key] = splitTerm(change.id);
          const value = change.value as Obj;
          const replacedBy =
            typeof value['replacedBy'] === 'string' ? value['replacedBy'] : undefined;
          const live = terms.get(change.id);
          try {
            if (!live) {
              let created = await api.request<Term>('POST', `/api/v1/vocabularies/${vocabulary}`, {
                body: { key, ...fields(value) },
              });
              if (value['deprecated'] === true && replacedBy === undefined) {
                created = await api.request<Term>(
                  'PATCH',
                  `/api/v1/vocabularies/${vocabulary}/${created.id}`,
                  { query: { version: created.version }, body: { deprecated: true } },
                );
              }
              terms.set(change.id, created);
            } else {
              const liveReplacedBy = (entries[change.id] as Obj)['replacedBy'];
              if (
                liveReplacedBy !== undefined &&
                !sameJson(liveReplacedBy, value['replacedBy'] ?? undefined)
              ) {
                throw new Error(
                  `live has merged it into "${String(liveReplacedBy)}", and a merge cannot be undone`,
                );
              }
              const patch: Obj = {};
              const now = entries[change.id] as Obj;
              for (const field of TERM_FIELDS) {
                if (value[field] !== undefined && !sameJson(value[field], now[field])) {
                  patch[field] = value[field] as Json;
                }
              }
              const deprecate = value['deprecated'] === true;
              if (replacedBy === undefined && deprecate !== (now['deprecated'] === true)) {
                patch['deprecated'] = deprecate;
              }
              if (Object.keys(patch).length > 0) {
                const updated = await api.request<Term>(
                  'PATCH',
                  `/api/v1/vocabularies/${vocabulary}/${live.id}`,
                  { query: { version: live.version }, body: patch },
                );
                terms.set(change.id, updated);
              }
            }
            if (
              replacedBy !== undefined &&
              (entries[change.id] as Obj | undefined)?.['replacedBy'] === undefined
            ) {
              merges.push(change);
            } else {
              results.push({ id: change.id, ok: true });
            }
          } catch (err) {
            results.push(failure(change.id, err));
          }
        }
        // Merges last: the term merged INTO may be one this import just created.
        for (const change of merges) {
          const [vocabulary] = splitTerm(change.id);
          const into = terms.get(`${vocabulary}/${String((change.value as Obj)['replacedBy'])}`);
          const term = terms.get(change.id);
          try {
            if (!into)
              throw new Error(
                `it merges into "${String((change.value as Obj)['replacedBy'])}", which is neither live nor in the bundle`,
              );
            if (!term) throw new Error('the term was not created');
            await api.request('POST', `/api/v1/vocabularies/${vocabulary}/${term.id}/merge`, {
              body: { into: into.id, version: term.version },
            });
            results.push({ id: change.id, ok: true });
          } catch (err) {
            results.push(failure(change.id, err));
          }
        }
        return results;
      },
    };
  },
};

function splitTerm(id: string): [string, string] {
  const at = id.indexOf('/');
  const vocabulary = id.slice(0, at);
  if (at < 1 || !(VOCABULARIES as readonly string[]).includes(vocabulary)) {
    throw new Error(`"${id}" is not <vocabulary>/<key> with a known vocabulary`);
  }
  return [vocabulary, id.slice(at + 1)];
}

// --- Tier-1: notification types (EP-25.5) --------------------------------------------------------

interface NotificationType {
  key: string;
  origin: 'built-in' | 'channel';
  version: number;
  [field: string]: unknown;
}

const NOTIFICATION_FIELDS = ['severity', 'enabled', 'defaultOn', 'mandatory', 'title'];

/**
 * The channel's notification-type OVERRIDES. A type still as built in is not an entry — the code
 * is its seed. Entry id is the type's key; a key no code raises is refused by Notifications (422).
 */
const notificationTypesArea: Area = {
  name: 'notification-types',
  describe: "the channel's overrides of Notifications' built-in types",
  async read(api) {
    const { items } = await api.request<{ items: NotificationType[] }>(
      'GET',
      '/api/v1/notification-types',
    );
    const versions = new Map(items.map((t) => [t.key, t.version]));
    const entries: AreaEntries = {};
    for (const t of items)
      if (t.origin === 'channel') entries[t.key] = pick(t, NOTIFICATION_FIELDS);
    return {
      entries,
      apply: (changes) =>
        each(changes, async ({ id, value }) => {
          await api.request('PUT', `/api/v1/notification-types/${encodeURIComponent(id)}`, {
            query: { version: versions.get(id) ?? 0 },
            body: pick(value as Obj, NOTIFICATION_FIELDS),
          });
        }),
    };
  },
};

// --- Tier-1: transcode profiles (EP-16.6) --------------------------------------------------------

interface Profile {
  id: string;
  channelId?: string | null;
  version: number;
  [field: string]: unknown;
}

const PROFILE_FIELDS = ['name', 'description', 'kind', 'container', 'video', 'audio', 'enabled'];

/**
 * MTS's stored profiles: `channel/<id>` for the caller's channel's own, `platform/<id>` for a
 * platform-wide one (writing it needs an unscoped config:admin). Built-in presets are code, not
 * entries. There is no delete — a Tier-1 entry is disabled, never removed (configuration §2.2).
 */
const transcodeProfilesArea: Area = {
  name: 'transcode-profiles',
  describe: "MTS's transcode profiles — the channel's own and the platform-wide ones",
  async read(api) {
    const list = await api.request<Profile[]>('GET', '/api/v1/profiles');
    const live = new Map<string, Profile>();
    const entries: AreaEntries = {};
    for (const p of list) {
      const id = `${p.channelId == null ? 'platform' : 'channel'}/${p.id}`;
      live.set(id, p);
      entries[id] = pick(p, PROFILE_FIELDS);
    }
    return {
      entries,
      apply: (changes) =>
        each(changes, async ({ id, value }) => {
          const at = id.indexOf('/');
          const scope = id.slice(0, at);
          const profileId = id.slice(at + 1);
          if (scope !== 'channel' && scope !== 'platform') {
            throw new Error(`"${id}" is not channel/<id> or platform/<id>`);
          }
          const body = {
            id: profileId,
            ...(scope === 'platform' ? { channelId: null } : {}),
            ...pick(value as Obj, PROFILE_FIELDS),
          };
          const current = live.get(id);
          if (!current) {
            await api.request('POST', '/api/v1/profiles', { body });
          } else {
            await api.request('PUT', `/api/v1/profiles/${encodeURIComponent(profileId)}`, {
              query: { scope },
              body: { ...body, version: current.version },
            });
          }
        }),
    };
  },
};

/** Every area, in the order an import applies them. */
export const AREAS: readonly Area[] = [
  settingsArea('mam'),
  vocabulariesArea,
  notificationTypesArea,
  transcodeProfilesArea,
];

export function areaNamed(name: string): Area | undefined {
  return AREAS.find((a) => a.name === name);
}

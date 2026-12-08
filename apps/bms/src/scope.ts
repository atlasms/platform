// Flow selection by scope (EP-34.3; bms.md §13k, decided 2026-12-06): for one trigger event and one
// asset, exactly ONE of the channel's active workflows whose start names the event starts — the most
// specific whose scope matches the asset:
//
//   - a category scope matches an asset anywhere in that category's SUBTREE (by path — BMS's copy
//     of MAM's tree, categories.ts); a deeper category is more specific than a shallower one;
//   - a media-type scope matches an asset of that media type;
//   - a category beats a media type, which beats the channel-wide default (an empty scope); with
//     equal categories, one that also names the media type is the more specific.
//
// A category BMS has not heard of yet (one made before this was deployed, never changed since) is
// matched by its id alone — the asset filed in exactly that category.
//
// Pure: the inputs are the candidates, the asset as the event says it is, and the known paths.

export interface Scope {
  categoryId?: string;
  mediaType?: string;
}

/** The asset as the triggering event describes it. */
export interface AssetContext {
  categoryId?: string;
  /** `/news/sport/`, when the event carries it or the id is known. */
  categoryPath?: string;
  mediaType?: string;
}

export interface Candidate {
  id: string;
  scope?: Scope;
}

const depthOf = (path: string): number => path.split('/').filter(Boolean).length;

/**
 * How specific a scope is for this asset — `[categoryDepth, namesMediaType]`, compared in order —
 * or `undefined` when it does not match. An exact category match whose depth is unknown counts as
 * the deepest there is: nothing could be more specific for this asset.
 */
export function specificity(
  scope: Scope | undefined,
  asset: AssetContext,
  paths: ReadonlyMap<string, string>,
): [number, number] | undefined {
  let depth = 0;
  if (scope?.categoryId) {
    const scopePath = paths.get(scope.categoryId);
    if (scopePath !== undefined && asset.categoryPath !== undefined) {
      if (!asset.categoryPath.startsWith(scopePath)) return undefined;
      depth = depthOf(scopePath);
    } else if (asset.categoryId !== undefined && asset.categoryId === scope.categoryId) {
      depth = scopePath !== undefined ? depthOf(scopePath) : Number.MAX_SAFE_INTEGER;
    } else {
      return undefined;
    }
  }
  if (scope?.mediaType) {
    if (scope.mediaType !== asset.mediaType) return undefined;
  }
  return [depth, scope?.mediaType ? 1 : 0];
}

/** The one candidate that runs — the most specific match; ties (refused at activation) by id. */
export function selectFlow<T extends Candidate>(
  candidates: readonly T[],
  asset: AssetContext,
  paths: ReadonlyMap<string, string>,
): T | undefined {
  let best: { c: T; rank: [number, number] } | undefined;
  for (const c of candidates) {
    const rank = specificity(c.scope, asset, paths);
    if (!rank) continue;
    if (
      !best ||
      rank[0] > best.rank[0] ||
      (rank[0] === best.rank[0] && rank[1] > best.rank[1]) ||
      (rank[0] === best.rank[0] && rank[1] === best.rank[1] && c.id < best.c.id)
    ) {
      best = { c, rank };
    }
  }
  return best?.c;
}

/** Two scopes that would compete for the same assets at the same specificity — the same scope. */
export function sameScope(a: Scope | undefined, b: Scope | undefined): boolean {
  return (
    (a?.categoryId || '') === (b?.categoryId || '') && (a?.mediaType || '') === (b?.mediaType || '')
  );
}

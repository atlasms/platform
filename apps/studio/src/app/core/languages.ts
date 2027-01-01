/**
 * The languages a title may be said to be in (EP-45.11): ISO 639-1's, and the few variants a screen
 * reader has a voice of its own for. MAM takes any BCP 47 tag — one set by a feed and not listed
 * here is offered as it stands.
 */
const TAGS =
  'aa ab af ak am an ar as av ay az ba be bg bi bm bn bo br bs ca ce ch ckb co cr cs cu cv cy da de dv dz ' +
  'ee el en en-GB en-US eo es es-419 et eu fa fa-AF ff fi fil fj fo fr fr-CA fy ga gd gl gn gu gv ha he hi ho hr ht hu hy ' +
  'hz ia id ie ig ii ik io is it iu ja jv ka kg ki kj kk kl km kn ko kr ks ku kv kw ky la lb lg li ln lo ' +
  'lt lu lv mg mh mi mk ml mn mr ms mt my na nb nd ne ng nl nn no nr nv ny oc oj om or os pa pi pl ps pt pt-BR ' +
  'qu rm rn ro ru rw sa sc sd se sg si sk sl sm sn so sq sr ss st su sv sw ta te tg th ti tk tn to ' +
  'tr ts tt tw ty ug uk ur uz ve vi vo wa wo xh yi yo za zh-Hans zh-Hant zu';

export const LANGUAGE_TAGS: readonly string[] = TAGS.split(' ');

/** What the browser calls a language in the reader's own, else in English; null where it cannot. */
function namer(locale: string): (tag: string) => string | null {
  const names = [locale, 'en'].map(
    (l) => new Intl.DisplayNames([l], { type: 'language', fallback: 'none' }),
  );
  return (tag) => {
    try {
      return names.map((n) => n.of(tag)).find((name) => name !== undefined) ?? null;
    } catch {
      return null; // no tag at all
    }
  };
}

/** `fa` is Persian, or فارسی; what has no name is shown as it was written. */
export const languageName = (tag: string, locale: string): string => namer(locale)(tag) ?? tag;

/**
 * A picker's choices, in the reader's alphabet. Chromium has no name for a quarter of the list, in
 * any language: those are left out, because `bo` tells nobody that it is Tibetan. `current` is among
 * them whatever it is, so an edit of the title never loses it.
 */
export function languageOptions(
  locale: string,
  current = '',
): readonly { readonly tag: string; readonly name: string }[] {
  const nameOf = namer(locale);
  const { compare } = new Intl.Collator(locale);
  return [...new Set([...LANGUAGE_TAGS, current])]
    .filter((tag) => tag !== '')
    .map((tag) => ({ tag, name: nameOf(tag) ?? (tag === current ? tag : '') }))
    .filter((o) => o.name !== '')
    .sort((a, b) => compare(a.name, b.name));
}

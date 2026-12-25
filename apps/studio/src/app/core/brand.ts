// EP-30.5 — a channel's brand, as tokens (studio-frontend §5.1). The channel's `studio` settings
// name an accent per palette; this turns them into the accent tokens the palettes declare, laid over
// styles/_tokens.scss by a stylesheet of its own. Pure: the store applies it.
//
// Every colour the design kit gives the accent's value — the primary button, the active tab's
// line, the focus ring, the accent badges and status item — is written in the palettes as
// `var(--color-accent)` (scripts/kit.mjs), so setting the accent moves them all. Only what VS Code
// derives from it is written here: the primary button's hover.

/** What `/settings/studio` says about the brand: a `#rrggbb` per palette, or nothing. */
export interface Brand {
  accentLight?: string;
  accentDark?: string;
}

/** The two foregrounds Studio writes on an accent with: whichever reads better. */
const ON_ACCENT = { light: '#ffffff', dark: '#1f1f1f' } as const;

const HEX = /^#[0-9a-fA-F]{6}$/;

/** The brand a settings value names — anything that is not exactly `#rrggbb` is not a colour. */
export function brandOf(values: { accentLight?: unknown; accentDark?: unknown }): Brand {
  const pick = (v: unknown) => (typeof v === 'string' && HEX.test(v) ? v.toLowerCase() : undefined);
  const accentLight = pick(values.accentLight);
  const accentDark = pick(values.accentDark);
  return {
    ...(accentLight !== undefined ? { accentLight } : {}),
    ...(accentDark !== undefined ? { accentDark } : {}),
  };
}

function luminance(hex: string): number {
  const channel = (i: number): number => {
    const c = parseInt(hex.slice(i, i + 2), 16) / 255;
    return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * channel(1) + 0.7152 * channel(3) + 0.0722 * channel(5);
}

/** WCAG 2.1 contrast ratio, 1–21 — the same arithmetic IAM refuses an illegible accent with. */
export function contrastRatio(a: string, b: string): number {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x) as [number, number];
  return (hi + 0.05) / (lo + 0.05);
}

/** The foreground to write on `accent`: white or near-black, whichever contrasts more. */
export function foregroundOn(accent: string): string {
  return contrastRatio(accent, ON_ACCENT.light) >= contrastRatio(accent, ON_ACCENT.dark)
    ? ON_ACCENT.light
    : ON_ACCENT.dark;
}

function tokens(accent: string): string {
  return [
    `--color-accent: ${accent};`,
    // VS Code's Modern hovers sit a step darker than the button: #0078d4 → #026ec1.
    `--color-button-bg-hover: color-mix(in srgb, ${accent} 92%, black);`,
    `--color-fg-on-accent: ${foregroundOn(accent)};`,
  ].join(' ');
}

/**
 * The brand's stylesheet. Its selectors are the palettes' own (_tokens.scss) so each wins exactly
 * where its palette applies — appended after the app's styles, at equal specificity — and a
 * palette the brand says nothing about keeps Studio's accent. High contrast (EP-30.6) is never
 * branded: its selector is more specific than the light rule and excluded from the dark ones.
 * Empty when there is no brand.
 */
export function brandCss(brand: Brand): string {
  const out: string[] = [];
  if (brand.accentLight && HEX.test(brand.accentLight)) {
    out.push(`:root { ${tokens(brand.accentLight)} }`);
  }
  if (brand.accentDark && HEX.test(brand.accentDark)) {
    const dark = tokens(brand.accentDark);
    out.push(
      `@media (prefers-color-scheme: dark) { :root:not([data-theme]) { ${dark} } }`,
      `:root[data-theme='dark'] { ${dark} }`,
    );
  }
  return out.join('\n');
}

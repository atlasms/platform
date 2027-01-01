# Traps — Studio

The Angular SPA: its own toolchain, authorization in the UI, theming, RTL, i18n, tests and tokens. Each one was found the hard way; moved here from
[AGENTS.md](../../AGENTS.md) §6, word for word. **Do not "modernise" any of them.**

## Studio runs its own toolchain — don't unify it

`@atlas/studio` needs TypeScript **6.0** (Angular 22) while the libs are on **5.9**, uses **vitest** not `node:test` (component tests need a DOM), and has its own `tsconfig.json` rather than extending `tsconfig.base.json`. The strictness is reproduced there explicitly. See [its README](../../apps/studio/README.md).

## Studio is the only project that emits

So `allowImportingTsExtensions` alone is illegal there; it also needs `rewriteRelativeImportExtensions`. And ignore patterns must be `**/dist/**`, not `dist/**`.

## In Studio, lenient `can()` is CORRECT

The opposite of the service rule. Studio decides what to _show_; the service enforces. `canEnforce` in the UI would hide legitimate controls whenever a check runs before the resource loads. Use `canStrict()` only for destructive actions with full context.

## An undefined CSS token fails SILENTLY

`var(--nope)` is invalid at computed-value time, so it falls back to the INHERITED value rather than erroring. Three Studio panels shipped reading 14 tokens `styles.scss` never declared — invisible buttons, un-red errors, and lint/typecheck/tests green throughout. Every token comes from `src/styles/tokens.json` and is declared in all FOUR palettes by `scripts/kit.mjs`; Studio's lint (`kit.mjs --check`) now refuses an undeclared `var()` and a literal colour. `--color-<s>` is a mark (icon, edge), `--color-<s>-text` the word, `--color-<s>-bg` the tint; never fill a control with a status colour and write on it in `white`, because the palette inverts between themes (studio-frontend §5.3).

## A shared stylesheet can go stale in `ng serve`

An edit to a `styleUrl` file several components share (`admin-editor.scss`) was not picked up by a running dev server: the page kept the old rules until `ng serve` was restarted with `.angular/cache` removed. When a style change does not show, ask the browser which rules match (DevTools, or CDP's `CSS.getMatchedStylesForNode`) before doubting the source.

## `dir="rtl"` mirrors the whole grid

Grid and flex tracks run along the INLINE axis, so RTL moves Studio's activity bar and side bar to the right of the screen. Anything measured in physical pixels must flip with it — the side-bar drag delta and its arrow keys multiply by `direction() === 'rtl' ? -1 : 1`, or the side bar shrinks when you drag it open. Prefer logical properties; `box-shadow` has no logical form and needs a `[dir='rtl']` rule.

## A service's wording is a translation key

Studio says a refusal in Arabic and Persian by recognising its English sentence (EP-45.12, [studio-frontend §5.5](../architecture/studio-frontend.md#55-as-built--a-services-refusal-in-the-readers-language-ep-4512)). So a new `throw new Conflict('…')`, or a better word in an old one, needs both languages in `apps/studio/src/locales/refusals/`, in the same pull request. `npm run refusals:check` names the sentence and its line. In Studio, `err.error.message` is for showing only: a test such as `/reload it/.test(err.error.message)` passes every spec and never matches for a Persian reader. Use `wordsOf(err)` to recognise a refusal and `rulesOf(err, …)` to place one.

## Studio's i18n is RUNTIME, not `$localize`

`LocaleService` fetches `/locales/<l>.json` and switches on a signal. Angular's `i18n` block in `angular.json` is the opposite — BUILD-time, one bundle per locale from XLIFF/ARB — so do not add one: a stale `i18n.locales.ar` pointing at the runtime map was dead config that `ng build --localize` would reject. The **assets** entry copying `src/locales` is what makes translations work, and every locale is laid over `en.json`, so a missing key reads in English — `locales.spec.ts` fails on one missing from `ar` or `fa` (a new key goes into `en-US`, `ar-AE` and `fa-IR` together; `en-GB` holds only British wordings). A code is a language-REGION tag and names its file; the region sets `Intl`'s calendar and digits.          |

## Refresh the token SINGLE-FLIGHT

IAM rotates refresh tokens and treats a reused one as a breach signal, revoking the whole family — every session, everywhere. Two concurrent refreshes is the NORMAL case when a token expires mid-load, so an in-flight refresh must be shared, never restarted. Same shape as MAM`s `PolicyClient`.

## Studio never persists a token

`localStorage`/`sessionStorage` are readable by any script on the origin, so persisting the REFRESH token gives one XSS a long-lived credential. A reload signing the user out is the deliberate, safer trade; the real fix is an httpOnly cookie from IAM and it is a server change.

## Studio's specs share ONE jsdom, one `localStorage` and one module cache

`@angular/build:unit-test` defaults `isolate: false` "to align with the Karma/Jasmine experience", so every spec file runs in the same environment. `EditorStore` persists the workspace to `localStorage` and restores it on construction, so a tab one spec file opens is silently already open when the next file starts — which files share a worker is scheduling, so it passed on every PR and failed on `main` (`expected 1 to be 2`). `src/test-setup.ts` clears storage before every test; a spec cannot guard against what another file left behind, so do not fix a leak like this in one spec.

Two more leaks sat behind Studio's intermittent red runs (#528), and both are closed in the same file:

- **The page's direction.** `LocaleService` writes `dir` and `lang` on `<html>`. A spec that chose Persian left every later file in its worker right to left, and tests that press arrow keys or drag failed with the mirrored answer. Both attributes are now removed before every test.
- **A chunk still loading.** Rendering an open tab starts an import, because every editor is an `@defer (on immediate)` block. Vitest rejects what is still loading when a file ends, and the failed chunk stays in the worker's module cache. The next file that needs it fails on import with `EnvironmentTeardownError: Cannot load '/chunk-….js'`. The file named is the victim; the culprit is the last line of the "recorded callstack". Each file now ends with `vi.dynamicImportSettled()`.

⚠️ A suite that fails on import runs none of its tests, and vitest leaves them out of the total: "723 passed (723)" beside one failed suite was 5 tests short of 728.

## A route table nothing builds a `Router` from is untested

`app.routes.ts` carried `canMatch` on the `''` redirect since EP-11.2; Angular 22 refuses the pair at router construction (NG04014 — a redirect happens before any guard runs) and Studio crashed at startup while every spec stayed green, because each panel spec drives its component and the guards were tested as functions: nothing ever handed the real `routes` to `provideRouter`. `app.routes.spec.ts` now does, and navigates the three cases (signed out → `/signin`, granted → `/media`, ungranted → the catch-all). A config the framework validates at construction is only tested by constructing it.

## An `effect` that calls `EditorStore.setDirty` must write `untracked`

`setDirty` READS the layout signal it writes, so an `effect(() => editors.setDirty(tab, dirty()))` depends on its own write and never settles — the designer's spec hung its worker for six minutes with no error and `tests 0ms`. The other editors call `setDirty` imperatively; an effect reads its inputs, then writes inside `untracked(() => …)` (`workflow-editor.ts`). Related: jsdom has no `ResizeObserver`, which Foblex Flow constructs for every node — `test-setup.ts` stubs one.

## Driving Studio from a script: navigate inside the app

A browser walk (Playwright against `ng serve`) must not `page.goto` after signing in: Studio keeps its
token in memory only (above), so every reload is a sign-out, and every step after the first lands on
`/signin`. Navigate with `history.pushState` plus a `popstate` event, which Angular's router follows.
And the workspace is restored FROM IAM per person (EP-30.7), so tabs a previous run opened are in
the DOM again, hidden: a selector like `[data-part="custom"]` matches the stale copy first and
waits for it to become visible forever. Scope every selector to `:visible`.

---

_Back to [AGENTS.md](../../AGENTS.md)._

## A screen's spec runs `expectAccessible` — and its baseline only shrinks

`expectAccessible(root, known)` (`src/app/testing/accessible.ts`, EP-45.1) runs axe-core's WCAG 2.0/2.1 A and AA rules over what a spec rendered. Two rules hold it honest. A violation not in `known` fails. A `known` one that no longer occurs fails too, so the story that fixes it must also delete its baseline entry, which names that story. Colour contrast is not judged here: jsdom has no layout or paint, so contrast stays with the browser walk in all four palettes.

## Studio's rem is 13px

The root font size is VS Code's 13px, so `22rem` is 286px, not 352px. A container-query breakpoint written in rem fired at the wrong width and never stacked the narrow pane's form (#771). Write breakpoints in px.

## `display: contents` takes an element out of the focus order

An element with no box cannot take the focus. The data grid laid its rows out as `display: contents` inside a CSS grid, so every row's `tabindex` and `focus()` did nothing in a browser: the grid could not be reached by Tab or walked by the arrows. jsdom lays nothing out, so every spec passed. A row is now a subgrid row (EP-45.3). Anything focusable needs a real box, and the proof is a real browser.

## A backtick inside a component's `styles` ends the string

The styles are a template literal, so a comment that quotes CSS in backticks breaks the build. `ng serve` then keeps serving the last good bundle, which looks like a dev server that stopped watching.

## Show a selected or current item by its ARIA state, not by a class

A contrast theme on Windows (forced colours) drops backgrounds and box-shadows, so an active tab, a chosen category or the current panel drawn by its fill alone looks like every other — and a state carried by `[class.on]` alone is silent to a screen reader too. Give it `aria-selected`, `aria-current` or `aria-pressed`; `styles/_base.scss` draws all three in the system's `Highlight` under `forced-colors: active`. Check with CDP's `Emulation.setEmulatedMedia` (`forced-colors: active`): no spec can see it. And `.sr-only` is anchored to its containing block's corner: at its own place, a hidden header at the far end of a wide table escaped the table's scroller and widened the whole page at 200% zoom (EP-45.7).

## A date or a count goes through `when` / `num` — never printed raw

`{{ x.createdAt.slice(0, 16).replace('T', ' ') }}`, `{{ items.length }}` and `String(n)` in a `.replace('{n}', …)` all pass every spec and print Latin digits and a Gregorian ISO date in a Persian Studio. Use the `when` and `num` pipes in a template and `formatWhen` / `formatNumber` / `fill` (`core/format.ts`) in code. A date shown in a grid column also needs `sortValue` (its ISO moment): the grid sorts by the column's text, and `Dec 26, 2026` sorts after `Apr 3, 2027` in every language. A spec that checks a TIME computes its expectation with `formatWhen`: CI runs in UTC, a laptop does not. A tab title stored at open time keeps the language it was opened in — a tab of Studio's own takes its name from `titleKeyOf` instead (EP-45.6).

## Foblex's keyboard layer: provide `F_A11Y_CONFIG`, not `withA11y()`

`withA11y({ messages })` spreads the messages into its config once, so a catalog of getters reading the locale is frozen in the language the designer opened in. `editors/flow-a11y.ts` provides the token itself, defaults from `mergeA11yConfig({})`, and sets `messages` after, so each message is read when it is spoken. Two of Foblex's messages are blank on purpose (`connected`, `deleteRequested`): the designer may still refuse the connection, so it alone announces the outcome. The canvas is `direction: ltr` in every language. Inherited, right to left moved each step's ports to the wrong sides and drew connections away from the steps, and no spec could see it (EP-45.5).

## A live region that arrives with its text says nothing

A screen reader speaks a change to a live region's text, once the region is already in the page. `@if (saved()) { <p role="status">Saved.</p> }` inserts the region and its text together, and most screen readers treat that as a new element, not a change: the save is silent. Every spec passes, because the text is in the DOM. Hand the words to `Announcer` (`core/announcer.ts`), whose region the workbench always renders, or use `announce(() => …)` for a visible notice. `role="alert"` is the exception: screen readers do announce an alert when it is inserted, so errors keep it (EP-45.4).

## A grid column sized to fit its text today is cut off tomorrow

A data-grid column with `width: '10rem'` was a fixed `10rem` track with `text-overflow: ellipsis`: exactly as wide as an English date, so WCAG 1.4.12's text spacing (letters 0.12em apart) or a longer language turned every date into "Dec 21, 2026, 4:…". `minmax(10rem, max-content)` looks like the fix and is not: when the grid has less room than its columns want — whenever the collection pane is open — grid sizing leaves each such track at its minimum. The grid makes the track `max-content` and puts the width on the header cell as its `min-inline-size`, so the column is the wider of the two and the grid scrolls sideways. The specs cannot see this (jsdom lays nothing out); the browser probe in [the conformance report](../requirements/wcag-conformance.md) §2 can.

## One wide child drags the whole editor sideways

An editor scrolls in both directions, so a table of six columns in a 270px window moved the editor's header, its Save button and every form out of sight, and no spec could see it (jsdom lays nothing out). Three habits keep the width where it belongs (EP-45.9): a table in an editor goes inside `<div class="table-scroll">`; a one-column `display: grid` says `grid-template-columns: minmax(0, 1fr)`, because an `auto` column is as wide as the widest thing in it; and a layout that puts a fixed column beside a flexible one asks for its own room with a container query in px, because `1fr 22rem` leaves the first column nothing, in silence, when the editor is 300px wide. The workflow designer did that at 200% zoom: its canvas was there, 0px wide. Look at a new screen at 320px and at 700px before calling it done.

## An id from a module counter collides with one the workspace restored

`let groupCounter = 0` handed out `g1`, `g2`, … from page load, and every spec passed, because every spec starts from an empty layout. A restored workspace (EP-30.7) keeps the ids it was saved with, so after a reload Split made a second group with the first one's id. From then on `groupById` found the first group for both, a move between them was a move within "both", and the two groups showed the same tabs, saved that way for the next reload. An id that must be unique within saved state comes from that state (`freshGroupId(layout)`). State that crossed the network is repaired where it is read: `fromDoc` keeps each tab and each group id once.

## A form saves over the row it was FILLED from, and sends what it does not show

`save(chosen())`, with `chosen` looked up in the grid's rows, takes its version from the last read, not from the read the form was filled from. After a 409 and a reload, or a press of Refresh, the old edits went out with the new version, passed the compare-and-set and wrote over the other person's change. Three screens did it, each saying "It has been reloaded" (#830). A form in a collection's pane fills itself in `fillForm(row)`, saves over `formRow()`, and hands the outcome to `formSaved`, `rowWritten` or `formConflict` (`collection-base.ts`). Its row is chosen with `choose($event)` alone: filling the form after `choose()` also fills it when the person answered "no" to "discard the changes?".

A save REPLACES the entity in most services, so a field the form has no control for must be carried over from the row. `storage.model.ts` was written before a target had a storage class, and from then on renaming a cloud archive took the class away. When an input type gains a field, look for the form that sends it.

## An English sentence in the code is invisible in an English Studio

`this.error.set('Could not load this asset.')` passes every spec, reads well in review, and stays English in Arabic and Persian. Ten such messages were found by looking for something else (EP-45.11), and the dashboard printed MAM's state codes. `locales.spec.ts` compares the locale files with each other, so it cannot see a sentence that was never in one. A spec whose `FakeLocale` returns the key shows the difference at once: assert on the key (`'assetEditor.loadError'`), and a literal fails.

## `lang` on a wrapper covers Studio's words too

`<p atlasText>{{ locale.t('review.at') }} {{ v.reason }}</p>` tells a screen reader to read Studio's own words in the customer's language. Put the mark on the element that holds the customer's text alone, and add a `<span>` or a `<bdi>` where there is none. The same goes for what is not prose: a state, a date or an id marked as Persian is read by a Persian voice. Where nobody can say the language, pass `false` and mark nothing (EP-45.11).

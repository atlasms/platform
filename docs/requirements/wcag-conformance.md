# Atlas Studio — WCAG 2.1 AA conformance report

| | |
|---|---|
| **Product** | Atlas Studio, the browser workbench ([studio-frontend.md](../architecture/studio-frontend.md)) |
| **Standard** | [WCAG 2.1](https://www.w3.org/TR/WCAG21/), Level A and AA — the target set by [NFR-USE-3](06-non-functional-requirements.md#usability) |
| **Scope** | The core flows (§1), in English (en-US), Arabic (ar-AE) and Persian (fa-IR), in all four palettes |
| **Evaluated** | 2026-12-26, against `main` after EP-45.8 (#781); reflow, live updates and language of parts again on 2027-01-01, after EP-45.9 (#847), EP-45.10 (#848), EP-45.11 (#849) and EP-45.12 (#864); the reasons for a refusal the same day, after EP-45.13 (#866) and EP-45.14 (#868) |
| **Claim** | **Partially conforms.** Of the 50 criteria at A and AA, 43 are supported, 1 partially supported, none is unsupported and 6 do not apply. §4 lists every one; §5 lists what does not conform |
| **Screen-reader pass** | **Not yet done.** It needs people, and §6 is its script. Until it is run, no claim here covers what a screen reader actually says |

This report is the EP-45 deliverable ([doc 21](../roadmap/21-epic-breakdown.md#ep-45--accessibility--i18nrtl-qa-refined-2026-12-26)). Its WCAG table follows the usual layout of an accessibility conformance report: each criterion, how far it is met, and why. Update this report whenever a criterion's status moves (§7).

## 1. Scope

The core flows are the ones EP-45 names:

1. Sign in.
2. Find media and open it.
3. Edit an asset's fields.
4. Review and approve.
5. Upload, and the ingest queue.
6. Build and validate a schedule day.
7. Work the inbox's tasks.
8. Administer users, groups and roles.

The workbench that holds them (activity bar, side bar, editor tabs, status bar) is in scope. So is the workflow designer, which EP-45.5 made keyboard-operable.

**Out of scope:**
- the services' APIs and the other apps (the walking skeleton, Temporal's UI);
- the edit-project editor and the feeds, logs and maintenance screens, which are not core flows (they share the same components, so most remarks carry over);
- the media the customer works on. A video previewed in Studio is the customer's content under work, not Studio's own content (see 1.2.x).

## 2. How it was evaluated

| Method | What it covers |
|---|---|
| **axe-core 4.14 in the specs** (`expectAccessible`, EP-45.1) | Every screen's rendered fixtures, WCAG 2.0/2.1 A and AA rules except colour contrast. jsdom cannot measure contrast. Each known violation in the baseline names the story that fixes it, and the baseline is now empty. Runs in CI on every change. |
| **axe-core in a real browser** (headless Microsoft Edge over CDP, against the dev cluster) | Colour contrast on 11 core screens × 4 palettes × en-US and fa-IR (EP-45.7). |
| **Keyboard walks** with real key presses in the browser | Tab lists, the navigation trees, the data grid and its pane, the workflow designer (move, connect, delete), and focus return after Escape (EP-45.2, 45.3, 45.5). |
| **Layout probes** | The page width at 1024px, at 200% zoom (a 700px viewport) and at 320px. Text spacing set to WCAG 1.4.12's values on 7 core screens, with every element whose text is cut off counted before and after. |
| **A narrow window** (EP-45.9) | Every panel, collection, pane, New form and rich editor in headless Chrome against a fake gateway, at 320×640 and 320×256 (1280×1024 at 400% zoom) and at 700px (200%), in English. The core screens also at 1440px, and at 320px in Arabic and Persian, with a sample in all four palettes. Each element that ends outside the window, and each box that scrolls sideways, was listed. Real Tab, arrow, Enter and Escape presses for the side bar, the grid and its pane, and the tab groups. |
| **Forced colours** | Chromium's forced-colors emulation, dark and light. |
| **Reading the code** | Every template, for the criteria a tool cannot judge: names, instructions, errors, timing, language, changes of context. |
| **Arithmetic on the design tokens** | Non-text contrast of control edges, the focus ring and selection fills, in all four palettes. |

**Not done:**
- a screen reader (§6);
- a real Windows contrast theme (only emulated);
- Firefox and Safari;
- touch devices;
- speech input;
- a person with a disability using it.

## 3. Summary

**Fixed while writing this report (EP-45.8):**
- **The window title** now names the tab in hand ("Queue — Atlas Studio"), where it was always "Atlas Studio".
- **Spoken results:** a review verdict, a task action (claim, complete, forward, cancel, assign) and an ingest decision (accept, reject) are now announced. Each of them removed the form or the row it was done in, and nothing said so.
- **Focus rings:** a media result row showed its focus only as the hover tint (about 1.2:1), and a schedule row's duration showed it only as a faint edge. Both now get the focus ring.
- **Grid columns under text spacing:** a fixed-width grid column (dates, states) was exactly as wide as its text at normal spacing, so WCAG's text spacing cut every date off. Such a column now grows to fit its widest cell, and the grid scrolls sideways instead.
- **Language of parts:** fields that hold a name in a given language now carry that language (`lang`): categories, vocabularies, registry labels and notification titles.

**Fixed after the report (EP-45.8, 2026-12-26):**
- **2.1.1 Keyboard:** an editor tab moves by keyboard, and so does the collection pane's divider (§5.4).
- **3.3.2 Labels or instructions:** every required field shows an asterisk (§5.7).
- **1.4.11 Non-text contrast:** field edges, the segmented control's frame and a selected row's outline are 3:1 or more in every palette (§5.2, 2026-12-27).
- **Found on the way:** after a reload, Split could give a new editor group the id of a restored one. From then on the two groups showed the same tabs and every move went to both. Group ids now come from the layout, and a workspace saved that way is repaired when it loads.

**Fixed after the report (EP-45.9, 2027-01-01):**
- **1.4.10 Reflow:** a narrow layout below 600px, and so at 400% zoom (§5.1).
- **Found on the way:** between about 600 and 870px, which is 200% zoom on most laptops, the status bar cut off the language choice and Sign out, and the workflow designer's side pane left its canvas no room. The bar now wraps, and the designer puts the pane under the canvas. A table wider than its editor now scrolls by itself, where it used to drag the editor's header and forms along.

**Fixed after the report (EP-45.10, 2027-01-01):**
- **2.2.2 Pause, stop, hide:** live updates can be paused from the status bar (§5.5).

**Fixed after the report (EP-45.11, 2027-01-01):**
- **3.1.2 Language of parts:** the customer's own text — titles, descriptions, scripts, comments — carries its language, once the channel has said which one it writes in (§5.6).
- **Found on the way:** eight of the asset editor's messages, and one each in search and sign-in, were written in English in the code, and the dashboard showed an asset's state as MAM's code. All are translated now. The report had called "Studio's own words" supported, and that was not quite true.

**Fixed after the report (EP-45.12, 2027-01-01):**
- **3.1.2 Language of parts:** in an Arabic or Persian Studio, a service's refusal and the failures it records are translated. What has no translation is shown as English and marked so (§5.6).
- **Found on the way:** a failed upload showed the browser's own English ("502 Bad Gateway"). It is translated now.

**Known not to conform** (details in §5):
- **1.4.12 Text spacing** — some truncated text remains.

## 4. Criterion by criterion

**Levels:**
- **Supports** — no known failure in scope.
- **Partially supports** — some part fails, named in the remark.
- **Does not support** — the criterion fails in scope.
- **Not applicable** — nothing in scope that the criterion covers.

### 4.1 Perceivable

| Criterion | Level | Conformance | Remarks |
|---|:---:|---|---|
| 1.1.1 Non-text Content | A | Supports | Icons are Codicons marked `aria-hidden`. Every icon-only button has a name from the locales (EP-45.4). Studio shows no informative images. The filmstrip is a named slider. |
| 1.2.1 Audio-only and Video-only (Prerecorded) | A | Not applicable | Studio's own interface has no recorded media. The previews are the customer's assets under work. |
| 1.2.2 Captions (Prerecorded) | A | Not applicable | As 1.2.1. Note for reviewers: the preview player does not show an asset's subtitle track. A deaf editor would need it, so it is listed in §5 as a gap, though not a WCAG failure. |
| 1.2.3 Audio Description or Media Alternative (Prerecorded) | A | Not applicable | As 1.2.1. |
| 1.2.4 Captions (Live) | AA | Not applicable | Studio plays no live media. |
| 1.2.5 Audio Description (Prerecorded) | AA | Not applicable | As 1.2.1. |
| 1.3.1 Info and Relationships | A | Supports | Landmarks for the activity bar, side bar, editor area and status bar. Tables have column headers (`scope="col"`); the history diff uses row headers, `<del>` and `<ins>`. Every form label is bound to its control. The tree, tab list and grid carry their ARIA roles. A field's problem is tied to its control by `aria-describedby` (`atlasProblem`). |
| 1.3.2 Meaningful Sequence | A | Supports | Reading order is the DOM order in both directions. Codes, timecodes and ids are isolated left-to-right islands inside right-to-left text (EP-45.6). |
| 1.3.3 Sensory Characteristics | A | Supports | No instruction relies on shape, position or sound; hints name the control they mean. |
| 1.3.4 Orientation | AA | Supports | Nothing locks the orientation. |
| 1.3.5 Identify Input Purpose | AA | Supports | Sign-in carries `autocomplete="username"` and `current-password`. Studio's other fields describe other people (an administrator's user form, which uses `new-password`) or media, not the person signed in. |
| 1.4.1 Use of Color | A | Supports | A state is a word in an outlined tag, never a colour alone. Errors are words. Selection and the current item carry `aria-selected` or `aria-current`, and forced colours draw them in the system's Highlight (EP-45.7). Toned grid cells hold the state's words. |
| 1.4.2 Audio Control | A | Supports | Nothing plays on its own; the player starts only when the person starts it. |
| 1.4.3 Contrast (Minimum) | AA | Supports | axe's contrast rule passes on 11 core screens in all four palettes, in English and Persian (EP-45.7). IAM refuses a channel's brand accent that would be illegible, using the same WCAG arithmetic. |
| 1.4.4 Resize Text | AA | Supports | At 200% zoom nothing is lost and the page does not scroll sideways. A wide table scrolls by itself inside its editor. The side bar takes at most 40% of the window, the status bar wraps onto a second line, and the workflow designer puts its side pane under its canvas (the last two fixed in EP-45.9). |
| 1.4.5 Images of Text | AA | Supports | Studio draws no text as images. |
| 1.4.10 Reflow | AA | Supports | Below 600px, and so at 320px (400% zoom), the workbench shows one thing at a time: the side bar opens over the editor, one group of tabs is shown, and a collection's pane takes the place of its grid. No screen needs sideways scrolling to be read, except what the criterion leaves out because it needs two dimensions: data tables and grids, the reel and the designer's canvas. Each of those scrolls by itself. §5.1 |
| 1.4.11 Non-text Contrast | AA | Supports | The focus ring: 3.6:1 in Dark Modern, 6.3:1 in Light Modern, 5.5–8.2:1 in the high-contrast palettes. The active tab's line passes. The edges of text fields, selects and checkboxes, and the segmented control's frame: 3.5:1 or more on every surface a control sits on, in Dark Modern (#767676) and Light Modern (#808080); 3.7–10.5:1 in the high-contrast palettes. A selected row, focused or not, has a 1px edge of the same contrast (`color-border-selected`), since its fill alone is 1.2–1.4:1. These depart from VS Code's colours, decided 2026-12-27 (§5.2). |
| 1.4.12 Text Spacing | AA | Partially supports | With WCAG's spacing applied to 7 core screens, the grids' fixed columns no longer cut text off (fixed in EP-45.8). Still cut off with "…": an editor tab's title (its full name is in its tooltip and in its accessible name); a long value in a flexible grid column while the pane is open (the full value is in the cell's tooltip and in the pane); a long path in the category list box. §5.3 |
| 1.4.13 Content on Hover or Focus | AA | Supports | The only content that appears on hover is the browser's own tooltip (`title`), which the browser controls. Studio has no hover popups of its own. |

### 4.2 Operable

| Criterion | Level | Conformance | Remarks |
|---|:---:|---|---|
| 2.1.1 Keyboard | A | Supports | Every core flow works from the keyboard: tab lists, trees, the grid and its pane, forms, the reel and the workflow designer (EP-45.2, 45.3, 45.5). What a drag does, keys do too: on a focused editor tab, Ctrl+Shift with an arrow moves it along its group and Ctrl+Alt with an arrow into the previous or next group; the side bar's and the collection pane's dividers move with the arrows (EP-45.8, §5.4). The filmstrip is pointer-only, but the scrub slider and frame steps do the same by keyboard. |
| 2.1.2 No Keyboard Trap | A | Supports | Tab leaves every widget, the designer canvas included. Escape closes the collection pane and gives focus back to its row. |
| 2.1.4 Character Key Shortcuts | A | Supports | The only single-key shortcuts are the designer canvas's C (connect) and Space (grab and drop). They act only while the canvas has focus. |
| 2.2.1 Timing Adjustable | A | Supports | Studio sets no time limits. A session renews itself while used, and its refresh credential lasts 30 days, far past the 20-hour exception. |
| 2.2.2 Pause, Stop, Hide | A | Supports | Nothing moves, blinks or scrolls on its own, and reduced motion is honoured. What changes by itself (the tree's counts, the inbox, lists and open records) stands still while live updates are paused, by a button in the status bar (EP-45.10). The progress of the person's own uploads goes on: they started it, and standing still would say that it had stopped. §5.5 |
| 2.3.1 Three Flashes or Below Threshold | A | Supports | Studio's interface does not flash. Previewed media is the customer's. |
| 2.4.1 Bypass Blocks | A | Supports | Each region is a landmark. The tab strip, each tree and each grid is one Tab stop. There is no skip link; landmarks are a sufficient technique (ARIA11). |
| 2.4.2 Page Titled | A | Supports | The window title is "*tab* — Atlas Studio", or "Atlas Studio" alone with no tab open or when signed out (fixed in EP-45.8). |
| 2.4.3 Focus Order | A | Supports | Focus follows the reading order. A pane takes focus when it opens and gives it back when it closes (EP-45.3). |
| 2.4.4 Link Purpose (In Context) | A | Supports | Every link's words say where it goes. |
| 2.4.5 Multiple Ways | AA | Supports | An item can be reached from its panel's tree, from search, from the inbox and from the dashboard. |
| 2.4.6 Headings and Labels | AA | Supports | Section headings and labels describe their content, in all three languages. |
| 2.4.7 Focus Visible | AA | Supports | Every focusable element shows the focus ring. Two weak indicators were fixed in EP-45.8: media result rows and schedule durations. |
| 2.5.1 Pointer Gestures | A | Supports | Nothing needs more than one finger or a traced path. |
| 2.5.2 Pointer Cancellation | A | Supports | Actions happen on release (click). A drag that is let go where it started does nothing. |
| 2.5.3 Label in Name | A | Supports | Every accessible name contains its visible words. The composed names checked (a tab with "Pinned", a designer step with its kind, a *Steps* row) begin with them. A canvas connection's name ("From *A* to *B* (*label*)") contains its visible label. |
| 2.5.4 Motion Actuation | A | Not applicable | Nothing responds to device motion. |

### 4.3 Understandable

| Criterion | Level | Conformance | Remarks |
|---|:---:|---|---|
| 3.1.1 Language of Page | A | Supports | `<html lang>` and `dir` follow the chosen locale (en-US, ar-AE, fa-IR). |
| 3.1.2 Language of Parts | AA | Supports | The language pickers' options, every field that holds a name in a given language (EP-45.8), what a service says of its settings, a service's refusals and recorded failures (EP-45.12), and the customer's own text (EP-45.11). **Two things are the customer's to provide:** the channel's `content.language` (or the language of its assets and categories), and the names of categories and terms in each language Studio is used in. §5.6 |
| 3.2.1 On Focus | A | Supports | Focus alone changes nothing, with two expected exceptions. The grid's arrow keys choose a row, and the pane follows as a preview while focus stays on the row. Tab lists select on arrow, as the ARIA pattern does. Neither is a change of context. |
| 3.2.2 On Input | A | Supports | The status bar's language, channel and palette pickers apply at once, as their names say they will. No other control changes the context when its value changes. Reviewers may want to confirm that the language picker is expected to re-render Studio at once. |
| 3.2.3 Consistent Navigation | AA | Supports | The workbench's regions and order never change. |
| 3.2.4 Consistent Identification | AA | Supports | The same function has the same name and icon everywhere: every editor header puts Save first, then Revert. |
| 3.3.1 Error Identification | A | Supports | A field's problem is shown under it in words, marks it `aria-invalid` and is tied to it (EP-45.4). An error from the server is a `role="alert"`, in the server's words. A refused action says what failed and why (§5.9). |
| 3.3.2 Labels or Instructions | A | Supports | Every control has a label, and hints sit under their controls. Every required field shows an asterisk after its label; the control's own `required` tells assistive technology, so the asterisk itself is silent (EP-45.8, §5.7). |
| 3.3.3 Error Suggestion | AA | Supports | Messages say what is wrong and what is accepted, such as a date in the past or a missing reason. The server's validation is shown in its own words. |
| 3.3.4 Error Prevention (Legal, Financial, Data) | AA | Supports | Studio makes no legal or financial commitments. Data changes are explicit: Save and Revert, and every version is kept in the history and diff. A schedule day is validated before it is sent. A destructive action sits under its explanation and asks first. |

### 4.4 Robust

| Criterion | Level | Conformance | Remarks |
|---|:---:|---|---|
| 4.1.1 Parsing | A | Supports | The DOM is built by Angular, and axe's duplicate-id rules pass. (WCAG 2.2 treats this criterion as always met for HTML.) |
| 4.1.2 Name, Role, Value | A | Supports | Native controls are used wherever one exists. The custom widgets follow their ARIA patterns: tree, tab list, a grid as a table with selectable rows, the segmented control over radio inputs, slider, and a separator with its value for the side bar. The workflow designer's canvas is an `application` with its active node (Foblex Flow, spoken from the locales). axe checks every screen in CI. |
| 4.1.3 Status Messages | AA | Supports | A result that does not move focus is spoken by one always-present live region (`Announcer`). That covers saves, review verdicts, task actions and ingest decisions (the last three added in EP-45.8). The result count is polite, the transfer tray is polite, and errors are alerts. Live updates the person did not cause (a new task arriving) change the counts without being spoken, by choice: they would interrupt. |

## 5. Known not to conform

Each item names what fails, why it is so, and what would fix it. An item marked **decision** changes the design, so it is the product owner's call before anyone builds it.

### 5.1 Reflow at 320px (1.4.10) — fixed

**What failed:** at 400% zoom, the workbench's three columns left a 140px editor area, and a collection's side pane did not fit in it.

**Fixed (EP-45.9, decided 2026-12-31):** a narrow layout below 600px, described in [studio-frontend.md §1.3](../architecture/studio-frontend.md#13-the-narrow-workbench-ep-459). In short:
- A panel's icon opens the side bar **over** the editor and takes the focus there. Escape gives the focus back to the icon. Pressing in the editor, tabbing into it, or opening something closes the side bar, so the focus is never on something covered (2.4.3, 2.4.7).
- A collection's **pane takes the place of its grid**. The arrows still walk the grid without leaving it; Enter or a press opens the pane, and closing it gives the focus back to the row.
- **One group of tabs** is shown, with a button for the next one that says which group it is.
- **Words leave the status bar** for an icon, a tooltip and a screen reader.

The grid, the log's tables, the reel and the designer's canvas still scroll sideways by themselves. They are the two-dimensional content the criterion leaves out.

### 5.2 Input edges and selection fills in the Modern palettes (1.4.11) — fixed

**What failed:** the design kit took VS Code's Dark Modern and Light Modern colours exactly (#763, decided 2026-12-25). Their field edges (about 1.5:1), selection fills (1.2–1.4:1) and segmented frame (1.6–1.9:1) were under 3:1, as they are in VS Code. Light High Contrast's segmented frame was too (1.5:1).

**Decided 2026-12-27 (product owner): raise them, a deliberate departure from VS Code.** In `tokens.json`, each with its reason:
- `color-border-input`, the edge of a field, select or checkbox: #767676 in Dark Modern, #808080 in Light Modern, 3.5:1 or more on every ground a control sits on.
- `color-radio-border`, the segmented control's frame: the same, and Light High Contrast's own input edge (#0F4A85).
- `color-border-selected` (new), a 1px edge on every selected row in a list, tree or table, focused or not: the same greys in the Modern themes, so a selected row is never mistaken for the blue focus ring; the high-contrast palettes keep their contour colour. The selection fill stays VS Code's.

### 5.3 Truncated text under text spacing (1.4.12)

**What fails:**
- editor tab titles;
- flexible grid columns while the pane is open;
- the category list box.

In every case the full text is in a tooltip or in the pane, but a tooltip is not reachable by keyboard.

**What would fix it:** let a tab title wrap or widen under increased spacing, and show the pane's full values (already done). A flexible column could be given a content-based minimum, but at the cost of more sideways scrolling.

### 5.4 Two pointer-only actions (2.1.1) — fixed

**What failed:** moving a tab into another group or along its strip, and resizing the collection pane, needed a pointer.

**Fixed (EP-45.8):**
- On a focused editor tab, **Ctrl+Shift+←/→** moves it along its group and **Ctrl+Alt+←/→** moves it into the previous or next group (VS Code's keys for the second). Past the last group it opens a new one, as Split does. The arrows follow the reading direction, and the tab says where it went ("Position 2 of 5.", "Group 2 of 2."). The tab carries the keys in `aria-keyshortcuts`.
- The collection pane's divider takes the focus. The arrows move it 10px, or 50px with Shift, as the side bar's divider does, and it carries its value and range.

### 5.5 Live counts without a pause (2.2.2) — fixed

**What failed:** counts and lists update as events arrive, and nothing could pause them.

**Fixed (EP-45.10, decided 2026-12-31):** a button in the status bar pauses live updates and resumes them. While it is on, nothing on screen changes by itself. Because a screen held still could mislead an operator, it always says so: the status bar's live item turns to a warning that reads "Paused since 14:03", in a narrow window too. Resuming reads everything on screen again. The pause is not remembered: a reload or a new sign-in is live. How it works is in [studio-frontend.md §1.4](../architecture/studio-frontend.md#14-pausing-live-updates-ep-4510).

### 5.6 Text in another language than Studio's (3.1.2) — fixed, with limits

**What failed:** an asset's title or description was shown without a language, so a screen reader read it with the interface's language rules.

**Fixed (EP-45.11, decided 2026-12-31):** the language a text is written in is recorded on the asset, inherited from its category, and set for the channel. Studio marks the text with the nearest of them ([studio-frontend.md §5.4](../architecture/studio-frontend.md#54-as-built--the-language-of-the-customers-text-ep-4511)).

**What it depends on, and its limits:**
- **Somebody must say it.** An administrator sets `content.language` once, in Settings. Until then nothing is marked, and the criterion is not met for the customer's text.
- A schedule row shows its media's title in the channel's language, because Scheduling keeps the title alone.
- A wire whose feed states no language is not marked.
- A category's or a term's name that has no translation is shown in another language, unmarked.

**What failed next:** a refusal in a service's own words, such as "title must be at most 200 characters", was English in every Studio. About 80 places show one. In an Arabic or Persian Studio it was neither translated nor marked.

**Fixed (EP-45.12, decided 2027-01-01):** Studio translates them, and the failures a service records: why a job, a feed or a sending failed. Every one that a screen can show has its Arabic and Persian, and CI fails when a service adds or rewords one without them. A sentence Studio does not know is shown in the status bar, marked as English. How it works is in [studio-frontend.md §5.5](../architecture/studio-frontend.md#55-as-built--a-services-refusal-in-the-readers-language-ep-4512).

**Its limits:**
- The output of another system — ffmpeg, a customer's web server, DNS — is quoted in the translated sentence as it came, and the quote is not marked.
- The reason an operator typed is not marked where Studio shows it in English.
- The translations were written with the change and have not been reviewed by a native speaker of either language.

### 5.7 Required fields in the quick-add forms (3.3.2) — fixed

**What failed:** a required field in a quick-add form showed nothing on screen to say it was required.

**Fixed (EP-45.8):** a label that holds a `required` control shows an asterisk after its words, in the error colour, as a schema form's required field does (`_controls.scss`). The asterisk has an empty alternative, because the control's `required` already says it to assistive technology.

### 5.8 Not WCAG, noted for reviewers

**The preview player shows no subtitle track.** An editor who relies on captions cannot follow a preview's audio. This is Studio as an authoring tool (ATAG territory), not WCAG content.

### 5.9 Refusals shown without their reason (3.3.1, 3.3.3) — fixed

**What failed:** when MAM refused a change to an asset, the form said only that it could not be saved. The reason was nowhere in the form, so a refused field could not be told from the others.

**Fixed (EP-45.13):** the message above the form lists every reason, and each reason that names a field is under that field and tied to it. An edit clears its own field's reason and leaves the others.

**The same fault elsewhere, fixed (EP-45.14):** ten more actions said what failed and not why, some for every refusal and some for all but one kind. They are saving, validating and copying a schedule, adding a schedule day, starting an edit project, saving or rendering one, accepting or rejecting a file in the ingest queue, a shot list refused for anything but its rows, marking a notification read, and the check a workflow gets just before it is published. Each now gives the service's reasons. The shot list also said "somebody else changed it" of media that had been purged; it now says that it was purged.

An earlier version of this section said these refusals were never about something typed. That was wrong: a rejection reason longer than Ingest accepts is refused by the service, and until this fix the person was not told why.

**Left on purpose:** a list or a panel that could not be *loaded* says only that. Its cause is the network or a permission, and nothing the person entered.

## 6. Screen-reader pass — by people

Nothing in §4 has been heard through a screen reader. The specs and axe check that names, roles and states are present. Only a person can tell whether what a screen reader says makes sense, in the right order, without noise.

**Who:** at least one person who uses a screen reader daily. Pair them with an engineer who takes notes and files the findings.

**Setups**, at least the first two:

| # | Screen reader | Browser | OS |
|---|---|---|---|
| 1 | NVDA (current) | Firefox or Chrome | Windows |
| 2 | JAWS (current) | Chrome or Edge | Windows |
| 3 | VoiceOver | Safari | macOS |

**Languages:** each flow once in English. Then flows 2, 3 and 6 again in Persian or Arabic, with a voice for that language.

**The script.** For each flow, write down what was spoken and whether it was enough to go on without looking.

| # | Flow | Listen for |
|---|---|---|
| 1 | Sign in, including a wrong password | The fields' names; the error spoken at once |
| 2 | Find media: Media panel → a category → a result → open it | The tree's level, position and expanded state; the result count; the row read as one item; the asset tab announced and its name |
| 3 | Edit an asset's title and save; then break a required field | The tab list's sections; "Saved." spoken; the problem read with the field |
| 4 | Review: approve with an expiry, then reject with a reason | The verdict form's two parts; "Approved." / "Rejected." spoken |
| 5 | Upload a file; accept it in the ingest queue | The transfer tray's progress (is it too chatty?); "File accepted." |
| 6 | Schedule a day: add an item, change its duration, validate | The reel's rows and their times (timecodes read as times, not as numbers); the validation result |
| 7 | Inbox: claim a task, complete it | "Task claimed." / "Task completed."; where focus goes when the row leaves |
| 8 | Admin: create a user, add them to a group, grant a role | The quick-add forms; the grant's result |
| 9 | Workflow designer: add a step, connect it, delete a connection | The canvas's spoken moves (EP-45.5); the *Steps* list read in flow order |
| 10 | Move around the workbench: the activity bar, a panel, the tab strip, closing a tab, moving a tab (Ctrl+Shift and Ctrl+Alt with an arrow), the status bar's pickers | The landmark names; the tab strip as one stop; the window title read when switching tabs |

**Results** — fill in one row per setup and flow:

| Setup | Flow | Passed? | What was wrong | Issue |
|---|---|---|---|---|
| | | | | |

**When the pass is done:**
- file each finding as an `EP-45` bug, with the setup that heard it;
- move the criteria it touches in §4;
- set the header's **Screen-reader pass** line to its date and setups.

The pass is what closes EP-45.8 (#781).

## 7. Keeping it true

- **The specs keep 4.1.2, 1.3.1 and the name rules honest on every change.** A new screen's spec runs `expectAccessible` and starts with an empty baseline ([traps-studio](../engineering/traps-studio.md)).
- **The browser checks are not in CI:** contrast in four palettes, 200% zoom, text spacing and forced colours. Re-run them when the design kit, the workbench layout or a core screen changes, and update this report with their date.
- **When a §5 item is fixed,** move its criterion in §4, recount the header's claim, and add the fix to doc 21's EP-45 row.

# Studio Front-End — Architecture & UX

> How the Angular Studio SPA is structured and how it feels to use. Studio is the **only**
> user-facing interface ([Brief §4.6](../01-technical-brief.md#46-studio)); everything here is
> permission-gated ([FR-UI-5](../requirements/05-functional-requirements.md#studio)) and live-updated
> over the [WebSocket service](services/websocket.md). Requirements: [FR-UI](../requirements/05-functional-requirements.md#studio),
> [FR-AUD](../requirements/05-functional-requirements.md#audit).

## 1. The workbench model (VS Code-like)

Studio adopts the **workbench** shell popularized by VS Code: a stable frame of regions around a
tabbed work area, so a broadcast operator juggling many assets, schedules and tasks works the way a
developer juggles files. This is a **deliberate UX decision** ([D9](../01-technical-brief.md#9-resolved-decisions)),
not a skin.

```
┌──┬───────────────────────┬──────────────────────────────────────────────┐
│  │  PRIMARY SIDE BAR      │  EDITOR AREA (tabbed, splittable)             │
│A │ ┌───────────────────┐ │  ┌─Asset: Clip 42─┬─Schedule 2026-07-24─┬─+─┐ │
│C │ │ ▸ View (collapsible)│ │  │                                        │ │
│T │ │ ▾ View              │ │  │   (active editor for the focused tab)  │ │
│I │ │    · item           │ │  │                                        │ │
│V │ │    · item           │ │  │                                        │ │
│I │ │ ▸ View              │ │  │                                        │ │
│T │ └───────────────────┘ │  └────────────────────────────────────────┘ │
│Y │                       │                                              │
├──┴───────────────────────┴──────────────────────────────────────────────┤
│ STATUS BAR: system health · channel · sync · notifications · user      🔔│
└──────────────────────────────────────────────────────────────────────────┘
                                              ┌─ Transfers ───────────┐(bottom-right,
                                              │ ▸ Uploads (3)  ▾      │ minimizable
                                              │ ▸ Downloads (1)       │ toast tray)
                                              └───────────────────────┘
```

### 1.1 Regions

| Region | Role |
|--------|------|
| **Activity Bar** (left icon rail) | One icon per **view container**; click switches the Primary Side Bar. Badges show counts (inbox, tasks). |
| **Primary Side Bar** | Hosts the active view container's **views** — each a **collapsible sub-panel** (`▸/▾`), reorderable, resizable. |
| **Editor Area** | **Tabbed**, and **splittable into editor groups** (side-by-side). Any number of items open at once ([FR-UI-7](../requirements/05-functional-requirements.md#studio)). |
| **Status Bar** (bottom; wraps onto a second line where it does not fit) | System health, current channel, live-sync indicator, background-job summary, notifications bell, current user ([FR-UI-8](../requirements/05-functional-requirements.md#studio)); and the **last error's reference** — `error ref <status> · <correlation id>`, click to copy — the string a bug report needs to find the request in every service's logs ([pilot feedback](../operations/pilot-feedback.md), EP-21.5). |
| **Notifications / Toasts** (bottom-right) | Transient alerts; **grouped transfer tray** for uploads/downloads, **minimizable** ([FR-UI-9](../requirements/05-functional-requirements.md#studio)). |
| **Command Palette** (Ctrl/Cmd-P style) | Quick navigation + actions, permission-filtered. *(Should)* |

### 1.2 Tabs & editor groups
Tabs are **typed** — an asset editor, a schedule editor, the workflow designer, a tag editor, a
history/diff view, the dashboard, all coexist. Tabs are **pinnable**, **dirty-marked** on unsaved
edits, restored on next login (workspace persistence, [FR-UI-3](../requirements/05-functional-requirements.md#studio)),
and can be **dragged between split groups**.

**As built — closing a tab (#795, 2026-12-27).** A tab closes on its close mark, on a **middle click** (as a browser's and VS Code's do; the press is held back, so Windows does not start autoscroll and Linux does not paste), and from the keyboard on Delete or Ctrl+F4. A **dirty** tab — its editor has unsaved changes, a collection tab's pane included — asks first, whichever way it is closed: “*Title* has unsaved changes. Close it and discard them?” Cancelled, the tab stays. The question is the browser's own confirm, as the collection pane's discard is. An editor that closes its own tab after deleting its item is not asked. **What counts as unsaved** in a collection tab: its pane's item editor reports for itself, and a form the collection shows in the pane itself (`form[detail]`: the New form, an inline edit) is unsaved from the first thing typed or chosen in it, until it is saved or replaced; leaving it for another row, a New form or a closed pane asks first. **Leaving Studio** with unsaved changes asks too: closing or reloading the browser tab brings the browser's own "Leave site?" question (`beforeunload`; the browser's words, never Studio's), and signing out asks "Some open tabs have unsaved changes. Sign out and discard them?". Switching channel already refused while a tab held unsaved changes.

### 1.3 The narrow workbench (EP-45.9)

Studio is desktop-first ([NFR-USE-1](../requirements/06-non-functional-requirements.md#usability)), but a
1280px window at 400% zoom is 320px wide, and WCAG 1.4.10 asks that nothing be lost there. **Below
600px** (`core/viewport.ts`, one signal) the workbench shows **one thing at a time**:

- **The side bar lies over the editor.** It starts closed. A panel's icon opens it and puts the focus
  in it; the icon says whether it is open (`aria-expanded`). The same icon again or Escape closes it.
  So does reaching for the editor, by a press or by Tab, and so does opening something from it, which
  gives the focus to the new tab. What opens behind (`preserveFocus`) closes nothing. A window
  narrowed while the person is in the side bar keeps it open.
- **One editor group is shown**, the one in use. Where there are several, a button (`1/2`) brings the
  next and says which it is. Nothing is merged: in a wider window the groups stand side by side again.
  Splitting is not offered.
- **The status bar keeps its icons and drops its words**, which stay in the tooltip and for a screen
  reader.

Two parts depend on the **room they have**, not on the window, so that they also work in a split editor:

- **A collection tab** with less than 560px puts its pane **in the grid's place**. The arrows walk the
  grid as before; Enter, a press or New brings the pane, with the focus in it, and closing it gives the
  focus back to the row.
- **The workflow designer** with less than 640px puts its side pane **under the canvas**.

At every width, a **table** in an editor scrolls sideways by itself (`.table-scroll`, `_controls.scss`),
so that the editor's header and forms stay where they are, and the tab in hand is scrolled onto its strip.

### 1.4 Pausing live updates (EP-45.10)

WCAG 2.2.2 asks that what changes by itself can be paused. A button beside the status bar's live item
does that for the whole of Studio; `core/live-pause.ts` holds the state.

- **While it is on, nothing changes by itself.** `WebSocketService` passes on no event and no resync,
  and every timer that reads by itself (the inbox, transcode jobs, a run on the designer's canvas, a
  render, who else is in a script) asks `LivePause` first. A new timer must do the same.
- **What the person does is answered as always**: a save, a Refresh, a screen opened now, an upload's
  progress. So is what the server rules: a permission taken away takes effect at once.
- **It says that it is on, and since when**: the live item reads "Paused since 14:03" as a warning, its
  words shown in a narrow window too, and both changes are spoken. An operator must never take a
  screen held still for a quiet night.
- **Resuming catches up by reading, not by replaying.** What arrived meanwhile was dropped; `resync$`
  fires `resumed`, and every screen reads again what it shows, as after a reconnect. Unsaved edits
  stay, as they do for a live event.
- **It is not remembered.** A reload and a sign-in start live.

A save made while paused is as safe as any other: it carries the version it was read at, so a change
nobody saw yet is a conflict, never overwritten.

## 2. Panels (view containers) & their views

Each Activity-Bar icon opens a container; views inside are collapsible sub-panels. Visibility is
**permission-gated** per user.

| Panel | Views (collapsible sub-panels) | Opens editors of type |
|-------|--------------------------------|-----------------------|
| **Media** | The side bar FILTERS; it lists no media. Browse tree (categories), and every facet MAM searches by with ALL its values — media type, state, the six vocabularies, tags, people — a count beside a value when a search page supplied one; *Needs review* (ready + expired) as a preset; Collections/Saved searches (not yet). As built (2026-11-30): `MediaBrowserStore` holds the query for the side bar and the results tab alike; no text and at most one category plus states is a paged newest-first browse (`GET /assets`), anything else MAM's faceted search (`POST /search`, one page of 100, said so when full) | **Media results** — one tab, opened with the panel: a table (title, type, state with its lifecycle badge, category, genre, duration, format, updated) sorted by any column over what is loaded; a row opens the asset. Asset detail / metadata editor — and its **Review** section (EP-24.9): the verdict (approve with an inherited, dated or permanent expiry; reject with a reason) and the retained history. EP-24.7: opened from an Inbox review task, it names the task's point on the verdict and — where that point only passes the asset on — gives a **pass** (`final: false`, no expiry); the history marks passes. The task context is in memory only (`ReviewContextStore`) |
| **Search** | Simple query, Advanced (faceted: category ∧ subject ∧ tag ∧ person), Results | Asset editor |
| **Ingest / Import** | Ingest queue, Watchers, Quarantine, Upload | Ingest-item editor |
| **Schedule** | Channels, Calendar, Schedule items, Rights windows, Export profiles (✅ EP-31.12, `schedule:admin`) | Schedule editor |
| **Newsroom** | Rundowns, Stories, Wires — ✅ EP-38.8 **Rundowns** (`news:read`): by broadcast day, a new one from a template or from nothing (`news:write`) · ✅ EP-38.9 **Stories**: every story of the channel, by status or in no rundown · ✅ EP-38.10 **My stories**, and **Wires**: searched, narrowed by feed or to those not used, and made into a story | Story / rundown editor — ✅ EP-38.8 the rundown: its running order by drag and by keyboard, its timing against the slot, and the hand-off to the schedule (`news:send`) ([newsroom §13h](services/newsroom.md#13h-as-built--ep-388-rundowns-in-studio)) · ✅ EP-38.9 the story: its next step, its details, and its script, written by paragraph by several people at once, with clips from the media browser ([newsroom §13i](services/newsroom.md#13i-as-built--ep-389-stories-and-scripts-in-studio)), and the wire it was made from, with a correction that came since ([§13j](services/newsroom.md#13j-as-built--ep-3810-wires-my-stories-and-templates-in-studio)) |
| **Inbox / Tasks** | Tasks, Notifications, Messages, Preferences — ✅ EP-25.9 (below) | Task / message view |
| **Workflows** | Flow definitions, Running instances | Workflow **designer** (Foblex Flow). ✅ EP-23.8: the definitions list (state, published version, open draft), **Import BPMN…** (`workflow:admin`; each refused construct listed) and **Export BPMN** per row (a download named after the workflow). ✅ EP-23.4: **New workflow** (`workflow:admin`; a start and nothing else) and a workflow opens as an editor tab — the designer canvas (DSL §12.2 as built): property panels (§12.3), the FEEL editor (§3), publish/versions/lifecycle (EP-23.7) and the live-instance overlay (§12.4, EP-23.9) |
| **People & Taxonomy** | People register, Categories, Subjects, Tags — ✅ 2026-11-30 READ: the category tree (each category's policies and media defaults, terms named by label), the vocabularies' terms, the people register (`taxonomy:read`, `people:read`). Editing is Admin's (`taxonomy:admin`, `people:admin`) | Person / vocabulary editor (in Admin) |
| **Feeds & Integration** | Inbound feeds, Outbound APIs, Connectors — ✅ EP-32.7: the channel's inbound feeds (`feed:read`; **New feed** to `feed:admin`, created disabled) | Feed / connector editor — ✅ EP-32.7: an inbound feed as an editor tab — its definition and schedule, the **mapping table** (items path, item key, a row per target with one transform and only that transform's parameters; the three targets every mapping needs suggested; Integration's 422 under the ROW it names), a **preview** of the mapping as edited over a pasted sample, its **runs** (Run now, `feed:run`) and its **delivery log** (by run and status, counts, a created item opening its asset) ([integration-feeds §13.6](services/integration-feeds.md#136-as-built--ep-327-studio-inbound-feed-authoring)) |
| **Admin** | Users, Groups, Roles/Rules, Transcode profiles, Categories, Vocabularies, People, **Notifications** (✅ 2026-11-30: the notification-type registry — the event and recipients shown, a channel's title per language (en/ar/fa, slots checked), severity, on/on-by-default/mandatory; `config:admin`), **Storage** (✅ 2026-11-30: HSM's storage targets — the channel's and the platform's, per tier, fs or S3 with a credential NAME only, disabled never deleted, compare-and-set; `storage:admin`), **Maintenance** (✅ 2026-11-30: rebuild the search index, pressed twice; `taxonomy:admin`), **Settings** (✅ EP-33.3: every owner's Tier-3 settings GENERATED from their descriptors — what each resolves to and where from, an editor per level the owner says the caller may write, validated in the browser by the same `@atlas/reference` rules, compare-and-set save, Reset to inherited; revealed by `config:read`/`config:admin`), **Registries** (✅ EP-33.4: every Tier-1 registry an owner serves at `/registries/<name>`, rendered generically — today MAM's media types: built-ins and the channel's own, a new entry labelled in the interface's language, an entry tab for its labels per language, icon, enabled and order, its key and kind never edited; `config:read`/`config:admin`), **Rundown templates** (✅ EP-38.10: a bulletin's slot, length and standing stories; `config:admin` with `news:read`), Field schemas (✅ EP-27.4: a schema per media type / branch as an editor tab — fields added, reordered, removed; type-dependent controls; MAM's 422 under each control; a rename warned of; revealed by `metadata:admin` since 2026-11-06), Theme — each view revealed by its own permission, the panel by any of them. An inline rule granted from a user, group or role editor can be narrowed to **category subtrees** (`scope.categoryPaths`, picked from the channel's live tree; none chosen = the whole channel) | Admin editors |
| **Logs & Analytics** | Audit log, Reports, Statistics, **History/Diff** — ✅ (2026-11-30) the **Log** view (`logs:read`: the channel's log newest first, filtered by event type, correlation id, actor and time, each entry opening to its payload, an audit record to its entity's history, a correlation id to everything its request caused), **Retention** (`compliance:admin`, EP-19.4), and since EP-41.4 the **Activity** statistics (`ops:read`) and the four **Reports** (`analytics:read`): [§6.2](#62-as-built--the-reports-ep-414) | Report / **diff** viewer (✅ the `history` tab) |

### 2.0 As built — navigation trees and collection tabs (#768, decided 2026-12-25)

The product owner's decisions for laying the screens out on the design kit (§5.3):

- **A panel with several views is a navigation TREE** in the side bar, and each of its leaves
  opens a **collection tab** in the editor area — a grid of that view's items. Every multi-view
  panel takes this form (Admin first; Ingest, Logs, Schedule, Inbox and Taxonomy follow). In
  Admin the tree's roots are the four groups — **Users** (Users, Groups, Roles), **Catalogue**
  (Categories, Vocabularies, Field schemas, People), **Media processing** (Transcode profiles,
  Storage targets) and **Configuration** (Settings, Registries, Notification types,
  Maintenance) — with no "System" level above them. A leaf is shown by its own permission, a
  group only when one of its leaves is; the leaf of the focused tab is the tree's selected row.
- **A collection tab is a master-detail view.** A toolbar (the view's name and count, a filter
  over every column, the view's own switches, Refresh, New) over a sortable grid; choosing a row
  edits that item in a **pane beside the grid**, in the same tab, and New puts the create form
  there. The pane is resizable and keeps its width on the device; without room for both it takes
  the grid's place (§1.3). Unsaved edits in the pane mark
  the tab dirty, and choosing another row or closing the pane asks first; "no" changes nothing. A
  form kept in the pane itself (Storage targets, People, Vocabularies) is over the row it was filled
  from (#830): the row read again reaches it only while nothing in it is unsaved, and after a
  conflict the row as it is now takes the place of what was typed.
- **An item too big for a pane opens its own tab** — a schedule day (the reel), a workflow (the
  designer), an asset. Its row opens that tab instead of the pane.
- A view that is one form, not a list — Admin's Maintenance, the log's Retention, the Inbox's
  Preferences — opens as a **page** in its tab.
- **A tab is named by what it holds** (`taxonomy/categories`, `ingest/queue`), not by the panel
  that opened it: two panels offering one view open ONE tab. Taxonomy's leaves open the same
  Categories, Vocabularies and People tabs as Admin's Catalogue group, which offer editing only
  to whoever may administer them.
- The other panels, as built: **Ingest** — Upload (with its category) above the tree, which is
  Queue and, for `ingest:admin`, Watchers, Recorders and Acceptance rules; uploading opens the
  queue, and a job joins it when its transfer settles, wherever the upload was started. **Logs**
  — the Log (its query a row under the toolbar, an entry's payload, history and "same request"
  in the pane) and Retention. **Schedule** — the day picker above the tree, which is Rights
  windows and the recent days, each day opening its own schedule tab. **Inbox** — Tasks and
  Notifications counted on their leaves, Messages, Preferences; the panel and the three tabs read
  one inbox, kept current (the person's stream, a timer, the socket's resync) while any of them
  is open, so a task claimed in its tab leaves the panel's count at once. **Taxonomy** —
  Categories, Vocabularies, People.
- **The pane reuses the editors.** An editor written for a tab of its own is given the pane's id
  and a scoped editor store: its "mark my tab dirty", "rename my tab" and "close my tab" calls
  mean "the pane has edits", "the item changed — read the grid again" and "the item is gone —
  close the pane", and every other call (open the history, open an asset) still reaches the
  workbench. Settings and Notification types are their generated forms, shown for one item.
- **A side-bar list is the kit's list row** — the label, its description muted after it, a
  decoration at the end (a state, in its status colour), each truncating on its own; `.two-line`
  puts the description under the label. A side-bar "new" form is a `+` row that opens in place.

### 2.1 The asset editor (tabs)

The most-used editor. Fields are **permission-gated per group** — a user edits only what their access
level allows, others render read-only ([data model](data-model.md#field-level-permissioning)).
Its tabs map directly to the [Asset aggregate](data-model.md#1-the-asset-aggregate):

| Tab | Shows | Source |
|-----|-------|--------|
| **Basic info** | media type, state, title, episode no, duration, **category** (with a side-panel of *other media in the same category*), allowed broadcast count, recommended broadcast window, created-by/at, comments | MAM |
| **Flow** | a table of the item's flow history — who assigned it to whom, which task, what the assignee did | [BMS](services/bms.md) |
| **Cast** | people in front of and behind the camera, each with a role (presenter/guest; **producer/director/editor/…**) | MAM ([AssetPerson](data-model.md#14-cast--crew--asset_person-join--person)) |
| **Versions** | previous and next **media-file** versions (not metadata edits — those are in History). ✅ EP-27.6: the chain oldest first (this one marked, the others open in their tab), a superseded asset points at its successor, and on the newest a `core` writer makes an upload of the same media type its next version | MAM (`replacesId` / `replacedById` chain, `GET`/`POST /assets/{id}/versions`) |
| **Edits** | ✅ EP-26.3: the [media editor](services/media-editor.md)'s projects over this asset, newest first (`GET /assets/{id}/edit-projects`), each opening an **edit-project tab**; *New edit* for a holder of `core` write on a video or audio asset. The tab is the timeline as a table of clips: the file each cuts from (`original`, `broadcast`, `proxy`, `proxy/edit`), in and out as timecodes (`HH:MM:SS.mmm`), reordered by ↑/↓, the running length; the output profile (the built-ins that make media of the kind — a channel profile needs `config:read` to list — and one already set); *render as the next version of the source*. ✅ EP-26.5: per clip, a **transition in** (cut,
dissolve, dip to black, wipes; disabled on the first clip) with its overlap in seconds, and
**filters** (grayscale, sepia, brighten, darken, contrast, blur, sharpen, mute) from the Tier-0 sets
in `@atlas/contracts/events`. An audio project is offered only what acts on sound, and the
running length subtracts the overlaps. Save is compare-and-set (409 = reload; MAM's 422 under the clip and field it names); Render is offered only with nothing unsaved, follows `transcode.progress` live under the project's `outputAssetId` (forward only) and polls for the outcome — rendered opens the new asset, failed shows MTS's reason (EP-26.8). ✅ EP-26.4: a video project plays the source's **editing proxy** above the table, through a signed media URL (ADR-0012). It shows frame-exact `floor(mediaTime·fps)` on the recorded `frameRate` and steps a frame at a time. Selecting a clip seeks to its in, and *Set in* / *Set out* mark the frame shown. It scrubs on the VTT filmstrip, re-signs before expiry and once on a media error ([media-editor.md §5.2](services/media-editor.md#52-the-editor-in-studio-as-built-ep-263--ep-268)) | MAM (`EditProject`) · [MTS](services/mts.md) progress |
| **Broadcast history** | a table of schedule rows where this media aired; usage vs allowed count | [Scheduling](services/scheduling.md) |
| **Rush / originals** | the raw camera/recorder assets used to make this item | MAM ([AssetRelation](data-model.md#18-rush--original--other-relations--asset_relation)) |
| **Field provenance** | where a field's value came from, and a measured/AI value held beside a person's — ✅ EP-27.5: under each Identity field of the asset editor ("From the media file", "Suggested by AI · 82%"), a held value with *Use this* (into the form) and *Dismiss* (`DELETE /assets/{id}/derived/{field}`) | MAM |
| **Shot list** | start/end timecode, thumbnail, and notes per notable segment — ✅ EP-27.3: the asset editor's Shot list section (timecodes as `HH:MM:SS.mmm`, saved whole, MAM's 422 under its field; thumbnails wait for EP-29.4) | MAM |
| **Files** | every file — original, hi-res, low-res, thumbnail, … (set varies by category/BMS) — each with its integrity hash, online/offline state, and technical info (codec, bitrate, size). ✅ 2026-11-30: **Transcode again** with a built-in preset or the channel's enabled profile (MTS, `asset:write`), and **Where is it stored?** — HSM's own record of each file's target, path, tier, status and replicas, asked on demand | [HSM](services/hsm.md) (files) + MAM (set) |
| **History** | git-style diff timeline of metadata edits — ✅ 2026-11-30: the asset editor's History section (§6.1), with `logs:read` | [Logging](services/logging-analytics.md#64-change-history--diff-read-model) |
| **Tags & fields** | ✅ 2026-11-30: the asset's own **tags** (comma-separated, the channel's tags suggested, saved whole; a new label minted) and its **custom fields** — the extended document its field schema defines, a control per field type (text, long text, number, yes/no, date, one of a list, a vocabulary term), each disabled where the caller may not write its field group; a save sends only what changed as a MERGE (an emptied field removed); keys no field defines any more listed as orphaned | MAM (`/assets/{id}/tags`, `/assets/{id}/extended`) |

**MVP implementation (EP-20.2).** Opening a Media-panel result loads the complete core record from
`GET /assets/{id}` into a real editor tab. Basic-info inputs are enabled independently for the
`core`, `taxonomy`, and `rights` field groups using the shared policy evaluator; the PATCH contains
only fields the user actually changed, and MAM remains the enforcement boundary. Inactive editor
panes stay mounted, so changing tabs cannot discard an unsaved form while leaving a misleading
dirty marker behind.

The Files tab currently reports the asset's source container and whether its rendition set is
attached. Per-file rows (checksum, storage tier, online/offline state, and technical metadata) are
not invented from that aggregate flag: they become available when the MAM `FileRef` projection
consumes HSM/MTS events (EP-17.8). HSM remains the source of truth for physical files.

### 2.2 The schedule editor (the reel)

The schedule editor **owns reel correctness** — deliberately, to keep the backend write path thin
([FR-SCH-9](../requirements/05-functional-requirements.md#scheduling), [data model §3.4](data-model.md#34-the-reel--the-fixed-anchor)):

- maintains the reel as items are added/moved/resized: **non-fixed items reflow**, bounded by
  **`fixed` time-locked anchors**;
- **prevents the user from saving overlaps**, and **flags gaps** without blocking them (gaps are legitimate);
- surfaces advisory warnings — an edit that would cross a fixed anchor, or a placement exceeding the
  media's **allowed broadcast count** ([FR-SCH-8](../requirements/05-functional-requirements.md#scheduling));
- supports **copy/duplicate** of a time-range (or whole day) to another date at an offset, with
  **merge or overwrite**;
- offers **on-demand validation** (and a pre-flight before send-to-air) rather than validating on every save;
- **sends the stored schedule to air** and shows how each sending ended
  ([scheduling.md §13g](services/scheduling.md)).

## 3. Dashboard

A dashboard **editor tab** (the default landing view; customizable, [FR-UI-11](../requirements/05-functional-requirements.md#studio))
composed of widgets:

1. **System state** — charts + a table of asset counts by lifecycle state (created / processing /
   ready / **approved** / **rejected** / **expired**), transcode throughput, ingest volume, restore
   times. Fed by [Logging & Analytics](services/logging-analytics.md) and MAM lifecycle metrics.
2. **What's new** — a feed of recent items: new media, new categories, updated tags, new people,
   schedule changes — each a link that opens the item (and its [diff](#6-history--diff)).
3. **Inbox** — the user's new **tasks** and **messages** (from [Notifications](services/notifications.md)).
4. **My notifications** — changes to assets the user created/owns, approvals/rejections/expiries that
   concern them, mentions, job completions.

Widgets are **permission-aware**, **live** (WebSocket), rearrangeable, and the layout persists per user.

**MVP implementation (EP-20.6).** The dashboard is a real editor tab, opened by the workbench as
the default landing view (a restored workspace is left untouched). System state counts and the
what's-new list come from MAM's catalogue reads — newest-first, following the keyset cursor with a
1000-asset cap; a channel beyond that needs a real per-state counts endpoint, which is a follow-up
rather than a silently truncated number. Both widgets refresh on `asset.*` events once the
WebSocket server (EP-13.2) exists; the client subscription is already queued. Rearrangement and
per-user layouts are not built.

## 3a. Several channels (decided 2026-10-12, EP-30.3)

One person, one session, any number of channels. A token is not bound to a channel: a person's
grants already name their `channelIds`, and every service enforces each request against the
resource's own channel, as it does today. Studio keeps a **current channel** (in the status bar) —
the user's home channel by default, switchable among the channels where they hold any grant — which
scopes lists, browse trees, live subscriptions and where new things are created. Switching is a
client choice, never an authorization boundary; cross-channel views are possible later on the same
session.

**As built (EP-30.4, 2026-12-05).** How a session moves was decided then: IAM RE-ISSUES the access
token (`POST /auth/channel`, a refresh into the channel) — the gateway keeps trusting only signed
claims, never a client header. Because the token's channel is tenant isolation and every role
assignment is unscoped today, IAM allows a move only where it widens nothing ([authorization-model
§5b](authorization-model.md#5b-moving-a-session)) — so a person holding a role stays in their home
channel until assignments can be scoped by channel. Studio: the status bar's channel becomes a
picker when `switchableChannels` (IAM's rule, mirrored) offers more than one; a switch takes the
refresh single-flight slot (two rotations of one token would end every session); it is refused
while a tab has unsaved changes; after it every tab closes (their resources are the old
channel's), the side-bar panel is re-created (keyed by the channel, so its lists are read again),
the socket re-opens under the new token, and the workflow catalog and media types follow the
session's channel. IAM's refusal is shown like any other (§5.5).

## 3b. The workflow catalog — every user's copy (EP-22.11, decided 2026-10-13)

Every signed-in user keeps a copy of the channel's ACTIVE workflows and their published definitions
(`WorkflowCatalogStore`, started by the workbench): read from BMS's `GET /workflows/catalog` when the
session starts — no workflow permission needed — and re-read whenever `workflow.changed` arrives
(the WebSocket service broadcasts it to everyone in the channel) and on every resync. The catalog is
ETag'd with `Cache-Control: no-cache`, so the browser revalidates by itself and an unchanged catalog
is a 304; the store compares ETags and leaves its signal untouched, so nothing re-renders for it. A
failed refresh keeps the copy; signing out, or switching channel, drops it. What uses it — starting
an instance from a workflow, the designer's sub-flow picker, the instance overlay — reads the store,
never the API.

## 4. Welcome & What's New

On login **after a version rollout**, Studio shows a **Welcome / What's New** editor tab
([FR-UI-12](../requirements/05-functional-requirements.md#studio)): highlighted **new features** and
**bug fixes** for versions since the user last saw it. Dismissible ("don't show again for this
version"), re-openable from Help. Content is **release-notes data** the app ships/fetches, keyed by
build version; shown once per user per version (a per-user "last-seen version" flag).

## 5. Theming

- **Light, Dark, and High-Contrast** themes ([FR-UI-10](../requirements/05-functional-requirements.md#studio)),
  selectable per user (with "follow OS"), plus operator/per-tenant **brand theming**
  ([FR-PLat-3](../requirements/05-functional-requirements.md#platform)).
- Implemented as **design tokens** (CSS custom properties): color, spacing, elevation, typography.
  Components read tokens only — never hard-coded colors — so a new theme is a token set, not a
  restyle. Honors `prefers-color-scheme` and **RTL** ([FR-PLat-2](../requirements/05-functional-requirements.md#platform)).
- **The look is the design kit** (§5.3): VS Code's own Light Modern, Dark Modern, Dark High
  Contrast and Light High Contrast themes, its type, spacing, radius, shadow and size scales,
  Codicons, and Vazirmatn for Arabic and Persian.
- **Every token a component reads must be declared in every palette.** An undefined custom property
  is invalid at computed-value time, so `var(--missing)` does not fail — it silently falls back to
  the inherited value, and a component can ship unreadable with a green build. A token is part of
  the theme contract; inventing one in a component is how a theme stops being a token set. Studio's
  lint now refuses both an undeclared token and a literal colour (§5.3).
- A status has three tokens (the kit's, from VS Code): `--color-<status>` is the **mark** — an
  icon, the edge of a failed field — and is not always legible as text (VS Code's Light Modern
  error red is 3.35:1 on white); `--color-<status>-text` is the **word** that must be read, ≥ 4.5:1
  in every palette; `--color-<status>-bg` is the tint a message sits on, its text `--color-fg`.
  Because the palette inverts between light and dark, a control filled with a status colour cannot
  carry a fixed foreground — status controls and state tags are outlined in `currentColor`.
- **RTL is a layout obligation, not just `dir`.** Grid and flex tracks follow the inline axis, so
  the whole workbench mirrors; anything measured in physical pixels (a drag delta, an arrow-key
  step, a `box-shadow` inset) must flip with it.
- **Languages** (as built, 2026-11-30): English (US) `en-US`, English (UK) `en-GB`, Arabic `ar-AE`
  and Persian `fa-IR` — the last two right-to-left. Each code is a full language-region tag and
  names its file; the region decides `Intl`'s calendar and digits (`ar-AE`: Gregorian, Western
  digits; `fa-IR`: Solar Hijri, Persian digits). English is the base each locale is laid over (an
  untranslated key reads in English, never as a key), `en-GB` carries only British wordings, and a
  spec holds `ar-AE`/`fa-IR` to every English key and placeholder. Content labels (categories,
  terms, notification titles) are data keyed by LANGUAGE — `en`, `ar`, `fa` — and a locale reads
  its language's.
- **Right to left, as built (EP-45.6, decided 2026-12-26).** The product owner confirmed each
  locale's own convention for dates and numbers: Persian in the Solar Hijri calendar and Persian
  digits, Arabic (UAE) in the Gregorian calendar and Western digits. Every moment and count goes
  through one place, `core/format.ts` (`formatWhen`, `formatNumber`, `fill` for a translated
  text's `{n}`), or the `when` and `num` pipes in a template; nothing prints an ISO string, a
  bare count or a `toLocaleString`. A date column in a grid sorts by its moment (`sortValue`),
  not by the words a calendar writes it in. **Left to right in every language**: timecodes,
  durations, ids, keys, paths, URLs, FEEL and JSON — `<code>`, `.ltr`, a grid's `mono` cells and
  the fields that take one (`input.tc`, `.feel`, `.timeout`, `url`, `email`) are isolated
  left-to-right runs, so `/pub/news` no longer reads `pub/news/`; the player's frame steps and
  scrubber stay left to right, as media time does; the designer's canvas is a diagram and keeps
  `ltr` (EP-45.5). An icon pointing along the reading direction turns (`.codicon.flip`: a
  collapsed chevron, sign out, export). A tab of Studio's own — a collection, the dashboard, the
  media results — is named from its locale key whenever it is drawn, so a workspace saved in one
  language reads in the language chosen now; a tab named by its data (an asset, a workflow) keeps
  its title. Enumerations — an asset's state and media type, a file's kind, a schedule's state —
  are shown by their translated labels, never as the raw value. Native date pickers are the
  browser's and stay Gregorian.

### 5.1 As built — a channel's brand (EP-30.5, decided 2026-12-05)

A channel names an accent per palette — `brand.accentLight`, `brand.accentDark` — in the `studio`
settings area IAM serves ([iam.md §13c](services/iam.md#13c-the-studio-settings-area--studios-look-ep-305-decided-2026-12-05));
accent colours only, a logo waits for an upload path. `ThemeStore` (started by the workbench) reads
the area on sign-in and on every channel change, drops it on sign-out, and writes the brand as ONE
`<style id="atlas-brand">` appended to `<head>`: `--color-accent`, `--color-button-bg-hover` (a
`color-mix` step darker, as VS Code's hovers are) and `--color-fg-on-accent` (white or
near-black, whichever contrasts more), under the palettes' own selectors — so it wins at equal
specificity exactly where its palette applies, and a palette the channel said nothing about keeps
Studio's accent. In the two brandable palettes every colour the kit gives the accent's own value —
the primary button, the active tab's line, the focus ring, the accent badges and status item, and
in Light Modern the link — is written as `var(--color-accent)` (#763), so the brand moves them all. Only an exact `#rrggbb` reaches the stylesheet; IAM refuses an accent under 4.5:1 against
its palette's background. A failed read keeps Studio's palette. The brand is edited in Admin →
Settings, generated like every owner's, and applied as soon as it is saved.

### 5.2 As built — the person's palette (EP-30.6)

`theme.mode` in the same area: `system` (no `data-theme` — `prefers-color-scheme` decides),
`light`, `dark`, `high-contrast` (Dark High Contrast) or `high-contrast-light` (Light High
Contrast, #763), chosen from the status bar and saved as the person's own
(`level: user`, compare-and-set on its version) — the same in every channel and on every device.
`ThemeStore` shows a choice at once; a refusal puts the previous one back, a 409 (another tab chose
since) re-reads. Signing out returns to the system's palette. **High contrast** is two token sets — VS Code's Dark
and Light High Contrast, every surface and control outlined, no shadows — and is never branded: the
brand's light rule is less specific than both, and its dark rules apply only to `dark` and to no
`data-theme` at all. Body text is ≥ 7:1 in both; secondary text keeps VS Code's values (decided
2026-12-25, #763) — ≥ 7:1 in Dark High Contrast, 5.5–6.6:1 in Light High Contrast (muted,
placeholder, highlight and status words), so the floor for those is 4.5:1, not 7:1.

### 5.3 As built — the design kit (#763, decided 2026-12-25)

Studio's look is one design kit, built from VS Code (microsoft/vscode at `f5b2b95fc5`): the colours
of Light Modern, Dark Modern, Dark High Contrast and Light High Contrast, exact but for three
edges raised to 3:1 for WCAG 1.4.11 (a field's, the segmented frame's and a selected row's,
decided 2026-12-27 — [conformance report §5.2](../requirements/wcag-conformance.md)); the workbench's
13px type on 1.4; its spacing (`--spacing-size*`), radius, shadow and size scales; its control
geometry (22px rows, 35px tabs, a 48px activity bar, a 22px status bar). Where VS Code says nothing
Studio adds the least: a **success** text and tint, an outlined **state tag**, a segmented control
in place of round radios.

- **Source.** `apps/studio/src/styles/tokens.json` holds every token with the VS Code key it came
  from and what it is for. `scripts/kit.mjs` (`npm run kit -w @atlas/studio`) generates
  `_tokens.scss` from it — never edit that file — and `_codicons.scss`: the rule of every icon
  src names as `codicon-<name>`, from the installed `@vscode/codicons`. Studio's lint runs it with
  `--check`: stale output, an icon Codicons lacks, a `var()` nothing declares or a literal colour
  in a component fails the build (`tokens:allow` on the line marks the one deliberate exception,
  the video surround).
- **Controls are the elements' defaults** (`_controls.scss`): a plain `<button>` is the kit's
  secondary button, `.primary` the one main action of a form, `.danger` a destructive one
  (outlined), `.link` an action as text, `.action` an icon; inputs, selects, checkboxes, tables,
  `<details>`, `<code>` and `<kbd>` are the kit's as written. A component writes its layout, not
  a control's skin — a local rule out-ranks the default, which is how a screen stops matching.
- **Layout patterns** (#768, §2.0): the side bar's list row (`.list`, `.list-row` with `.label`,
  `.description`, `.decoration` and a `data-tone`), its `+` new form (`.create`), the navigation
  tree, the one-row view tabs, and the collection tab's toolbar, grid and pane. A screen arranges
  itself from these rather than writing its own rows.
- **A form editor** (#768, decided 2026-12-25) — category, user, group, role, transcode profile,
  feed, outbound feed, watcher, recorder, acceptance rules, registry entry, rights window, web
  site, field schema — opens under the **editor header** (`atlas-editor-header`): sticky over the
  form as it scrolls, in a tab or in a collection pane; the item's name, its key or path, its state
  tags, its version, and the editor's actions — **Save** first, then Revert. Save sits outside the
  form and submits it by `form="…"`, so Enter in a field still saves. The form is `.fields`: each
  **label beside its control** (one label column for the whole editor, 11rem or 35% of a narrow
  form, so every section's controls line up), the hints and problems under the control, a checkbox
  in the control column with its words beside it. A form narrower than 360px — a pane dragged
  towards its least — puts the label above its control. A quick add (add a member, grant a role)
  reads the same way, its button at the end of the row; read-only facts line up with the labels.
  Immediate actions with a consequence — deprecate, delete, disable — stay at the foot of the page
  under their explanation, never in the header.
- **The rich editors** (#768) open under the same header. The **asset**: title, media type, state
  and version; Save with the count of changed fields while its Basic info section is open. Its
  sections are the kit's section tabs, and each section's groups have section headers with their
  labels beside their controls. A group the caller may not write says "read only" beside its
  heading. A section saved on its own (tags, custom fields, a verdict) keeps its button at its
  foot. The **review** verdict is two short forms: the expiry choice and Approve, then the reason,
  the keep-until date and Reject. A **schedule day**: date, zone, state, item count and runtime;
  Save reel, Discard and Validate. A **workflow**: name, state and version; the instance and
  version pickers, Fit, Save draft, Revert, Publish, then Activate, Deactivate and Archive as
  buttons. Its designer fills the tab, so the header sets its own inset. An **edit project**:
  "Edit of" its source, its state and version; Save, Render, and Open the source. The
  **dashboard** takes the header for its title.
- **Accessibility is checked in the specs** (EP-45.1): a screen's spec runs `expectAccessible` (axe-core, WCAG 2.0/2.1 A and AA) over what it rendered, with a baseline of known violations, each naming the EP-45 story that fixes it. The baseline only shrinks. Contrast needs a browser, so it is checked in the browser walk in all four palettes. A **tab list** — the editor tabs, the asset's sections — is one stop in the tab order: the arrows (following the reading direction), Home and End move and select (`TabList`), and an editor tab closes on Delete or Ctrl+F4. What a drag does to a tab, keys do too (EP-45.8): Ctrl+Shift with an arrow moves the focused tab along its group, and Ctrl+Alt with an arrow moves it into the previous or next group, opening one past the last as Split does; the arrows follow the reading direction and the move is spoken. A group's id is one the layout does not hold yet, never a counter's: a restored workspace keeps the ids it was saved with. The collection pane's divider takes the focus and moves on the arrows like the side bar's. **A required field** shows an asterisk after its label (`_controls.scss`, from the control's own `required`). Its close mark is the pointer's only: a control inside a tab would be a control inside a control (EP-45.2). A **collection tab** reads by keyboard too (EP-45.3): the grid is one stop, the arrows choose a row and keep the focus there (the pane follows as a preview), Enter opens the row with the focus in the pane, New puts it on the create form's first field, and Escape or the pane's close gives it back to the row or to New. **Contrast, zoom and forced colours** (EP-45.7): every core screen passes axe's colour-contrast rule in all four palettes, in English and Persian (checked in a real browser, since jsdom cannot measure it). At 1024px and at 200% zoom (a 700px viewport) nothing widens the page: a wide table scrolls inside its editor, and the side bar never takes more than 40% of the window (its stored width returns as the window widens). Under Windows' forced colours every selected, current or pressed item (`aria-selected`, `aria-current`, `aria-pressed`) is drawn in the system's `Highlight` pair, since a contrast theme drops the fills that showed them; a state shown by a class alone is a state no screen reader hears either, so each carries its ARIA attribute. **The workflow designer** needs no mouse (EP-45.5): its canvas is Foblex's keyboard widget, spoken in the person's language, and a *Steps* list reads the canvas in the order the flow runs, with *Connect to…* in a step's panel ([DSL doc §12.2](bms-workflow-dsl-and-designer.md#122-model-binding)). **Every control has a name** (EP-45.4): a visible label, or, where a table's column or a section's heading already says it, an `aria-label` from the locales; a setting's control is named by the setting and its level. **A field's problem is tied to its control**: the message carries `atlasProblem`, which marks the control `aria-invalid` and adds the message to its `aria-describedby` while it is shown. **What finishes without moving the focus is spoken**: the workbench holds one live region that is always in the page (`core/announcer.ts`); an editor's save calls `Announcer.say`, and a screen with a visible notice keeps it on screen and speaks it with `announce(() => …)`. An error stays `role="alert"`. An action that takes away the form or the row it was done in — a review verdict, a task action, an ingest decision — is spoken the same way (EP-45.8). **The window title** names the tab in hand, "*tab* — Atlas Studio", and is Studio's name alone without one. **A grid column's `width` is its least, not its size**: the track is `max-content` and the width the header's minimum, so a date or a state set wider (WCAG's text spacing, a longer language) widens its column and the grid scrolls sideways rather than cutting it off. Where Studio stands against WCAG 2.1 AA, criterion by criterion, and what does not conform yet: [the conformance report](../requirements/wcag-conformance.md).
- **Icons are Codicons** (CC BY 4.0), named by their whole class so the generator finds them: the
  panels' (`workbench/panels.ts`), each editor type's (`EDITOR_ICONS`), the workflow steps'. A
  workspace saved before the kit names a glyph; its tab shows its type's icon instead.
- **Arabic and Persian** read in **Vazirmatn** (OFL 1.1) — `:lang(ar)` and `:lang(fa)` on the
  root, from `<html lang>` — at line height 1.6.
- **The fonts** come from their npm packages, bundled by the build; their licences ship in
  `public/fonts`, copied by the generator.
- **Size.** The kit is one global stylesheet, about 38 kB as built (6 kB compressed) against 3 kB
  before; the initial-bundle budget rose 50 kB with it (warning 500 kB, error 550 kB).

### 5.4 As built — the language of the customer's text (EP-45.11)

`<html lang>` is the language of Studio's own words. What people wrote is often in another, so the
element that holds it carries a `lang` of its own: a screen reader changes its voice there, and the
browser checks a field's spelling in the right language.

- **`atlasText`** (`core/content-text.directive.ts`) marks it. `[atlasText]="asset"` is the asset's
  language, `atlasText` alone is the channel's, and `false` marks nothing. It goes on the element
  that holds that text **and nothing of Studio's**, because `lang` covers everything inside. A grid
  column (`text`), a tree leaf (`text`), an editor's header (`headingText`) and a collection's pane
  (`paneText`) take the same value.
- **`ContentLanguage`** knows the answer: the asset, its category, the categories above, then the
  channel ([data model §2.7c](data-model.md#27c-as-built--the-language-of-a-text-ep-4511)). The
  channel's setting arrives with its brand, in the same read. The category tree is read only when a
  text on screen can be answered by nothing else, and once: the Media panel's own reading serves.
- **Where nobody can say, nothing is marked.** A wrong language is worse than none. So a wire whose
  feed states no language stays unmarked, and the history marks a title's old and new value but never
  a state, a date or an id.
- **Names are not marked**: a person, a role, a feed, a storage target. WCAG leaves proper names out.
- **A tab keeps its title's language** (`EditorTab.lang`) when the item says one itself, so a restored
  workspace needs no read to get it right.
- **It is set** in the asset editor under the description, in a category's defaults, and for the whole
  channel in Settings (`content.language`). The empty choice says what applies then, and from where.
  Like the brand, the channel's is applied at once for whoever saves it, and for everyone else when
  they next sign in or reload.
- **A service's description of its own settings is English**, and the Settings view says so.

### 5.5 As built — a service's refusal in the reader's language (EP-45.12)

The services speak English: a refusal is a problem document with an English `message`. An English
Studio shows it as it comes. In Arabic and Persian, Studio translates it.

**By its wording, not by its code.** The codes (`VALIDATION`, `CONFLICT`, …) are nine kinds of
problem, and every reason a form can be refused for is the same `VALIDATION`. Translating by code
would have said "the data is not valid" where the service said which field and why. So a catalogue per
language, `locales/refusals/<locale>.json`, holds each sentence as an English pattern with its
translation: `this channel already has an export profile named {name}`. No service changed.

- **`refusalInterceptor`** (`core/refusals.ts`) is the outermost HTTP interceptor. It passes every
  refusal on with `message`, `detail` and each `details.*.message` already translated, so a screen
  shows `err.error.message` and needs to know nothing of this. The catalogue is fetched when the first
  refusal needs it. An English Studio never fetches one. If it cannot be read, the English is shown.
- **A placeholder's name says what it holds** (`core/refusals.model.ts`): `{n}` a number, written in
  the reader's digits; `{when}` a moment; `{field}` and `{state}` the platform's own words, translated
  too; `{id}` and `{permission}` codes, kept left to right; `{reason}` another sentence, translated in
  its turn; `{cause}` the same, or a tool's own output quoted as it came. Anything else is somebody's
  own text, kept apart from the sentence's direction. Where two patterns fit, the one with the most
  fixed words wins.
- **Recognise a refusal by `wordsOf(err)`, never by `message`.** The service's own words stay beside
  the translation as `words`, and each reason with its words as `rules`. A form that places a reason
  under its field gives `rulesOf(err, otherwise)` to `placeProblems`: placed by what the service said,
  shown in the reader's language.
- **What it does not know is never passed off as translated.** The screen says what kind of problem it
  is and points to the status bar, which shows the service's sentence beside the error reference,
  marked `lang="en"`.
- **A failed action says what and why, a failed read only what** (EP-45.14). `failureOf(err, what)` and
  `<atlas-failure>` (`core/failure.component.ts`) hold the two: the sentence for what failed is
  Studio's, since a service's reason can be as short as `schedule 01K…`, and under it is every reason
  the service gave, or none when it never answered. A list that could not be loaded gives no reason:
  the cause is the network or a permission, and there is nothing in it to correct.
- **`[atlasWords]`** (`core/service-words.component.ts`) is for what a service *recorded* rather than
  refused: why a job, a run or a sending failed, what a check found. It shows the translation, or the
  English marked as English. `orPerson` is for a reason a person may have typed.

**`npm run refusals:check` (CI) ties the catalogues to the services.** Rewording a sentence in a
service breaks no test there, and would quietly put English back on an Arabic screen. The check reads
every refusal and every recorded failure out of the services' source, and fails when one has no
translation or a translation has no sentence left. It uses Studio's own matcher. A sentence no screen
can show is listed in the script, with the reason. `core/refusals.spec.ts` holds the two languages to
the same sentences and placeholders.

## 6. History & Diff

Every versionable entity carries a **History** affordance that opens a **diff editor** — the UI face
of "[log/diff everything](../requirements/05-functional-requirements.md#audit)". It reads the
per-entity change history from [Logging & Analytics](services/logging-analytics.md#change-history--diff).

- **What has history:** asset core + extensible metadata, tags/categories/subjects, a schedule (per
  channel/date), people records, workflow definitions, feeds, permissions — anything mutated.
- **Diff view:** a **git-diff-style** visualization — a timeline of revisions, each showing **who,
  when, where** (the action's origin), and the **change** rendered as a **field-level, mostly-text
  diff** (added / removed / changed, before → after). JSON/structured fields diff key-by-key; long
  text (descriptions, scripts) diffs line-by-line.
- **Entry points:** an item's "History" button, the audit log (click a record → its diff), and the
  dashboard "what's new" feed.

```mermaid
sequenceDiagram
    participant U as User (Studio)
    participant SVC as Owning service (e.g. MAM)
    participant LOG as Logging & Analytics
    U->>SVC: edit asset metadata (PATCH)
    SVC->>SVC: apply change, bump version
    SVC-->>LOG: audit event { entity, actor, at, origin, delta(before→after) }
    U->>LOG: open History(entity)
    LOG-->>U: revision timeline + field-level diffs
```

### 6.1 As built (2026-11-30)

The History view (`history-view.ts`) reads logging's `GET /history/{entityType}/{id}`: revisions
newest first, each with who (or the service), when, the operation and the request it came from, and
a **field-level** table — before struck through, after inserted, a created field with only an after,
a removed one with only a before. Values are shown whole (strings bare, the rest as JSON);
[§6.3](#63-as-built--comparing-revisions-ep-415) compares them line by line. It opens as an editor tab (`history:<type>/<id>`)
from any audit record in the Log view and from the retention policy, and is the asset editor's
**History** section (shown with `logs:read`). Logging enforces `logs:read` plus the entity's own
read rule, so an empty history is "nothing yet, or nothing you may read" — and a 403 says so.

### 6.2 As built — the reports (EP-41.4)

The Logs & Analytics panel lists **Activity** (logging's `GET /metrics`, under `ops:read`) and a
**Reports** group (`GET /reports/{name}`, under `analytics:read`): ingest volume, transcode
throughput, restore times, user activity. Each opens as a page (`report-view.ts`): one period chosen
above everything it scopes — 24 hours, 7, 30 or 90 days, in whole hours or days of the browser's zone
—, a chart for each measure, the breakdown as a table with its bars, and every number again as a
table. While another period loads the last one stays, faded; the last one chosen is the one shown,
whichever answer comes first.

**One measure is one chart, in one colour** (`measure-chart.ts`, `color-chart-blue`). Measures differ
in unit, and an axis has one; the chart's title says what it shows, so there is no legend and nothing
is told by colour alone. It is also what the kit's palette allows: as a set, `color-chart-yellow` and
`color-chart-red` cannot be told apart in High Contrast Light (a difference of 1.1, where 8 is the
least), so two series on one plot would need another way to be told apart.

A chart is one tab stop: a slider over its hours or days, whose spoken value is the reading the
pointer gets, so ninety days are not ninety stops. It is laid out in the text's direction: in Arabic
and Persian time runs from the right, and the arrow keys move the way they point. Under forced
colours the columns are drawn in the system's text colour. Charts are HTML and CSS; there is no
charting dependency.

### 6.3 As built — comparing revisions (EP-41.5)

Above the timeline the History view compares **any two revisions** (`history-compare.ts`, logging's
`GET /history/{entityType}/{id}/diff`): from *Compare revisions*, which starts at the latest change,
or from a revision's own button, against the one before it. "Before it was made" is one of the
choices, and each list offers only what makes a pair in order. Every field that differs is shown as a
version-control diff: long text, lists and structures line by line, with the unchanged lines between
counted; a short value as the one line it is. A line's `+` or `−` says which side it is on and the
colour only repeats it; each line takes its own direction, so a Persian line in an English item reads
from the right. When a revision between the two is missing from the log, the view says a change may be
missing.

A history open in its own tab also **opens the item** it is of, by the name its history last gave it,
for the entity types whose editor is opened by the entity's own id (`entity-link.ts`). A `feed` has
no such link: its audit does not say whether it is an inbound or an outbound one, and those are two
editors. Whether the item can be read is the owning service's answer, as for any other way in.

## 7. Cross-cutting behavior

- **Live updates** ([FR-UI-4](../requirements/05-functional-requirements.md#studio)) — WebSocket
  topics drive lists, badges, dashboard widgets, and the transfer tray without manual refresh; **public**
  changes update everyone, **private** target the user.
  _MVP (EP-11.4/20.9): the client queues subscriptions until the socket opens and reconciles events
  by refetching the affected record — never by clobbering a dirty form. The `/ws` server endpoint is
  EP-13.2's scope; until it exists the panels poll nothing and simply render their last fetch._
- **Permission-gating** ([FR-UI-5](../requirements/05-functional-requirements.md#studio)) — panels,
  views, tabs, and actions render only for the user's effective permissions; the gateway still enforces.
- **Workspace persistence** ([FR-UI-3](../requirements/05-functional-requirements.md#studio)) — open
  tabs, editor groups, side-bar layout, theme, and panel state persist server-side, restored at next login.
- **Accessibility & i18n** — keyboard-navigable, WCAG 2.1 AA on core flows, full i18n incl. **RTL**.

### 7.1 As built — the workspace, server-side (EP-30.7, decided 2026-12-05)

`WorkspaceStore` (started by the workbench) keeps the person's workspace in IAM
([iam.md §13d](services/iam.md#13d-a-persons-studio-workspace-ep-307-decided-2026-12-05)), one per
person per channel: the editor groups and tabs (`EditorStore`, which no longer touches
`localStorage`) and the side bar's panel and width (held by the store, read by the workbench). The
document is `workspace.ts`'s — `{ v: 1, editors, sideBar }`, `dirty` never kept, checked on the way
back in. It is read when a session starts and on every channel change, and saved once the workbench
has been still for a second, compare-and-set; a 409 (another tab of the same person) is re-sent once
against the version it names — the latest action wins. Three rules: **nothing is saved before the
read lands** (an empty workbench would overwrite the real one); **a save waiting when the session or
channel changes is dropped** (the token has moved — it would land in the new channel) and the old
tabs are cleared at once; **a failed read saves nothing**. Sign-out sends the waiting save first,
under the token it belongs to. The dashboard opens into an empty workspace once it is read. The
layout an older Studio left in `localStorage` is removed, not imported: a browser is often a shared
workstation, and that layout is whoever used it last.

## 8. Implementation approach (non-binding)

- **Angular** SPA ([A3](../README.md#assumptions-register)); **standalone components** + **signals**
  for state; typed API clients + event types from the shared [`contracts`](../../reference/contracts/README.md).
- **Workbench layout:** resizable/dockable regions via a split/dock library (e.g. `angular-split`, or
  a custom flex/grid workbench) + **CDK drag-drop** for tabs between editor groups; **CDK virtual
  scroll** for large media/log lists.
- **Theming:** CSS custom-property token sets; a small theme service toggling `data-theme` on the root.
- **Live:** a WebSocket client mapping topics → store updates; optimistic UI with server reconciliation.
- **Workflow designer** editor embeds **Foblex Flow** over the [WorkflowDefinition](schemas/workflow-definition.schema.json)
  ([design](bms-workflow-dsl-and-designer.md#12-studio-canvas-angular--foblex-flow)).
- **Diff rendering:** a structured-diff lib for JSON + a text-diff (line) lib; both fed by the
  Logging history read model.

## 9. Phasing

| Increment | Scope |
|-----------|-------|
| **MVP** | Workbench shell (activity bar, side bar, tabs, status bar); Media/Search/Ingest/Schedule(basic) panels; dashboard (basic); live updates; light/dark theme. |
| **Beta** | Workflow designer, Inbox/Tasks, Newsroom, transfer tray, faceted search UI, workspace persistence, full dashboard, History/Diff viewer, Welcome/What's-New. |
| **v1.0** | Feeds/Integration & Admin panels, high-contrast + brand theming, command palette, analytics/statistics depth, accessibility/i18n hardening. |

---
_Related: [Brief §4.6 Studio](../01-technical-brief.md#46-studio) · [FR Studio](../requirements/05-functional-requirements.md#studio) · [FR Audit/History/Diff](../requirements/05-functional-requirements.md#audit) · [Logging & Analytics](services/logging-analytics.md) · [WebSocket](services/websocket.md) · [BMS designer](bms-workflow-dsl-and-designer.md#12-studio-canvas-angular--foblex-flow)._

## As built — the Inbox panel (EP-25.9)

The caller's OWN inbox, so **no permission reveals it** — the one panel whose definition says
`permission: null` (every signed-in user), and whose route needs only the workbench's session. Four
views over Notifications ([notifications.md §13a–§13f](services/notifications.md)):

- **Tasks** — open tasks offered to the caller, by name or through a group or role. A group's or
  role's task offers **Claim** (first claim wins; a 409 says someone else took it). A task the caller
  holds offers its outcomes (an approval: approve / reject; anything else: done). A **review task**
  (a `reviewPointId`) offers no outcome at all — its verdict is MAM's, at that point — and opens the
  asset instead.
- **Notifications** — newest first, titled in the reader's locale (`titles`), unread counted on the
  tab; opening one marks it read and opens its asset.
- **Messages** — the caller's, newest first; compose to user ids and `#group` ids.
- **Preferences** — a switch per type; a mandatory type's is disabled; Save sends the whole set over
  the version read, and a 409 (another tab saved) re-reads rather than retries.

**Live (EP-25.7, held for its security review):** the panel subscribes to the caller's personal stream
(`atlas.<ch>.inbox.>`, delivered only to the person each frame names — websocket.md §13a) and re-reads
the inbox when a frame arrives (and the messages, when that view is open). It still re-reads every
30 s while visible and on every resync: a task offered to a group or a role, and a group's messages,
name no person, so they reach their readers that way. `notifications.yaml` is in the generated `SPECS`.


## As built — hand actions the services already served (Studio coverage, 2026-11-30)

A coverage audit of every route the deployed services serve, against what Studio calls, found these
reachable only through the API. They are now in Studio, each UX-gated and enforced by its owner:

- **Inbox › Tasks** — *Assign a task* (`task:assign`, FR-APP-1): to a user, a group or a role, with
  its kind, an optional title and due time, about an asset. *Forward* on a task the caller holds (any
  task, with `task:admin`); never a review task, which its verdict closes. *Cancel* (`task:admin`),
  never a workflow's task, which only its workflow ends.
- **Workflow editor** — *Start an instance* of an active, published workflow (`workflow:act`;
  optional asset and initial vars as a JSON object; 503 while the runtime is away), then watched
  on the canvas; and on a watched run, *Signal* each step it is waiting on, with a payload — what
  the step receives as `incoming`.
- **Media panel** — *New asset*, metadata only (`asset:write`), in the selected category; it opens
  in its editor, and its file arrives later through ingest.
- **People & Taxonomy panel** — the classification READ by those who use it (above, §2).

What is still reached only through the API, on purpose: single-item reads Studio answers from its
lists (a person, a term, a job, a task, a storage target), machine routes (IAM's JWKS, HSM's whoami),
the alternative forms of what Studio already does (`GET /logs` beside `POST /logs/query`; Scheduling's
per-item routes beside the whole reel it saves), and HSM's file operations, whose restore is EP-36.

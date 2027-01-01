# Studio queue — screens the backend already serves

The backend is frozen for now (decided 2026-12-19): no new services, and the work on the board was
finished on the existing ones. This is the list of what those services can already do that **Studio
cannot yet show or edit**. Every item's API is built, documented and tested, and its TypeScript types
are already generated into `apps/studio/src/app/core/generated/` (`*.operations.ts` names each call).

Each row gives the screen, the calls behind it, the permission that gates it, and the design section
to read first. Permissions are enforced by the service; in Studio, lenient `can()` only decides what
to show (AGENTS.md §6).

**Status (2026-12-21):** every screen below now has a first, plain version, in the style of the
editors around it, for the product owner to redesign. Each is covered by specs and was walked in a
real browser (Chrome, driven by a script) against the dev cluster on 2026-12-21: create a custom
feed and edit its fields and push address, create a site and issue its secret, open the
publications, create a service principal and issue its secret, pick a site on a category, and the
feeds panel in Arabic. No browser console error and no failed API call. The walk found three defects
(the push panel needed reopening after a save added a push address; the rule form's states choice
and the secret panel were mislaid; the site picker widened its column), all fixed in #734.

**Fixed after the design kit (#766, 2026-12-25):** the feeds panel and every category tab read one
copy of the web sites, which each site tab updates with Integration's answer — a secret issued there
shows in the panel at once, and an open category tab offers a site created after it opened. Both were
walked in a real browser against the dev cluster.

## Integration — outbound feeds (EP-37)

Done (#729, #730): the outbound feed editor edits the whole definition (custom, launcher apps, push
address), shows the push state with the secret once and *Push now*, and lists deliveries.

Not yet: Integration's settings (`feeds.receiptRetention`, `feeds.tvaAuthority`,
`feeds.egressAllowlist`). See *Settings* below.

## Integration — the web publish connector (EP-37.10)

Done: the feeds panel's *Web sites* section and site tab (the secret once) and the *Web
publications* tab (#731); the category editor's *Web site* picker and each media or live schedule
item's *Web* overrides, which the reel now carries through a save.

## IAM — service principals (ADR-0013)

Done: the users view creates a service principal (no password) and marks one in the list; its tab
issues client secrets (shown once, with the client id), lists and revokes them; and a rule may be
narrowed to lifecycle states, which is the approved-only grant `svc-integration` needs (deployment
guide §9 step 6, now doable in Studio).

## HSM — tiers, restores and integrity (EP-36)

Mostly not built, though the service does all of this. Studio shows where each of an asset's files is,
and edits storage targets (Admin › Media processing) without their read speed and archive class; a
save keeps both as they were.

| Screen | Calls | Permission | Read first |
|--------|-------|------------|------------|
| **Restore** on an asset's storage section: for files below online, with the ETA and its progress | `POST /assets/{id}/restore`, `GET /restores/{id}` | `asset:restore` | [hsm.md §13d](../architecture/services/hsm.md) |
| **Restores**: the channel's requests, who or what asked, the airing they are for, what is overdue or failed | `GET /restores` | `asset:read` | same |
| **Storage targets**: what the form leaves out, the read speed and delay (`restore`), the archive class and how it is thawed | `/storage-targets` | `storage:admin` | same, and ADR-0009 |
| **Tier policies**: the rules, near-air hours, on or off | `/tier-policies` | `storage:admin` | same |
| **A copy's last check** on the asset's storage section, and a quarantined file said plainly | `GET /assets/{id}/location` (`lastVerifiedAt`, `replicas`) | `asset:read` | same |

## Scheduling — send-to-air (EP-31)

Sending a schedule and its sendings are in the schedule editor (EP-31.11, #825), and the export
profiles in the Schedule panel (EP-31.12, #827). What is left is the channel's `playout.tvFormat`, in
the settings areas below. **Nothing can be sent until it is set**, and until then it is set through
the API.

## Settings — the areas Studio does not list

The settings screen is generated from each service's descriptors, but `settings.service.ts` names the
areas it asks for, and names only MAM's, Newsroom's and Studio's own. Each of these needs a row there and the
area's name in the three languages: **HSM** (`/settings/hsm`: export destinations, copy and restore
concurrency, the integrity sweep), **Integration** (`/settings/integration`) and **Scheduling**
(`/settings/scheduling`: the playout's picture format and audio outputs).

Two things HSM's and Integration's lists need first. They are `text`, one entry per line, and the
screen edits text in a one-line box, which drops the line breaks. And the export destinations are
shown only to whoever may write them (`writersOnly`): for everyone else the value is `redacted`, as a
sensitive one is, so the screen should say that it is set and who sees it.

## Still owed from earlier work

Nothing. EP-26.4's player was walked in a real browser (headless Edge, driven by a script) against the
dev cluster on 2026-12-25, on a 25 fps editing proxy with a filmstrip: play and pause (a real click —
a scripted `click()` is no user gesture, and the browser refuses to play sound without one), one
frame per step either way, the scrub bar, a click on the filmstrip, Set in at the start of the frame
shown and Set out at the start of the next, and a forced media error re-signed with the position
kept. No console error; no failed call but the one injected. A clip whose out is before its in is
refused at the save (`order`, under the row). The running total under the timeline then counted
that clip in its "N clips" and let the next clip's transition overlap it; it now counts only the
clips that will render, says how many it left out, and overlaps only a clip it counted (2026-12-26).

---

_Kept by hand. When a screen ships, remove its row; when a backend change adds one, add it here in the
same PR._

## Redesign on the design kit (#768, decided 2026-12-25)

The screens are being laid out on the kit's patterns (studio-frontend.md §2.0), one PR per area:

1. **Side bar and Admin** — the side bar's list rows and `+` new forms (Feeds, Ingest, Logs and
   Inbox rows no longer overlap or spill); the views of a panel not yet a tree on one row of tabs
   with a … menu; Admin as a navigation tree whose every leaf opens a collection tab (grid + pane).
   Found on the way: a translation key holding dots of its own (a notification type's name,
   `inboxPanel.type.asset.approved`) never resolved — fixed in the lookup.
2. **The other multi-view panels as trees** — Ingest, Logs, Schedule (a day opens its own tab),
   Inbox and Taxonomy. With every multi-view panel a tree, the one-row view tabs are gone. A tab
   is now named by what it holds, so Taxonomy and Admin share the catalogue's tabs; the Inbox's
   panel and tabs read one store. Found on the way: the `task.escalated` notification type had
   no name in any locale.
3. **Form editors** — the label beside its control, under a sticky editor header holding Save
   and Revert (fourteen editors, in a tab or a pane; studio-frontend.md §5.3). The editors that
   saved one field in a row (user, group, role) gained Revert. Found on the way: Studio's rem is
   13px, so a rem breakpoint is a fifth smaller than it reads — the narrow-form one is in px.
4. **The rich editors** — asset, schedule, workflow, edit project, review and dashboard, under the
   same header. The asset's sections are the kit's section tabs, with labels beside their
   controls, and its local restyling of inputs and buttons is gone. Found on the way: removing one
   style rule from the workflow editor had joined `.muted` onto `.error`, so the side pane's
   hints turned red; the browser walk caught it before it shipped.


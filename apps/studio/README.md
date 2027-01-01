# `@atlas/studio`

Studio is Atlas' **only** user-facing interface ([studio-frontend.md](../../docs/architecture/studio-frontend.md)):
an Angular SPA shaped as a VS Code-style workbench.

```sh
npm start -w @atlas/studio     # dev server
npm run build -w @atlas/studio
npm test -w @atlas/studio
```

## What is built

**EP-11.1** — app skeleton, permission-matched lazy routing, build pipeline.
**EP-11.2** — the sign-in flow: real tokens from IAM, refresh, sign-out.
**EP-11.3** — the workbench: tabbed and splittable editor groups, drag between groups, a resizable
side bar, workspace persistence.
**EP-11.4 / EP-09.4** — the WebSocket client: desired-set subscriptions (queued until the socket
opens), jittered exponential-backoff reconnect, re-subscribe on open, a client heartbeat, and the
**re-sync / polling fallback** (NFR-AVAIL-7) — see below. **The `/ws` endpoint now exists** (EP-13.2). It
is not behind the gateway — `fetch` cannot upgrade a protocol — so production routes `/ws` to the
WebSocket service by ingress path rule while everything else goes to the gateway, and
[`proxy.conf.json`](proxy.conf.json) does the same for `npm start` by forwarding it to the dev
NodePort with `"ws": true`. Either way the app sees one origin, which is why none of this reaches
`websocket.service.ts`.
**EP-11.5** — generated API types checked against the IAM and MAM OpenAPI contracts.
**EP-11.6** — i18n/RTL: runtime locale files (en/ar), a `LocaleService` that flips `<html dir>`,
and the design-token theme (light/dark via `prefers-color-scheme`). See
[i18n is RUNTIME, not Angular's build-time `$localize`](#i18n-is-runtime-not-angulars-build-time-localize)
and [Every colour is a token, and every token is declared](#every-colour-is-a-token-and-every-token-is-declared).
**EP-11.7** — `can()` integration: permission-driven rendering.
**EP-20.1** — the Media panel: real recent/search/tag-filter reads from MAM.
**EP-20.2** — the asset editor: real Basic-info reads and minimal PATCHes,
dirty-state tracking, independent `core`/`taxonomy`/`rights` field-group rendering, and the Files
tab: the asset's **file rows** from MAM's FileRef mirror (EP-17.8), and its **transcode jobs** from
MTS (EP-16) — see [The Files tab](#the-files-tab-file-rows-and-transcode-jobs).
**EP-20.3** — the Ingest panel: **upload**, queue, quarantine accept/reject, against RIM through
the gateway (EP-15.1/15.3/15.4/15.6). Upload hands each picked file to the uploader
([`upload.service.ts`](src/app/core/upload.service.ts)); when its job has a verdict, the row joins
the queue at the top. **EP-20.8** — the transfer tray
([`transfer-tray.ts`](src/app/workbench/transfer-tray.ts)): bottom corner of the frame,
minimizable, grouped progress and per-transfer cancel/retry/dismiss. See below.
**EP-20.4** — the Search panel: simple query against MAM search, results open in the asset editor.
**EP-20.7** — user management (basic): the **Admin** panel's first view, Users, revealed by
`user:admin` — the keyset list, a new user, and each user as an **editor tab**
([`user-editor.ts`](src/app/editors/user-editor.ts)): the display name (the one dirty field),
disable/enable/unlock with the consequence on the button (disabling signs the user out
everywhere), a new password, and the direct grants — a role from the channel's and the starter
roles, or an inline rule (permissions, scoped to the user's channel, a ULID minted in the
browser) — each its own request against IAM (EP-10.4/10.6), because each is its own audited
mutation there. Disabling yourself is refused in Studio before IAM refuses it.
The panel's **Groups** and **Roles** views follow the same shape
([`panels/admin/`](src/app/panels/admin/)): a list, a create form, and the item as an editor
tab. A group ([`group-editor.ts`](src/app/editors/group-editor.ts)) has its profile (the dirty
pair), its members — added and removed by IAM's member calls, offered from the users not yet in
it — and its grants (roles and inline rules, PATCHed as the whole set, the page saying a change
reaches every member at once); deleting it closes the tab. A role
([`role-editor.ts`](src/app/editors/role-editor.ts)) has its profile and its rules, PATCHed the
same way; a **platform-wide** role (the starter roles, no `channelId`) is shown, not offered for
editing, since IAM would refuse; deleting a role something still holds is IAM's 409, shown as
such. It also shows **who holds it** — the groups that carry it and every person it reaches,
each listed once with the groups they come through — because a rule change above reaches all of
them at once. A role is granted and revoked from here too: one select offers both users and
groups, a group is a PATCH of its roles and a user is a grant, and only a **direct** grant is
revocable here (someone the role reaches through a group is unpicked at the group row, which is
where that fact lives). The holders are re-read after each write rather than patched in the
browser: the answer is IAM's join across assignments, groups and memberships, and reproducing it
client-side would be a second implementation of the thing on screen. A platform-wide role's
holders span every channel, so IAM answers only an unscoped `user:admin` — the page says that
instead of showing an error. Field schemas and theme are the panel's later views.
**Transcode profiles** (EP-16.6) — the Admin panel's fourth view, over MTS's profile registry.
Each view is revealed by its OWN permission and the panel by any of them
([`panels.ts`](src/app/workbench/panels.ts) `ADMIN_PERMISSIONS`): people by `user:admin`,
profiles by `config:read`/`config:admin`, so a channel's engineering lead need not administer
its people to tune its renditions. The list is in resolution order — the channel's profile of an
id before the platform's — and says what resolution will do: a platform profile the channel
redefines, a disabled one, an id that redefines a built-in. A new profile starts from its
kind's target (so the first save is valid) and opens as an editor tab
([`profile-editor.ts`](src/app/editors/profile-editor.ts)), which edits the STRUCTURED target —
there is no FFmpeg arguments field, by the registry's design. The page does not re-check the
grammar: MTS's 422 names each rule, and [`profile.model.ts`](src/app/editors/profile.model.ts)
places a rule about one field under that field and a rule about a combination (`mp4 carries
h264 video`) above the form, text unchanged. The option lists are `keys` of a `Record` over the
GENERATED contract unions, so a value the contract gains or loses is a compile error. A save
carries the version the tab loaded; a 409 says someone else saved and offers a reload — never a
retry, which would overwrite their change with one made without seeing it. A platform-wide
profile is read-only unless the grant is UNSCOPED (`PermissionService.canPlatformWide`, the
strict no-channel check MTS itself makes); a channel administrator is offered **Redefine for
this channel** instead, which copies it into the channel's registry (and opens the existing copy
if there is one).
**EP-20.6** — the dashboard: an editor tab opened as the default landing view — system-state
counts and what's-new against real MAM, live-refreshed. State counts page the channel with a
1000-asset cap; a real counts endpoint is a follow-up.
**EP-20.9** — live updates: panels and the asset editor subscribe to `atlas.<channel>.asset.>`
and reconcile by refetch; a live event never clobbers a dirty form.

**Settings** (EP-33.3) is the Admin panel's settings view, revealed by `config:read` or `config:admin`.
It is **generated**: [`settings-view.ts`](src/app/panels/admin/settings-view.ts) renders each
owner's `GET /settings/<area>` from its descriptors, and no form is written per setting. The
descriptor's type picks the control. Every draft is validated with `@atlas/reference`'s
`validateWrite`, the same function the owner runs. The editable levels are the owner's
`writable`, never a client-side guess. A new owner of settings is one entry in
[`settings.service.ts`](src/app/core/settings.service.ts) `AREAS`, plus its contract in `SPECS`.

**EP-20.5** — the schedule editor v0: the Schedule panel (pick a broadcast day, open or create
its program table) and the reel editor tab — add, move, resize, remove, and one save. See
[The schedule editor owns reel correctness](#the-schedule-editor-owns-reel-correctness-ep-205).

**EP-38.8** — the Newsroom panel and the rundown editor: the running order saved as it is changed,
the details as a form, and the hand-off to the schedule. Every rule that is not about the screen is
in [`rundown.model.ts`](src/app/editors/rundown.model.ts); the rest is in
[newsroom §13h](../../docs/architecture/services/newsroom.md#13h-as-built--ep-388-rundowns-in-studio).

**EP-38.9** — the Stories view and the story editor: a story's next step, its details, and its script.
[`script.store.ts`](src/app/editors/script.store.ts) holds an open script and decides what is saved,
joined or asked about when several people write in it; [`story.model.ts`](src/app/editors/story.model.ts)
has the rules that need no screen
([newsroom §13i](../../docs/architecture/services/newsroom.md#13i-as-built--ep-389-stories-and-scripts-in-studio)).

**EP-38.10** — the Wires view, My stories (the Stories view with `mine`), the wire beside the story it
became ([`story-wire.ts`](src/app/editors/story-wire.ts)), and the rundown templates under Admin
([`rundown-template.model.ts`](src/app/editors/rundown-template.model.ts) has the form's rules)
([newsroom §13j](../../docs/architecture/services/newsroom.md#13j-as-built--ep-3810-wires-my-stories-and-templates-in-studio)).

Show a person with `<atlas-person>` and media with `<atlas-media-title>`: each says a name where it may be
read, and the id where it may not.

Specs of these screens share [`testing/newsroom.ts`](src/app/testing/newsroom.ts): a Newsroom that
answers when the spec says so, a socket, and the real English texts.

## The uploader obeys the server, and resume is just another attempt (EP-20.3, EP-20.8)

RIM's upload is chunked and resumable ([apps/rim/README.md](../rim/README.md)), and **the
server sizes the parts**: `POST /uploads` answers `partSizeBytes` and `partCount`, and the file is
sliced exactly that way — every part but the last exactly that long, a part of any other length is
a 422. Parts go one at a time as `application/octet-stream` with the request's upload progress
counted into the bar, so it moves inside an 8 MiB part and not only between them.

A part that fails on the way — a dropped connection, a 502 — is sent again up to three times with
a growing pause. A part the server **refuses** (4xx) is not: the same bytes would be refused the
same way, and the transfer fails with the problem document's message. A failed transfer keeps its
`uploadId`, and **Retry** in the tray is one more attempt: `GET /uploads/{id}` says which parts the
server already holds, and only the rest are sent. An upload swept meanwhile (past RIM's TTL) is
started over rather than retried forever. **Cancel** aborts the request in flight and abandons the
upload server-side.

Completion is a hand-off: `POST /complete` answers the job at `detected`, and the verdict — the
probe, the acceptance rules — follows on the server, so the transfer polls `GET /ingest/{id}` until
the state settles and shows _that_ as its result: accepted, quarantined (with the reason),
rejected. The tray is in the workbench frame, not in the panel, because an upload must outlive the
panel that started it — navigating away from Ingest does not abort a 4 GB master. What a reload
loses is the tray's list, not the parts: they are on the server, and the next attempt at the same
file resumes them. [`upload.service.spec.ts`](src/app/core/upload.service.spec.ts) asserts every
request of every path above by method and URL against a fake gateway.

## Signing in

Studio starts **anonymous**. There is no seeded session any more, so everything downstream renders
from the policy IAM actually returns rather than from grants we wrote for ourselves.

**Nothing is reachable without a session.** `/signin` is a full-screen, top-level route — not a
panel in the side bar — and the workbench is the guarded parent of every panel route
([`app.routes.ts`](src/app/app.routes.ts)): a signed-out caller at any URL is sent to `/signin`
with a `returnUrl` to come back to, and the frame (activity bar, status bar, editor area) is never
constructed for them. A caller who already has a session is sent off `/signin` the same way.
[`app.routes.spec.ts`](src/app/app.routes.spec.ts) builds the Router from the real table and
walks both directions; the dev cluster's seed account is `dev` / `dev-password`.

`npm start` proxies `/auth`, `/api` and `/media` (signed media URLs, ADR-0012) to the gateway on `localhost:30080`, so the dev server talks
to a real deployed cluster ([infra/k8s](../../infra/k8s/)) — `npm run k8s:up` first.

**Tokens live in memory, and only in memory.** Not `localStorage`, not `sessionStorage`: both are
readable by any script on the origin, so persisting the **refresh** token hands a long-lived
credential to a single XSS. The cost is deliberate — a page reload signs you out. The fix is not a
safer-looking storage key, it is for IAM to set an **httpOnly, SameSite=Strict cookie** so the
browser can present the refresh token without Studio ever holding it. That needs a server change,
and it is the follow-up [`auth.service.ts`](src/app/core/auth.service.ts) is waiting for.

**Refresh is single-flight, and that is correctness rather than efficiency.** IAM rotates refresh
tokens and treats a reused one as a breach signal — it revokes the whole token family, signing the
user out everywhere. Two requests refreshing concurrently is the _normal_ case when a token expires
while a screen is loading, so a refresh in progress is shared rather than started twice.

The interceptor retries a 401 **exactly once**. A second 401 is a real answer — the grant was
revoked, or the session is over — and retrying again would loop against a server that has said no.

## The editor area

The interesting behaviour is a state machine, so it lives in [`editor.model.ts`](src/app/workbench/editor.model.ts)
as plain data and pure functions, with the Angular store a thin wrapper. That is what let it be
tested exhaustively without rendering anything — 24 tests covering the cases editors usually get
subtly wrong:

- **Opening an already-open item focuses it**, wherever it lives, rather than creating a second tab.
  Two tabs over one resource would each accumulate unsaved edits and whichever saved last would
  silently win.
- **Closing moves focus right, or left when the closed tab was last** — what every editor has
  trained people to expect.
- **An emptied group is removed** and focus falls to a survivor, whether it emptied by closing or by
  dragging the last tab out. A stranded empty pane is the classic bug here.
- **Pinned tabs survive "close others" and "close all"** — that is what pinning is for.
- **Splitting a single-tab group is refused**, since it would empty the source and achieve nothing.

Asset tabs render the real [`asset-editor.ts`](src/app/editors/asset-editor.ts). Every tab pane stays
mounted while another tab is active; otherwise switching tabs would destroy unsaved form state
while the tab continued to display its dirty dot. Saves send only changed fields and clear the dot
only after MAM returns successfully. A failed save leaves the edits and dirty state intact, and says
why (EP-45.13): every reason MAM gave is listed above the form, and each one that names a field is under
that field too, because this form is long enough to hide either place. An edit clears its own field's
reason and leaves the others. Resetting a field to its category's value and dismissing a suggested value
say why in the same way.

The Basic-info form asks `PermissionService` separately for `core`, `taxonomy`, and `rights`, so a
role can edit a title without also changing expiry or classification. These checks are affordances;
MAM repeats them server-side with strict resource context.

### The narrow workbench

Below 600px ([`viewport.ts`](src/app/core/viewport.ts)), which is a laptop at 400% zoom, the workbench
shows one thing at a time: the side bar lies over the editor, one group of tabs is shown, and the status
bar keeps its icons. A collection tab puts its pane in the grid's place when the tab itself has less than
560px, whatever the window has. What each does with the focus is in
[studio-frontend §1.3](../../docs/architecture/studio-frontend.md#13-the-narrow-workbench-ep-459). Look at
a new screen at 320px and at 700px: no spec can see a layout.

### The Files tab: file rows and transcode jobs

The **rows** are MAM's FileRef mirror (EP-17.8) — kind, tier, status, size, checksum, path — read on
entering the tab and again on a live event for the asset. Under them, the asset's **transcode jobs**
([`transcode-jobs.ts`](src/app/editors/transcode-jobs.ts)) from MTS (EP-16): queued, running with a
progress bar, waiting to retry with the reason and the retry time, given up with the reason, or done
with its rendition count, newest first.

- **The bar moves live; the state is polled.** MTS announces progress on
  `live.<channel>.transcode.progress` (EP-16.4) — kept by nothing, so the tab applies each frame to
  the job it names (forward only: frames are at most once and may arrive late) and shows FFmpeg's
  realtime factor beside it; a frame for a job the view has not seen reads the list at once. The
  poll reports STATE (queued → running → completed) — every 2 s while the socket is down, every
  10 s while it is live — only while a job is moving, skipping a tick while the page is hidden, and
  dies with the tab. A tab opened after the ticks went by reads `percent` from the job row.
- **A completion is followed through to MAM.** When a job the view watched completes, the editor
  re-reads the rows until they carry the job's rendition **checksums** — not its kinds, because a
  row of the same kind may be a previous transcode's — once a second, fifteen times at most. MTS's
  completion and MAM's mirror are two consumers of one event with a broker between them, so the
  first read after it may still be the old rows.
- **Read-only.** Starting a transcode needs an input path in MTS's work area, which nothing in the
  browser knows until HSM (EP-14) resolves inputs. A caller without `asset:read` on `files` does not
  see the section at all (a 403 hides it).

Workspace persistence ([FR-UI-3](../../docs/requirements/05-functional-requirements.md#studio)) is
localStorage for now; the requirement is server-side, which needs an endpoint that does not exist
yet. It sits behind the store API, so swapping it is a change in one file. **Dirty state is
deliberately not persisted** — unsaved edits do not survive a reload, so restoring a tab still
marked dirty would promise changes that are gone. Restored data is validated rather than trusted:
localStorage is user-writable and survives deploys, and booting into a crash because someone edited
devtools is not acceptable.

### Editors are fetched when first opened

Every editor kind is a `@defer (on immediate)` block in [`editor-area.ts`](src/app/workbench/editor-area.ts),
so its code — and what only editors use, `@angular/forms` among it — is a chunk fetched the first
time a tab of that kind renders, not part of the initial bundle every session downloads before it
can sign in. That took the initial bundle from 559 kB to 406 kB (132 → 108 kB gzipped). The
dashboard stays eager because it is the landing tab. A chunk that fails to load — a redeploy
replaced it under an open Studio — says so and asks for a reload, instead of leaving an empty pane.

Nothing may import an editor module eagerly, or the split quietly undoes itself: an editor's
helpers that a panel needs belong in a separate module (`profile.model.ts`), and a panel that
imports an editor module is itself lazy. The **budget is a gate**: `angular.json` errors on an
initial bundle over 500 kB (warns at 450 kB), and CI runs Studio's `build` target — the production
AOT compile — on every PR that affects it. It did not before, which is how the bundle sat over its
budget with nothing but a local build saying so.

## The schedule editor owns reel correctness (EP-20.5)

The scheduling service's write path is **thin** — it stores the starts it is given and refuses
nothing about their arrangement ([data-model §3.4](../../docs/architecture/data-model.md),
FR-SCH-9) — so the arrangement is decided here, in
[`editors/reel.model.ts`](src/app/editors/reel.model.ts): plain data and pure functions, like the
editor area's model, tested without rendering anything (18 cases). Three rules:

1. **Reflow.** A non-fixed item starts where the previous one ends; a `fixed` item is a time-locked
   anchor whose start is what the user typed, and the items after it flow from it. Add, move,
   resize or remove, and every start after the change is recomputed up to the next anchor.
2. **Overlaps are refused at save.** Reflow cannot create one between non-fixed items, but an anchor
   can sit inside the item before it. The row is marked, the message says how many, and **Save is
   disabled** until the user shortens, moves or unfixes.
3. **Gaps are flagged, never blocked.** Dead air before an anchor is legitimate; a dashed row says
   how much.

A live item's sub-schedule travels with it — move or remove the live item and its children move or
go, shifted by exactly what the parent moved. Editing _inside_ a sub-schedule is v1.

**One save.** `PUT /schedules/{id}/items` with the whole reel: `seq` is the row's position, ids are
kept for rows that had them and minted by the service for rows that did not; `end` is never sent
(the service computes it). The stored reel comes back and replaces the rows, so the tab shows
exactly what the next reader gets. A failed save keeps the edits and the dirty dot. Times are
entered and shown as **wall clock in the schedule's zone**, converted with `Intl` (offset measured
twice, so a DST boundary is right); the browser's zone never enters into it.

Live updates: `atlas.<channel>.schedule.>`, reconciled by refetch — and never while the reel is
dirty, the EP-20.9 rule. The refetch is quiet: the editor stays on screen, and an answer that comes
back older than what is shown, or after the person began to edit, is dropped.

**Send to air** (EP-31.11) is its own component,
[`editors/schedule-send.ts`](src/app/editors/schedule-send.ts), above the reel. What a refusal says
and which version the control room has are pure functions in
[`schedule-send.model.ts`](src/app/editors/schedule-send.model.ts). The rules are Scheduling's
([scheduling.md §13f and §13g](../../docs/architecture/services/scheduling.md)).

## Authorization: Studio decides what to SHOW

Every check here is UX. The owning service re-checks each request with `canEnforce()`, so a wrong
answer in the browser is a cosmetic bug, not a security hole
([authorization-model.md §1](../../docs/architecture/authorization-model.md)).

That asymmetry is what makes the default correct: **`PermissionService` uses lenient `can()`, and
that is deliberate.** Lenient evaluation answers the broad question — _"could this user edit any
asset?"_ — which is what showing a nav item actually asks. The failure modes are not symmetric:

- hiding a control the user _could_ have used is a real failure — the feature is undiscoverable and
  the app looks broken;
- showing one they cannot use costs a rejected request and an error message.

**Do not "fix" this to `canEnforce()`.** It would hide legitimate UI whenever a check runs before
the resource has loaded, which is most of them. `canStrict()` exists for the rare case where the
full context is known and a false affordance would be actively harmful — a destructive action.

Checks are automatically scoped to the signed-in channel, because under lenient evaluation an
omitted `channelId` means _any_ channel, which would light up controls for tenants the user cannot
reach.

```html
<button *atlasIfCan="'asset:write'">New asset</button>
<button *atlasIfCan="'asset:delete'; strict: true; resource: ctx">Delete</button>
<div *atlasIfCan="'schedule:read'; else noAccess">…</div>
```

Panels are permission-matched with `canMatch`, not `canActivate`: a route the user cannot open
never matches, so the router falls through to the catch-all rather than navigating then bouncing —
and the panel's chunk is never fetched.

## API types AND URLs come from the contract (EP-11.5, EP-02.4)

`src/app/core/generated/*.types.ts` and `*.operations.ts` are generated from
`docs/architecture/openapi/*.yaml` and checked in, so a type or path change shows up as a reviewable
diff in a pull request rather than materialising during a build.

```sh
npm run api:types    # regenerate
npm run api:check    # fail if the checked-in output is stale — runs in CI
```

**It found drift on the first run.** `iam.yaml` called the permission version `permissionVersion`
while [FR-IAM-14](../../docs/requirements/05-functional-requirements.md#iam), the JWT claim, the
`x-atlas-perm-version` header and every line of code called it `permVersion` — and the contract
omitted `expiresIn` entirely. Nothing had ever compared the two, because until now the OpenAPI stubs
were documentation only: referenced in comments, parsed by nothing. The contract was corrected.

**No service spells a URL (EP-02.4).** `*.operations.ts` is the operations table — for every
`operationId`, the verb, the path _as the gateway serves it_ and the names of its path parameters:

```ts
this.api.call(ops.getAsset, { params: { id } }).as<Asset>();
this.api.call(ops.listAssets, { query: { limit, cursor } }).as<Page<Asset>>();
```

`ApiClient` (`core/api-client.ts`) builds the request from the entry, so a service cannot spell a
path the contract does not have, cannot use the wrong verb, and cannot forget a path parameter:
`{ id }` is **required by the type** when the path has `{id}` and refused when it does not, and the
value is percent-encoded on the way in. Rename a path in the contract, regenerate, and every caller
stops compiling — that is the loop `api:check` closes. The response type stays with the caller
(`.as<T>()`, two steps because TypeScript infers all type arguments or none): the stubs declare
responses unevenly, and a generated return type that is `unknown` half the time teaches callers to
cast.

Generating the table found a second round of drift. `iam.yaml` put `/auth/*` and the JWKS under
`/api/v1` — nothing on the platform served them there; the gateway's public route, the smoke suite
and this app all use the root — and said the login body was `{ login, password }` where IAM reads
`username`. `mam.yaml` had `POST /field-schemas` where MAM serves `PUT`, and no
`/assets/{id}/extended` at all. The contracts were corrected; a path item's own `servers` is how
OpenAPI records "at the root", and the generator reads it.

`api:check` is a **separate CI step**, not part of `nx test`. Nx skips unaffected projects, and
editing `docs/architecture/openapi/*.yaml` touches no project — so the one change that can cause
drift is exactly the one an affected-only run would ignore.

The generator formats its output with the repo's prettier config before writing _or_ comparing.
Otherwise `api:check` and `format:check` contradict each other, and two required checks that cannot
both pass is a build nobody can fix.

It handles a deliberately narrow subset of JSON Schema and **throws** on anything else, rather than
emitting `unknown` — a generator that quietly degrades puts the drift back one field at a time.

**A file in `generated/` must be in the generator's `SPECS` list.** `rim.types.ts` shipped with the
`GENERATED FROM … — DO NOT EDIT` banner on it while `SPECS` named only `iam.yaml` and `mam.yaml`, so
`api:check` never looked at it — and it had already drifted: `channelId`, `source` and `sizeBytes`
were typed **required** where `rim.yaml` leaves them optional. That is how the Ingest panel came to
render `NaN GB` for a response the contract explicitly allows, with a green build and a banner
telling the next reader not to touch the file. The banner is a promise; the list is what keeps it.
Adding a service's client means adding its contract here in the same change.

## Live updates degrade to polling; a reconnect is a re-sync (EP-09.4)

There is no replay of a gap — `resume` needs a Redis window that is not built — so the client does
not pretend there is. `WebSocketService.resync$` fires **`reconnected`** once on every open after a
drop (after the subscriptions are re-sent, so a refetch cannot race a gap it is still in) and
**`poll`** every 30 s while the socket is down, as long as some panel is subscribed and the tab is
visible. Every live consumer answers both the same way: **refetch what is on screen** — the media
panel re-runs its recent list or its active search, the dashboard its widgets, the editors their
record, and the editors keep the rule they apply to a live event: never over unsaved edits. The
status bar shows `● live` or `○ polling` (`ws.degraded()`).

The person can **pause** all of it from the status bar ([`live-pause.ts`](src/app/core/live-pause.ts),
EP-45.10). While it is on the service passes on neither events nor resyncs, and `resumed` has everyone
refetch after it. Two rules for a new screen: a timer that reads by itself asks `LivePause.on()` first
and reads on `resumed$`, and a screen's answer to `resync$` covers **everything** its events would have
told it, not only its main list. Three screens forgot a second list, and so showed old names after
every reconnect too.

Reconnects back off exponentially with **equal jitter** — `[cap/2, cap)`, 1 s doubling to 30 s —
so a restarted server is not hit by every open Studio at the same second, forever. A re-attempt
stays `reconnecting` (a browser can sit in CONNECTING for tens of seconds, and the panels must not
stop polling for it), and a `connect()` while a reconnect is pending takes over from the timer
rather than opening a second socket.

The client **heartbeats**: a `ping` frame every 30 s, and a period with no frame at all — no pong,
no event — closes the socket and starts the reconnect. The server pings too, but the browser answers
that without telling the page, so page script has no other way to notice a server that died with
the TCP connection still "open". A constructor that throws is a failed attempt like any other and
reconnects; it used to leave the state at `connecting` with no timer. All of it is under fake timers
in `websocket.service.spec.ts`, with the tuning (`WEBSOCKET_TUNING`) pinned.

## i18n is RUNTIME, not Angular's build-time `$localize`

`LocaleService` fetches `/locales/<locale>.json` and `t('a.b.c')` walks the dot path, so switching
language is a signal write — no reload, no second bundle. Angular's own i18n is the opposite: an
`i18n` block in `angular.json` compiles **one bundle per locale** from `$localize`-marked messages
in XLIFF/XLB/ARB at build time.

The two are unrelated, and `angular.json` briefly carried both. Its `i18n.locales.ar` pointed at
`src/locales/ar.json` — the runtime translation map, which is not a translation file in any format
Angular's loader accepts. It was inert only because nothing passes `--localize`; the first person to
try would have got a build error from a file that looked deliberate. It is gone. What actually makes
translations work is the **assets** entry that copies `src/locales` to `locales/` in the output:

```jsonc
{ "glob": "**/*", "input": "src/locales", "output": "locales" }
```

Without it, every `t()` call silently returns its own key — which is a UI full of `mediaPanel.search`
rather than a visible failure.

**Four interface languages:** English (US) `en-US`, English (UK) `en-GB`, Arabic `ar-AE` and
Persian `fa-IR` (`LOCALES` in [`locale.service.ts`](src/app/core/locale.service.ts); `ar-AE` and
`fa-IR` are right-to-left). Every code is a full BCP 47 language-region tag, and it is the file's
name (`src/locales/<code>.json`) and `<html lang>`. The region is a choice, not a suffix: `Intl`
formats dates and digits by it. `ar-AE` is the Gregorian calendar in Western digits (`ar-SA` would be
Arabic-Indic digits, and in some browsers the Hijri calendar); `fa-IR` is the Solar Hijri calendar
in Persian digits. A browser that stored a bare `en`/`ar`/`fa` before the codes carried their
region is read back as that language's locale (`storedLocale`). **English is the base** that every other locale is laid over, so a key not yet
translated reads in English rather than as the raw key. That is also why `en-GB.json` is small:
it holds only the British wordings (programme, licences, minimise, greyscale), not a second copy.
The fallback is for robustness, not a licence to leave translations out:
[`locales.spec.ts`](src/app/core/locales.spec.ts) fails when `ar-AE` or `fa-IR` lacks an English key,
leaves one empty, or drops a `{placeholder}`, and when `en-GB` re-words a key English does not
have. A new key goes into `en-US`, `ar-AE` and `fa-IR` in the same change. Category and vocabulary
**labels** are data, keyed by language (`en`, `ar`, `fa`), and the admin forms take all three; a
locale reads its language's label (`en-GB` and `en-US` read `en`, `fa-IR` reads `fa`). A new locale is a JSON file plus
a `LOCALES` entry; both pickers (sign-in and the status bar) are generated from that list.

**Keys, not literals, for anything a user reads.** The activity bar rendered a hard-coded English
panel name while `workbench.panels.*` sat unused in both locale files, so the one navigation control
in the shell stayed English in Arabic. `PanelDefinition` carries a `titleKey`, never a `title`.

**What the customer wrote is in the customer's language, not Studio's** (EP-45.11). Put `atlasText` on the
element that holds it: `[atlasText]="asset"` for a title or a description, `atlasText` alone for a
comment, a script or a note, nothing for a name. It sets `lang`, so a screen reader pronounces it, and
it goes on an element that holds none of Studio's words. A grid column says the same with `text`.
Rules and reasons: [studio-frontend §5.4](../../docs/architecture/studio-frontend.md#54-as-built--the-language-of-the-customers-text-ep-4511).

**What a service said is English, and Studio translates it** (EP-45.12). A refusal arrives translated:
show `err.error.message`, and recognise it by `wordsOf(err)`, never by the text. An action that failed
shows `<atlas-failure [failure]="failureOf(err, t('…'))" />`: what failed, and every reason given. A
reason a service wrote down for later (`job.reason`, `run.error`) goes on an element as
`[atlasWords]="job.reason"`. The sentences are in `src/locales/refusals/`, and `npm run refusals:check`
holds them to the services' source:
[studio-frontend §5.5](../../docs/architecture/studio-frontend.md#55-as-built--a-services-refusal-in-the-readers-language-ep-4512).

**RTL is more than `dir`.** The workbench is a CSS grid and grid tracks run along the **inline**
axis, so `dir="rtl"` moves the activity bar and side bar to the right of the screen. Anything that
measures in physical pixels has to flip with it: the side-bar divider's drag arithmetic and arrow
keys multiply by `locale.direction() === 'rtl' ? -1 : 1`, or the side bar shrinks when you drag it
open. Prefer logical CSS properties (`inline-size`, `margin-inline-start`, `border-inline-end`); for
the few that have no logical form — `box-shadow`, notably — add a `[dir='rtl']` rule.

## Every colour is a token, and every token is declared

Components read design tokens and never a literal colour, so a theme is a token set rather than a
restyle ([studio-frontend.md §5](../../docs/architecture/studio-frontend.md#5-theming)). The set is the
design kit's (§5.3): [`src/styles/tokens.json`](src/styles/tokens.json), VS Code's four themes with
each token's source key, from which [`scripts/kit.mjs`](scripts/kit.mjs) generates
`src/styles/_tokens.scss` — `:root` for Light Modern, a `dark` mixin under both
`prefers-color-scheme: dark` (no `data-theme`) and `[data-theme='dark']`, and the two high-contrast
palettes — plus `_codicons.scss`, the icons `src` names. Run `npm run kit -w @atlas/studio` after
changing either; `npm run lint` runs it with `--check`.

**A token a component reads must exist in every palette** — and now the lint says so. An undefined custom property is invalid
at computed-value time, so `var(--nope)` does not fail — it quietly falls back to the inherited
value. Three panels shipped reading fourteen tokens that were never declared (`--color-text-muted`,
`--color-surface`, `--color-primary`, the whole status set), which made the ingest accept/reject
buttons white-on-transparent and error text the same colour as body text. Lint, typecheck and the
whole test suite were green throughout: CSS has no "no such token" error.

Two rules that follow from the palette inverting between themes:

- `--color-<status>` is a **foreground** and `--color-<status>-bg` is the tint it is legible on.
  They are not interchangeable.
- **Never fill a control with a status colour and write on it in `white`.** The light palette's
  danger is dark and the dark palette's is bright, so one hard-coded foreground fails WCAG in one of
  the two. Status buttons are outlined in `currentColor`.

## Folder watchers in the Ingest panel (EP-15.2)

The Ingest panel has two views when the session holds `ingest:admin`: the **Queue** and the
**Watchers** — the channel's folder watchers, each opening as an editor tab
([`watcher-editor.ts`](src/app/editors/watcher-editor.ts), deferred like every editor). The form
sends the whole watcher, as RIM replaces it; RIM's 422 is placed under the field it names and its
409 — a folder another enabled watcher has — above the form, by the same
[`core/problems.ts`](src/app/core/problems.ts) the transcode-profile form uses. The page says what
the settings MEAN (when a file counts as settled, what happens to it after), because `delete`
acts on another team's folder. There is no delete: a watcher is disabled, since its jobs name it.

The panel holds the watcher list because the queue needs it too: a watched job's `source` is its
watcher's id, and the row now says the watcher's NAME (the id stays on the cell's title). Without
`ingest:admin` the list cannot be read, so the row says "Folder watcher". The panel's three
hard-coded English errors are locale keys now.

## Acceptance rules in the Ingest panel (EP-15.3)

A third Ingest view under `ingest:admin`, **Rules**: the channel's acceptance rule sets — what
each applies to (every job, a source kind, or ONE folder watcher, named), how many rules, whether
it is on — each opening as an editor tab ([`rule-set-editor.ts`](src/app/editors/rule-set-editor.ts),
deferred). [`rule-set.model.ts`](src/app/editors/rule-set.model.ts) turns the form into the body
RIM reads: each rule carries only its kind's parameter (RIM refuses a rule carrying one it does
not read), sizes are typed in MiB and sent in bytes, an empty label is omitted (RIM refuses it),
and every rule keeps its id across saves — a job a rule held names it by `ruleId`, and must still
after the set is edited; a new rule gets a browser-minted ULID. RIM stops at the first problem and
names where (`rules[2].containers…`); the page puts it under that rule. The page says the one
surprising thing out loud: an aspect-ratio rule cannot be checked before the probe, and holds the
job for a person rather than passing it.

## Recorders in the Ingest panel (EP-39; ADR-0007)

A **Recorders** view under `ingest:admin` beside Watchers and Rules: the channel's recorders, each
one's windows in a line (`mon–fri 06:00–24:00 (Europe/London)`), and a new one — which starts
**switched off**, every day all day, hourly, in the browser's zone: nothing records until someone
has set its windows and turned it on. A recorder opens as an editor tab
([`recorder-editor.ts`](src/app/editors/recorder-editor.ts), deferred): feed, SRT passphrase
Secret, zone, file length, pad, and the recording windows (days ticked, times typed — `24:00` is the
end of the day). RIM's reasons land under the field each names, `windows[…]` above the windows.

Under the settings are the recorder's **captures** — the last six hours and what is planned — in
the recorder's own zone: file, part (a crash continues a file as part 2), state, the worker that
recorded it, and why a capture is partial or missed. A `missed` capture is a hole in the recording
and its row is marked. The queue names a recorded job's source by the recorder's name, and a rule
set can scope to one recorder as to one watcher (`source:<kind>:<id>` in the form's model).

## Lint: Angular's rules, templates included

Studio is linted by the root [`eslint.config.mjs`](../../eslint.config.mjs) (`npm run lint -w
@atlas/studio`, and CI) with [angular-eslint](https://github.com/angular-eslint/angular-eslint) on
top of the repo's TypeScript rules: the recommended component/directive rules, the house style made
errors (`prefer-on-push-component-change-detection`, `prefer-inject`, the `atlas` selector prefix),
and the template rules — **recommended and accessibility**.

Every component's template is INLINE, so the config runs `angular.processInlineTemplates`, which
lifts each `template:` into a virtual `.html` file for the template rules. Without the processor
those rules have nothing to read and the template half of the config passes silently.

What switching them on found, fixed rather than suppressed:

- **Editor tabs could not be reached from the keyboard** — clickable `div`s with no `tabindex`. They
  are `role="tab"` in a `role="tablist"` now, focusable, selected by Enter and Space
  (`editor-area.spec.ts`); the same keys on a tab's close button close it without re-selecting it.
- **The Search panel's `autofocus` only ever worked on a cold load of `/search`** — a browser
  honours the attribute once per document, and the panel is usually opened later. It focuses its
  field when it opens instead.

Two suppressions carry their reason next to them: the sign-in page's `autofocus` (the page is the
form), and the editor GROUP's click (a pointer convenience whose keyboard equivalent is `focusin`,
so the group is not itself a control).

## Toolchain divergence, on purpose

Studio is the one project that **emits**, and it ships its own toolchain:

- **TypeScript 6.0** (Angular 22 requires it) while the libraries are on **5.9**. npm keeps it
  nested under `apps/studio/node_modules`. Do not try to unify them — the libraries' `tsc` is
  unaffected.
- **vitest**, not `node:test`, because component tests need a DOM. **All spec files share that
  DOM**: the builder defaults `isolate: false`, so `localStorage` carries between files, and
  `EditorStore` persists the workspace there. `src/test-setup.ts` is the boundary between files: it
  clears storage and the page's `dir` and `lang` before every test, and ends every file by waiting
  for the chunks it left loading. The leaks it closes passed on every PR and failed on `main`,
  depending on which files shared a worker
  ([traps](../../docs/engineering/traps-studio.md#studios-specs-share-one-jsdom-one-localstorage-and-one-module-cache)).
- **Its own `tsconfig.json`**, not `tsconfig.base.json`: Angular needs `module: preserve` and its
  own compiler options. The workspace's _strictness_ is reproduced explicitly there instead, so
  Studio is held to the same bar.
- **`rewriteRelativeImportExtensions`** rather than `allowImportingTsExtensions` alone — the
  `@atlas/*` libraries have no build step and their imports carry `.ts` extensions, but this
  project emits, and the bare flag is illegal when emitting.

**Logs & Analytics** (Studio coverage, 2026-11-30): the panel was a "not built yet" placeholder
behind `audit:read`, a permission nothing grants. It is now revealed by `logs:read` or
`compliance:admin` (`LOGS_VIEWS` in [`logs-panel.ts`](src/app/panels/logs-panel.ts)) and holds:

- the **Log** view: logging's permission-filtered browse, with filters and paging;
- the **Retention** view: the channel's audit-log policy (EP-19.4);
- the [History view](src/app/editors/history-view.ts): every revision of one entity, field by
  field. It opens as a `history` editor tab and is also the asset editor's History section.

The logging contract is in `SPECS` (`logging.types.ts`). Reports, metrics and visibility rules are
declared there but not served yet (EP-41), so they are not offered.
**Admin › Notifications, Storage, Maintenance** (Studio coverage, 2026-11-30):

- the **notification-type registry** (`config:admin`): each type's titles in en, ar and fa,
  checked against the type's `{{slots}}`;
- **HSM's storage targets** (`storage:admin`): an S3 target names its credential's Secret entry and
  never holds the credential;
- **rebuild the search index** (`taxonomy:admin`).

`hsm.yaml` joins `SPECS`. Notifications gained Persian titles, so a notification is titled in
every interface language.

## Inbound feeds in the Feeds & Integration panel (EP-32.7)

The panel lists the channel's inbound feeds and creates one DISABLED (no mapping yet). A feed opens
as an editor tab ([`feed-editor.ts`](src/app/editors/feed-editor.ts), deferred), its runs and
delivery log in [`feed-activity.ts`](src/app/editors/feed-activity.ts).
[`feed.model.ts`](src/app/editors/feed.model.ts) turns the form into the body Integration replaces:
each transform carries only its kind's parameters, a `default` on a numeric target is sent as a
number, a row with no source is a constant, and no mapping is sent until the form has one.
Integration names each problem's path (`mapping.fields[2].transform.format: …`), so the page puts it
under that ROW, under the control for a field, or above the form. The preview runs the mapping AS
EDITED over a pasted sample, and saves nothing. Run now is offered to `feed:run` and only for an
enabled feed with a mapping — what Integration would otherwise refuse with a 409.

`integration-feeds.yaml` joins `SPECS`; the generator now projects a `oneOf` of distinct scalar types
(the transform's `value`) as a union, and still refuses one of objects.

## Registries in the Admin panel (EP-33.4)

**Admin › Registries** renders every Tier-1 registry an owner serves at `/registries/<name>`
(configuration §12) from the owner's answer — `{ registry, kinds, entries }` — so it knows nothing of
what a kind does. Today that is MAM's media types. A registry joins with one line in
[`registries.service.ts`](src/app/core/registries.service.ts). A new entry is labelled in the
interface's language; its tab ([`registry-entry-editor.ts`](src/app/editors/registry-entry-editor.ts))
edits a label per language, the icon, enabled and the order over the version read (0 for a built-in
never written here) — the key and the kind are shown, never edited.
[`MediaTypesStore`](src/app/core/media-types.store.ts) reads the reference snapshot once, so the
asset editor's Edits section goes by the HANDLER (a channel's `promo` of video is editable) and the
field-schema picker offers the channel's media types.

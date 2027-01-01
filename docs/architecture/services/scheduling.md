# Scheduling — Service Specification

> Builds and edits program tables and drives send-to-air hand-off. Summary card:
> [Service Catalog §Scheduling](../03-service-catalog.md#scheduling). Template:
> [services/README](README.md#spec-template).

## 1. Purpose & boundaries

Scheduling owns the **program table** per channel — the ordered, time-stamped list of what airs
when — and drives **send-to-air**: it validates a schedule, serializes the playlist into a
third-party format, and asks [HSM](hsm.md) to deliver hi-res files + that playlist to the
control room. It is the source of the **playlist format contract**; HSM is the transport.

**In scope:** program-table CRUD per channel (time zones, local calendars); schedule validation
(gaps/overlaps, rights windows, rendition availability); the **pluggable playlist serializer**
(first target [Cinegy Air MCRList](../../integrations/14-playout-mcrlist-format.md)); triggering
send-to-air; feeding EPG export (via [Integration](integration-feeds.md)).

**Out of scope:** copying bytes / path rewrite mechanics ([HSM](hsm.md) executes those); driving
playout/CG hardware — a "channel-in-the-box" is **out of scope**
([FR-SCH-7](../../requirements/05-functional-requirements.md#scheduling),
[D1](../../01-technical-brief.md#9-resolved-decisions)); approval of media ([MAM](mam.md)/[BMS](bms.md)).

## 2. Requirements covered

- [FR-SCH-1…7](../../requirements/05-functional-requirements.md#scheduling) — program-table
  CRUD; gap/overlap + rendition-availability validation; **approved-only** scheduling; copy
  hi-res + playlist to the control room; **standard-format, pluggable** export (MCRList first);
  `src_path` resolves on the playout host + approved-only references
  ([FR-SCH-5a](../../requirements/05-functional-requirements.md#scheduling)); time-zone/local-
  calendar correctness; channel-in-the-box explicitly out (Won't-yet).
- NFR: [NFR-PERF-7](../../requirements/06-non-functional-requirements.md#performance) (2-hour
  export < 10 min, executed by HSM), [NFR-INT-4](../../requirements/06-non-functional-requirements.md#interop)
  (MCRList/standard playlist export).

## 3. Domain model

> The schedule is a **reel** — ordered items with materialized `start` + `duration`, `fixed`
> time-locked anchors, partial-media in/out, and live sub-schedules (**one level**). Full model:
> **[Domain Data Model §3](../data-model.md#3-the-schedule-aggregate)**.
>
> **Validation posture:** reel correctness (no overlaps, gap awareness, anchor reflow) is maintained
> **in the schedule editor**. This service keeps a **thin write path** — it persists the items it is
> given and does **not** hard-block overlaps or gaps — and offers validation as an **explicit,
> on-demand** call plus a pre-flight before send-to-air ([FR-SCH-2/9](../../requirements/05-functional-requirements.md#scheduling)).

| Entity | Key fields | Store |
|--------|-----------|-------|
| **Schedule** | id, channelId, broadcastDate, timezone, state (draft/validated/sending/sent/failed) | Relational |
| **ScheduleItem** | id, scheduleId, **parentItemId?** (live sub-schedule), seq, **start**, duration, **fixed**, itemType (media/live/title/filler/…), assetId?/renditionKind, **mediaIn/mediaOut?**, **mediaTitle?/categoryId/categoryTitle?** (overridable), episode?, description (control-room notes), **repeat**, **featured**, **webTitle?/webSummary?/webDescription?** (this airing's web overrides, EP-37.10), secondaryEvents (logo/audio) | Relational |
| **RightsWindow** | id, assetId/category, validFrom, validTo, territory | Relational |
| **ExportProfile** | id, channelId, name, format (mcrlist/…), destination (a name on HSM's allow-list), pathRewrite ([§13b](#13b-as-built--ep-3110-export-profiles)) | Relational |
| **ExportRecord** | id (HSM's id for the export too), scheduleId and its version, the profile's terms as they were, state (sending/sent/failed), error, who sent it ([§13f](#13f-as-built--ep-317-send-to-air-)) | Relational |

### 3.1 Schedule state

```mermaid
stateDiagram-v2
    [*] --> Draft
    Draft --> Validated: passes gaps/overlaps/rights/availability
    Validated --> Draft: edited
    Validated --> Sending: send-to-air
    Sending --> Sent: HSM playout.export.completed
    Sending --> Failed: export error
    Failed --> Validated: validated again
    Failed --> Sending: sent again
    Failed --> Sent: HSM delivered it after all
    Sent --> Sending: sent again
    Sending --> Draft: edited
    Sent --> Draft: edited
    Failed --> Draft: edited
```

**An edit always makes a draft** (EP-31.7): what was validated, or sent, is no longer what the
schedule says. The control room keeps the list it was sent until the schedule is validated and sent
again. An edit while a sending is under way does not stop it, and how it ends then changes its
ExportRecord, not the schedule.

## 4. Public API

> **Contracts:** REST → [OpenAPI stub](../openapi/scheduling.yaml) · events → [payload schemas](../schemas/).

| Method | Path | Purpose | Authz |
|--------|------|---------|-------|
| `GET/POST/PATCH` | `/schedules`, `/schedules/{id}/items` | Program-table CRUD (reel items). | `schedule:read`/`schedule:write` |
| `POST` | `/schedules/{id}/copy` | **Copy a time-range (or whole day) to another date** at a target offset; `mode=merge\|overwrite` ([FR-SCH-13](../../requirements/05-functional-requirements.md#scheduling)). | `schedule:write` |
| `POST` | `/schedules/{id}/validate` | **On-demand** validation (gaps/overlaps/**fixed anchors**/rights/availability) — advisory; writes are **not** gated by it. | `schedule:write` |
| `POST` | `/schedules/{id}/send-to-air` | Serialize playlist + trigger HSM delivery ([§13f](#13f-as-built--ep-317-send-to-air-)). | `schedule:send` |
| `GET` | `/schedules/{id}/exports` | Each time it was sent, and how that ended. | `schedule:read` |
| `GET/PUT/DELETE` | `/settings/scheduling[/{key}]` | What the channel's playout is: its picture format, its audio outputs. | `config:read` / `config:admin` |
| `GET/POST/PUT/DELETE` | `/export-profiles[/{id}]` | Format + destination + path-rewrite config per channel ([§13b](#13b-as-built--ep-3110-export-profiles)). | read `schedule:read`; write `schedule:admin` |

## 5. Messaging

- **Emits:** `schedule.updated` (scheduleId, items — to Integration/EPG + WebSocket),
  `schedule.validated`, `schedule.sent-to-air` (an announcement: HSM is asked by the signed request
  of §13f, because a day's playlist is larger than a broker message may be).
- **Consumes:** `asset.approved` (becomes schedulable), `asset.expired` (approval lapsed → **no
  longer schedulable**; flag affected schedule items for re-review), `asset.deleted` (drop item
  references), `asset.replaced` (WARN on items still naming the old version and carry its rights
  windows — never re-point an item, §6.3), `restore.completed` (a needed rendition is
  back online), `playout.export.completed` (mark Sent), `playout.export.failed` (mark Failed),
  `rundown.ready` (a bulletin from the newsroom; answered with `rundown.placed` or `rundown.refused`,
  [§13h](#13h-as-built--ep-386-the-newsrooms-bulletins)).

See [Messaging §Workflow/scheduling](../04-messaging-and-data.md#workflow--scheduling--people).

## 6. Key flows

### 6.1 Send-to-air

```mermaid
sequenceDiagram
    participant U as Studio
    participant SCH as Scheduling
    participant HSM
    U->>SCH: POST /schedules/{id}/send-to-air
    SCH->>SCH: Validate (approved-only, availability, rights)
    SCH->>HSM: where will each file be, and what is it? (signed)
    SCH->>SCH: Air gate, then serialize playlist (pluggable → MCRList)
    SCH->>SCH: one transaction: → Sending, the record, the request, schedule.sent-to-air
    SCH->>HSM: export request (playlist, files, dest, rewriteRule; signed)
    SCH-->>U: 202, the record
    HSM-->>SCH: playout.export.completed or .failed
    SCH->>SCH: → Sent or Failed
```

The **serializer is pluggable**: a non-Cinegy customer swaps the format implementation behind a
stable interface ([D1](../../01-technical-brief.md#9-resolved-decisions)). The
[MCRList format spec](../../integrations/14-playout-mcrlist-format.md) defines the first target
— playlist→program→block→item, video/audio/VANC timeline groups, AudioMatrix, timecode-vs-
seconds, and the `src_path` population rules HSM's path rewrite must satisfy.

### 6.2 Validation
Before air a schedule is checked for gaps/overlaps, that every item references an **approved**
asset with an **available** rendition (querying HSM location; requesting **restore** if near-
line/offline), and that **rights windows** are satisfied
([FR-SCH-2/3](../../requirements/05-functional-requirements.md#scheduling)).

### 6.3 A new version of scheduled media (EP-27.6)
MAM makes a new version of an asset as a NEW asset id ([mam.md §13t](mam.md)) and announces
`asset.replaced(oldId,newId)`. Decided with the product owner (2026-11-06):

- **Reels are never re-pointed automatically.** The approval record keeps `replacedById` (the same
  consumer, the same transaction as its seen-mark, set once), and validation reports every item
  still naming the old asset as `superseded` — a WARNING that names the new version: the old media
  is still what it was and its own approval is judged as ever, so a reel airing it is not invalid.
  The operator re-points the item, by hand, as any edit (the new version needs its own approval
  before it validates clean).
- **The old asset's own rights windows are carried** to the new version — each copied as a new
  window (new id, version 1, `createdBy: scheduling`), audited `rights-window.copied` with a
  `service` actor, in the transaction that applies the event, so a redelivery copies nothing.
  Without it the new media would be governed by its category's windows, or by none — looser than
  the licence. A category's windows are the category's and are not copied; the old asset keeps its
  own.

## 7. Dependencies

- **MAM** (approved assets + rendition refs), **HSM** (availability, restore, export),
  **Integration** (EPG publish), **broker**.

## 8. Scaling & performance

- **Moderate load, channel-partitioned.** CRUD + validation are light; the heavy work
  (byte copy) is HSM's. Serialization of a 2-hour playlist is milliseconds; the
  [<10 min export target](../../requirements/06-non-functional-requirements.md#performance) is
  bound by HSM's copy, not Scheduling.
- Node/NestJS fits; XML serialization via `xmlbuilder2` is CPU-trivial at these sizes.

## 9. Failure modes & degradation

| Failure | Effect | Mitigation |
|---------|--------|-----------|
| Scheduling down | No schedule edits/sends | HA; **playout already sent keeps airing** (external playout owns on-air). |
| Needed rendition offline | Validation blocks send | Request restore; surface ETA; pre-restore near-air media. |
| Export fails at HSM | Schedule not delivered | Retry; `Failed` state + alert; last good playlist remains on the playout host. |
| HSM away as a schedule is sent | The playlist waits in Scheduling | Asked again every 10 s with the same id; after 10 minutes `Failed` + alert ([§13f](#13f-as-built--ep-317-send-to-air-)). |
| Wrong path rewrite | Playout can't resolve media | Validate rewrite against destination before completing (with HSM). |

## 10. Security & data sensitivity

- `send-to-air` is a **privileged, audited** action (it puts content on air).
- **Approved-only** guard enforced at serialization — an unapproved, **expired**, or rejected
  asset can never be referenced in an exported playlist; approval that lapses between scheduling
  and send-to-air blocks the affected item at export
  ([FR-SCH-3](../../requirements/05-functional-requirements.md#scheduling),
  [FR-SCH-5a](../../requirements/05-functional-requirements.md#scheduling)).
- Export destinations are allow-listed per channel.

## 11. Configuration

Per-channel time zone + local calendar; export profiles (format, destination, path-rewrite
rule); rights-window sources; validation strictness; which serializer plug-in is active.

## 12. Observability

- **Metrics:** schedules validated/sent, validation failures by cause, export duration
  (with HSM), restore-triggered-by-schedule count, time-to-air.
- **Logs:** send-to-air actions (actor, schedule, destination); validation results.
- **Traces:** send-to-air correlation id spanning Scheduling→HSM→control room.

## 13. Implementation notes

- **Node.js + NestJS**; the playlist serializer is a **strategy interface**
  (`PlaylistSerializer`) with an `McrListSerializer` first implementation using
  `xmlbuilder2`/`fast-xml-parser`. Round-trip GUID/timecode fidelity per the format spec.
- Keep the serializer pure/deterministic and unit-tested against real Cinegy samples.

## 13a. As built (EP-18 v0)

`apps/scheduling` — built on bare Fastify, and since ADR-0014 (#736) a NestJS module on
`@atlas/service-nest`: `SchedulingApi` resolves the caller before any body is read, and the
schedules, rights-windows and export-profiles controllers serve the stub's operations (all but
`sendToAir`, which is EP-31.7), held to [`scheduling.yaml`](../openapi/scheduling.yaml) by a test. The reel model is
data-model §3 to the field; the OpenAPI stub's `ScheduleItem` had been a placeholder and is
rewritten. The write path is thin as §3.4 says: a save with an overlap is stored, and a test says
so. `PUT /schedules/{id}/items` is the editor's save (the whole reel, as given); items are indexed
columns with `start`/`end` materialized (§3.6). Every write emits `schedule.updated` and an
`audit.recorded` delta in one transaction. v1 (validation, the guard, MCRList, send-to-air) is EP-31.

**EP-31, first slice: validation.** `POST /schedules/{id}/validate` (`schedule:write`) checks the
reel **as stored** and answers a report — advisory, never a gate on save. Five validators
(`validation.ts`, pure): **overlap** and **anchor** (critical — the latter when the item run into is
`fixed`), **gap** (a warning: a filler may take it at playout; a gap inside a live item is the
studio's and is not reported), **approval** (critical — the media is not approved in this channel)
and **expiry** (critical — the approval lapses before the item *finishes airing*: judged at air
time, not now). Rights windows and rendition availability are **not checked yet** and every report
says so in `unchecked` (no rights windows exist; availability is HSM's, EP-14). Messages give times
in the schedule's zone. A run with no critical issue moves a `draft` to `validated`; a run with one
moves a `validated` schedule back (an approval can lapse with no edit), and **any edit** makes it a
draft again (§3.1). A state change is a write — version, `schedule.updated`, the `audit.recorded`
delta with action `schedule.validated` — made by compare-and-set on the version validated, so an
edit in between is a 409. Every run emits `schedule.validated` with its issues and version.

**What approval means here is Scheduling's own record** (`approvals.ts`), kept from MAM's
lifecycle as §5 says rather than asked of MAM at validation time: one durable over
`atlas.*.asset.*` (one cursor, so the stream's order is the order applied; other asset events are
acked and ignored), each message applied with its seen-mark in one transaction, the record read
`FOR UPDATE` through the transaction. The approval STATE (approved/rejected/expired/deleted) and the
EXPIRY carry the time MAM stated each, and a fact older than the one held is ignored — so a
redelivered `asset.approved` still lands its verdict without undoing a newer expiry. The expiry
reaches Scheduling from `asset.approved` and from `asset.updated`, which now carries `expiresAt`
when it names it (it named the field without the value). The stream keeps everything, so a new
deployment backfills from history. The record is a read model of facts MAM already audited, and is
not audited again. Not done in this slice: flagging items on `asset.expired` (validation computes
it instead), `asset.replaced` (since EP-27.6, §6.3), rights windows, availability, the approved-only
guard at serialization and send-to-air — the last two correctness-critical (§5.7), with MCRList.
**EP-31, second slice: rights windows** (`rights.ts`, `/rights-windows`). A window licenses the
channel to air ONE asset or ONE category between `validFrom` and `validTo`; it is permissive, and
the rule validation holds a reel to is: an item is governed by its **asset's** windows if the asset
has any, otherwise by its **category's** (the item's `categoryId`, as scheduled), otherwise it is
**not rights-managed** and nothing is reported — own productions need no licence, and refusing
everything without one would turn every channel's first validation red. A governed item must lie
**wholly inside one** window (`rights`, critical); the asset's own windows override its category's,
so a longer category licence does not rescue an asset licensed more narrowly. `territory` is
recorded and **not evaluated** — a channel carries no territory yet. Authority is the asset's
`rights` field group (authorization-model.md §9, the Librarian's grant): `asset:read` /
`asset:write` with `fieldGroup: 'rights'`, strict, so a writer narrowed to a category subtree is
refused (Scheduling knows a category id, not its path — MTS's reasoning). Create, a PUT that
replaces the terms and a DELETE, both compare-and-set on `version`; every write is an
`audit.recorded` (`rights-window`) in its transaction, and the log reads that history under the
same `asset:read`/`rights` (logging `visibility.ts` — under the default it was
`rights-window:read`, which nothing grants). `unchecked` is now `availability` alone. **Studio:**
the Schedule panel's **Rights** view (revealed by `asset:read` on the rights group; create by
`asset:write` on it) lists the channel's windows and creates one; a window opens as an editor tab
where its terms are changed or it is removed — both over the version read, a 409 offering a reload
and never re-sending. Times are entered in the browser's zone and sent as instants. Nothing
announces a window's change live (its one event is its audit record), so the list refreshes on
open and on Refresh.

**EP-31: copy a range** (`copy.ts`, `POST /schedules/{id}/copy`; data-model §3.7, FR-SCH-13). The
top-level items that **start** in `[from, to)` of the source — the whole reel without a range — are
copied with their sub-schedules, shifted so the range's start lands at `at`, with new ids, onto a
target schedule of the same channel (or the source itself). `merge` adds them; `overwrite` first
removes the target's top-level items that **start** in the destination range — the selection's own
rule, so what an overwrite clears is what the same copy would have taken. Nothing is cut at an edge:
an item crossing one is judged by its start, and an overlap the copy leaves is `/validate`'s to
name. Anchors, overrides, in/out points and notes travel; the media is the same media — a placement,
so an airing. `seq` is renumbered over the merged reel (at a tie, what was there first). One write on
the target: a compare-and-set on the `targetVersion` the caller read (an overwrite over a reel
someone else has since edited would remove items they never saw — a 409, reload), the reel replaced,
`schedule.updated`, and an `audit.recorded` with action `schedule.copied` whose delta is the reel
before and after plus `copiedFrom` (source, range, landing, mode). `schedule:read` on the source,
`schedule:write` on the target, both the caller's channel. **Studio:** the editor's *Copy to another
day…* — wall-clock times in the schedule's zone (a range ending before it starts runs past midnight,
since a broadcast day need not end at 00:00), the target day found by date or made in the same zone,
the stored reel only (disabled with unsaved edits), and a 409 that says the target changed.

**EP-31, third slice: availability** (`availability.ts`). HSM is the record of where a file's
bytes are, so validation ASKS it rather than keeping a copy that could lag: one
`POST /internal/v1/availability` per run (batches of 1000), naming each distinct (asset, rendition)
the reel airs — the item's `renditionKind`, else `broadcast`. An item fails (`availability`,
critical) when that rendition is not in storage, is another channel's file, is quarantined or
missing, is being restored, or is on `near-line`/`offline`. HSM restores what a schedule airs by
itself as air nears (EP-36.4, [hsm.md §13d](hsm.md)); until it is online the item still fails, and the
message says so. Someone who cannot wait asks HSM for the restore. The call is a signed internal request
(ADR-0008) with a key from `hsm-read-keys`, which HSM accepts on that read-only route alone
(ADR-0009, widened again — chosen by the product owner over a read model kept from HSM's events, so
the answer is never stale). The request names no channel; the answer carries each file's, and
Scheduling holds it to the schedule's. HSM away, or no key configured, is not a verdict: the
validator does not run and `unchecked` says `availability`, the cause in the log. `unchecked` is
otherwise empty.

Studio's schedule editor has a **Validate** button (the stored reel only — disabled with unsaved
edits), the report above the reel, each issue flagged on its row, and the report hidden once the
version on screen moves past it.

## 13b. As built — EP-31.10 export profiles

**Decided 2026-12-06** (product owner): a profile's `destination` is a **name** on a
deployment-level allow-list that **HSM owns**, and its path rewrite is `{ playoutRoot, pathStyle }`.

- **The registry** — `/export-profiles` ([scheduling.yaml](../openapi/scheduling.yaml) 0.2.0): a
  profile is `{ name, format, destination, pathRewrite }` per channel (`export_profiles`, both
  adapters, one conformance suite). `name` is unique in the channel (409); `format` is Tier 0
  (`mcrlist` — the serializer EP-31.6 builds). Read under `schedule:read` — whoever sends a schedule
  to air picks one — and written under `schedule:admin`. CAS on `version`; every write audited
  (`export-profile`) in its transaction.
- **The destination** is never a path in Scheduling. HSM keeps the allow-list as its deployment
  setting `export.destinations` ([hsm.md §13b](hsm.md#13b-as-built--ep-3110-the-export-allow-list)):
  a name, the directory HSM copies into, and the channels that may use it. At **every save**
  Scheduling asks HSM — `GET /internal/v1/export-destinations`, signed with the same READ key as
  availability — and refuses (422) a name that is not on the list for the profile's channel. Not on
  the list and another channel's read the same, so the caller learns nothing of other channels. HSM
  away, or no read key configured, is a **503**: a profile naming a destination nobody checked is
  not saved (unlike validation, where HSM away is `unchecked` — a validation report is advisory; a
  profile is what send-to-air will trust).
- **The path rewrite** is the playout host's view of the destination's root and whose separator
  joins it to a file's path under it — nothing evaluated. `windows`: a share (`\\host\share[\dir]`)
  or a drive (`D:\dir`); `posix`: an absolute path. No `.`/`..` segment, no trailing separator,
  at most 260 characters, refused at the wire. HSM applies it to each file, because HSM decides where
  the file goes (EP-31.8 ◆, [hsm.md §13e](hsm.md)); that the files are there is checked by HSM too (hsm.md §13g).

Studio's screens for the profiles and for sending are §13g.

## 13c. As built — EP-39.4, live items announced for recording

`schedule.updated` carries the schedule's `version` and its top-level live items
(`liveItems: [{ itemId, start, end }]`) as they are after every write — the whole set, an empty list
when none is left — so RIM's schedule-following recorders capture what airs live
([rim.md](rim.md)). Every write builds the event from the reel it leaves behind.

Since EP-37.8 it also carries the broadcast day (`broadcastDate`, `timezone`) and the schedule's
PROGRAMMES (`items`): every top-level media and live item in reel order, with its times, `live`,
media id, title, category, episode and `featured`. Titles, fillers, breaks and a live item's
sub-schedule are left out. Integration keeps these for the EPG and the schedule feeds; the product
owner decided on 2026-12-08 that events carry the EPG's data ([integration-feeds
§13.9](integration-feeds.md)).

## 13d. As built — EP-24.8 / EP-31.5, the air gate ◆

"Only approved, unexpired media reach air." Validation (§6.2) ADVISES; `airGate(items, approvals)`
(`air-gate.ts`) REFUSES. It is the one function every export must pass before a byte is serialized or
a file sent. Decided with the product owner 2026-12-10: the guard was built first and is **wired by
send-to-air** (§13f), which stops on `allowed: false`. The guard is FAIL-CLOSED where validation
informs:

- **Every item that carries media** is judged, top-level and inside a live item's sub-schedule
  alike, because a clip in a live show airs as surely as a programme does.
- **Media Scheduling has heard nothing of** counts as unapproved (`unknown`), never as fine. Every
  state but `approved` blocks.
- **The approval must hold until the item FINISHES airing.** It is judged at air time, as
  validation judges it, so an approval lapsing mid-item blocks the item. An approval expiring
  exactly at the item's end holds.
- **An expiry that cannot be read as a time blocks** (`expiry-unreadable`): a guard that cannot
  judge refuses.
- **Superseded media** is judged on its own approval, as ever. Nothing re-points an item but an
  operator (§13, EP-27.6).
- **The gate answers for the whole reel.** One blocked item blocks the export, and every blocked
  item is named in air order (item, media, reason, state, expiry, times), so the operator fixes them
  in one pass.

What it trusts is the approvals Scheduling HOLDS, kept from MAM's lifecycle events (the data
validation reads). A verdict MAM made seconds ago may not have arrived yet. Send-to-air runs the
gate immediately before it serializes, which narrows that window to the broker's lag; the residual
window is a point for the paired review. ◆ Correctness-critical: two reviewers and pairing.

## 13e. As built — EP-31.6, the playlist serializer ◆

`PlaylistSerializer` (`playlist.ts`) is the strategy §6.1 asks for: one per export format, listed in
`serializers.ts`, where a format without a serializer does not compile. `McrListSerializer`
(`mcrlist.ts`, `xmlbuilder2`) is the first. It is pure: the reel, HSM's word on each file, the
channel's format and the schedule's GUIDs go in, and the playlist's text comes out. The rules, and
which of them a real playlist proves, are [the format spec's §5](../../integrations/14-playout-mcrlist-format.md#5-generation-rules--validation).

- **It refuses, whole.** A playlist airs unattended, so what cannot be stated exactly is a
  `PlaylistRefusal` naming every item at fault at once, and no playlist exists: a live item, no file,
  a file never measured, a frame rate that is not 25 or 50, in/out points outside the file, an
  overlap, an item that plays longer than its slot.
- **A reel with a live item cannot be sent yet.** Neither the sample nor Cinegy's published format
  shows what a live item contains. One real playlist with a live item in it settles this.
- **What each file is** comes from HSM's ledger, where MTS now records the picture's size, aspect,
  rate and scan and the audio tracks of every rendition it writes ([mts.md](mts.md)). A rendition
  made before that carries only its length and rate, and must be transcoded again.
- **Approval is not judged here.** The air gate (§13d) runs first.

**Not here:** the paths and the copy ([hsm.md §13e and §13f](hsm.md)), and the route that calls it
(§13f). ◆ Correctness-critical: two reviewers and pairing.

## 13f. As built — EP-31.7, send-to-air ◆

`POST /schedules/{id}/send-to-air` `{ profileId, version }`, under `schedule:send`, a permission the
scheduler's role does not include. It answers 202 with the ExportRecord; HSM's half is
[hsm.md §13f](hsm.md).

**Nothing exists until everything has said yes.** In this order, and any refusal names every item at
fault and stores nothing:

1. The schedule is at the version named, and is `validated`, `sent` or `failed`. A draft is refused:
   validate it.
2. The channel's `playout.tvFormat` is set (`settings.ts`). It has no default, because a list in the
   wrong format plays wrongly. `playout.audioOutputs` defaults to 8.
3. The reel validates again with no critical issue. HSM away is a 503 here, where validation alone
   says `unchecked`.
4. HSM says where each file will be on the playout host, and what was measured of it (`playout.ts`).
5. The air gate (§13d), on approvals read at that moment.
6. The serializer (§13e).

**Then one transaction**: the schedule moves to `sending`, over the version named; the record is
made, with the whole request HSM will be asked to carry out; `schedule.sent-to-air`,
`schedule.updated` and the audit record go to the outbox. Only after it is HSM asked.

- **Handing over.** Usually within the request. If HSM cannot be reached, a loop on every replica asks
  again each 10 s, from what was stored and with the same id, which HSM takes once however often it is
  asked. After 10 minutes the sending has failed. A refusal (4xx) fails it at once, except a 401, which
  is this deployment's keys and may yet be put right. Both raise a critical alert
  (`send-to-air-failed`), because HSM never had the export to raise its own.
- **The end** is HSM's to say. `playout.export.completed` makes the record `sent` and `.failed` makes it
  `failed`, each seen once. The schedule follows only while it is still at the version the sending left
  it at. A delivery is final; a failure is not, since HSM may deliver what Scheduling gave up on.
- **Sent again**, a schedule is the same playlist to the playout: its GUIDs are minted once and kept
  (`playlist_guids`), and the file is named `<channel>-<broadcast date>.MCRlist`.
- **Every edit is now a compare-and-set** on the version it was made from. Two people saving one
  schedule at the same moment both used to succeed, the second over the first; one is now a 409,
  "reload it". Send-to-air needs it: what airs is the reel its version names.

**Who may see it.** The export profiles' history, HSM's `playout-export` history and the
`playout.export.*` events, in the log and live, take `schedule:read`. Under the default rule they took
permissions nobody holds.

**Metrics** — `atlas_scheduling_hand_overs_total{outcome}`, `atlas_scheduling_playout_events_total{type,outcome}`.
**Secret** — `hsm-export-keys`, held by HSM and Scheduling. Without it send-to-air is a 503.

**Proven** by Scheduling and HSM run together in one process, with real files
(`test/control-room.test.ts`): every path the playlist names opens, and holds the bytes approved. **Not
proven:** a real network share, and Cinegy itself loading the result.

**For the paired review:** the window between the air gate and the playout, since an approval withdrawn
after the send does not recall the list; `settleExport`, which decides whose end a schedule follows;
that a file replaced in HSM between steps 4 and the copy is refused by HSM, by its hash.

## 13g. As built — EP-31.11 and EP-31.12, send-to-air in Studio

A section of the schedule editor, above the reel. It decides nothing: every rule is this service's.

- **Sending** (`schedule:send`). The person sees where the profile leads before asking, and confirms
  once. With several profiles and none used yet, none is preselected. While it cannot be sent (unsaved
  edits, a draft, a sending under way), the section says which. It sends the version on screen.
- **A refusal** is read from the 409's `details` (`issues`, `problems` or `blocked`), not from its
  message, which is cut short after a few items. Each item is listed and marked on its row, until the
  reel is edited or read anew. A stale version is read again on its own, and the person is told why
  nothing was sent.
- **The sendings** (`schedule:read`): the last one, earlier ones on request, each with its end and its
  reason. HSM names films by id; Studio puts the reel's titles in their place.
- **What the control room has.** A schedule edited after it was sent is no longer what will air, and
  the section says so until it is sent again. `scheduleVersion` on the sending is what tells.
- **The end arrives twice**: `playout.export.*` names the sending, `schedule.updated` moves the
  schedule. The editor needs the first, because a schedule edited since does not move. A list read just
  before this service heard the end cannot undo what Studio has already shown.

A live update now refreshes the editor in place. It never replaces unsaved edits, or a newer version
with an older one. A save that loses to someone else's says so and keeps the edits.

**The export profiles** (EP-31.12) are a leaf of the Schedule panel, for `schedule:admin`.

- **The path style is not asked for.** An absolute path of one style is never one of the other, so the
  root says which it is. The form shows the folder the playout will open instead, the channel's own
  under the root ([hsm.md §13e](hsm.md)).
- **The destinations cannot be listed.** No API tells a channel which names on HSM's list are its own,
  so the form offers those its other profiles use, and the save, which asks HSM, refuses the rest.
- **An edit is over the version it was read at**, whatever a refresh has brought to the list since. A
  profile someone else changed must be read again before it can be saved.
- **No event announces a profile.** An open schedule reads them again when one is written in the same
  Studio, and otherwise when it is opened.

## 13h. As built — EP-38.6, the newsroom's bulletins

`rundown.ready` puts a bulletin into the schedule of its broadcast day (`rundowns.ts`,
[newsroom §6.1](newsroom.md#61-rundown-to-air)).

- **One live item under the rundown's id**, at a fixed start, titled as the rundown, with the clips as
  its sub-schedule ([data-model §3.5](../data-model.md#35-live-items--sub-schedules)). A clip carries its
  story's slug as its title and plays whole frames within its marks, at 25 to the second. An item that it
  overlaps is not refused: like any edit, the schedule is a draft again and validation names it.
- **Handed over again, it is replaced.** The clips that are the same keep their ids, and the item keeps
  what the control room wrote on it: category, episode, description, flags and web texts. A hand-off that
  changes nothing leaves the schedule as it is, validated if it was. For another day, the bulletin leaves
  the one it was in, in the same transaction.
- **Refused** when there is no schedule for the day, or while that day, or the one the bulletin would
  have to leave, is being sent or was sent. Nothing is changed then.
- **The newest hand-off stands.** `schedule_rundowns` keeps the version last dealt with, so an older one
  that is delivered late is passed over.
- **No grant of Scheduling is asked for.** Who may hand a bulletin over is Newsroom's to enforce
  (`news:send`), and the schedule's history names them (`schedule.rundown-placed`).
- **Copied to another day**, a bulletin is a live item like any other: the copy has its own id, and no
  rundown follows it.

**An item's id belongs to its schedule.** A save that gives an item an id that is used in another schedule
is now a `409` and writes nothing. The id used to be taken over from the other one.

## 14. Open questions / future

- Additional serializers (other playout vendors) and a conformance test suite per format.
- Secondary-event modelling depth (logo/DVE/audio-swap events) vs. leaving to playout.
- Live/as-run reconciliation import from playout (Post-v1.0).

---
_Related: [HSM](hsm.md) · [MAM](mam.md) · [Integration / Feeds](integration-feeds.md) ·
[MCRList format](../../integrations/14-playout-mcrlist-format.md)._

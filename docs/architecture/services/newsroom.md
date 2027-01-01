# Newsroom — Service Specification

> Multimedia newsroom workflow: rundowns, stories, scripts, and media association. Summary card:
> [Service Catalog §Newsroom](../03-service-catalog.md#newsroom). Template:
> [services/README](README.md#spec-template).

## 1. Purpose & boundaries

Newsroom is the **editorial front end for news production**: journalists build **rundowns**
(the ordered running order of a bulletin), write **stories** and **scripts** that reference
media assets, ingest wires/feeds, collaborate in real time, and hand a finished rundown to
[Scheduling](scheduling.md) for air. It is **feature-critical for news customers and optional
for others** — a bounded, self-contained domain that reuses the platform's media, search, and
messaging.

**In scope:** rundowns, stories, scripts with media references; assignment + status; wire/feed
intake (via [Integration](integration-feeds.md)); collaborative editing; handoff to Scheduling;
a MOS-style integration surface for newsroom/playout devices.

**Out of scope:** the asset store ([MAM](mam.md)); the program table + send-to-air
([Scheduling](scheduling.md)); the editor renders ([MTS](mts.md)); general chat/tasks
([Notifications](notifications.md)).

## 2. Requirements covered

- [FR-NRC-1…3](../../requirements/05-functional-requirements.md#newsroom) — rundowns/stories/
  scripts with media references; assignment + status tracking; MOS-style device integration
  (Could/Post).
- Consumes classification/people from MAM to find assets; produces rundowns Scheduling can air.
- NFR: real-time collaboration via [WebSocket](websocket.md)
  ([NFR-PERF-3](../../requirements/06-non-functional-requirements.md#performance)).

## 3. Domain model

> Refined 2026-12-31 for EP-38. The decisions marked *decided* are the product owner's.

| Entity | Key fields | Store |
|--------|-----------|-------|
| **Rundown** | id, channelId, title, date, slotStart, plannedSec, state, orderedStoryIds[], templateId?, handoff?, version | Relational |
| **Story** | id, channelId, rundownId?, slug, title?, status, assignee?, assignedRole?, dueAt?, estDurationSec?, wireId?, embargoUntil?, version | Relational |
| **Script** | storyId, channelId, orderedParagraphIds[], version | Relational |
| **Paragraph** | id, storyId, channelId, kind (`read` / `clip` / `note`), text, presenterId?, mediaRef? (assetId, inSec, outSec), version | Relational, one row each |
| **WireItem** | id, channelId, source (feedId), sourceName?, itemId?, receivedAt, publishedAt?, headline, body?, language?, urgency?, embargoUntil?, usedInStoryId?, version | Relational |
| **RundownTemplate** | id, channelId, name, slot (local time), plannedSec, standing stories[] | Relational |
| **MediaState** | assetId, channelId, verdict, expiresAt?, durationSec? — a copy of what MAM announces | Relational |

- **A script is a list of paragraphs**, each a row with its own version. That is what lets two people
  write one script (§6.2). There is no document store in the data plane (ADR-0005), and none is needed:
  a paragraph is structured text, never HTML.
- **A story is in at most one rundown.** It may be in none, and be placed later.
- **Assignment** is on the story: one person, with a role and a due time. Who was assigned before is in
  the change history.

### 3.1 Story status

```mermaid
stateDiagram-v2
    [*] --> Assigned
    Assigned --> Writing
    Writing --> Review
    Review --> Ready: news.approve
    Review --> Writing: changes, with a reason
    Ready --> Writing: reopened, with a reason
    Ready --> OnAir: the rundown is on air
    OnAir --> [*]
```

- *Decided 2026-12-31:* passing a story from Review to Ready takes **`news:approve`**, which writers do
  not hold. Everything else takes `news:write`. Reopening a Ready story is a change to what was
  approved, so it takes a reason and the story has to be approved again.
- **The script of a Ready story is closed.** A correction reopens it. Otherwise what airs would not be
  what was approved. For the same reason, whoever passes a story to Ready says which version of its
  script they read, and a script changed since is a `409`.

### 3.2 Rundown state

`draft → ready → onair → done`.

- **Ready** is the hand-off (§6.1): every story in it is Ready, and `news:send` sent it to Scheduling.
- **On air** and **done** follow the clock, from the slot's start and end as Scheduling placed it. The
  rundown's stories go on air with it.
- **A ready rundown can still change** until it is on air. It then says that Scheduling has an older
  version, and handing it over again replaces what was placed.

## 4. Public API

> **Contracts:** REST → [OpenAPI stub](../openapi/newsroom.yaml) · events → [payload schemas](../schemas/).

| Method | Path | Purpose | Authz |
|--------|------|---------|-------|
| `GET/POST` | `/rundowns` | The channel's rundowns by date; create one, from a template or empty. | `news:read` / `news:write` |
| `GET/PATCH/DELETE` | `/rundowns/{id}` | One rundown with its stories and timing; edit; delete a draft. | `news:read` / `news:write` |
| `PATCH` | `/rundowns/{id}/order` | The running order: every story id, once. Also places and removes stories. | `news:write` |
| `POST` | `/rundowns/{id}/handoff` | Send the rundown to Scheduling. | `news:send` |
| `GET/POST` | `/stories` | By rundown, assignee, status, or in no rundown; create. | `news:read` / `news:write` |
| `GET/PATCH/DELETE` | `/stories/{id}` | One story; edit and assign; delete one that has not aired. | `news:read` / `news:write` |
| `POST` | `/stories/{id}/status` | Move a story along (§3.1). | `news:write`; to Ready `news:approve` |
| `GET` | `/scripts/{storyId}` | The script: its paragraphs, its timing, and who is in it. | `news:read` |
| `POST/PATCH/DELETE` | `/scripts/{storyId}/paragraphs[/{id}]` | Add, change, move or remove one paragraph (§6.2). | `news:write` |
| `POST` | `/scripts/{storyId}/presence` | "I am here", and in which paragraph; answers who else is. | `news:read` |
| `GET/PUT/DELETE` | `/settings/newsroom[/{key}]` | The reading speed (§6.4). | `config:read` / `config:admin` |
| `GET` | `/wires`, `/wires/{id}` | Incoming wire items, newest first, by source and text. | `news:read` |
| `POST` | `/wires/{id}/promote` | Make a story from a wire item. | `news:write` |
| `GET/POST/PUT/DELETE` | `/rundown-templates[/{id}]` | The channel's templates. | `news:read` / `config:admin` |

Every write is a compare-and-set on the version that was read; a change made meanwhile is a `409`.

**Permissions** (*decided 2026-12-31*): `news:read`, `news:write`, `news:approve`, `news:send`
([authorization-model §3](../authorization-model.md#3-permissions)). The starter role Journalist /
Editor gains `news:read` and `news:write`. A new starter role, **News producer**, also holds
`news:approve` and `news:send`. No other role changes. An install whose roles predate this adds them
through IAM.

## 5. Messaging

- **Emits:** `story.updated`, `rundown.updated`, `rundown.ready` (the hand-off), and `wire.received`.
  Presence is `live.<channel>.story.presence`: kept by nothing, like progress.
- **Consumes:** `feed.item.received` whose target is a wire, and answers one it cannot keep with
  `feed.item.rejected`; MAM's `asset.*` for §3's MediaState;
  Scheduling's answer to a hand-off, `rundown.placed` or `rundown.refused`.
- **Who receives them:** the socket and the audit log read `story`, `rundown` and `wire` under
  `news:read`, the grant this service enforces.

## 6. Key flows

### 6.1 Rundown to air

*Decided 2026-12-31:* a bulletin is **one live item in the day's schedule, with its clips as the
sub-schedule** ([data-model §3.5](../data-model.md#35-live-items--sub-schedules)).

1. Hand-off refuses a rundown with a story that is not Ready, or with a clip that is not approved, has
   expired or would expire before the slot ends. It names every one of them at once.
2. `rundown.ready` carries what Scheduling needs: the slot, the length, the title, and each clip in
   running order with its in and out points and its offset. Scheduling asks Newsroom for nothing.
3. Scheduling puts the live item into the schedule of that broadcast day under the **rundown's own id**,
   so a second hand-off, or a message delivered twice, replaces it and never adds another. Its times
   are fixed. The schedule goes back to `draft`, as after any edit.
4. Scheduling answers `rundown.placed`, or `rundown.refused` with a reason: no schedule for the day, or
   the day is being sent or was already sent. The rundown shows the answer.

A day with a live item cannot be sent to the control room yet
([scheduling §13e](scheduling.md)): that needs a real playlist with one in it. The air gate checks a
bulletin's clips as it checks every other item.

### 6.2 Two people in one script

*Decided 2026-12-31:* by paragraph, and **nothing is lost silently**. This replaces last-write-wins
per field. True co-typing (CRDT/OT) stays Post-v1.0.

- Each paragraph is saved on its own, with the version it was read at. Changes to two different
  paragraphs both land.
- A save over a paragraph that changed meanwhile is refused with a `409` that carries the paragraph as
  it is now. The writer sees the other text beside their own and decides.
- A saved paragraph is announced as `story.updated`, and an open script is read again. The event names
  the paragraph, never its text.
- **Presence:** an open script says so every 15 seconds and is forgotten after 45. The others see who
  is there and in which paragraph. It is a courtesy, not a lock, and it is held in the database so
  that it does not depend on which replica answers.

### 6.3 Wires

An inbound feed ([Integration](integration-feeds.md)) whose target is a **wire** hands each new item to
Newsroom. An editor promotes one into a story: the headline becomes its slug, the text its first
paragraphs, and the wire keeps the story's id. A wire under embargo says until when, and a story made
from it carries that. One wire makes one story, until that story is deleted. ninjs and NewsML-G2 ([FR-STD-7](../../requirements/05-functional-requirements.md))
are read with ready-made mappings.

### 6.4 Timing

A paragraph that is read takes its words divided by the channel's reading speed, a setting
(`newsroom.readingSpeed`, words per minute, 180 until it is set). A clip takes its out point less its
in point. A story's length is its script's, or the estimate while it has none. The rundown shows its
total against the slot's length.

## 7. Dependencies

- **MAM** (media/search), **Integration** (wires/feeds), **Scheduling** (handoff),
  **WebSocket** (live collab), **relational store**, **broker**.

## 8. Scaling & performance

- **Collaboration-heavy**, modest data volume; scale API replicas; real-time via WebSocket.
- Node fits (IO-bound editorial CRUD + live updates).

## 9. Failure modes & degradation

| Failure | Effect | Mitigation |
|---------|--------|-----------|
| Newsroom down | News production halts (news customers) | HA for news deployments; non-news customers unaffected (optional service). |
| WebSocket down | No live collab | Fall back to polling/refresh; edits still save. |
| Handoff to Scheduling fails | Bulletin not scheduled | Retry; surface error; manual schedule fallback. |

## 10. Security & data sensitivity

- Editorial content can be **embargoed/sensitive** pre-air; access is role-scoped
  (`news:*`) and audited.
- Presenter/contributor names reference the [people register](mam.md) (minimal PII).

## 11. Configuration

Rundown templates + slots per channel; wire sources (an inbound feed of Integration, whose items are
made wires); MOS device endpoints;
assignment/status vocabularies; script formatting/prompter options.

## 12. Observability

- **Metrics:** active rundowns, story status distribution, collab session count, handoff
  success rate, wire intake rate.
- **Logs:** story/rundown transitions, handoffs.
- **Traces:** wire→story→rundown→schedule correlation.

## 13. Implementation notes

- **Node.js + NestJS** ([ADR-0014](../../adr/0014-nestjs-services.md)), with its own Postgres schema and
  a `node:sqlite` double held to one suite. Live collaboration goes over the WebSocket service. MOS
  integration is a protocol adapter (Post-v1.0).

### 13a. As built — EP-38.1: the service, rundowns and stories

[`apps/newsroom`](../../../apps/newsroom/), behind the gateway under `/rundowns`, `/rundown-templates`,
`/stories`, `/scripts` and `/wires`. The first and third are served; the rest is settled in the
[stub](../openapi/newsroom.yaml) and marked there with its story.

- **The order and the stories say the same.** A rundown's `orderedStoryIds` is the running order and a
  story's `rundownId` names its rundown. Both are written in one transaction, whichever way a story
  comes in or leaves: `PATCH …/order` (the whole order as it should be), a story made in a rundown, a
  story or a rundown deleted. A story in another rundown is a `409` that names it, not a move.
- **Two kinds of version.** The one the caller read is theirs: a `409`, with the current version in
  `details`. A row the service read on the side (the rundown a new story goes to the end of, a story an
  order brings in) can move too, and that is nobody's mistake: the operation is read again and repeated,
  five times at most. So two people adding a story to one rundown at once both succeed.
- **A save that changes nothing** writes nothing: no version, no event, no audit record.
- **A deletion is a revision.** `rundown.updated` and `story.updated` carry `deleted`, and the audit
  record holds every field as it was. Only a draft rundown can be deleted; its stories stay, in none.
- **A slot belongs to its broadcast day**, give or take the time zone and a day that starts late: from
  14 hours before the date's midnight UTC to 48 after it. Outside that it is a `422`, since a slot left
  on last week's date would be handed to the wrong day's schedule.
- **Timing** counts the stories that have a length and says how many have none, so that a bulletin does
  not seem to fit because half of it is unknown.
- **Text is found without SQL's case rules.** The lowered slug and title are a column of their own,
  because the two databases lower letters past ASCII differently.

### 13b. As built — EP-38.2: status and assignment

- **The moves are a table** (`MOVES` in [`story.ts`](../../../apps/newsroom/src/story.ts)): what §3.1
  draws and nothing else. A move that is not in it is a `409`. `onair` cannot be asked for: a story goes
  on air with its rundown.
- **`news:approve` passes a story to Ready, and only that.** It does not include writing, and writing
  does not include it.
- **Going back takes a reason**, kept on the story as `statusReason` while it is Writing and dropped when
  it is reviewed again. The history has them all.
- **A story is given to someone who may write it.** Newsroom reads the person's policy from IAM, as it
  does a caller's. An id nobody has, a person of another channel and one without `news:write` get one
  answer, a `422` that does not say which.
- **The role goes with the person**: `assignedRole` without an `assignee` is a `422`, and taking the
  person off takes the role off. When it is due stays.
- **They are told in their inbox** ([notifications §13e](notifications.md)): `story.assigned` when it is
  given to them, `story.returned` with the reason when it comes back. Nobody is told what they did
  themselves. Both can be turned off by the person and reworded by the channel.
- **Roles.** Journalist / Editor holds `news:read` and `news:write`; the new News producer holds all
  four. Seeding never changes a role that is there, so an install made before this gives journalists
  their two permissions in Admin › Roles ([deployment guide §12](../../operations/deployment-guide.md)).

### 13c. As built — EP-38.3: scripts

- **Three versions, each for one thing.** A paragraph's is its writer's compare-and-set. The script's
  goes up with every change of any paragraph, and is what its history counts by and what an approval
  names. The story's does not move when its script is written, so that whoever edits the title or the
  assignee is not refused because somebody is typing.
- **A `409` on a paragraph carries the paragraph as it is now** in `details.current`. A paragraph that
  was removed meanwhile is a `404`.
- **Writes of one script wait for each other.** The order is one row, written over the version it was
  read at, and a write that lost that race is read again and repeated, five times at most. Two people
  adding a paragraph in one place both succeed.
- **An approval and a save cannot both land.** A save holds the story as it was read, and passing a
  story to Ready holds the script. Whichever is second is looked at again: the save finds the script
  closed, or the approval finds a script nobody approved.
- **Moving a paragraph leaves its version**, so whoever is writing in it still saves.
- **What goes with the kind.** A presenter is on a `read` paragraph and media on a `clip`; they go when
  the kind changes. A clip may be without media until it is chosen. `note` is never timed.
- **Words are counted by Unicode's rules**, not by spaces, so that Persian, Arabic and languages
  without spaces are timed too. The count is kept with the paragraph and the seconds are not: a changed
  reading speed re-times every script at once.
- **Bounds:** 200 paragraphs, 20 000 characters in one, 100 000 in a script. One audit record then
  always fits in one message.
- **History** is under the entity type `script` and the story's id, each paragraph's fields by name
  (`paragraphs.<id>.text`). Deleting a story records the script as it was.
- **Presence** is a row per person and open script, read by its age. It is announced live when someone
  comes, goes or moves to another paragraph, not each time they say they are still there. Nobody
  announces that somebody's time ran out: the others see it the next time they say they are here.

### 13d. As built — EP-38.4: clips that can air

- **MediaState is kept from MAM's events** (`media.ts`), as Scheduling keeps its approvals: one cursor
  over every `asset.*`, the mark that a message was seen and the record it changed in one transaction,
  each fact with the time MAM stated it, and an older fact ignored. The stream keeps everything, so a
  new installation reads the past.
- **There is no title in it.** Who may read an asset's title is decided by its category, in MAM, and
  `news:read` is not that decision. An issue names the asset by id, and Studio asks MAM for the title
  as the person who is looking.
- **A story, a script and every story of a rundown carry `issues`**: the clips that cannot air, in
  script order, with the reason (`ClipIssue` in the [stub](../openapi/newsroom.yaml)). They are worked
  out when read. An approval that comes or lapses shows at the next read, and no row changes.
- **A story in a rundown is judged by the end of its slot**, so that a clip whose approval lapses
  during the bulletin is known beforehand. One in no rundown is judged by now.
- **Nothing is refused here.** A story with a clip that is not approved yet can be written and can be
  Ready. The hand-off is where it stops (§6.1).
- **MAM now says the new length** when `asset.updated` names `durationSec`, as it does for the expiry.
  Media whose length changed before this has the length it was created with, or none. None is not an
  issue: only an out point past a known end is, with half a second of slack for a proxy's frames.

### 13e. As built — EP-38.5: wires

- **Where they come from.** An inbound feed whose `targetType` is `wire`
  ([integration-feeds §13.20](integration-feeds.md)). Integration mints the id, and Newsroom keeps the
  item under it (`wires.ts`): the mark that the message was seen, the item and `wire.received` are one
  transaction. An item that cannot be kept (no headline, an urgency of 12) is answered with
  `feed.item.rejected`, which names every problem, and is not tried again.
- **Nobody edits a wire.** It is kept as it came, as plain text. Making a story from it is the one
  thing that changes it.
- **`wire.received` and the audit record have the headline and not the text.** An item can be longer
  than one message may be, and whoever wants the text reads it here.
- **A correction is a new item.** Agencies send a story again under the id it already had. Items of one
  feed with one `itemId` are versions of each other, and an older one names the latest as `newerId`. A
  story that was made from an older one is not changed: an editor decides what to do with a correction.
- **The list is newest first** by what the agency says, or by when the item came where the agency says
  nothing or names a time still to come: one clock that runs ahead would hold its items at the top.
  It is found by feed, by text (the headline and the body) and by whether it was used.
- **`POST /wires/{id}/promote`** makes the story, its script and the mark on the wire in one
  transaction. Of two people who do it at once, the second gets a `409` with the first one's story. Any
  item fits: a headline is cut between words, a text with more paragraphs than a script may have gets
  several in each, and a paragraph that is too long is cut in two without losing a character.
- **An embargo goes with the story**, and can be set, moved or lifted there by whoever writes it. What
  it stops is the hand-off (§6.1).
- **Deleting the story frees the wire**, so that another can be made from it.
- **Not yet.** Wires are kept for good (§14), and an item that an agency cancels shows as a later
  version like any other: what a feed says of an item's status is not read.

## 14. Open questions / future

- Depth of MOS integration (which devices/objects) — currently Could/Post
  ([FR-NRC-3](../../requirements/05-functional-requirements.md#newsroom)).
- How long wires are kept. Nothing removes them yet, and a busy agency sends thousands a day.
- CRDT/OT for true concurrent script editing.
- Teleprompter / lower-third automation and social-first story variants.

---
_Related: [MAM](mam.md) · [Scheduling](scheduling.md) · [Integration / Feeds](integration-feeds.md) ·
[WebSocket](websocket.md)._

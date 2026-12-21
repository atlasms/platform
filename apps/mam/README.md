# `@atlas/mam`

The media asset catalogue — the first real domain service. Owns the asset aggregate, its lifecycle,
and the events every other service reacts to
([mam.md](../../docs/architecture/services/mam.md)).

Since ADR-0014 a **NestJS** module on [`@atlas/service-nest`](../../libs/service-nest/README.md):
`buildMamApp` is async and returns an initialised Nest application, `npm run build` compiles
`src/` with SWC for the image, and the tests run through `@swc-node/register`.

## What is built

**EP-17.1** asset core + lifecycle states · **EP-17.2** extensible metadata (AssetExtended +
FieldSchema) · **EP-17.3** free-form tags · **EP-17.4** simple search · **EP-17.5** the
mandatory-metadata gate · **EP-17.6** lifecycle events through the outbox · **EP-17.7** the read
cache for hot assets · **EP-17.8** the FileRef mirror of the HSM ledger.

**Not built:** the _faceted_ half of search. The service is deliberately narrow and correct rather
than broad and provisional.

## Extensible metadata

The core `Asset` holds what **every** asset has. Anything that depends on what _kind_ of thing it
is — a match's competition, a documentary's rights window — is defined by operators as a
[FieldSchema](src/field-schema.ts) and stored per asset as a document.

Field **types** are a closed set and that is deliberate: the validator and the form renderer each
switch on them, so they are Tier 0 — adding one is a pull request, not an operator edit
([configuration-and-reference-data.md §2.1](../../docs/architecture/configuration-and-reference-data.md)).
Everything else about a field is operator-managed. A `vocabulary` field names a controlled list
rather than enumerating its terms, because enumerating them would make every admin edit a contract
change and a redeploy.

Schemas **merge**, keyed by `mediaType` and optionally narrowed by a category **prefix**, with the
more specific one winning a name collision — so a branch can tighten an inherited field without
restating everything above it. Prefix matching is segment-safe: `/sports/foot` does not match
`/sports/football/`, the same hazard the policy evaluator has.

**Required extended fields block `markReady`.** This is where FR-MAM-2 meets FR-MAM-5 — without it,
"required" is a label on a form and an asset reaches air missing metadata someone declared
mandatory. Extended names are namespaced (`extended.title`) in the gate, because an operator may
legitimately define a field called `title` and the core one must not be allowed to satisfy it.

Three failure modes are handled the way that is safe rather than the way that is convenient:

- **An unknown field is refused, not stored.** A typo that silently becomes data is a value nothing
  renders, nothing searches, and nobody discovers until they ask where their input went.
- **A vocabulary whose terms are not loaded makes its fields unwritable.** Accepting a term nobody
  could check defeats the point of the list being controlled, and the value would sit in the
  document looking validated.
- **Removing a field orphans its data rather than destroying it.** An operator dropping a field is
  usually reorganising, and there is no undo. Validation is therefore _partial_ — only what is being
  written is checked — because validating the whole stored document would make an asset unsavable
  the moment a field it still holds a value for disappears.

## Free-form tags

Tags are the one classification axis with no controlled vocabulary behind it: an editor types a
keyword and it exists ([FR-TAX-1](../../docs/requirements/05-functional-requirements.md#classification)).
That is the point of them, and it is also the entire difficulty — the only thing between "ad-hoc
labelling" and an unusable cloud of near-duplicates is how a typed string is folded into an
identity. [`tag.ts`](src/tag.ts) is where that happens, and it is pure: no adapter normalizes
anything, so the two stores cannot disagree about what "the same tag" means.

A tag has a **label** (as first typed, and what Studio displays) and a **normalized** form (what
decides sameness within a channel). Folding is NFC → strip invisible formatting → collapse
whitespace → lowercase, and each step earns its place:

- **NFC**, because `é` composed and `e` + combining acute are one word to a human and two strings to
  a database, arriving from different keyboards and different paste sources.
- **Invisible characters are stripped** — ZWSP, the bidi marks, isolates and BOM. They survive
  copy-paste out of an RTL document, are impossible to see in an input box, and would otherwise make
  two identical-looking tags into two rows.
- **U+200C ZWNJ and U+200D ZWJ are deliberately kept.** ZWNJ is a letter-joining control in Persian,
  where `می‌رود` and `میرود` are different words; ZWJ holds an emoji sequence together. Folding
  either away would merge genuinely distinct terms, which is worse than the duplicate it avoids.
- **`toLowerCase()`, not `toLocaleLowerCase()`** — the locale-sensitive form maps Turkish `I` to `ı`,
  so a channel's tag identity would depend on the locale of whichever pod served the request.

**The first spelling wins.** `(channelId, normalized)` is a unique index, and the upsert writes the
existing label back to itself on conflict, so a later `football` does not rewrite everyone's
`Football`. Mint-or-reuse happens inside the transaction, because two editors tagging different
assets `football` at the same moment is the ordinary case and a read-then-insert would race.

**Re-submitting the same set does nothing** — no version bump, no `asset.updated`. A tag input that
PUTs on every change submits the unchanged set constantly, and bumping the version each time would
fabricate a change history and wake every consumer for nothing. Comparison is on the normalized
form, so `FOOTBALL` over an existing `football` is correctly nothing.

**Untagging leaves the term in the channel's vocabulary.** The cloud is the channel's keyword list,
not a reference count; deleting a term the moment its last asset drops it would erase an operator's
vocabulary as a side effect of an edit, and would race with anyone typing it at that instant.

Tagging is authorized as `asset:write` on the **`taxonomy`** field group — see
[below](#field-groups-are-asked-for-everywhere) for why naming the group matters.

Reading the cloud is `taxonomy:read`, not the `taxonomy:admin` the service catalogue lists against
`GET /tags`. That table describes the _management_ surface; gating the read behind admin would make
autocomplete an administrator-only feature and defeat free-form tagging for every editor it exists
for.

## Simple search

The target architecture puts faceted search on OpenSearch, fed by the outbox as a rebuildable read
model ([mam.md §6.2](../../docs/architecture/services/mam.md)). That is Beta work. What MVP needs is
that an editor can type a word and find their asset, so the index is a **term table in the same
database**, written in the same transaction as the row it describes.

Two consequences, both stated because they are why this is the right MVP _and_ why it will not be
the answer forever:

- **It cannot drift.** A separate store has to be reconciled — the outbox exists precisely because
  dual writes desynchronise. An index that commits with its row has no such window at all, which is
  strictly stronger than the projection it stands in for.
- **It does not stem, and it does not rank the way a search engine does.** `running` will not find
  `run`. Relevance is how many of the query's terms an asset matched, and nothing more.

Tokenizing happens in [`search.ts`](src/search.ts), in pure domain code, never in SQL — the same
reasoning as tags, and it shares the [same folding](src/text.ts) so that a tag stored under one
definition and a query tokenized under another can never disagree. Word characters are `\p{L}`,
`\p{N}` and `\p{M}` rather than `\w`, which is ASCII-only and would reduce every Persian or Arabic
title to a single empty token.

Keeping the tokenizer out of the database also sidesteps a specific trap. **Postgres ships no
`persian` text-search configuration** — arabic yes, persian no, checked against the Postgres 17 this
project runs — so `to_tsvector` on Persian content silently falls back to no stemming while _looking_
language-aware. An explicit token index treats Persian and English alike: worse than a real Persian
analyser, much better than one that pretends. (OpenSearch does have a Lucene `persian` analyser,
which is a genuine argument for the eventual move rather than a restatement of the plan.)

**The last term is a prefix, the rest are exact.** Someone typing `foot` means "football"; someone
who typed `foot ` finished the word. That difference is the whole of search-as-you-type, and the
trailing separator is what carries it. Matching is **AND** — OR semantics would return the whole
library for any two-word query.

The two adapters reach the index by different routes and are held to one behaviour by the
conformance suite: sqlite uses a `>= p AND < bound` range, Postgres uses `LIKE 'p%'` against a
`text_pattern_ops` index. Both are index scans; a plain `LIKE` on Postgres would fall back to a
sequential scan in any database whose collation is not C, on exactly the query editors type most.

**Every hit is authorized individually.** A read grant scoped to a category subtree makes "may this
user see it" a per-asset question, and answering it once for the channel would turn the index into a
way to enumerate titles the caller cannot open. The channel-wide pre-check is deliberately the
_lenient_ `can()` and is only an early-out: asking strictly there would refuse a Journalist scoped
to `/news/` outright, because a grant naming a category cannot satisfy a check that names none.
Enforcement is the strict per-asset check that follows.

The index cannot drift, but it can go **stale** in a different sense — changing the tokenizer changes
what the same text indexes to. So `POST /search/reindex` rebuilds a channel from the assets
themselves, which is the rebuildable read model the design asks for. It is `taxonomy:admin`, because
on a large channel it is expensive.

## Field groups are asked for everywhere

A write grant may be narrowed to **field groups**, so "may edit metadata but not rights" is
expressible ([authorization-model.md §3.1](../../docs/architecture/authorization-model.md)). The
starter roles depend on it: an Editor holds `core`, `taxonomy`, `cast`, `shotlist`; a Librarian holds
`files` and `rights`.

It only means anything if the service **asks**, and the trap is that omitting the group does not
fail closed — it fails **open**. A rule declaring `fieldGroups` matches a check that names none,
because there is nothing to fail the predicate against. So until #225, every unasked write was a
grant quietly widened to every group, and the Editor/Librarian split was decorative everywhere
except tags.

[`field-groups.ts`](src/field-groups.ts) transcribes the mapping from §3.1 — it is not invented
here. `title`/`description`/`episodeNo`/`durationSec` are `core`; `categoryId`/`structureId` are
**`taxonomy`**, because reclassifying an asset is a different act from retitling it;
`allowedBroadcastCount`/`expiresAt` are **`rights`**, because expiry decides when media stops being
usable on air.

The group is derived from **what a write actually touches**, not fixed per endpoint:

- A patch spanning several groups needs **all** of them — holding one is not holding the other, and
  the cheap half must not carry the expensive one.
- The check runs on what **changed**, after the no-op filter, so a form resubmitting an untouched
  `expiresAt` does not demand a rights grant to change a title.
- Creating an asset _with_ an expiry is a rights write; creating one without is not.
- An **extended** field declares its own group via an optional `fieldGroup` on the
  [FieldDefinition](src/field-schema.ts), defaulting to `core`. That default is deliberate: anything
  narrower would lock operators out of fields they had already defined the moment this shipped.
  Operators **tighten** by annotating, rather than having to annotate to keep working — and an
  operator can then define a rights field without thereby handing every editor rights.

A rule with **no** `fieldGroups` still grants all of them, so existing single-rule deployments are
unaffected. This narrows what a _scoped_ grant reaches, not what an unscoped one does.

Lifecycle transitions stay group-less on purpose: state is not a field, it moves through explicit
verbs with their own permissions (`asset:approve` is not `asset:write`), and §3.1 lists groups for
fields.

## Listing: paginated, and filtered per asset

`list()` used to ask the strict evaluator once with **no category** and then return the channel
**unfiltered**. That is wrong in both directions at once, and each half hid the other: a grant
scoped to `categoryPaths` cannot satisfy a check naming no category, so a category-scoped reader was
refused outright — and therefore nobody ever reached the unfiltered return that would have shown
them everything.

Both are fixed the way [`search`](#simple-search) already does it: a **lenient** `can()` once as an
early-out, then the **strict** evaluator per asset with the full resource context, which is the only
place "may you read _this_" can honestly be answered.

Pagination is **keyset, not offset**. Ids are ULIDs, so an asset created while someone is paging
shifts every subsequent row under `OFFSET` and the reader silently sees one twice or misses one;
`WHERE id > cursor` is stable under concurrent inserts and is an index range rather than
scan-and-discard. The response is `{ items, nextCursor }` — a bare array has nowhere to put a cursor,
and a header is the version clients forget to read.

The subtle part is **where the cursor advances**. It moves per asset _considered_, not per asset
_returned_. Advancing only on a match would re-scan filtered rows forever and loop the client;
advancing to the end of the store's page would skip every row the loop never reached. And because
filtering happens after the read, a page can come back **short with a cursor still present** — that
is normal, not the end of the channel.

## State counts: an aggregate, and who is allowed one

`GET /assets/counts` answers "how many assets are in each state" with a `GROUP BY` over the
`(channel_id, state)` index — the **whole channel**, not a page of it. Studio's dashboard previously
derived this by paging to a 1000-asset cap and labelling the result "System State", which is right
until a channel is big enough for it to matter and then quietly wrong.

**It 403s for a reader whose grant is narrowed**, and that refusal is the interesting part. The
aggregate cannot apply the per-asset check [`list()`](#listing-paginated-and-filtered-per-asset)
runs; making it do so means scanning the channel, which is the entire cost this endpoint exists to
avoid. So the only caller it is a true statement for is one who may read the channel unconditioned —
and `canEnforce` with a context carrying **only** `channelId` is exactly that question, because in
strict mode a declared predicate with no supplied value cannot be satisfied. A rule narrowed by
`categoryPaths`, `states` or `ownedOnly` therefore does not match, and the caller is refused.

The alternative — serving them the channel total anyway — is [#236](../../docs/roadmap/) again, and
cheaper to miss: an aggregate names no asset, so the leak looks like a number rather than like
someone else's catalogue.

It is not a regression for those readers. Studio falls back to tallying through `list()`, which is
per-asset filtered and therefore correct for them, and **labels the widget approximate** so a capped
number never presents itself as a total.

Only states that have assets come back. Zero-filling is the client's job: it knows which states it
renders, and a store inventing rows for empty ones would be asserting something about the lifecycle
it has no business knowing.

## Persistence is a port with two adapters

The service talks to [`AssetStore`](src/store.ts), never to a driver.
[Postgres](src/store-pg.ts) is what deploys; [`node:sqlite`](src/store-sqlite.ts) is what tests and
single-node dev run on. Both pass the same [conformance suite](src/store-conformance.ts), because
the two properties MAM's safety argument rests on — tenant isolation and outbox atomicity — are
properties of the **adapter**, so asserting them against sqlite proves nothing about production.

Everything is async. A synchronous driver can satisfy an async contract; the reverse is impossible,
and the deployed store is Postgres.

The interface has no `put`. Writes exist only inside `transaction()`, so a write that skips the
unit of work — and therefore the outbox's atomicity — cannot be expressed. `listByChannel` takes the
tenant as a parameter rather than leaving the caller to filter, because a filter applied after
loading is one that can be forgotten, and forgetting it means one channel reading another's
catalogue.

One divergence the suite deliberately does **not** paper over: on sqlite an uncommitted write is
visible to the same connection, on Postgres it is not visible outside the transaction's own client.
So the service reads nothing back inside a transaction — that would pass in tests and return stale
data in production.

```bash
npm test -w @atlas/mam                    # sqlite; the Postgres suite skips
docker compose -f infra/docker-compose.dev.yml up -d postgres
ATLAS_PG_URL=postgres://atlas:atlas@localhost:55432/atlas npm test -w @atlas/mam
```

## Where permissions come from

IAM owns grants; MAM enforces them. [`PolicyClient`](../../libs/policy/src/client.ts) fetches the
caller's compiled policy from IAM and caches it briefly — one authorization round trip per request
would put IAM on the critical path of every read.

It used to live here. It moved to **`@atlas/policy/client`** when the WebSocket service (EP-13.2)
needed the identical component, because two copies of a fail-closed authorization cache is two
chances to get "fails closed" wrong. It is a subpath export rather than part of `@atlas/policy`'s
main entry: `can()` is pure, browser-safe and zero-dependency and Studio imports it, while this
knows IAM's route and the `x-atlas-user` trust-boundary header. `@atlas/mam` still re-exports it, so
nothing that imported it from here had to change.

That TTL is a **revocation window**, not a performance knob: a permission removed in IAM stays live
here until the entry expires. Every failure mode resolves to "no policy", which the HTTP layer turns
into 401 — an unreachable IAM, a 500, a body that is not a policy. The convenient alternatives are
both unsafe. Serving a stale entry makes a revoked permission outlive its revocation for as long as
IAM is down; treating an unparseable response as "no rules" is a guess about authorization dressed
up as a 403.

## The lifecycle is the point

`created → processing → ready → approved`, with time-bounded validity. It lives in
[`lifecycle.ts`](src/lifecycle.ts) as pure functions over plain data, so the rules that decide
**whether media may reach air** are testable without a database or an HTTP request.

Two properties matter more than the rest, and both are asserted exhaustively:

**Every transition not in the table is refused.** A lifecycle bug is almost always a missing
refusal rather than a broken success path, and an asset that reaches `approved` without review is
an asset that can reach air without review. The test enumerates all six states × six actions and
requires a refusal for every pair the design does not name.

**`approved` alone does not mean schedulable.** An approved asset past its `expiresAt` is unusable
even before the expiry sweep runs. Reading the stored state on its own would let lapsed media air
during that window — so `isSchedulable()` checks the clock, not just the field.

The state diagram also shows `Replaced` and `Purged`, but the `state` enum in the data model has
six values and excludes them. They are modelled as what they actually are: replacement mints a new
asset id (`replacesId`), purging deletes the record. Neither is a state an asset sits in.

## Two things the wire cannot do

**Set `state`.** Lifecycle moves only through explicit transition endpoints, each with its own
guard, permission and event. `PATCH` runs through an **allowlist** of updatable fields — not the
caller's object, and not a denylist. `UpdateAssetInput` omits `state`, but a TypeScript type is
erased at runtime and the body arrives as JSON; a test posts `{"state":"approved"}` and asserts it
is ignored.

**Cross a channel.** Every read is filtered and every authorization carries the caller's
`channelId`. An asset in another tenant reads as **404, not 403** — "you may not see this"
confirms the asset exists, which is itself the leak.

Approving is a **separate permission** from writing: someone who may edit metadata is not thereby
entitled to sign an asset off for air.

## The read cache for hot assets (EP-17.7)

[`cache.ts`](src/cache.ts). Three read models are answered from memory, each under the asset's
id: the record (`GET /assets/{id}`, and every hit of a search page), the raw extensible document
and the tags. Not the files: `file.placed` changes a file row without touching the asset, so a
cached file list would have no invalidation signal another replica could act on — and files are
read on entering an editor tab, not on every listing. A miss is never cached: an unknown id is an
index lookup anyway, and an unbounded key space of misses is how a cache fills with nothing.

A cache is only as good as its invalidation, so that is the design:

1. **In process, exact.** Every mutation evicts the asset _after_ its transaction commits (before
   it, a concurrent read could refill the entry with the row about to be replaced). On the
   replica that wrote, a read after the write sees the write.
2. **Across replicas, by the mutation's own announcement.** Every asset mutation emits
   `audit.recorded` for entity `asset` — the domain event is optional (an internal lifecycle step,
   a rendition attach), the audit record is not (AGENTS.md §5.6) — and every replica listens to
   `atlas.*.audit.recorded` in the broker's **broadcast** mode
   ([`cache-invalidation.ts`](src/cache-invalidation.ts)) and forgets the asset named. Broadcast,
   because an eviction is not work to be shared but a fact every instance must hear, and a record
   published before this instance existed cannot concern a cache that was empty then.
3. **A TTL, as the bound.** The announcement rides the outbox: with the broker away it arrives
   when the broker returns, and until then another replica's cache is stale. The TTL (default
   10 s, `ATLAS_MAM_CACHE_TTL_MS`) is the promise of how stale at most. `ATLAS_MAM_CACHE_MAX_ENTRIES`
   is the LRU bound (default 10 000; `0` turns the cache off).

**Mutations never read from the cache.** A write computes `version + 1` from what it read; from
another replica's stale entry that is a lost update wearing a valid version number. So every
mutation's base (`fresh`) comes from the store, whatever the invalidation promises — there is a
test that plants a stale entry and checks the write builds on the stored version.

**`Cache-Control: no-cache` reads through.** HTTP's own word for it, on `GET /assets/{id}`,
`/extended` and `/tags`, forwarded by the gateway. Studio sends it on every reload that answers a
live event, a resync or the user's own Retry — the event and this replica's eviction are two
consumers of one stream with no order between them, so a plain read right after the event may
still be the old record. `atlas_mam_cache_reads_total{family,outcome}` (hit / miss / bypass) is the
hit rate; no id is a label.

The port (`AssetCache`) is async so a shared cache — Redis/Valkey, one hash per asset, `DEL` to
evict — can stand in for the in-process one without the service changing. Nothing needs that
today; a second replica is served correctly by the in-process cache plus the broadcast eviction.

## Running in a cluster

[`main.ts`](src/main.ts) is the container entrypoint: Postgres pool, migrations, policy client,
health checks and the outbox relay, which drains to NATS on an interval.

**The broker is deliberately not a readiness check.** With NATS down, writes still commit and their
events accumulate in the outbox until it returns — that is exactly what the outbox is for. Failing
readiness there would take the catalogue out of service to protect an announcement about it.

**Migrations retry within a budget.** On a fresh install every service starts at once and Postgres
is not up yet; exiting immediately hands the problem to Kubernetes' restart backoff, which grows to
five minutes. Measured on the first deploy, that was **7 restarts and 16 minutes** to reach ready,
long after the database was serving. The budget matters as much as the retry — a wrong password is
a permanent failure, and a service that retries one forever never tells anyone it is misconfigured.

## Events

Emitted through the transactional outbox, in the same transaction as the state change — so the
record and its announcement commit together or neither does.

Payloads are validated against the **shipped schemas** before they are stored, not on the way out:
an invalid payload sitting in the outbox is a poison message that fails every drain forever, long
after the transaction that could have rejected it committed.

That validation earned its keep immediately — the contracts require more than an asset id. An
approval names its **approver**, a rejection states its **reason**, an expiry records **when**.
Those are the events a compliance record is reconstructed from, and _"asset 42 was rejected"_ with
no author and no cause is not a record of anything. Rejecting without a reason is now a 422.

### Every mutation is audited (EP-19.2)

Alongside the domain event — or alone, for a mutation that announces nothing — every write emits
[`audit.recorded`](../../docs/architecture/schemas/events/audit.recorded.payload.schema.json):
`{ entityType: 'asset', entityId, revision, action, origin: { service: 'mam' }, delta }`, where
`delta` is the **field-level before → after** computed here, at write time, because only this
service holds the prior state. `revision` is the asset's `version`, which every write bumps. It
goes into the **same transaction** as the row and the domain event; a test fails the audit write
mid-transaction and asserts the row and the domain event roll back with it.

Three things worth knowing:

- `commitWith` is the one funnel. It takes `before`, and either a domain event or just an action
  name. `attachRenditions` and the internal `startProcessing` step used to commit with a bare
  `tx.put` — mutations nothing could account for. They now go through it too.
- **A record diff cannot see the side tables.** `extended` and `tags` live in their own tables, so
  diffing two `Asset` rows shows only the version bump. Those callers supply the entry themselves
  (`delta: { tags: { before, after } }`) — if you add a side table, you add its entry.
- **It is not fanned out to sockets.** The websocket service maps `atlas.<ch>.audit.*` to
  `audit:read`, which no role grants, so eligibility fails closed. Deliberate: the delta carries
  whole field values, including groups a reader may not hold. The sink (EP-19.1) is the consumer.

## The FileRef mirror: MAM's first consumer (EP-17.8)

HSM is the system of record for where a file is and whether it is intact; MTS produces the
renditions. MAM keeps a **copy** of what they announce — the `FileRef` of mam.md §3 and
data-model §1.5, one row per `(asset, kind, variant)` — so the asset editor's Files tab and the
search can answer without a call across services, and so the answer is what the ledger last
said. `GET /api/v1/assets/{id}/files` reads it (`asset:read` on the `files` group);
`sourceMessageId` names the ledger entry each row mirrors.

Two subjects, `atlas.*.transcode.completed` and `atlas.*.file.placed` (`startFileMirror`,
durable per subject). **Each message is one unit of work**: the seen-mark, the rows, the asset's
`hasRenditions` bump and the audit records commit together — the `SeenStore` (EP-03.3) in use in
this service for the first time, `AssetTx.markSeen` in the transaction the effect is in, so a
redelivery is a **duplicate** and a crash mid-way is a **retry**. A `transcode.completed`
replaces its kinds (MTS re-ran: same row id, next version, the delta says what moved) and bumps
the asset exactly as `attachRenditions` does; a `file.placed` writes the storage of the row it
names — path, tier, the checksum when HSM sent one — or a new row when nothing announced the
file before (the original, placed after ingest), and does not touch the asset row.

**Refused, not skipped**: a message that is not an envelope of the expected type, or one for an
asset this channel does not have, is thrown — the broker retries (ordering may deliver it again
once the asset exists), then dead-letters it where `scripts/dlq.mjs` shows it to a person.
Skipping would ack an event the mirror then silently lacks. Every row write is `audit.recorded`
(`entityType: file`, the row's own revision) with the service as actor and the producing event's
correlation id carried through.

Not here: the producers. Neither HSM (EP-14) nor MTS (EP-16) exists yet, so on the dev cluster
nothing publishes these events and the smoke suite cannot drive the mirror end to end; the
contract events and the conformance/consumer tests are what hold it until they do.

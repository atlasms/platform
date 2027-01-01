# Authorization Model — users, groups, roles & policy

> How Atlas decides *who may do what to which resource*, in a form that the **backend enforces** and
> the **front-end renders from** — one declarative policy, one shared evaluator, no drift.
> Identity entities: [Data Model §4](data-model.md#4-the-identity-aggregate) · Service:
> [IAM](services/iam.md) · Requirements: [FR-IAM](../requirements/05-functional-requirements.md#iam).

## 1. Principles

1. **One policy, two consumers.** The *same* compiled policy and the *same* pure evaluator run in the
   service (to **enforce**) and in Studio (to **render**). A permission question has one answer everywhere.
2. **The server is the authority.** Client-side evaluation is **UX only** — it hides, disables, or
   read-onlys controls. Every request is re-checked server-side; a tampered client gains nothing.
3. **Least privilege, additive grants.** `effective(U) = rules(U) ∪ rules(groups(U))`
   ([FR-IAM-4](../requirements/05-functional-requirements.md#iam)) — grants only, no deny in the base
   model (deny is an optional extension, §7).
4. **Scope is part of the grant.** A permission is never global by accident: it carries channel,
   category-subtree, ownership and state scope ([FR-IAM-7](../requirements/05-functional-requirements.md#iam)).
5. **Field-level where it matters.** A write grant may name **field groups**, so "edit metadata but not
   rights" is expressible ([FR-UI-13](../requirements/05-functional-requirements.md#studio)).
6. **Pure & fast.** Evaluation is a pure function over data — no I/O, no DB call per check — so it is
   safe to run per-render in the UI and per-request on the server.

## 2. Model

```
User ──< Membership >── Group
 │                        │
 ├── Assignment ──────────┤        Assignment → Role | Rule
 │                        │
 └────────► Role ──< Rule (grant) >──► scope + fieldGroups
```

- **Rule (grant)** — the atomic unit: *these permissions, within this scope, on these field groups*.
- **Role** — a named, reusable bundle of rules ("Editor", "Scheduler").
- **Assignment** — attaches a role or a rule to a **user** or a **group**.
- **Effective policy** — the flattened union of everything reachable from the user (§4).

## 3. Permissions

A permission is `resource:action` — flat, greppable, and stable.

| Resource | Actions |
|----------|---------|
| `asset` | `read`, `write`, `approve`, `delete`, `restore` |
| `schedule` | `read`, `write`, `send`, `admin` |
| `workflow` | `read`, `act`, `admin`, `audit` (its change log — EP-22.11; ACTIVE workflows themselves are visible to every authenticated user of the channel, through BMS's catalog) |
| `task` | `assign` (hand work to a user, group or role by hand), `admin` (cancel or reassign any task), `audit` (any task's change log) — EP-25.2, decided 2026-10-16. Acting on a task you hold — claim, forward, complete — needs no permission: holding it IS the grant; a task's PARTICIPANTS read its history without `task:audit` |
| `taxonomy` | `read`, `admin` (categories, structures, classifications, subjects, tags) |
| `people` | `read`, `admin` |
| `metadata` | `admin` (field schemas — what extra fields an asset carries). Decided 2026-11-06: MAM writes field schemas under `metadata:admin` (it was `taxonomy:admin` until then), held by the Librarian and the Administrator (`*:*`); reading them is unchanged |
| `feed` | `read`, `run` (start an inbound feed's run now — EP-32.4), `admin` (define feeds and connectors — Integration, EP-32) |
| `news` | `read`, `write`, `approve` (pass a story from Review to Ready), `send` (hand a rundown to Scheduling) — Newsroom, EP-38, decided 2026-12-31 |
| `user` | `read`, `admin` |
| `config` | `read`, `admin` (registries + settings — scoped by level; see [Configuration & Reference Data §8](configuration-and-reference-data.md#8-permissions)) |
| `logs` | `read` · `analytics` | `read` · `ops` | `read` |
| `storage` | `admin` · `compliance` | `admin` |

`*` is allowed as an action or resource wildcard (`asset:*`, `*:read`) — use sparingly.

### 3.1 Field groups (for `write`-type actions)

Writes can be narrowed to **field groups** rather than whole records:

| Resource | Field groups |
|----------|--------------|
| `asset` | `core` (title/description/supply type/production group and date/…), `taxonomy` (category/structure/genre/classification/subjects/tags), `cast`, `rights` (allowed count, recommended window, expiry), `shotlist`, `files`, `web` |
| `category` | `core` (labels/kind/order/description), `defaults` (the media defaults inherited below it — EP-28.2), `policies` (keep-duration, review-needed, default expiry, media-addable, deprecation), `epg`, `web` |
| `schedule` | `core`, `items`, `rights` |

A rule with **no** `fieldGroups` grants **all** groups for that permission.

## 4. Rule shape (the contract)

Machine contract: [`policy-rule.schema.json`](schemas/policy-rule.schema.json).

```jsonc
{
  "id": "01J9ZKQ2M8XABCDEFGHJKMNPQR",
  "effect": "allow",                       // "deny" only if the extension is enabled (§7)
  "permissions": ["asset:write"],
  "scope": {
    "channelIds": ["ch12"],                // omitted = any channel the user can see
    "categoryPaths": ["/sports/football/"],// matches this subtree (prefix on the materialized path)
    "states": ["ready"],                   // resource lifecycle states this applies to
    "ownedOnly": false                     // true = only resources created by the subject
  },
  "fieldGroups": ["core", "taxonomy"]      // omitted = all groups
}
```

**Category-subtree scoping** (as built, #260: MAM resolves the asset's `categoryId` to the
category's key-built path at check time — `/sports/football/` — and an asset whose category does
not exist has no path, so a category-scoped grant does not reach it) uses the category's **materialized `path`** ([data model §2](data-model.md#2-the-category-aggregate)),
so one grant covers a whole department/program branch by prefix — cheap on both sides, and correct for
a tree that nests ~20 deep.

## 5. Evaluation (normative)

```ts
// @atlas/policy — the SAME function on server and client.
function can(
  policy: EffectivePolicy,            // compiled grants + subjectId
  permission: string,                 // "asset:write"
  resource?: ResourceContext          // { type, channelId?, categoryPath?, ownerId?, state?, fieldGroup? }
): Decision;                          // { allowed: boolean; fieldGroups?: string[]; reason?: string }
```

A rule **matches** when **all** hold:

1. `permission` ∈ `rule.permissions` (respecting `*` wildcards);
2. every declared scope predicate is satisfied by the context — `channelIds` contains
   `resource.channelId`; some `categoryPaths` entry is a **prefix** of `resource.categoryPath`;
   `states` contains `resource.state`; `ownedOnly` ⇒ `resource.ownerId === policy.subjectId`.
   **An omitted predicate is "any"**;
3. if a `fieldGroup` was asked, it is in `rule.fieldGroups` (or the rule declares none).

**Decision:** `allowed` iff at least one `allow` rule matches (and, with the deny extension, no `deny`
rule matches). `Decision.fieldGroups` returns the **union** of groups granted by matching rules — this
is what Studio uses to decide which fields render editable vs read-only.

**Omitted context = broad question.** `can(policy, 'asset:write')` with no resource answers *"could this
user write **any** asset?"* — right for showing a nav item; the resource-specific check still runs at
the point of action and on the server.

### 5.1 Lenient vs strict — and why services must use strict {#51-lenient-vs-strict}

The "omitted predicate is any" rule has a sharp edge that surfaced while implementing the evaluator:
**an incomplete context makes a decision _more_ permissive, not less.** A rule scoped to
`channelIds: ['ch12']` matches *everywhere* when the caller supplies no `channelId`, because there is
nothing to fail the predicate against.

```ts
can(policy, 'asset:write', { categoryPath: '/news/' })              // ← channelId forgotten
// allowed: true  — a ch12-scoped rights grant matched outside ch12
```

That is correct for Studio, which deliberately asks broad questions. It is **wrong for enforcement**,
where forgetting a field must never widen a grant. So the evaluator has two modes:

| Mode | Call | Unsatisfiable predicate | Use |
|------|------|------------------------|-----|
| **Lenient** (default) | `can(policy, perm, ctx?)` | treated as "any" — matches | **Studio only** — show/hide/enable |
| **Strict** | `canEnforce(policy, perm, ctx)` or `can(…, { strict: true })` | **cannot match** | **Every service**, at the point of mutation |

**Normative:** a service enforcing a decision SHALL use `canEnforce` (or `strict: true`) and SHALL
pass the full resource context it holds. Lenient mode SHALL NOT be used as the security boundary.

Both modes agree whenever the context is complete — that equivalence is itself a test.

### 5a. Channel isolation (normative; EP-30.2) {#5a-channel-isolation}

A grant's `channelIds` is one boundary; the CHANNEL OF THE RESOURCE is the other, and every service
enforces it before any permission is asked: a resource whose `channelId` is not the caller's is
treated as if it did not exist. The rules, each held on a deployed cluster by the isolation suite
([`infra/smoke/isolation.test.mjs`](../../infra/smoke/isolation.test.mjs), `npm run isolation`,
run by the Smoke workflow) — a rival account in a second channel holding the dev account's WHOLE
grant in its own, so every refusal is the channel boundary and never a missing permission:

| Surface | Another channel's … | Answer |
|---------|---------------------|--------|
| A read by id | asset, category, term, person, user, group, upload, ingest job, watcher, transcode job, schedule, rights window, workflow, instance, task | **404**, exactly as an id nobody made — never a 403, which would confirm it exists |
| A write by id | the same, written, judged, deleted, signalled, claimed, completed | **404**, and the resource is unchanged |
| A list, search, browse, the catalog, the inbox | its rows | absent |
| An id named in a body | a category, a term, a person, an asset as a version (MAM); a user as a member (IAM); a workflow started (BMS) | refused (a 4xx), never a write into or about that channel |
| An id addressed, not looked up | a user or group as a task's assignee or a message's recipient (Notifications); an asset on a reel (Scheduling) | written in the CALLER's channel, and reaches nothing of the other: the owner never sees the row, and a reel judges the asset as one its channel does not know (`approval`) |
| History, the log | an entity's revisions; log entries | **200 with none** — a 404 would say whether it ever existed (logging) |
| Files | an asset's location in HSM | **200, an empty list** (HSM) |
| A socket | a subscription naming the channel, or wildcarding it; a frame | refused at subscribe; never delivered |
| Naming the channel outright | a user created in it | **403** — the caller named it, so nothing is revealed by saying no |

The channel compared is the caller's channel, from the token — the HOME channel unless the session
has moved (§5b): every service reads the token's, and nothing a client sends names a channel. A per-tenant
partition is not the mechanism: rows share tables, subjects share a stream, and the comparison
above is the whole of the isolation, which is why it is tested end to end rather than per service.

**A job that names another channel's asset** (`inputFile`) gets none of its media. MTS sends the
job's channel with every read, and HSM answers 404 for a file of any other channel, as for a missing
one. HSM also refuses to place a file, whatever its kind, for an asset whose files are in another
channel. The suite found both missing (#577), and both were fixed on 2026-11-13 (#583); the paired
review that HSM file operations need is still owed (#835). **The per-user stream** (EP-25.7) keeps
the addressed-not-looked-up row true: a message naming another channel's user never reaches that
user's socket, and the suite checks it.

### 5b. Moving a session between channels (EP-30.4, decided 2026-12-05) {#5b-moving-a-session}

A session moves channel by IAM re-issuing its access token (`POST /auth/channel`): a refresh
whose new token carries the channel asked for, same session and refresh family, the channel then
carried by later refreshes. The gateway keeps trusting only signed claims.

**The rule is conservative, because the token's channel IS the isolation above.** A rule with no
`channelIds` matches whatever channel the token names — and every role assignment and group role
is such a rule today (an `Assignment` carries no scope; IAM's starter roles ship unscoped). Before
EP-30.4 that was safe only because a token named the user's home channel and nothing else. So IAM
re-issues a token for a channel only when doing so widens nothing:

| The person | May move to |
|---|---|
| homed in a channel | home, always (no change) |
| with no home channel | any channel — a platform principal's unscoped rules already reach every one |
| homed, every rule naming its channels | a channel some rule NAMES |
| homed, holding ANY unscoped rule (a role assignment, a group role) | home only — the unscoped rule would otherwise become a grant in the new channel |

Scopes are read exactly as `@atlas/policy` matches them: `channelIds: []` names no channel. A
refusal (403) consumes nothing. Studio offers only what IAM would grant (`switchableChannels`).

**What would widen it — deliberately NOT done here, and owed by people (AGENTS.md §5, rule 7):** bounding an
assignment or a group's role to a channel (a scope on `Assignment` and on a group's `roleIds`, honoured by
`compile`), so that a person holding roles in several channels can move between them. That changes
what the evaluator is given for every principal — correctness-critical authorization code.

## 6. Delivery & caching

- **JWT stays small**: it carries `sub`, `channelId`, `permVersion` — **not** the rules.
- Studio (and each service, if it caches) fetches the compiled policy from
  **`GET /users/me/effective-permissions`** ([IAM](services/iam.md)) and caches it keyed by
  **`permVersion`**.
- Any grant/membership change **bumps `permVersion`** and emits [`permissions.changed`](schemas/events/permissions.changed.payload.schema.json);
  holders of a stale version are refused and refresh — revocation lands within one access-token TTL
  ([FR-IAM-8](../requirements/05-functional-requirements.md#iam)).
- Compilation (user + groups + roles → flat grants) happens **once per `permVersion`**, not per request.

## 7. Optional extension — explicit deny

Base model is additive ([FR-IAM-11](../requirements/05-functional-requirements.md#iam) keeps deny
Post-v1.0). If enabled, semantics are fixed: **deny overrides allow**, evaluated after all allows, with
the same scope matching. Deny is powerful and hard to reason about at scale — prefer narrowing scope.

## 8. Where each layer enforces

| Layer | Responsibility |
|-------|----------------|
| **API Gateway** | Authenticates (JWT via JWKS), rejects stale `permVersion`; does **not** make resource decisions. |
| **Owning service** | **The authority** — calls `can()` with the real resource context before mutating; also filters query results to permitted scope. |
| **Studio** | Calls the same `can()` to show/hide/disable/read-only. **Never** the security boundary. |

### 8.1 A workflow's commands carry their publisher's authority (decided 2026-10-16)

A BMS command step publishes the target service's own command (`transcode.job.create`) as BMS, and
the target's broker path trusts its issuer — it has no person to check. Left there, anyone allowed to
START a workflow (`workflow:act`) could have MTS rewrite any asset's renditions, which over HTTP takes
`asset:write` on `files`. So a command step carries the authority of whoever made the workflow
runnable — like SQL's *security definer*: **publishing or activating a workflow requires holding
every one of its commands' `requires`** (declared per command in `WORKFLOW_COMMANDS`), checked with
`canEnforce` channel-wide — a grant narrowed to a category does not vouch, since an instance may run
on any asset of the channel. Starting it then needs only `workflow:act`. A revoked grant does not
reach back into a published version; deactivating the workflow does (bms.md §13d).

## 9. Starter roles

Ship these as defaults; operators clone and adjust ([FR-IAM-1](../requirements/05-functional-requirements.md#iam)).

| Role | Grants (sketch) |
|------|-----------------|
| **Viewer** | `asset:read`, `schedule:read`, `taxonomy:read`, `people:read`, `message:send` |
| **Journalist / Editor** | Viewer + `asset:write` (`core`,`taxonomy`,`cast`,`shotlist`), `workflow:act`, `task:assign`, `news:read`, `news:write` (EP-38) |
| **News producer** | `news:read`, `news:write`, `news:approve`, `news:send`, `asset:read`, `schedule:read`, `people:read`, `message:send` (EP-38, decided 2026-12-31) |
| **Approver** | Editor without `news:*`, + `asset:approve` (scoped to a category subtree) |
| **Scheduler** | Viewer + `schedule:write`; `schedule:send` usually a **separate** role (privileged, audited) |
| **Librarian** | `asset:write` (`files`,`rights`), `asset:restore`, `taxonomy:admin`, `metadata:admin` (field schemas, decided 2026-11-06), `people:admin`, `message:send` |
| **Ops** | `ops:read`, `logs:read`, `storage:admin`, `message:send` |
| **Administrator** | **every permission** — `*:*` (decided 2026-10-15): every action on every resource, including `logs:read` and `workflow:audit`, and any a later catalogue adds. Bounded, like every grant, by the scope of its assignment; never across tenants |

> `message:send` (EP-25.4, decided 2026-10-18) lets a person message any user and any group of their
> channel; every starter role a person works under carries it. An install whose roles predate it
> adds it to them through IAM's admin API.
>
> Starter roles are seeded only where missing — an operator's edit is never overwritten — so an
> install that already has an `administrator` role keeps the one it has. None in production predates
> the `*:*` decision (2026-10-15); a dev cluster that does is updated through IAM's admin API
> (`PATCH /roles/administrator`) or recreated.
>
> **Upgrading past 2026-11-06 (field schemas under `metadata:admin`):** an install whose Librarian
> role was seeded before then does NOT gain `metadata:admin`, and — since `taxonomy:admin` no longer
> carries it — its librarians can no longer write field schemas until the role is updated
> (`PATCH /roles/librarian`, adding `metadata:admin`) or the right holders are granted it directly.
> The Administrator (`*:*`) is unaffected.

## 10. Packaging — keep policy separate from IAM

**Recommendation: separate.** `@atlas/policy` is a **library**; IAM is a **service**. They are
different artifacts with different consumers, dependencies and release cadence.

```
@atlas/contracts   ── rule schema + generated types
        ▲
@atlas/policy      ── pure evaluator: can(), compile(), zero runtime deps, browser-safe
        ▲                    ▲                     ▲
   IAM service         other services            Studio
 (identity, tokens,   (enforce decisions)     (render decisions)
  compiles policy)
```

Why not merge them:

1. **Evaluation must be local.** Every service and every UI render calls `can()`; folding it into IAM
   invites a network call per check — the opposite of the "validate locally, never call IAM per
   request" design (§6).
2. **Browser safety.** Studio needs the evaluator but must not pull IAM's server dependencies (DB
   driver, password hashing, IdP/SAML libs). A pure library keeps the bundle clean.
3. **Dependency direction stays acyclic.** Everything depends on `policy`; `policy` depends on nothing
   (bar contract types). IAM depends on `policy` to validate/compile rules — merging inverts this and
   makes IAM a build-time dependency of the whole estate, including the front-end.
4. **Different cadence and scrutiny.** The decision function changes rarely and warrants security
   review; IAM's surface (SSO, MFA, user CRUD) changes often. Separate packages keep the audited core small.
5. **Testability.** A pure, dependency-free evaluator is trivially unit- and property-testable, and the
   cross-target contract tests (§11) need it importable in both a Node and a browser build.

**What lives where:** the **rule/permission schema + generated types** in `contracts`; the
**evaluator + policy compilation helpers** in `policy`; **identity, credentials, tokens, membership,
and serving the compiled effective policy** in the **IAM service**.

## 11. Consistency & testing

- The evaluator lives in **one shared package** (`@atlas/policy`) imported by every service **and**
  Studio — a second implementation is the bug.
- **Contract tests** run a table of (policy, permission, context) → expected decision on both build
  targets, so client and server can never disagree.
- Every authorization **denial is audited** ([FR-AUD-1](../requirements/05-functional-requirements.md#audit));
  access to raw logs is itself audited.

---
_Related: [IAM spec](services/iam.md) · [Identity data model](data-model.md#4-the-identity-aggregate) ·
[Studio field permissioning](studio-frontend.md) · [FR-IAM](../requirements/05-functional-requirements.md#iam)._

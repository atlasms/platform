# Studio queue — screens the backend already serves

The backend is frozen for now (decided 2026-12-19): no new services, and the work on the board was
finished on the existing ones. This is the list of what those services can already do that **Studio
cannot yet show or edit**. Every item's API is built, documented and tested, and its TypeScript types
are already generated into `apps/studio/src/app/core/generated/` (`*.operations.ts` names each call).

Each row gives the screen, the calls behind it, the permission that gates it, and the design section
to read first. Permissions are enforced by the service; in Studio, lenient `can()` only decides what
to show (AGENTS.md §6).

## Integration — outbound feeds (EP-37)

Studio's outbound feed editor (`editors/outbound-feed-editor.ts`) already creates feeds and issues
and revokes their keys. It does not yet cover the rest of what a feed holds:

| Screen | Calls | Permission | Read |
| --- | --- | --- | --- |
| **Deliveries** tab on a feed: every pull and push, newest first, filtered by kind or key, paged | `listFeedReceipts` (`GET /feeds/out/{id}/deliveries`) | `feed:admin` | integration-feeds §13.15 |
| **Custom feed definition**: source (approved assets of a category subtree, or the schedule), format (JSON/XML), fields picked from a list and renamed | `createOutboundFeed` / `replaceOutboundFeed` with `custom: { source, format, fields }`; the field lists are in §13.17 | `feed:admin` | §13.17 |
| **HbbTV launcher apps**: name, https URL, optional category | `replaceOutboundFeed` with `launcher: { apps }` | `feed:admin` | §13.14 |
| **Push**: the URL, the signing secret shown once, the push state (last delivered, attempts, last error), a *Push now* button | `replaceOutboundFeed` with `push: { url }`; `issuePushSecret`; `getPushState`; `pushNow` | read `feed:read`, the rest `feed:admin` | §13.18 |

Settings Studio's generated settings screen already shows without any work:
`feeds.receiptRetention`, `feeds.tvaAuthority` (Integration's area).

## Integration — the web publish connector (EP-37.10)

| Screen | Calls | Permission | Read |
| --- | --- | --- | --- |
| **Web sites** (a list and an editor): key, name, https URL, enabled; the signing secret shown once | `listWebTargets`, `createWebTarget`, `getWebTarget`, `replaceWebTarget`, `issueWebTargetSecret` | read `feed:read`, write `feed:admin` | integration-feeds §13.19 |
| **Web publications**: newest first by state, with *Publish* for an approved asset and *Withdraw* for a published record | `listWebPublications`, `publishToWeb`, `withdrawFromWeb` | read `feed:read`, act `feed:admin` | §13.19 |
| **Category editor, Web publishing section**: a *site* picker (`webTarget`, the site's key) beside the ten fields already there | `updateCategory` with `webTarget`; the sites from `listWebTargets` | `taxonomy:admin` | data-model §2.4 |
| **Schedule item editor**: the airing's own web title, summary and description, which win over the category's | `replaceScheduleItems` with `webTitle`, `webSummary`, `webDescription` on an item | `schedule:write` | scheduling.md §3 |

## IAM — service principals (ADR-0013)

| Screen | Calls | Permission | Read |
| --- | --- | --- | --- |
| **Users list**: show a principal's kind (a person or a service, `svc-…`) | `listUsers` (the `kind` field) | `user:admin` | iam.md §13f |
| **Create a service principal**: a `svc-` name and no password field | `createUser` with `kind: 'service'` | `user:admin` | §13f |
| **Client secrets** of a service principal: issue (shown once), list, revoke; two live at most | `listClientSecrets`, `issueClientSecret`, `revokeClientSecret` | `user:admin` | §13f |

Setting up `svc-integration` for custom feeds and the web connector is in the deployment guide,
§9 step 6. Until Studio has these screens, it is done with the API calls shown there.

## Still owed from earlier work

- EP-26.4's player still owes a pass in a real browser (STATUS, EP-26).

---

_Kept by hand. When a screen ships, remove its row; when a backend change adds one, add it here in the
same PR._

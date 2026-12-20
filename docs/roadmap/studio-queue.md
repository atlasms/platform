# Studio queue — screens the backend already serves

The backend is frozen for now (decided 2026-12-19): no new services, and the work on the board was
finished on the existing ones. This is the list of what those services can already do that **Studio
cannot yet show or edit**. Every item's API is built, documented and tested, and its TypeScript types
are already generated into `apps/studio/src/app/core/generated/` (`*.operations.ts` names each call).

Each row gives the screen, the calls behind it, the permission that gates it, and the design section
to read first. Permissions are enforced by the service; in Studio, lenient `can()` only decides what
to show (AGENTS.md §6).

**Status (2026-12-21):** every screen below now has a first, plain version, in the style of the
editors around it, for the product owner to redesign. Each is covered by specs; none has yet been
tried in a real browser against a running cluster, which is the next thing each of them needs.

## Integration — outbound feeds (EP-37)

Done (#729, #730): the outbound feed editor edits the whole definition (custom, launcher apps, push
address), shows the push state with the secret once and *Push now*, and lists deliveries.

Settings Studio's generated settings screen already shows without any work:
`feeds.receiptRetention`, `feeds.tvaAuthority` (Integration's area).

## Integration — the web publish connector (EP-37.10)

Done: the feeds panel's *Web sites* section and site tab (the secret once) and the *Web
publications* tab (#731); the category editor's *Web site* picker and each media or live schedule
item's *Web* overrides, which the reel now carries through a save.

## IAM — service principals (ADR-0013)

Done: the users view creates a service principal (no password) and marks one in the list; its tab
issues client secrets (shown once, with the client id), lists and revokes them; and a rule may be
narrowed to lifecycle states, which is the approved-only grant `svc-integration` needs (deployment
guide §9 step 6, now doable in Studio).

## Still owed from earlier work

- EP-26.4's player still owes a pass in a real browser (STATUS, EP-26).

---

_Kept by hand. When a screen ships, remove its row; when a backend change adds one, add it here in the
same PR._

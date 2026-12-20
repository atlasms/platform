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

**Known, left for the redesign:** the side panels read their lists once, so a site shows *No
secret* in the feeds panel until the panel is read again after its tab issued one, and an open
category tab offers the sites as they were when it opened.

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

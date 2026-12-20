# Studio queue — screens the backend already serves

The backend is frozen for now (decided 2026-12-19): no new services, and the work on the board was
finished on the existing ones. This is the list of what those services can already do that **Studio
cannot yet show or edit**. Every item's API is built, documented and tested, and its TypeScript types
are already generated into `apps/studio/src/app/core/generated/` (`*.operations.ts` names each call).

Each row gives the screen, the calls behind it, the permission that gates it, and the design section
to read first. Permissions are enforced by the service; in Studio, lenient `can()` only decides what
to show (AGENTS.md §6).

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

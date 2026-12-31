# ADR-0015 — HSM tiering: targets with a speed, restores that keep the lower copy, policies from use

- **Status:** Proposed (2026-12-30). The tier storage in decision 1 is the product owner's
  (2026-12-30); the rest follows from the design docs and is reviewed with the EP-36 pull requests.
- **Extends:** [ADR-0009](0009-hsm-storage-and-placement.md), which stays: its ledger, its operation
  queue and its rule that bytes go only by a queued `release`.

## Context

EP-14 built HSM with three tiers in its model and one in use. EP-36 has to move media down when it
is no longer needed online, bring it back on request with an ETA, keep near-air media online, and
notice a file that rots on disk (FR-HSM-1, 3, 4, 6). The requirements fix the outcome, not the
mechanism, and two of the mechanisms are expensive to change later: what a tier physically is, and
when bytes may be removed.

## Decision

1. **A tier is a storage target on an existing driver** (decided by the product owner). Near-line and
   offline are `fs` or `s3` targets. A tape library is used through a gateway that presents as one of
   them; Atlas has no tape driver. Offline may also be an S3 **archive** storage class, whose objects
   must be thawed before they are read.
2. **A target says how fast it reads** (`restore: { delaySec, mbPerSec }`), and an ETA is worked out
   from that and the bytes already queued to be read there. It is an estimate from configuration, not
   a measurement: an operator who sets it wrong gets wrong ETAs, and `atlas_hsm_restores_total` with
   `outcome="overdue"` shows it.
3. **A restore keeps the lower copy**, as a replica of the file. Sending the file down again then
   needs no second write, and a corrupt online copy has something to be repaired from. The price is
   that media online because it was restored is stored twice, which the hardware requirements already
   assume (the archive mirrors everything).
4. **A kept copy is read and hashed before the ledger relies on it.** It is about to become the only
   copy. The exception is an archive class, where reading means a thaw of hours: there the object's
   presence and size are checked, and the hash is the one taken as the bytes were sent.
5. **Use is placement in a schedule.** There is no as-run log, and the data model defines use as
   placements ([data-model §3.8](../architecture/data-model.md)). HSM keeps its own small read model
   from `schedule.updated` and `asset.approved`; it does not call Scheduling or MAM to decide.
6. **A policy only ever moves a file down, and nothing happens without one.** Restores move up. No
   tiering rule deletes: deletion stays MAM's purge.
7. **A sweep quarantines on proof only.** Two reads that disagree with the ledger, of a copy the ledger
   still names. A copy that cannot be read, or storage that does not answer, is reported and left:
   taking a good master off the air is worse than finding a bad one a day later. A quarantined file
   with a good copy is repaired without being asked.
8. **Only originals and broadcast masters are tiered by default.** Proxies, thumbnails and filmstrips
   stay online, so an asset that is offline can still be browsed and watched.

## Consequences

- One queue carries everything that touches bytes, so leases, retries, dead letters and the audit
  are the ones ADR-0009 already has. Restores run in their own worker loops: a move of a day's
  masters does not delay a file someone is waiting for.
- An operation's destination key now carries its attempt. With the operation id alone, a worker that
  outlived its lease could remove, as its own leftovers, the bytes the next worker had committed.
- An archive thaw cannot be tested against a real server in CI. The driver is held to a server that
  answers as S3 documents; the first site to use one has to try it.

## Revisit when

A site has a tape library with no gateway; an as-run log exists (use should then come from it); or
measured read speeds are wanted in place of configured ones.

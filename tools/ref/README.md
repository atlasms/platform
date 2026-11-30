# @atlas/ref — reference data as a promotable artifact

`npm run ref -- <command>` (EP-33.5, EP-33.6;
[configuration-and-reference-data.md §6](../../docs/architecture/configuration-and-reference-data.md#6-seed-as-code--environment-promotion)).

Reference data (settings, vocabularies, the Tier-1 registries) is normally typed into an
environment through Studio. This tool lets you **export** it as a file, **review** the diff,
**import** it into the next environment, and get a report of how a live environment has
**drifted** from the reviewed seed.

```bash
npm run ref -- export --out staging.json --sign release.private.pem     # from staging
git diff staging.json                                                    # review it
ATLAS_BASE_URL=https://prod.example \
  npm run ref -- import staging.json --verify release.public.pem --dry-run  # what it would do
ATLAS_BASE_URL=https://prod.example \
  npm run ref -- import staging.json --verify release.public.pem            # do it
npm run ref -- diff seed/reference --fail-on-drift                         # drift (CI)
npm run ref -- keygen --out release                                        # an Ed25519 pair
```

The target is `--url` or `ATLAS_BASE_URL` (default `http://localhost:30080`, the dev cluster). Sign
in with `ATLAS_TOKEN`, or with `ATLAS_USER` + `ATLAS_PASSWORD` (through the gateway's
`/auth/login`).

## Through the API, never the database

The CLI calls the same gateway routes as Studio. An import is therefore a run of ordinary admin
writes: the **owning service** authorizes each one (`config:admin`, `taxonomy:admin`, unscoped for
a deployment-level setting or a platform-wide profile), records it in `audit.recorded` with a
field-level delta, and announces it with `config.changed`. Each write is that service's
**compare-and-set** on the version read just before. If an administrator changes the same entry
in between, that entry fails with a 409 and is reported; it does not silently overwrite their
change.

## Import is additive

Per area, the import works out a plan, then writes:

| Entry is…               | Import                                                    |
| ----------------------- | --------------------------------------------------------- |
| in the bundle, not live | **created**                                               |
| in both, different      | **kept** and listed; changed only with `--update`         |
| in both, the same       | untouched; so a second import writes nothing (idempotent) |
| live, not in the bundle | **never touched.** Nothing is ever deleted                |

`--dry-run` prints the plan and writes nothing. One entry failing does not stop the others; the
exit code is 1 when any entry failed.

## The bundle

```jsonc
{
  "format": "atlas.reference-bundle",
  "formatVersion": 1,
  "exportedAt": "2026-11-30T12:00:00.000Z",
  "source": "https://staging.example", // informative only
  "areas": {
    "vocabularies": {
      "genre/drama": {
        "labels": { "en": "Drama", "fa": "درام" },
        "sortOrder": 1,
        "deprecated": false,
      },
      "genre/soap": {
        "labels": { "en": "Soap" },
        "sortOrder": 2,
        "deprecated": true,
        "replacedBy": "drama",
      },
    },
  },
  "digest": "sha256:…", // over the canonical areas
  "signature": { "alg": "ed25519", "keyId": "…", "value": "…" }, // over the digest, with --sign
}
```

Entries are keyed by **portable ids**, never by a database ULID. A bundle carries no versions,
timestamps or channel ids. The same data therefore exports to the same bytes and the same digest
from any environment, and a bundle exported from one channel can be imported into another. The
file is written with sorted keys, so a `git diff` of two exports shows only what changed.

The digest is checked on every read, so a bundle edited after export is refused. With `--verify`
(or `ATLAS_REF_PUBLIC_KEY`), an unsigned bundle, or one signed by a different key, is also
refused, before anything is written. If you pass no key, a signature is reported as **not
verified**. A hand-written seed file may leave out `digest`, as long as it is unsigned.

## Areas

| Area                 | Entry id                              | Written through                              |
| -------------------- | ------------------------------------- | -------------------------------------------- |
| `settings.mam`       | `<key>@deployment`, `<key>@channel`   | `PUT /settings/mam/{key}` (CAS on `version`) |
| `vocabularies`       | `<vocabulary>/<key>`                  | MAM's create / PATCH / merge                 |
| `notification-types` | the type key (channel overrides only) | `PUT /notification-types/{key}` (CAS)        |
| `transcode-profiles` | `channel/<id>`, `platform/<id>`       | MTS's create / replace (CAS)                 |

Some details per area:

- **Settings.** A `channel` entry means _the importing caller's channel_. A sensitive setting is
  redacted by the service, so it is never exported or imported. A `user` value belongs to a
  person and is not reference data.
- **Vocabularies.** A term merged into another is carried as `replacedBy: <key>` and merged last,
  so the term it points to exists by then. A merge cannot be undone, so a bundle that would
  un-merge a term fails for that term.
- **Built-in defaults are not entries.** That covers notification types as built in, built-in
  transcode presets and setting descriptor defaults: they are code.

**Not carried yet:** categories (a tree: moves and grants follow position), field schemas, roles,
storage targets (credential references), RIM's acceptance rules and recorders, and workflow
definitions. Each would be one more adapter in [`src/areas.ts`](src/areas.ts).

## Drift (EP-33.6)

`diff <bundle|dir>` uses the same plan, read the other way round, and prints Markdown: per area, what the
seed has that live lacks, what differs (field by field, both values), and what live has that the
seed does not. **Only the areas the seed declares are compared.** An area it leaves out is not
under its control. `--json` gives the plan as data; `--fail-on-drift` exits 1 on any drift.

- **[`seed/reference`](../../seed/reference/README.md)** is the reviewed seed.
- **[`reference-drift.yml`](../../.github/workflows/reference-drift.yml)** runs the report weekly,
  and on demand, against the environment named in repository secrets. With no secret set, it passes.
- **The smoke workflow** runs [`infra/smoke/reference.test.mjs`](../../infra/smoke/reference.test.mjs)
  (`npm run reference`) against the kind cluster. It runs the real binary through export,
  promotion, import, re-import, verification of a signed bundle and refusal of an edited one, and
  writes the seed's drift report into the job summary.

## Shape

The CLI needs **nothing but Node 24**: no dependencies, run straight from `src/main.ts`. It works on
an air-gapped bastion as it is. Every input and output goes through an `Io` object that
[`cli.ts`](src/cli.ts) is given (files, environment, `fetch`, the clock, stdout). The tests drive
the real commands against a stateful fake gateway, and the smoke test drives them against the real
services.

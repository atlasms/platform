# Reference-data seed

The reference data a fresh Atlas installation ships with, as
[reference bundles](../../tools/ref/README.md) (configuration-and-reference-data.md §6). They are
code-reviewed like any other change, and they are what the **drift report** compares a live
environment against:

```bash
npm run ref -- diff seed/reference                  # Markdown: what differs, field by field
npm run ref -- diff seed/reference --fail-on-drift  # exit 1 on any drift (CI)
```

Every `*.json` file here is read and merged. An id that two files define must agree, or the load
is refused. A hand-written file may leave out `digest`, provided it is unsigned.

**An area is under the seed only if a file declares it.** `defaults.json` declares three areas,
each empty: the product ships **no** stored settings, notification-type overrides or transcode
profiles. The defaults are code (descriptors, built-in types, built-in presets), so in a live
environment every entry in these areas is a deliberate change made since installation, and the
drift report lists it. `vocabularies` is not declared: the terms belong to the site, not to the
product. A site that wants its vocabularies under review exports them into its own bundle.

Nothing applies these files when a service starts. A site imports them with
`npm run ref -- import seed/reference`, which is additive: it creates what is missing and never
deletes anything.

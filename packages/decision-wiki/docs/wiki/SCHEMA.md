# Decision wiki schema

This directory is rendered by the decision-wiki plugin. The ledger under the decisions
directory is the source of truth; pages here are derived from it plus a curated preamble.

## Ledger record: `decisions/D-NNNN.md`

```markdown
---
id: D-0003
date: 2026-09-07T22:10:00.000Z
modules: [core]
supersedes: D-0001
provisional: false
session: <session id>
files: [src/core/ledger.ts, src/cli.ts]
---
## Statement
One sentence.
## Rationale
Why.
## Alternatives
What else was on the table and why it lost.
## Evidence
Links, measurements, test names.
## Reversal conditions
What would have to be true to revisit this.
```

- `modules` is a non-empty list of module names, or the single entry `"*"` (global: on every page).
- `supersedes`, `provisional`, `session`, `files` are optional.
- `Statement` and `Rationale` are required; empty sections render as _none recorded_.
- Records are append-only. `.index.json` maps id to content hash; lint fails on drift.
- A record is governing when nothing supersedes it. Superseded records render under History.

## Module page: `<module>.md`

1. Frontmatter: `module`, `globs`, `gate`, `generated_hashes` (block name to hash), `generated_at`.
2. Curated preamble: prose maintained via `/decision-wiki:curate`. Links sibling modules as
   `[[module]]` and cites decisions as `[D-NNNN]`. Never contains the generated-block marker text.
3. Generated blocks between `<!-- BEGIN GENERATED: name -->` and `<!-- END GENERATED: name -->`:
   `decisions` (governing, then History), `edges` (decisions shared with other modules),
   `global` (decisions mapped to `*`). Do not edit these by hand; run `generate`.
4. Anything else. `generate` rewrites only the block bodies, `generated_hashes`, `generated_at`, and
   the `module`/`globs`/`gate` keys; every other byte (prose between or after blocks, extra
   frontmatter keys) survives verbatim and is not a lint finding. A block missing from a page
   is appended at the end.

## Index page: `index.md`

One generated table row per module (name, gate, decision count, globs, why) plus counts of
global and unmapped decisions, inside the `index` generated block.

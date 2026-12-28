---
name: curate
description: Rewrite the curated preamble of a module's wiki page so its governing decisions read as one coherent story, with [[module]] links and [D-NNNN] citations, then lint. Use after several decisions have accumulated on a module or when a page still shows the placeholder preamble.
argument-hint: "<module>"
---

# decision-wiki: curate

Turn a module page's generated decision list into prose a newcomer can read in one pass.

## Read

The module is `$ARGUMENTS` (ask if empty; the module names are in `.claude/decision-wiki.json`).

1. Read `docs/wiki/<module>.md` in full. Everything above the first `<!-- BEGIN GENERATED:`
   marker is the curated preamble you own; everything inside generated blocks is rendered
   from the ledger and must not be edited by hand.
2. Read each governing record cited in the `decisions` block from `decisions/D-NNNN.md`, and
   skim the `edges` block to see which sibling modules share decisions with this one.

## Write

Replace only the preamble (keep the frontmatter and every generated block byte-for-byte):

- Open with what the module is for and the one or two constraints that shape it.
- Tell the decisions as a story: what was chosen, why, what it replaced. Cite every claim
  that rests on a record as `[D-NNNN]`. A sentence that starts with "We decided", "Always",
  "Never", or "Must" without a citation is flagged by lint.
- Link sibling modules as `[[module]]` where a decision crosses the boundary. Only modules in
  the config may be linked.
- Mention superseded decisions only as history ("originally X [D-0001], replaced by [D-0004]").
- Never write the literal marker text (`<!-- BEGIN GENERATED:` or `<!-- END GENERATED:`)
  inside the preamble.
- Keep the preamble concise. The hook supplies every governing statement, rationale and reversal condition separately.

## Verify

```bash
node "${CLAUDE_PLUGIN_ROOT}/src/cli.ts" -C "${CLAUDE_PROJECT_DIR}" lint --strict
```

Fix every error and every warning that lint attributes to this page. If lint reports a
`block-hash` error, a generated block was touched; run
`node "${CLAUDE_PLUGIN_ROOT}/src/cli.ts" -C "${CLAUDE_PROJECT_DIR}" generate` to restore it and re-apply only the
preamble change. Show the final preamble to the user.

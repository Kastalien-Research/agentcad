---
name: decide
description: Record a decision in the append-only ledger and regenerate the wiki. Use whenever a non-obvious choice is made while editing code (a design choice, a rejected alternative, a reversal of an earlier decision), and always before stopping a session that touched a gated module.
argument-hint: "[short statement of the decision]"
---

# decision-wiki: decide

Append one decision record and regenerate the module pages that cite it.

## Collect

Gather these before running the command. Use `$ARGUMENTS` as the statement if given. Do not
invent content; if a field is genuinely unknown, leave it empty rather than guessing.

| Field | Flag | Required | Guidance |
|---|---|---|---|
| Statement | `--statement` | yes | One sentence, present tense, the choice itself |
| Rationale | `--rationale` | yes | Why this and not something else; the constraints that decided it |
| Alternatives | `--alternatives` | no | What else was on the table and why each lost |
| Evidence | `--evidence` | no | Links, measurements, test names, doc URLs |
| Reversal conditions | `--reversal` | no | What would have to be true to revisit this |
| Modules | `--module` (repeatable) | yes, unless `--session` is given | Module names from `.claude/decision-wiki.json`, or `"*"` for global. With `--session` and no `--module`, the modules of the files this session touched are used; pass `--module` explicitly when the decision is narrower or wider than that |
| Supersedes | `--supersedes D-NNNN` | no | An earlier record this one replaces; must exist and not already be superseded |
| Provisional | `--provisional` | no | Mark when the decision is expected to be revisited soon |

Before writing, search the ledger for an existing record on the same question:

```bash
rg -il "<key phrase>" decisions/
```

If one exists and this decision changes it, pass `--supersedes` with its id instead of
recording a contradictory sibling.

## Run

Long text is easier to pass from files. Write each long field to a temp file and use `@path`:

```bash
node "${CLAUDE_PLUGIN_ROOT}/src/cli.ts" -C "${CLAUDE_PROJECT_DIR}" decide \
  --statement "..." \
  --rationale @/tmp/rationale.md \
  --alternatives @/tmp/alternatives.md \
  --evidence "..." \
  --reversal "..." \
  --module core \
  --session "${CLAUDE_SESSION_ID}"
```

`--session` stamps the record with the files this session touched (from the session state
file the PreToolUse hook maintains), infers `--module` from them when none is given, and lets
the Stop hook see the record. The Stop hook is per module: a record must list every gated
module whose files changed (or `"*"`) to clear the block for it. The command prints the new
id (for example `D-0007`) and regenerates the wiki.

## Show

Read the regenerated page for the primary module and show the new entry to the user:

```bash
cat docs/wiki/<module>.md
```

Then run `node "${CLAUDE_PLUGIN_ROOT}/src/cli.ts" -C "${CLAUDE_PROJECT_DIR}" lint` and fix anything it reports. If the
module's curated preamble now reads as stale, offer `/decision-wiki:curate <module>`.

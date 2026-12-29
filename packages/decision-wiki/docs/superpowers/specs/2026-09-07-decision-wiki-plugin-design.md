# decision-wiki: a Claude Code plugin for per-module decision context

Date: 2026-09-07
Historical design, amended 2026-09-08.

> **Superseded for first changes and testing on 2026-12-28.** The [current contract](../../../README.md#hooks)
> and [D-0010](../../../decisions/D-0010.md) require complete per-agent delivery before edits or
> deletions. The former byte budgets, immediate retry, permission on preflight failure,
> and concurrent first-write exceptions below are historical. [Direct-use tests](../../../README.md#testing)
> govern acceptance.

## Problem

When an agent session changes code, the reasons behind the change evaporate when the session
ends. A later session (or a human) finds a curious choice and has no way to recover why it was
made, what alternatives lost, or what else was touched at the same time. Human organizations
have the same problem; agentic ones have it by default.

decision-wiki gives Claude Code a reliable mechanism to inherit a module's decision context
before editing it, and to record new decisions so the next session inherits them.

## Prior art in this directory

This directory held a consumer install of an earlier compiled build: two ~285KB Effect-bundled
hooks under `.claude/decision-wiki/`, a config, a settings.json wiring PostToolUse and
SessionStart, and a seeded `docs/wiki/`. Its `docs/wiki/SCHEMA.md` and `config.schema.json` are
the behavioral reference for this rebuild. The install is removed once the plugin covers it.

Karpathy's LLM-wiki pattern is the conceptual reference: raw sources feed an LLM-maintained
wiki with an index and interlinked pages. Here the raw source is an append-only decision ledger.

## Settled decisions

| Question | Decision |
|---|---|
| Relationship to prior install | Reimplement from spec as a real plugin; remove the install |
| Enforcement | PreToolUse denies the first Edit/Write per module per session and injects the page in the reason; recording stays advisory in-session, gated by CI and a Stop hook for gated modules |
| Page authorship | Hybrid: hash-locked generated blocks from the ledger plus Claude-curated prose |
| Runtime | Node 24 + TypeScript run natively (erasable syntax only), zero runtime deps, `node --test` |
| Ledger | One markdown file per decision with YAML frontmatter |
| Record fields | statement, rationale, alternatives, evidence, reversal conditions, modules, supersedes, provisional, plus auto-captured session id and files touched |
| Module mapping | Explicit globs in `.claude/decision-wiki.json` |
| Layout | This directory is the plugin repo and dogfoods itself |
| Architecture | One CLI; hooks are `hook <event>` subcommands of it (approach A) |
| Agent hooks | Not in v1; see Future work |

## Architecture

```
.claude-plugin/plugin.json          manifest
.claude-plugin/marketplace.json     local marketplace so this repo installs itself
hooks/hooks.json                    SessionStart, PreToolUse, Stop -> src/cli.ts hook <event>
skills/init/SKILL.md                /decision-wiki:init
skills/decide/SKILL.md              /decision-wiki:decide
skills/curate/SKILL.md              /decision-wiki:curate
bin/decision-wiki                   shell shim -> node src/cli.ts
src/cli.ts                          argv and stdin -> core; the only entrypoint
src/core/config.ts                  load/validate config, resolve paths
src/core/ledger.ts                  parse/write records, id allocation, index, governing set
src/core/modules.ts                 glob resolution, self-exclusion paths
src/core/render.ts                  pages, index, generated blocks, hashes
src/core/lint.ts                    rules
src/core/check.ts                   gated-module change vs appended decision
src/core/state.ts                   per-session state
src/core/hooks.ts                   the three hook handlers, pure over (input, repo, state)
test/*.test.ts                      unit + hook contract tests
docs/wiki/                          this repo's own wiki (dogfood)
decisions/                          this repo's own ledger (dogfood)
```

All core functions take a `Repo` value (root, resolved paths, config) and return data. Only
`cli.ts` reads stdin, writes stdout, and sets exit codes.

## Data

### Config: `.claude/decision-wiki.json`

```json
{
  "version": 1,
  "paths": { "decisionsDir": "decisions", "wikiDir": "docs/wiki", "stateDir": ".claude/state/decision-wiki" },
  "budgets": { "injectionBytes": 8192, "pageWholesaleBytes": 4096 },
  "modules": {
    "core": { "globs": ["src/**"], "why": "…", "gate": false }
  }
}
```

Module names match `^[a-z0-9]+(?:-[a-z0-9]+)*$`. `paths` and `budgets` default to the values
above when omitted. The earlier schema's top-level `decisions` map (config-assigned module
membership) is dropped: modules live on the record.

### Ledger: `decisions/D-NNNN.md`

Ids are `D-` plus a zero-padded four-digit integer, allocated as max existing plus one.

```markdown
---
id: D-0003
date: 2026-09-07T22:10:00Z
modules: [core]
supersedes: D-0001
provisional: false
session: 0f3c2a1e-7b6d-4e5f-9a8b-1c2d3e4f5a6b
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

`modules` is a non-empty list of module names or the single entry `"*"` (global: appears on every
page). `supersedes`, `provisional`, `session`, `files` are optional. `Statement` and `Rationale`
are required sections; the others render as `_none recorded_` when empty.

Append-only: `decide` creates files; nothing edits or deletes one. `decisions/.index.json` maps
id to content hash and is written by `decide` and `generate`. Lint fails if a record's hash
differs from its indexed hash. A decision is governing when no record supersedes it; superseded
records render under a History subsection.

### Wiki: `docs/wiki/<module>.md`, `docs/wiki/index.md`, `docs/wiki/SCHEMA.md`

Page anatomy (unchanged from the earlier SCHEMA.md):

1. Frontmatter: `module`, `globs`, `gate`, `generated_hashes` (block name to hash), `generated_at`.
2. Curated preamble: prose maintained by Claude via `/decision-wiki:curate`. Links sibling modules
   as `[[module]]`, cites decisions as `[D-NNNN]`. Never contains the literal marker text.
3. Generated blocks between `<!-- BEGIN GENERATED: name -->` and `<!-- END GENERATED: name -->`:
   `decisions` (governing, then History), `edges` (decisions this module shares with others, with
   `[[links]]`), `global` (decisions mapped to `*`).

`generate` rewrites only the generated blocks and frontmatter hashes; the preamble is untouched.
On a missing page it writes a page with the placeholder preamble. Second run writes nothing.

`index.md` has one generated table row per module: name link, gate, decision count, globs, why;
plus counts of global and unmapped decisions.

## Hooks

Declared in `hooks/hooks.json` with exec-form commands:

```json
{ "type": "command", "command": ["node", "${CLAUDE_PLUGIN_ROOT}/src/cli.ts", "hook", "pre-tool-use"], "timeout": 10 }
```

### SessionStart (startup, resume, clear, fork)

If no config: exit 0, no output. Otherwise emit `hookSpecificOutput.additionalContext` with the
consult contract (governing decisions arrive on first Edit/Write; ledger is truth; record with
`/decision-wiki:decide`; search before claiming absence) and the module table. Prunes session
state files older than seven days.

### PreToolUse, matcher `Edit|Write|MultiEdit|NotebookEdit`

Resolve `tool_input.file_path` (or `notebook_path`) relative to `cwd`, then in order:

1. Under `wikiDir`, `decisionsDir`, or `stateDir`: allow, no output.
2. No module match: allow, no output.
3. Module already surfaced this session: allow; append path to `touched`.
4. First touch: deny. `permissionDecisionReason` is the page when it fits in
   `pageWholesaleBytes`, else the generated blocks plus a pointer to the page for the preamble,
   truncated to `injectionBytes` with a marker. The reason ends with:
   "Retry the edit now; it will be allowed." Mark module surfaced.
5. Any internal error (missing config, parse failure): allow, one line to stderr, exit 0.

Output shape:

```json
{ "hookSpecificOutput": { "hookEventName": "PreToolUse", "permissionDecision": "deny", "permissionDecisionReason": "…" } }
```

A file matching several modules surfaces each unsurfaced one in a single denial.

### Stop

If `touched` contains a file in a gated module and no record under `decisionsDir` was created
after `startedAt`, and `stopBlocked` is false: block with a reason naming the modules and
`/decision-wiki:decide`, set `stopBlocked`. Otherwise allow. Ungated modules never block.

Output shape: `{ "decision": "block", "reason": "…" }`; verify the exact Stop contract against the
hooks reference during implementation and record the receipt in the plan.

### State: `<stateDir>/<session_id>.json`

```json
{ "startedAt": "2026-09-07T22:00:00Z", "surfaced": ["core"], "touched": ["src/cli.ts"], "stopBlocked": false }
```

`init` appends `stateDir` to `.gitignore`.

## CLI

`node src/cli.ts <command>`; `bin/decision-wiki` is a shell shim.

- `init` writes config with one placeholder module, `docs/wiki/index.md`, `docs/wiki/SCHEMA.md`,
  `docs/wiki/<placeholder>.md`, empty `decisions/`, gitignore entry. Refuses to overwrite config.
- `decide --statement S --rationale R [--alternatives A] [--evidence E] [--reversal V]
  [--module m]... [--supersedes id] [--provisional] [--session id]` writes the record, stamps
  `files` from session state when `--session` is given, runs `generate`, prints the id. Text flags
  accept `@path` to read from a file. Fails if `--supersedes` names an unknown id or an already
  superseded one.
- `generate` renders pages and index; idempotent.
- `lint [--strict]` exit 1 on any error.
- `check <base> <head>` exit 1 when a gated module changed with no record added in the range.
- `hook <session-start|pre-tool-use|stop>` reads hook JSON on stdin.

Exit codes: 0 ok, 1 command failure, 2 usage error.

## Skills

All user-invocable, namespaced `/decision-wiki:<name>`.

- **init**: run `init`, then inspect the repo layout and propose real module globs to replace the
  placeholder, writing them on confirmation.
- **decide**: collect statement, rationale, alternatives, evidence, reversal conditions, modules,
  supersedes; run `decide --session ${CLAUDE_SESSION_ID}`; show the regenerated page.
- **curate**: given a module, read its page and governing decisions, rewrite the preamble so the
  decisions read as a coherent story with `[[module]]` links and `[D-NNNN]` citations, run
  `lint`, fix what it flags.

## Lint rules

Errors:
- generated block hash mismatch
- `[[module]]` link to a module not in config
- `[D-NNNN]` citation to an unknown id
- ledger record content hash differs from index
- `supersedes` target unknown
- page exists for a module not in config, or module in config with no page
- marker text inside the preamble

Warnings (errors under `--strict`):
- decision mapped to no module (only reachable via the ledger)
- gated module with zero decisions

Warning only: a preamble line starting with "We decided", "Always", "Never", or "Must" that
carries no `[D-NNNN]` citation.

## CI check

`check <base> <head>`: `git diff --name-only base..head`, resolve to modules, fail when a gated
module changed and no path under `decisionsDir` was added in the same range. The same core
function backs the Stop hook with "since session start" replacing the git range.

## Error handling

Hooks never block on our own failure: every internal error is allow + stderr + exit 0. The CLI
fails loudly with a one-line message and exit 1. Config is validated on load with specific
messages (unknown module name pattern, empty globs, budget out of range).

## Testing

- Unit (`node --test test/*.test.ts`): ledger parse/write round-trip and id allocation; glob
  resolution including self-exclusion; page rendering with hash stability; idempotent generate;
  each lint rule with a fixture that trips it; check over a synthetic diff list.
- Hook contract: spawn `src/cli.ts hook <event>` in a temp repo with real stdin JSON; assert exit
  code and stdout JSON for first-touch deny, retry allow, unmapped allow, wiki-path allow,
  broken-config allow, Stop block-then-pass, SessionStart with and without config.
- Live: `claude --plugin-dir .` in this repo with `core` mapped to `src/**` and gated; a real
  session edits a file, hits the deny, retries, records a decision, curates, lints clean. This is
  the deliverable demo and the dogfood.

## Future work

- **Contradiction detection (agent hook).** The one genuinely agent-shaped job: at Stop, an
  agent reads the session's touched files and the governing decisions for their modules and
  flags a change that contradicts a decision, asking for a revert or a superseding record.
  Semantic, not derivable from globs. Deferred because it costs a model call per session end,
  is not contract-testable, and the agent-hook return contract was not verified. Ship as an
  opt-in `userConfig` flag over the same `check` core.
- MCP tool surface (`decide`, `lookup`, `curate`) over the same core.
- `init` auto-suggesting modules from repo layout beyond what the skill does interactively.


## Amendments from the implementation runs (2026-09-08)

Five independent implementations were built from this spec, graded by a hard grader
(`grading/grade.ts`), and reviewed. These amendments record what the runs established. Where an
amendment contradicts text above, the amendment wins.

### Hook contracts, verified
- Exec-form hook commands are `"command": "node", "args": ["${CLAUDE_PLUGIN_ROOT}/src/cli.ts", "hook", "<event>"]`.
  The array-valued `command` written above is not a documented shape; `claude plugin validate`
  rejects it and the entry is ignored at runtime. All five implementers found this independently.
- Stop blocks with top-level `{"decision": "block", "reason": "..."}`. The docs call this the
  current format for Stop. Two implementers confirmed it in headless live sessions; the block
  reason reached the model.
- PreToolUse deny and SessionStart context use `hookSpecificOutput` as written above.
- `claude plugin validate .` validates only the marketplace manifest when
  `.claude-plugin/marketplace.json` exists. Validate the plugin manifest explicitly:
  `claude plugin validate .claude-plugin/plugin.json`.

### Stop gate and CI check: no timestamps
"Created after startedAt" is withdrawn. Every candidate implemented it with file mtime or
birthtime, which git checkout, pull, stash, and rebase refresh on existing records; one
candidate also truncated timestamps to seconds and compared with `>=`, so a record written in
the same second as the first touch satisfied the gate. Replacement rule:

- The session state file carries `knownIds`, a snapshot of ledger ids taken when the state file
  is created. A record is new this session iff its id is not in `knownIds`, or its `session`
  frontmatter equals the session id.
- SessionStart creates the state file when the repo has a config. PreToolUse and Stop create it
  lazily if it is missing. Without this, a decision recorded before the first edit (plan-first
  sessions) did not count and Stop blocked spuriously.

### Coverage is per module; the one-shot is per module set
"Any decision file added" is withdrawn as too weak: it let a decision for an unrelated module
satisfy the gate. Replacement rule, applied identically by Stop and `check`:

- A gated module is *uncovered* when it has a touched (or changed) file and no new decision whose
  `modules` includes it or `*`.
- Stop blocks iff the uncovered set is non-empty and is not a subset of `stopBlockedFor`
  (a string array replacing the boolean `stopBlocked`). On block, `stopBlockedFor` becomes the
  union. Touching a second gated module after a block therefore blocks again, once.
- The block reason lists each uncovered module with its touched files and the exact
  `/decision-wiki:decide --module <m>` invocation.

### State writes are atomic and merged
Claude Code runs PreToolUse hooks concurrently for parallel tool calls. With plain overwrite, six
concurrent hooks lost four of six touched files in the grader. State is written to a temp file
and renamed over the target, and before writing the current file is re-read and its
`surfaced`, `touched`, and `stopBlockedFor` arrays unioned with the in-memory copy.

### Pages: nothing outside a generated block is ever dropped
`generate` replaces only the text between each BEGIN/END marker pair and the frontmatter hashes.
Prose between or after blocks is preserved verbatim and is not a lint error. One candidate
silently dropped it; another made it a lint error. Neither is acceptable for a wiki the model
curates.

### CLI
- `decide` rejects a module name not in config (exit 1). One candidate warned and proceeded,
  producing an unmapped record from a typo.
- `decide --session <id>` with no `--module` infers modules from the session's touched files;
  with nothing inferable it is a usage error. Without `--session`, `--module` is required.
- Hooks with no `session_id` act statelessly: allow, no state written.
- Every lint error names its remedy.
- Timestamps are ISO with millisecond precision.

### Live test recipe
`npm run test:live` (`scripts/live-demo.sh`) creates a temp repo with one gated module, runs
`claude -p --model haiku --plugin-dir <plugin> --permission-mode acceptEdits` with an edit
prompt, and asserts the state file shows the module surfaced, the file touched, and the module in
`stopBlockedFor`. It costs a model call and is not part of `npm test`. Two candidates ran this
by hand; it is the only proof that Claude Code loads the hooks and delivers the deny reason.

### State file shape (amended)
```json
{ "startedAt": "2026-09-08T00:55:40.891Z", "knownIds": ["D-0001"], "surfaced": ["core"], "touched": ["src/cli.ts"], "stopBlockedFor": [] }
```

### Context identity (added 2026-09-08 after headless probes)

Three facts about how Claude Code delivers context, each established by a headless probe
(`scripts/probes.sh`), and the rule each one forces:

- Subagent tool calls carry the parent's `session_id` plus an `agent_id`. A subagent's first
  touch used to surface the module for the whole session, so the parent's context never got
  the page. `surfaced` is now keyed per context (`agent_id/module` for subagents); `touched`,
  `knownIds`, and `stopBlockedFor` stay shared so the parent's Stop gates subagent edits.
- `compact` and `clear` rebuild the model's context and lose injected pages. SessionStart now
  matches `compact` too, and on `compact` or `clear` it empties `surfaced` and keeps the rest.
- Parallel tool calls in one turn run PreToolUse hooks concurrently, and the surfaced check was
  outside the lock, so a fresh module could be denied up to three times with the full page each
  time. The claim now happens under the lock: one hook injects, the rest are allowed and
  touched. A one-line deny for the losers was considered and rejected because the hook cannot
  distinguish a concurrent sibling from the model's retry without a timing heuristic.
- An 8KB deny reason reaches the model intact (the model's verbatim copy matched 8081 of 8186
  characters and paraphrased only the tail). The `injectionBytes` default stands.

### Injection content (added 2026-09-08)

The deny reason is, in order: an **Imported by** line listing files in mapped modules whose
relative imports resolve to the touched file (with `[[module]]` links), then each claimed
module's page without frontmatter: curated preamble first, then the decisions, edges, and
global blocks. Over `pageWholesaleBytes` the global block becomes a pointer; `injectionBytes`
truncates the tail. The earlier rule dropped the preamble first, which discarded the synthesis
and kept the hashes. Value experiment: docs/experiments/2026-09-08-value-ab.md.

### Known weakness kept

The gate can be satisfied by a low-effort decision record. Nothing mechanical distinguishes a
real rationale from a placeholder; that is the contradiction-detection agent hook's job (Future
work) and is out of scope for v1.

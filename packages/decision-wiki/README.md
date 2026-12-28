# decision-wiki

This local MIT distribution starts from
[321c6691](https://github.com/Kastalien-Research/decision-wiki/tree/321c6691e0e70d4b9afb606de2e3f34401612055).
The historical decisions and standalone Claude Code hooks travel with the CLI.
The version 1 [integration exports](index.ts) also serve Unicomplex, whose
adapter can request another delivery for new, addressed questions.
Use one hook owner per project. For this distribution, use the local path
in the installation instructions below. The GitHub command selects upstream.
Run `node --test test/*.test.ts` here with Node 24 for standalone checks.

Writers in this distribution serialize on `.write-lock` inside the configured
decisions directory. An interrupted writer can leave a lock. A timeout refuses
the next write. Verify all writers have exited, inspect the ledger, index and
pages and check for an already appended record before manually clearing an
orphaned lock. Earlier releases do not participate in this lock.
No project is enrolled by merely including this package.

**Before an agent can edit or delete code in a module for the first time in a session,
it must receive every governing decision for that module, the full rationale for each,
and all recorded reversal conditions in its own context.** This is why decision-wiki exists.

The ledger stores one Markdown file per decision under `decisions/`. A module's wiki page
combines a curated introduction and generated records. New decisions are appended so that
the next agent inherits why the code works this way and when to revisit it.

The standalone plugin uses Claude Code with [PostToolBatch](https://code.claude.com/docs/en/hooks#posttoolbatch)
and Node 24 or newer. It has no runtime dependencies.

## Install

User level is the default: install once and every repository gets the hooks. They are inert in
a repository with no `.claude/decision-wiki.json` (SessionStart emits nothing, PreToolUse
allows), so a global install costs nothing until a repo opts in with `init`.

This repository is its own marketplace (`.claude-plugin/marketplace.json` lists the plugin),
so installing takes two commands. From GitHub:

```bash
claude plugin marketplace add Kastalien-Research/decision-wiki
claude plugin install decision-wiki@decision-wiki          # --scope user is the default
```

From a local clone, give the path instead of the GitHub slug:

```bash
claude plugin marketplace add /path/to/decision-wiki
claude plugin install decision-wiki@decision-wiki
```

Repository level is optional, for a team that wants the plugin pinned to one project:

```bash
claude plugin install decision-wiki@decision-wiki --scope project
```

For development, load a checkout directly without installing:

```bash
claude --plugin-dir /path/to/decision-wiki
```

Installing copies the plugin into `~/.claude/plugins/cache/`, so after the repository changes
run `claude plugin update decision-wiki` to refresh the installed copy.

Then in the target repository run `/decision-wiki:init` (or `decision-wiki init`).

## CLI

`bin/decision-wiki` is a shell shim for `node src/cli.ts`. Exit codes: 0 ok, 1 command
failure, 2 usage error.

Global option `-C <dir>` (before the command) runs as if started in `<dir>`. The skills always
pass `-C "${CLAUDE_PROJECT_DIR}"` so a record lands in the project even when the shell's working
directory is elsewhere; in one headless session a `decide` call ran with its cwd in a different
repository and appended to that repository's ledger.

| Command | What it does |
|---|---|
| `init` | Writes `.claude/decision-wiki.json` with one `placeholder` module, `docs/wiki/index.md`, `docs/wiki/SCHEMA.md`, `docs/wiki/placeholder.md`, an empty `decisions/`, and a `.gitignore` entry for the state directory. Refuses to overwrite an existing config. |
| `decide --statement S --rationale R [--alternatives A] [--evidence E] [--reversal V] [--module m]... [--supersedes D-NNNN] [--provisional] [--session id]` | Appends a record with the next id, stamps `files` from session state when `--session` is given, updates `decisions/.index.json`, runs `generate`, prints the id. Text flags accept `@path` to read from a file. With `--session` and no `--module`, modules are inferred from the session's touched files; nothing inferable is a usage error (exit 2). Without `--session`, `--module` is required. Exit 1 when `--supersedes` names an unknown or already superseded id, or when a module is not in config. |
| `generate` | Renders module pages and `index.md`, rewriting only generated blocks and frontmatter hashes. Idempotent: a second run writes nothing and prints nothing. |
| `lint [--strict]` | Checks ledger and wiki. Exit 1 on any error; under `--strict`, warnings are errors too (except the advisory rule below). |
| `check <base> <head>` | `git diff --name-only base..head`; exit 1 when a gated module changed and no `decisions/D-NNNN.md` added in the range (read at `head`) has that module or `*` in its `modules`. Per module: a record mapped to an unrelated module does not cover the change. |
| `hook <session-start\|pre-tool-use\|post-tool-batch\|pre-model-request\|stop>` | Runs a hook handler over Claude Code hook JSON on stdin. Always exits 0. |

### Config: `.claude/decision-wiki.json`

```json
{
  "version": 1,
  "paths": { "decisionsDir": "decisions", "wikiDir": "docs/wiki", "stateDir": ".claude/state/decision-wiki" },
  "modules": {
    "core": { "globs": ["src/**"], "why": "…", "gate": true }
  }
}
```

`paths` defaults to the values above. Legacy `budgets` settings are ignored. Module names match
`^[a-z0-9]+(?:-[a-z0-9]+)*$`; `globs` are repo-relative and matched with `node:path`
`matchesGlob`. Files under `wikiDir`, `decisionsDir`, and `stateDir` never match a module.

Record format and page anatomy are documented in `docs/wiki/SCHEMA.md` (written by `init`).

## Hooks

The first attempted change resolves all matching modules. The plugin reads the current
ledger even if a generated page is missing or stale. It includes provisional decisions and
globals, excludes superseded records and delivers shared decisions once per request.
A curated preamble and a list of known importers can supplement the required fields.

1. `SessionStart` snapshots the existing ledger IDs. An unconfigured project stays inert.
2. `PreToolUse` holds each attempted change until the affected modules are covered.
   It never treats preparing a response as delivery. If a configured preflight cannot load
   the configuration, read the ledger, or save state, the attempted change is denied.
3. Claude Code's `PostToolBatch` reports the tool results that will go to the model.
   The plugin checks the originating tool call and a digest of the complete payload.
   Parallel edits wait for this step. If Claude alters the payload, the edit stays
   blocked and the next attempt sends the missing material again.
4. Claude Code 2.1.358 shortens oversized individual denials. The plugin divides a large
   payload into consecutive parts, preserving the entire text. Each retry delivers the
   next part while the edit remains blocked. There is no maximum total size imposed by
   the wiki. The host still needs enough model context for the records.
5. AgentCAD's Codex integration uses unlimited `additionalContext` on the blocking hook
   and `PreModelRequest` as the batch boundary. Codex does not provide Claude's
   per-result echo. Its adapter depends on the configured host honoring that setting.
6. A later attempt with every module covered can proceed. The paths enter `touched`
   when permission is granted. A later tool failure can still prevent the actual change.

### Session state

Each agent has its own delivery progress per module in `<stateDir>/<session_id>.json`.
The parent and its subagents share `touched`, `knownIds` and `stopBlockedFor`. A
`compact` or `clear` event resets delivery. State from preview-based versions requires
fresh delivery. State updates read the latest snapshot under a lock, write a temporary
file, then rename it into place.

`gate` controls the **Stop** check only. Every mapped module receives decisions.
A touched gated module needs a new decision mapped to it or to `*`. A record counts
as new if its ID was absent from the initial snapshot or its `session` matches.
Stop blocks once per uncovered module set. New uncovered modules can trigger another
block. Unmapped files, wiki pages, ledger files and session state are exempt.

### Coverage

The standalone hook handles Edit, Write, MultiEdit, NotebookEdit and direct shell changes
such as literal `rm`, `git rm`, `unlink` and `mv`. The Codex adapter handles multi-file
`apply_patch` operations including additions, deletions and both ends of a move. A
change that touches multiple modules waits for all of them.

Hooks see only calls the client routes to them. Arbitrary programs, unrecognized shell
constructs, external editors, disabled hooks and host timeouts can bypass a client
hook. Use explicit paths and the supported tools. This plugin does not mediate filesystem
access by other processes.

## Skills

All user-invocable, namespaced `/decision-wiki:<name>`:

- `init`: run `init`, inspect the repo layout, propose real module globs, write on confirmation.
- `decide`: collect the record fields, search the ledger for an existing record first, run
  `decide --session ${CLAUDE_SESSION_ID}`, show the regenerated page.
- `curate <module>`: rewrite the preamble as a story with `[[module]]` links and `[D-NNNN]`
  citations, run `lint --strict`, fix what it flags.

## Lint rules

Errors:

| Rule | Trips when |
|---|---|
| `block-hash` | a generated block's content hash differs from `generated_hashes` in the page frontmatter |
| `block-missing` | a page lacks one of its generated blocks |
| `link-unknown` | `[[module]]` names a module not in config |
| `cite-unknown` | `[D-NNNN]` names an id not in the ledger |
| `ledger-index` | a record's content hash differs from, or is missing in, `decisions/.index.json` |
| `supersedes-unknown` | a record supersedes an id that does not exist |
| `page-orphan` | a page exists for a module not in config |
| `page-missing` | a module in config has no page |
| `marker-in-preamble` | the preamble contains `<!-- BEGIN GENERATED:` or `<!-- END GENERATED:` |
| `ledger-parse` | a record cannot be parsed (bad id, missing Statement/Rationale, unknown section, `*` mixed with names) |

Warnings, errors under `--strict`:

| Rule | Trips when |
|---|---|
| `unmapped-decision` | a record's modules contain no configured module and not `*` |
| `gated-empty` | a gated module has zero decisions |

Advisory (warning even under `--strict`):

| Rule | Trips when |
|---|---|
| `uncited-assertion` | a preamble line starts with "We decided", "Always", "Never", or "Must" and carries no `[D-NNNN]` |

## CI check

```bash
decision-wiki check origin/main HEAD
```

Fails when a gated module changed in the range and no `decisions/D-NNNN.md` added in the
range (read from `head`, so the check is about the range, not the worktree) maps to that
module or to `*`. The output lists each uncovered module with its changed files and the
`/decision-wiki:decide --module <m>` call that would cover it. The same core function backs
the Stop hook, with "new this session" (see `knownIds`) replacing the git range.

## Testing

```sh
npm test
node src/cli.ts lint --strict
node grading/grade.ts . --live
```

The grader uses real Claude Code sessions in disposable projects. It needs an authenticated
client and consumes model usage. One agent configures a service using randomized values
from the governing decisions and deletes a file in a different module. Another attempts
six parallel first writes. The grader checks the actual tool results against every
expected decision field, the ordering of attempts and the files and state on disk.
Assistant wording has no effect on the verdict.

Run either scenario alone with `npm run test:live` or `DW_BATCH=1 npm run test:live`.
`DW_MODEL` selects the model and `DW_KEEP=1` retains the project and event log locally.
Without `--live`, the grader reports direct use as untested and cannot return PASS.
`npm test` runs local tests for diagnosis, including damaged responses, missing state
and concurrent access.

### Evidence that it changes behavior

`docs/experiments/2026-09-08-value-ab.md`: three scenarios where a recorded decision explains a
curious piece of code and a task tempts reversing it. With the plugin the model avoided the
violation in 6 of 6 haiku runs and 2 of 2 sonnet runs, citing the decision; with no context
it violated 4 of 6; with the wiki merely present on disk it violated 6 of 6; with a CLAUDE.md
telling it to read the wiki, 4 of 6. A two-session run shows a reason recorded in one session
reaching the next and shaping its reversal record. Runners under `scripts/experiments/`.

### Headless probes

`scripts/probes.sh bigreason` runs the live edit and deletion scenario from this checkout.
`subagent`, `quickstart` and `curate` inspect the installed plugin in disposable projects.

### Contributing

This repository dogfoods the plugin: `src/**` is a gated module, the ledger in `decisions/` is
the truth, and `docs/wiki/` is its projection. With the plugin installed, a session here gets
the module table at start and the core page on its first edit under `src/`. Record decisions
with `/decision-wiki:decide` before stopping; `npm test`, `node src/cli.ts lint --strict`, and
`node grading/grade.ts . --live` must all pass.

### Known gaps

- Dotfiles are not matched by module globs: `src/**` does not cover `src/.env.ts`, because
  `node:path` `matchesGlob` excludes dot segments by default and the plugin has no glob engine
  of its own. Name such files explicitly in a module's globs if they need to be governed.

## Assumptions

Where the spec was silent, these choices were made:

- **Repo root discovery**: the config is found by walking up from the hook's `cwd` (or the
  CLI's working directory) to the first directory containing `.claude/decision-wiki.json`.
- **Content hashes** are the first 16 hex characters of SHA-256, for both the ledger index and
  the generated blocks. A block's hash covers the text between its marker lines.
- **`generate` and the index**: `generate` adds index entries for records that have none and
  never overwrites an existing hash, so a hand-edited record keeps failing lint until the index
  is corrected deliberately ([D-0002]).
- **`generated_at`** changes only when a block's hash changes; otherwise the existing value is
  kept, which is what makes a second `generate` a no-op.
- **`decide` requires `--module`** unless `--session` is given, in which case modules are
  inferred from the session's touched files; `"*"` is accepted alone; names not in config
  are a command failure. The lint warning `unmapped-decision` therefore only arises when a
  module is later removed from config.
- **"New this session"** is decided by `knownIds` and the record's `session` field only.
  The spec's "created after `startedAt`" was implemented with file times in the candidates
  and dropped here (see State machine for why).
- A mapped edit with no session ID stays blocked and writes no state.
- **Stop blocking is a one-shot per module set**, not per session: `stopBlockedFor` grows as
  new gated modules are touched after a block.
- **The state lock** is a directory (`<session>.json.lock`) taken with `mkdir`; a lock older
  than ten seconds is treated as stale. Lock contention holds the proposed change.
- **`check` reads added records from `head`** with `git show`, so it judges the range even
  when the worktree has moved on; an unparsable added record fails the command (exit 1).
- **Index page** (`docs/wiki/index.md`) has a single generated block named `index` and its
  own `generated_hashes`; it and `SCHEMA.md` are not treated as module pages by lint.
- **Text outside generated blocks** (between or after blocks) and frontmatter keys the
  plugin does not own are preserved byte for byte by `generate`; only the block bodies,
  `generated_hashes`, `generated_at`, and the `module`/`globs`/`gate` keys are rewritten. A
  block missing from a page is appended at the end. Such prose is not a lint finding.
- **Two extra core files** beyond the spec's list: `src/core/frontmatter.ts` (the YAML-subset
  reader/writer shared by ledger and pages) and `src/core/init.ts` (`init` has no `Repo` yet, so
  it does not fit the other modules' `Repo`-in, data-out shape).
- **`.gitignore`**: `init` skips the entry when an existing line already covers the state
  directory (this repo's `.claude/state/` does).
- **SessionStart matcher** is `startup|resume|clear|fork` as specified; `compact` is left out
  because the consult contract is already in the transcript.

## Future work

- **Contradiction detection (agent hook).** The one genuinely agent-shaped job: at Stop, an
  agent reads the session's touched files and the governing decisions for their modules and
  flags a change that contradicts a decision, asking for a revert or a superseding record.
  Semantic, not derivable from globs. Deferred because it costs a model call per session end,
  is not contract-testable, and the agent-hook return contract was not verified. Ship as an
  opt-in `userConfig` flag over the same `check` core.
- MCP tool surface (`decide`, `lookup`, `curate`) over the same core.
- `init` auto-suggesting modules from repo layout beyond what the skill does interactively.

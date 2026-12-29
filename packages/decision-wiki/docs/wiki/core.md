---
module: core
globs: [src/**]
gate: true
generated_hashes:
  decisions: 27029bcc0d6e0104
  edges: ab4c84873ff3db90
  global: 5393b6777e1ec8d6
generated_at: 2026-12-28T09:07:58.866Z
---
# core

The `core` module is the CLI (`src/cli.ts`) and the pure functions under `src/core/` it
drives: config loading, the ledger, module glob resolution, page rendering, lint, the CI
check, session state, and the three hook handlers. Two constraints shape everything here:
the code runs on Node 24 with TypeScript stripped at load time and no runtime dependencies,
and hooks must never block a session because of our own failure.

The ledger is append-only in practice as well as in policy. `generate` fills in missing index
entries but never rewrites an existing hash, so a hand-edited record keeps failing lint until
the index is corrected on purpose [D-0002]. That is why `decide` is the only sanctioned way
to add to `decisions/`.

Files are mapped to modules with `node:path` `matchesGlob` rather than a home-grown matcher,
which keeps the zero-dependency rule without owning glob edge cases [D-0003]. The hook wiring
that feeds paths into that matcher lives in [[plugin]]; it uses the documented exec form so
`${CLAUDE_PLUGIN_ROOT}` is passed as one argument with no shell involved [D-0001].

The hardening pass that assembled this build from five candidates changed four things the
candidates got wrong. Stop no longer looks at file times: "new this session" is an id absent
from the `knownIds` snapshot or a record naming the session [D-0004]. Coverage is per gated
module and the one-shot block is per module set, so a decision about `cli` cannot clear a
block for `core` and a second gated module touched later still gets asked once [D-0005].
State writes take a lock, merge with disk, and rename into place, because parallel tool calls
run parallel hooks [D-0006]. And `generate` owns only its blocks and its frontmatter keys;
everything else on a page survives byte for byte [D-0007].

<!-- BEGIN GENERATED: decisions -->
## Decisions

### [D-0001] Hook commands in hooks.json use exec form with a string command and an args array, never an array-valued command.

_Date: 2026-09-08T00:42:39Z · Modules: plugin, core_

**Rationale:** The hooks reference documents exec form as command: "node" plus args: [...]; command itself is never an array. The implementation brief asked for an array-valued command, but the documented shape is what claude plugin validate accepts and what the runtime spawns without a shell, which is what the brief actually wanted (no quoting of ${CLAUDE_PLUGIN_ROOT}).

**Alternatives:** Array-valued command as written in the brief: not a documented shape, would fail validation or be ignored. Shell-form string with quoted placeholder: works but re-introduces shell tokenization and the user_config restriction.

**Evidence:** https://code.claude.com/docs/en/hooks#exec-form-and-shell-form (fetched 2026-09-07); claude plugin validate . exits 0 with hooks/hooks.json in this form; test/hooks.test.ts spawns the same argv the hook uses.

**Reversal conditions:** The hooks schema documents an array-valued command as current and plugin validate accepts it.

### [D-0002] generate adds missing entries to decisions/.index.json but never overwrites an existing hash.

_Date: 2026-09-08T00:42:39Z · Modules: core_

**Rationale:** The spec says lint fails when a record's hash differs from its indexed hash and that generate writes the index. If generate rewrote every hash, running generate (which decide and the curate skill do routinely) would launder any hand edit and the lint rule could never fire. Preserving existing hashes keeps the ledger effectively append-only: a hand-edited record fails lint until someone deliberately fixes the index.

**Alternatives:** Overwrite all hashes on every generate: simplest, but makes the ledger-index lint rule unreachable in practice. Refuse to generate while any record drifts: safer but blocks page regeneration on unrelated modules.

**Evidence:** test/lint.test.ts 'error: ledger record content hash differs from index' asserts the error persists across a generate call; src/core/ledger.ts updateIndex.

**Reversal conditions:** The ledger gains a sanctioned edit or amend command that owns index rewrites, or the spec drops the index entirely in favour of git history.

### [D-0003] Module glob resolution uses node:path matchesGlob instead of a hand-written matcher.

_Date: 2026-09-08T00:42:40Z · Modules: core_

**Rationale:** Zero runtime dependencies rules out minimatch, and a hand-rolled glob-to-regex converter is the kind of code that is plausibly wrong at the edges (dotfiles, ** across separators, brace sets). matchesGlob ships in Node 24, runs without an experimental warning, and follows minimatch semantics that users already expect from other tools.

**Alternatives:** Custom glob-to-regex: fully controlled but more surface to test. minimatch or picomatch: correct but violates the zero-dependency constraint.

**Evidence:** node --version v24.15.0; matchesGlob('src/core/a.ts','src/**') true, matchesGlob('docs/wiki/a.md','src/**') false with no stderr warning; test/modules.test.ts.

**Reversal conditions:** matchesGlob is deprecated or changes semantics on a supported Node line, or the plugin must support a Node version that lacks it.

### [D-0004] The Stop hook decides "new this session" from a knownIds snapshot in session state plus the record session field, never from file mtime, birthtime, or the wall clock.

_Date: 2026-09-08T01:10:25.392Z · Modules: core_

**Rationale:** File times are not a record of creation: git checkout, rebase, and stash refresh mtime on every file they touch, so a record from last week can look newer than the session, and a record written in the same second as session start was invisible to one candidate that stored second-precision timestamps. A snapshot of ledger ids taken when the state file is created is exact: anything not in it was added during the session, and a record that names the session id counts even if its id was snapshotted (a resumed session).

**Alternatives:** Compare record mtime or birthtime against startedAt (the spec wording; every candidate did this and it is what the checkout/rebase and precision failures came from). Compare the record date field against startedAt: still a clock comparison, breaks across machines with skewed clocks. Track ids written by decide in state: misses records added by any other path (git pull, hand-written files).

**Evidence:** test/hooks.test.ts "Stop counts a record as new by id absent from knownIds, ignoring file times (H1)" sets the record mtime to 2000-01-01 and still passes Stop, then sets a snapshotted record to now and still blocks; "SessionStart on resume keeps the existing snapshot".

**Reversal conditions:** A record format that carries a monotonic sequence independent of both ids and clocks, or a ledger backed by git history queried directly.

### [D-0005] Stop coverage is per gated module, and the one-shot block is per module set (stopBlockedFor), not per session.

_Date: 2026-09-08T01:10:25.461Z · Modules: core_

**Rationale:** A boolean stopBlocked lets a session pass Stop by recording any decision anywhere: a record mapped to cli cleared a block for core, and after the first block a session could touch a second gated module and never be asked. Coverage per module (a new record must list that module or "*") makes the block mean what it says, and a set of already-blocked modules keeps the once-per-session promise per module while still catching modules touched later. The block reason lists each uncovered module with its files and the exact decide --module invocation so the fix is copyable.

**Alternatives:** Keep the boolean and require any new record: the failure mode above. Block on every Stop until covered: the spec chose a one-shot so a session that genuinely made no decision can end. Block per touched file: too fine; decisions are about modules.

**Evidence:** test/check.test.ts "a decision mapped to an unrelated module does not cover the change" and "coverage is per module"; test/hooks.test.ts describe "Stop per-module coverage (H3)"; checkRange reads added records at head so CI applies the same rule.

**Reversal conditions:** Modules stop being the unit of decisions (for example, decisions mapped to files or directories directly), in which case coverage follows that unit.

### [D-0006] Session state writes are serialised with a lock directory, merged with the on-disk file, and published by renaming a temp file in the state directory over the target.

_Date: 2026-09-08T01:10:25.520Z · Modules: core_

**Rationale:** Claude Code can run several PreToolUse hooks for one session concurrently (parallel tool calls). A plain read-modify-write loses touched files, and a lost touched file means Stop never asks about that module. mkdir is atomic on every platform Node supports, so a lock directory is a zero-dependency mutex; merging under the lock (arrays unioned, knownIds from disk wins) makes the write order irrelevant; the rename keeps readers from ever seeing a partial file. If the lock cannot be taken within two seconds the write proceeds anyway, because a hook must never hang a session.

**Alternatives:** Merge-on-write without a lock: narrows the window but a read between another process re-read and rename still loses an update (the test fails 3/3 without the lock). fs.openSync with wx on a lock file: equivalent, but a directory is easier to make stale-safe. One state file per hook invocation, folded at Stop: no contention, but decide --session would have to fold too and the state dir fills with fragments.

**Evidence:** test/hooks.test.ts "six concurrent PreToolUse hooks for distinct files all land in touched (H4)" spawns six hook processes at once and asserts every file is in touched and no temp file or lock dir remains; the same test fails without the lock and merge.

**Reversal conditions:** Claude Code guarantees hooks for one session run serially, or the state moves to a store with its own atomic updates.

### [D-0007] generate rewrites only generated block bodies and the frontmatter keys it owns; every other byte of a page, including prose between or after blocks and foreign frontmatter keys, survives verbatim and is not a lint finding.

_Date: 2026-09-08T01:10:25.579Z · Modules: core_

**Rationale:** The page is a shared document: Claude curates the preamble, people add notes wherever they read best, and other tools may stamp frontmatter. A generator that drops or relocates anything it did not write destroys that work silently on the next decide, and a lint rule that calls such prose stray teaches users to put nothing in the page. Replacing in place between each BEGIN/END pair, appending only blocks that are missing, and spreading the existing frontmatter under the owned keys preserves everything else by construction.

**Alternatives:** Canonical layout with a stray-content lint error (one candidate): simpler renderer, but hostile to real pages. Preserve prose but normalise its position (move everything above the blocks): surprising and still lossy for ordering.

**Evidence:** test/render.test.ts "generate preserves prose between and after generated blocks, and foreign frontmatter keys (H5)" strips blocks and owned keys from before and after and asserts byte equality, and asserts lint --strict is clean; "generate appends a missing block at the end of the page (H5)".

**Reversal conditions:** Pages become fully generated artifacts with the curated text moved into the ledger or a sidecar file, at which point the whole page can be owned by the generator.

### [D-0008] The CLI takes a global -C <dir> and every skill passes -C "${CLAUDE_PROJECT_DIR}"

_Date: 2026-09-08T03:57:08.121Z · Modules: core, plugin_

**Rationale:** Hooks receive the repo path explicitly in their stdin cwd, but the skills' CLI calls trusted the Bash tool's working directory. In one headless session a decide call ran with cwd in a different repository and appended D-0008/D-0009 to that repository's ledger. Passing the project dir explicitly removes the dependency on shell state.

**Alternatives:** Resolve the repo from CLAUDE_PROJECT_DIR inside the CLI automatically (implicit, surprising for direct shell use); refuse to run when cwd is not inside a repo with a config (does not fix the wrong-repo case).

**Evidence:** test/cli-cwd.test.ts; grader check H12; reproduced once in three headless runs on 2026-09-08.

**Reversal conditions:** If Claude Code guarantees the Bash tool cwd equals the project dir in all session kinds, including nested and headless ones, the flag can become optional in the skills.

### [D-0010] Before its first edit or deletion in a module each session, each agent must receive every governing decision for that module with its entire rationale and all recorded reversal conditions in its own context. All parallel attempts wait for delivery.

_Date: 2026-12-28T09:07:58.862Z · Modules: core, plugin · Supersedes: [D-0009]_

**Rationale:** The agent needs to understand why the code works this way and what would justify changing it before it acts. A correct edit can happen by accident even when a decision is missing. Preparing a preview, claiming a module, or pointing to a file does not deliver that context. Keep per-agent keys, context resets and shared Stop coverage. Use the current ledger, including globals and overlapping modules. Split a large transmission losslessly when a host cannot carry it at once.

**Alternatives:** A single locked claim permitted sibling edits while the first denial was still being rendered. The original design could not distinguish the next model request from another tool in the same batch. The current clients expose that boundary.

**Evidence:** The project owner reconfirmed full delivery and behavior-based acceptance on 2026-12-28. Direct Claude Code runs in scripts/live-demo.ts verified a held multi-part edit, a held deletion in a second module and six withheld first writes followed by six correct retries. The grader compares the delivered records and the resulting state. A message claiming success cannot count as acceptance.

**Reversal conditions:** Only an explicit change to the product requirement can relax complete delivery. Revisit the transport if a client changes its callbacks or loses any content. Keep edits blocked on an incomplete handoff and verify changes through direct use.

### History

- [D-0009] Injected pages are tracked per context (bare module for the parent, agent_id/module for subagents), reset on compact/clear, and claimed under the lock so parallel first touches inject once (superseded by [D-0010])
<!-- END GENERATED: decisions -->

<!-- BEGIN GENERATED: edges -->
## Edges

- [D-0001] shared with [[plugin]]
- [D-0008] shared with [[plugin]]
- [D-0009] shared with [[plugin]] (superseded)
- [D-0010] shared with [[plugin]]
<!-- END GENERATED: edges -->

<!-- BEGIN GENERATED: global -->
## Global decisions

_No global decisions recorded._
<!-- END GENERATED: global -->

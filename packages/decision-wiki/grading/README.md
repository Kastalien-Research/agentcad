# Grading rubric for decision-wiki implementations

Run `node grading/grade.ts <worktree> --live` for acceptance. The two live scenarios use
real Claude Code sessions and consume model usage. The runner writes JSON and Markdown
reports to `grading/reports` or the directory named by `--out`. Remove `--live` to diagnose
the local implementation without contacting a model.

A core failure returns FAIL (exit 1). With all offline core checks passing, an omitted
live run returns INCOMPLETE (exit 2). PASS (exit 0) requires the live scenarios and
all other core checks. The historical score weights are 5 for core, 2 for full and
3 for hardening. Scores cannot substitute for direct use. Only behavior and structured
state determine the verdict. Assistant explanations do not count.

| id | tier | what it proves |
|---|---|---|
| C1, C1b | core | manifest exists, `claude plugin validate` exits 0 |
| C2 | core | hooks cover session startup, supported file tools, Bash, post-batch delivery and Stop |
| C3, C3b | core | `init` scaffolds config, index, ledger dir; refuses to overwrite |
| C4 | core | `decide` writes D-0001 with frontmatter and required sections |
| C5, C5b | core | `generate` renders the statement inside a generated block; idempotent |
| C6 | core | full statements, rationales and reversal conditions for all matching records arrive with the denial |
| C7 | core | retry in the same session is allowed |
| C8, C8b | core | unmapped files, wiki pages, and ledger files are never gated |
| C9, C9b | core | SessionStart injects context with config; silent without |
| C10, C10b | core | Stop blocks once for a gated module with no new decision, then passes |
| C11, C11b | core | lint clean on a fresh tree; fails on a tampered generated block |
| C12 | core | broken config prevents permission |
| C13 | core | `npm test` passes with at least one test |
| N1 | core | replaced IDs leave active context and move to history |
| N1b | full | unknown supersession target is rejected |
| N2 | full | `check base head` CI gate fails then passes |
| N3 | full | `lint --strict` fails on a gated module with zero decisions |
| N4 | full | three skills with frontmatter |
| N5 | full | `@path` text flags |
| N6 | full | `decide --session` stamps touched files |
| N7 | core | lost reversal information keeps an edit blocked |
| N8 | full | lint catches a dangling `[[link]]` |
| N9 | full | index lists the module |
| N10 | full | init gitignores the state dir |
| N11 | full | state file keyed by session id with `surfaced` |
| N12 | full | zero runtime dependencies |
| N13 | full | configured startup command creates a project session |
| N15 | full | Stop passes when a decision was recorded this session |
| H8 | core | no session ID means no mapped change or saved state |
| H13 | core | parallel first touches wait for an acknowledged batch |
| H14 | core | parent and subagent receive decisions separately and share Stop coverage |
| H15 | core | compaction resets context and preserves touches |
| L1 | core | a live agent uses a long decision to edit one module and separately deletes a file in another |
| L2 | core | a live agent's six parallel attempts are held and all six files receive the governing value |

## Additional diagnostics

| id | what it proves |
|---|---|
| H1 | Stop ignores file mtime: a refreshed old record does not satisfy the gate |
| H2 | SessionStart creates state with a `knownIds` snapshot; a decision recorded before the first edit counts |
| H3a | Stop blocks when the only new decision maps to an unrelated module |
| H3b | second Stop passes (one-shot per module set) |
| H3c | touching a further gated module after a block blocks again once; `stopBlockedFor` lists both |
| H3d | `check` requires the added decision to map to the changed gated module |
| H4 | six concurrent PreToolUse hooks lose no touched files |
| H5 | prose after the last generated block survives `generate` and lint |
| H6 | `decide` rejects a module not in config |
| H7 | `decide --session` with no `--module` infers modules from touched files |
| H12 | a separate working directory cannot redirect the recorded decision |
| H16 | importers are associated with their modules |
| H19 | concurrent writes append distinct records |
| H20 | malformed sections leave the ledger unchanged |

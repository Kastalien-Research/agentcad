# Decision Wiki in Unicomplex

**Before each agent’s first edit or deletion in a module each session, the
agent must receive every governing decision for that module, each rationale in
full and every recorded reversal condition in its own context.** That gives
the agent a chance to preserve a teammate’s assumptions before a conflict
arises. The impact channel remains available when a change affects someone
else’s work.

## Project files

Run [project setup](../../README.md#quick-start) with a project that has
`.claude/decision-wiki.json`. The plugin reads the existing decisions,
module pages and state paths from that file. The wiki MCP server runs locally.
It does not upload the project’s ledger to the Hub. If the project has no
wiki, the plugin exposes no wiki tools and its wiki hooks stay silent.

The plugin uses a Git worktree’s own config when present. If the worktree
has no config, it uses the main checkout’s wiki and resolves code paths in
the editing worktree. This lets linked worktrees use a project’s ignored
wiki without creating duplicate ledgers. A tracked wiki follows its branch.
Changes between independently tracked copies travel through Git.

This checkout bundles the [local Decision Wiki engine](../../packages/decision-wiki/UPSTREAM.md)
with the [local wiki tools and hooks](../../plugins/unicomplex-impact) for both clients.
The project's own configuration selects its ledger and module pages. A Hub
enrollment alone never creates or replaces a ledger. Run setup again if the Unicomplex checkout
moves because the Codex MCP command uses the checkout’s absolute path.
Use one set of delivery hooks in a project. Disable duplicate standalone wiki
hooks there if you previously installed them separately.

## Client check

Open fresh sessions after installation. Review Unicomplex in each client’s
`/hooks` view. Codex skips untrusted or modified hooks even when the plugin’s
tools are available. Setup checks the active configuration without changing
trust. To repeat just that check, run this from the Unicomplex checkout with
the clients you use.

```sh
node scripts/check-wiki.mjs /path/to/project claude codex
```

The check verifies the installed Claude Code plugin and the files it uses.
Confirm that the project allows hooks in Claude Code. In Codex, the check
also queries the client for enabled events, trust and full context delivery.

## Read and change the wiki

The local `unicomplex-wiki` MCP server selects the current project from the
client’s working directory. Calls reopen the ledger to see other agents’
changes.

| Tool | Effect |
| --- | --- |
| `list_modules` | Return modules, matching globs and contract references. |
| `read_module` | Read the current governing decisions with the module introduction and its revision. |
| `read_decision` | Look up a complete record by ID, including alternatives, evidence and supersession history. |
| `record_decision` | Append an authorized decision, optionally superseding an existing ID. Regenerate pages, verify the stored record and return affected contract references. |
| `update_preamble` | Replace just the curated introduction using the revision from `read_module`. A stale revision requires another read. |

Declare dependencies with the module’s contract reference, such as
`decision-wiki:service`, in `declareWorkIntent`. After a meaningful change,
pass the affected references to `recordWorkChange` with a summary and the
actual code scopes. The Hub can now match a teammate working on another
file. The recipient checks the impact, discusses it in the affected task’s
channel and acknowledges it. Recording a decision alone sends no message.

### Concurrent decision writers

The CLI in this checkout and the bundled writer share a temporary lock
beside the selected ledger. If two writers supersede the same ID, the
first publishes a complete successor. The second sees that successor and
fails without allocating another record. Independent appends receive
distinct IDs. Readers open only completed files. The ledger remains the
source of truth while the index or generated pages catch up.

Use these writers on one local filesystem with atomic directory rename,
hard links and one process ID namespace. A writer waits up to five seconds
for a busy ledger. Only a confirmed process exit permits recovery of an
abandoned lock. After an interrupted write, inspect the ledger before
retrying and run `generate` to rebuild incomplete projections. Each file
is published atomically. A crash can leave a staging file or interrupt the
sequence between files. The older pinned CLI does not take this lock.
Do not run it concurrently against the same ledger.

## Delivery

An attempted change holds the tool call while the plugin delivers the
governing records, including globals and overlapping modules. The module’s
`gate` flag controls decision recording at Stop. It never disables delivery.
Manual reads, sibling calls in the same batch and a different agent’s receipt
cannot release an edit. A replacement recorded during delivery triggers a
fresh check before the first permitted retry.

Claude Code reports the held result through `PostToolBatch`. Large payloads
continue across held attempts until every part arrives. Codex requests the
entire context with `additionalContextLimit: 0` and uses `PreModelRequest` as
its next-request boundary. Codex does not echo the delivered result to that
callback. Compaction clears delivery state. Legacy wiki byte budgets are ignored.

This depends on the host running its hooks and having enough model context.
The hooks cover native file edits, Codex patches and recognized shell changes
such as literal `rm`, `unlink` and `git rm`. Arbitrary programs, external file
writers and disabled hooks can bypass the gate. Use the supported tools for
governed changes.

### Extra delivery for addressed requests

In an isolated [project review](project-memory.md#addressed-requests) session,
the launcher can set `UNICOMPLEX_REVIEW_CREDENTIAL` to the path of a service
credential for that host, session, child and worktree. Use one grant per context.
After first delivery the plugin checks for newer, unanswered requests on
each affected edit or deletion. A group of new requests causes another
complete read, including globals and overlaps. A request that arrives during
delivery must also be covered before the edit. A failed check holds the edit.

Request IDs, authors and reply routes follow the governing text separately.
Read messages with `uc_inbox` or `uc_reviews` and reply with `uc_send`.
A reread cannot mark a message seen. A reply cannot satisfy a required
delivery, dispose of a Hub impact or approve an output. The review credential
is optional and independent of history capture.

## Direct use

After installing and reviewing the plugin, run `pnpm test:wiki:live` with
signed-in Claude Code and Codex clients. This uses real model sessions and a
disposable project. Claude Code lists modules, updates the service introduction
and replaces a decision. The runner checks both writes, renames the checkout,
reopens the saved wiki and checks the enrollment. Codex receives
an edit task without the new values. The runner observes both files while
held, checks the saved policy against independently randomized settings
including values deep inside a long decision, then confirms the deletion.
It keeps Hub traffic out of this run. The offline `pnpm test:wiki` checks
help diagnose integration problems.

For a live channel handoff, use two sessions in an isolated Hub. Have the
consumer declare the service reference for its task and read the old policy.
Have the producer replace that policy, change its file and report the contract
change. Check the stored match reason, the recipient’s wakeup, complete
decisions before the saved edit, both files, the channel replies and the
acknowledgment. Keep the file paths disjoint so only the shared reference
can trigger the ping.

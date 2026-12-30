# What depends on the thought ledger?

Review of Unicomplex on 30 December 2026, starting from `55d5a7d`.

**The filesystem Hub needs the ledger to create a workspace and record a
proposal merge.** The collaboration path used by managed workers can run
without either operation. Session counts alone therefore tell us little
about whether people rely on saved reasoning.

This review covers the retirement of new reasoning branches and the change
to revision lookup. The rest of the ledger remains available.

## Dependency map

| Workflow | What the code needs |
| --- | --- |
| [Filesystem workspace creation](../../../src/hub/workspace.ts) | Unless the caller supplies a session ID, the Hub creates a session tagged `hub`. An empty session can come from this step alone. |
| [Proposal merge](../../../src/hub/proposals.ts) | After approval, the coordinator’s merge writes the supplied message as an attributed `action_report`, saves `mergeThoughtNumber` and resolves any linked problem. A write failure can block the merge. The Hub does not read or merge a reasoning branch or perform Git operations. |
| [Claims](../../../src/hub/problems.ts) and [worker routing](../../../scripts/workers/bridge.mjs) | A work label, often a Git branch name, accompanies a claim and work intent. Claims now have no ledger dependency. [Celld](../../../src/celld/routed-handler.ts) already returned a synthetic session ID without creating a thought store. |
| [Decisions](../../../src/hub/decisions.ts), [channels](../../../src/hub/channels.ts), reviews and [consensus](../../../src/hub/consensus.ts) | These keep references. Consensus asks for a number. A reference can be recorded without fetching the target, so deleting history could silently break traceability. |
| [MCP clients](../../../src/code-mode/execute-tool.ts) | `tb.thought` and `tb.session` are callable. Closing a session generates an [audit manifest](../../../src/audit/manifest-generator.ts). JSON export can [resolve references](../../../src/references/anchor-resolver.ts) to earlier sessions. |
| [Dashboard](../../../src/http/dashboard.ts) | The activity ticker consumes live thought events. Proposals and consensus display numbers. A proposal write goes through the Hub adapter and bypasses the thought handler’s event emission. |
| [Project memory](../../../src/memory/adapter.ts) and [Decision Wiki](../../reference/decision-wiki.md) | The memory broker reads its own authorized history. The wiki reads the enrolled project’s decisions. They have different storage and recovery paths from thought sessions. Memory shares the MCP server factory. |

## What the tests established

- An [MCP client test](../../../src/code-mode/__tests__/server-surface.test.ts)
  exercises the client, the shared Hub and a fresh reader. A finding,
  a merge and a correction persist as three attributed entries. A revision
  query on the finding returns only the finding and its correction.
- The [archive test](../../../src/persistence/__tests__/revision-history.test.ts)
  loads an older session, appends main entries with the same numbers as
  archived entries and verifies the original files byte for byte. The
  number-based query selects the main entry. JSON retains both sets of IDs
  and revision links. Markdown and cipher include the archived text.
- Independent client and Hub stores can share one directory. In 12 trials
  with different numbers, simultaneous appends previously left only one
  addition visible on reopen. Serializing changes to each session manifest
  kept both additions in all 12 repeats. This covers one local server
  process. Separate processes writing the same directory remain outside
  that guarantee.
- In a disposable HTTP run, two independent `/mcp/modern` thought calls
  each started at 1 with different session IDs. A sessionful `/mcp` client
  could resume the workspace session. A modern client could query the
  persisted history by ID. A resume in one stateless request does not
  select a session for a later request.
- With 50 sessions of one thought each, a cold modern catalog search and
  a workspace listing each loaded 50 files. The previous loader also rebuilt
  every index after each session, revisiting 1,275 nodes per request. Loading
  now indexes each node once. The file reads remain because the
  [modern endpoint](../../../src/http/modern-mcp.ts) resolves the project
  for each tool call.
- A source search found no direct calls to `tb.thought` or `tb.session`
  in the shipped scripts, plugins, skills, examples or evaluations. Agents
  can generate those calls at runtime. External clients and private
  deployments were outside the inventory.

## Evidence to seek before a broader change

1. Separate automatic workspace creation and merge records from deliberate
   client writes. Look for a later reader, export, correction, audit or
   handoff that depends on those entries. Counts and call paths are enough
   for an initial pass. Thought text is unnecessary.
2. Check whether any external client consumes session exports, audit
   manifests or thought events. Preserve a readable archive and resolvable
   references for callers that do.
3. If the remaining need is a merge record, first demonstrate an approved
   merge, replay and dashboard readback with the record owned by the Hub.
   A useful cross-session handoff or audit that only the ledger can supply
   would change that recommendation.

The separate cost of opening every archive for a catalog search can be
addressed independently of a decision about the ledger’s future.

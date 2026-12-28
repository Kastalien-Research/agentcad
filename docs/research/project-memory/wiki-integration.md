# Bringing the Decision Wiki engine into Unicomplex

[Overview](README.md) · [Current behavior](../../reference/decision-wiki.md) · [Acceptance plan](evaluation.md#decision-wiki-is-a-release-veto)

**Architecture direction.** Maintain the engine as a first-class package in Unicomplex. Keep a standalone distribution that works without a Hub. A project can keep its existing installation and Markdown wiki indefinitely. Moving the source code, installing a release and changing a project's data are three separate decisions.

**Build boundary.** The first SQL history experiment can use today's pinned engine. Develop the package in isolation. A successful package build authorizes no change to enrolled projects. The adoption steps below are proposed release criteria.

## What moves

Today [the dependency](../../../package.json) pins [Decision Wiki at 321c669](https://github.com/Kastalien-Research/decision-wiki/tree/321c6691e0e70d4b9afb606de2e3f34401612055). The [adapter](../../../plugins/unicomplex-impact/wiki-engine.mjs) imports its TypeScript source. The [build](../../../scripts/build-wiki.mjs) bundles that engine and a local MCP server. Start from this exact revision, including [D-0010](https://github.com/Kastalien-Research/decision-wiki/blob/321c6691e0e70d4b9afb606de2e3f34401612055/decisions/D-0010.md), its tests, license and attribution. A branch name or the standalone installation on a developer's machine can select different behavior.

| Owner | Responsibility |
|---|---|
| Proposed internal package | Configuration, glob resolution, ledger and index validation, supersession, rendering, session state and delivery rules. Expose a versioned interface that both distributions test. |
| Unicomplex | Project and worktree discovery, MCP tools, host callbacks, coordinated writes, impact routing and the proposed [message-triggered reread](protocol.md#reread-the-wiki-before-the-next-change). |
| Standalone distribution | CLI, plugin packaging and host integration for a project that uses the wiki independently. Keep its existing commands and test the packaged artifact without a Hub or Unicomplex checkout. |
| Project | Authoritative Markdown decisions, module configuration, curated introductions and visibility. Generated pages remain projections. |
| Project memory | Authorized event history and [source associations](grounding.md#resolve-the-module-once). Use opaque references and exact revisions. A read, match or hypothesis cannot create, supersede or verify a decision. |

The first package change should preserve the version 1 project configuration and Markdown format. Replace the adapter's direct imports from the external source tree with a tested package interface. Exercise both the bundled Node 22 target and the [standalone Node 24 CLI](https://github.com/Kastalien-Research/decision-wiki/blob/321c6691e0e70d4b9afb606de2e3f34401612055/package.json). Keep the current pin as the comparison and rollback target.

Prove both distributions from one source revision before changing where maintainers submit engine fixes. Preserve the standalone release until its successor passes direct use. No automatic ledger import, page regeneration, ID allocation or enrollment rewrite belongs in this move.

## Why one hook owner matters

Two plugins can read the same Markdown and still disagree about what an agent received. The older standalone plugin remembers a module as surfaced. The bundled engine also tracks pending deliveries and checks the host's return before allowing a retry. Both can write the same session file.

A disposable experiment ran the installed standalone 0.1.5 and Unicomplex 0.4.0 hook commands as separate processes. Each case used a fresh session, the same invented module and four attempts to edit a file. A long rationale placed a unique reversal condition beyond 8,192 bytes. For each Unicomplex hold the test returned its complete emitted text through the simulated Claude Code `PostToolBatch` event.

| Order on every attempt | Observed result |
|---|---|
| Unicomplex alone | The first attempt was held and included the final condition. The second was permitted. |
| Standalone 0.1.5 alone | Its output omitted the final condition. The second attempt was permitted. |
| Unicomplex, then standalone | All four attempts were held. The pending delivery disappeared before the simulated return. |
| Standalone, then Unicomplex | All four attempts were held. The return recorded delivery, but the next standalone write discarded the evidence. |

The test inspected the persisted session file, both outputs and the unchanged target and ledger. It exercised two possible orderings, without a running model or a live project. It establishes a compatibility risk. It cannot tell us how often a real host schedules either ordering.

## How to leave an existing project alone

1. **Build away from installed paths.** A [generated Codex configuration](../../../scripts/build-wiki.mjs) can point directly into a source checkout, while a hook uses an installed copy. Even `pnpm test:wiki` rebuilds the bundle. Use a separate worktree, output directory, client profiles, plugin caches, state roots and disposable projects. Resolve actual paths and refuse a shared destination. Keep [project setup](../../../scripts/setup-project.sh) and client-wide plugin changes outside the active installation during the pilot.
2. **Inspect without initializing.** Inventory the effective handlers, server entry points and versions for each client, the Git common directory, existing enrollment, wiki configuration and storage roots. Check local exclusions and worktree overrides. A project with no marker may have a prior enrollment. A clean clone can omit a complete private wiki. Neither condition permits creating a replacement.
3. **Require separate project adoption.** Leave existing routing untouched until an operator selects that project. Stage versioned, immutable artifacts for the selected project. If an installer can only replace a global handler or a shared server path, keep using the existing installation and test the candidate in a separate profile. Never silently disable a plugin used by another project.
4. **Choose one delivery owner.** For each client and project, exactly one integration should handle a governed edit from first attempt through host receipt and Stop. Multiple agents can share the ledger. Each agent still needs its own delivery. If duplicate handlers can run or another writer can overwrite session state, withhold cutover and report both paths. Keep the existing hold in force.
5. **Switch between sessions.** Finish or explicitly retire sessions on the old release. Verify the project and branch bindings, then start fresh sessions with the new version. Reissue full context. Old surfaced flags, cached frames and another agent's receipts grant no permission. Keep any unresolved recording obligations and channel messages recoverable.

## Evidence required for release

Use invented decisions and disposable copies with no private project data. Capture the original configuration, index, decisions, introductions, paths and enrollment identity. Compare the pinned and candidate releases over the same inputs.

- **Read compatibility.** Exercise a standalone wiki, an enrolled project without a wiki, an ignored wiki shared by linked worktrees, a branch-local override and a pre-marker enrollment. Preserve every historical ID, supersession chain, rationale, reversal condition and manual introduction. Detect a missing indexed record. Compare files before and after discovery, package installation and reads.
- **Direct use.** Follow the [real client workflow](../../reference/decision-wiki.md#direct-use) in both directions. Include global and overlapping decisions, long context, simultaneous first changes, interrupted delivery, compaction, changed guidance during a hold and an unanswered scoped message. Inspect what reached each agent and when files actually changed. Test optional memory both on and off.
- **Writes and isolation.** On a disposable ledger, race two replacements for one decision and check the saved predecessor and successor. Verify one effective handler and compatible tools in the opted-in project. Open a second, untouched project in fresh clients and compare its resolved paths, artifact versions, decisions, state ownership and enrollment. An unintended change there vetoes release.
- **Rollback.** Switch only the opted-in project back to its previous artifact and restart delivery. Prove it can read decisions recorded during the trial. Preserve new records and pending work. If either reader cannot interpret the saved format, suspend writes and investigate before rollout. Restoring an old snapshot over newer decisions would lose history.

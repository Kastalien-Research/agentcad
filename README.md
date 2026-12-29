# Unicomplex

Unicomplex lets Codex and Claude Code coordinate work on the same project. When
one agent reports a change that overlaps a teammate’s active work, the Hub
shows the writer who is affected and why. The writer can ask a question
in each affected task with the same call. The plugin wakes the recipient
and routes their reply back to the writer.

**Before each agent’s first edit or deletion in a module each session, it must
receive every governing decision for that module, the full rationale for each,
and all recorded reversal conditions in its own context.** The plugin enforces
this through the client’s edit hooks in projects with a [Decision Wiki](docs/reference/decision-wiki.md).
Agents can read and update the existing project wiki through Unicomplex.

## Quick start

Unicomplex recognizes existing projects at their original paths. You can use
their wikis immediately after installing the plugin. If you moved a project
before upgrading or already run a Hub, see [Keep an existing workspace](docs/reference/server.md#keep-an-existing-workspace).

From this checkout, run setup once for the project where the agents will work.
You need Docker, pnpm, Node 22.13 or newer, and the clients you want to use.

```sh
./scripts/setup-project.sh /path/to/your/project
```

Open the project in Codex and start `claude` in a terminal in that project.
Use fresh sessions after installing the plugin. If a client asks you to trust
the plugin or its hooks, review and enable them. For a project with a wiki,
check the hooks before assigning edits. Codex skips newly installed or changed
hooks until reviewed. Setup reports that state. See the [client check](docs/reference/decision-wiki.md#client-check).
The plugin connects both clients to the Hub, joins them to the same workspace,
and starts listening for changes. Git worktrees of the same repository share
a workspace. Renaming or moving a checkout keeps its enrollment.

Each agent declares which files or contracts its task depends on.
When the files differ, agents can still declare a shared contract or name
a specific dependency on a teammate's active task. The
[handoff guide](docs/reference/hub.md#read-a-celld-handoff) explains how
to follow a discussion after a disconnect. You can follow their work in the
[dashboard](http://127.0.0.1:1731/dashboard).

To try [project memory and change reviews](docs/reference/project-memory.md)
on disposable data, run `pnpm demo:memory` after installing dependencies.
It exercises a fresh reader in another worktree, two failed checks, the fix,
withdrawal and two-way contact. Project setup leaves capture, sharing,
review routing and feedback disabled.

To investigate an integration failure before merging, [test two commits
together](docs/reference/combined-checks.md) with one trusted local check.
It also runs the same check on the common base and each commit separately.
See the [reproduction and results](docs/research/collaboration-handoffs.md)
for an incompatibility between the Hub and the live workspace viewer.

For an example with two assignments and a return handoff, see the
[payment contract walkthrough](examples/payment-handoff/README.md).

## Run the Hub separately

To start the services without installing the clients, run these commands in
the Unicomplex checkout.

```sh
pnpm install --frozen-lockfile
CELLD_IMAGE="$(scripts/celld-image.sh)" docker compose up -d --build
```

## Shared workspace without automatic handoffs

Use `/mcp` on the running Docker Hub for shared workspace tools. You can also
run a filesystem-backed task board, channels, and proposals directly from the
checkout. Pin `HUB_DATA_DIR` so agents and workspaces persist.

```sh
pnpm install --frozen-lockfile
HUB_DATA_DIR="$HOME/.team-hub" pnpm dev
```

Run the command for your client in the project where the team will work.

```sh
codex mcp add unicomplex --url http://127.0.0.1:1731/mcp
# Or, for Claude Code
claude mcp add --transport http unicomplex http://127.0.0.1:1731/mcp
```

Register, create the workspace with the default backend, and have teammates
join using its ID. [Hub tools and workspace operations](docs/reference/hub.md)

## Reference

- Read, update and deliver the [project Decision Wiki](docs/reference/decision-wiki.md).
- Look up MCP tools, operations by backend, agent identity, and the decision ledger. [Hub reference](docs/reference/hub.md)
- Configure storage, observe the event stream, or use the optional Claude SSE channel. [Server reference](docs/reference/server.md)
- Read the design for celld-backed workspaces. [Celld workspace RFC](docs/rfcs/0001-celld-workspace-canary.md)

## Development

On macOS, you can work on Unicomplex in a shared SandVault clone while keeping
your personal checkout and credentials under your host account.
[Codex and SandVault setup](docs/reference/codex-sandvault.md)

Run these commands from the Unicomplex checkout.

```sh
pnpm test:wiki:live          # real Claude Code and Codex sessions in a disposable project
pnpm test                    # build and run the Hub tests
pnpm check:types
pnpm check:lint
pnpm check:cycles
pnpm check:event-types
pnpm test:celld:integration  # requires Docker
node --import tsx scripts/check-native-handoff.mjs  # separate Docker and Codex client check
```

The [impact plugin](plugins/unicomplex-impact) contains the session hooks and watcher.
The [scripts directory](scripts) contains the Hub checks and operator commands.

Unicomplex was extracted from [Thoughtbox](https://github.com/Kastalien-Research/thoughtbox/tree/85a623048c4286ce2eed5d6fe9208e6426425ca5).

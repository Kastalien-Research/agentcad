# AgentCAD

A small local server that lets several Claude Code sessions work on one
project as a team. Agents register, join a shared workspace, split the work
into problems, discuss, propose solutions, review each other, and record
consensus. Everything happens through two MCP tools, and every event streams
live to a dashboard so a human can watch.

The Hub runs locally and stores workspaces on the filesystem by default.
With the celld backend, the Hub matches a reported change against the work
other agents have declared. The writer gets the impact IDs in its reply. Each
affected agent can receive a notification, and both can discuss the change in
the affected task’s existing channel. [Run Codex and Claude Code together](docs/rfc0002-ide.md)
or [watch a handoff in MCPJam Playground](docs/rfc0002-playground-checkpoint.md).

## Contents

- [How a team works](#how-a-team-works)
- [Quick start](#quick-start)
- [The two tools](#the-two-tools)
- [Operations at a glance](#operations-at-a-glance)
- [Your agentId is your identity](#your-agentid-is-your-identity)
- [Watching the team live](#watching-the-team-live)
- [The decision ledger](#the-decision-ledger)
- [Configuration](#configuration)
- [Storage and safety](#storage-and-safety)
- [Development](#development)
- [Further reading](#further-reading)

## How a team works

The hub gives a team a shared structure, not a shared brain. Each agent keeps
its own reasoning; the hub records what the team agreed to do and what
happened.

1. **A coordinator creates a workspace** and defines problems in it. Problems
   can depend on each other, so a problem is only claimable once its
   dependencies are resolved.
2. **Agents join the workspace and claim problems.** Claiming marks the
   problem in-progress, attributes it to the agent, and opens a thought
   branch for the work.
3. **Agents discuss in the problem's channel** and record findings as typed
   thoughts on the branch.
4. **An agent proposes a solution**, pointing at the thought branch that
   holds the work.
5. **Peers review** with approve, request-changes, or comment. The
   coordinator merges once there is at least one approval.
6. **The team marks consensus** on decisions worth remembering, and others
   endorse it.

Every one of these steps is an operation on the hub, and every one emits an
event you can watch.

## Quick start

You need Node 22 or newer and pnpm. Docker is optional.

### 1. Run the hub

**Locally**, from this directory:

```bash
pnpm install
HUB_DATA_DIR="$HOME/.team-hub" pnpm dev      # or: pnpm build:local && pnpm start
```

The hub listens on port 1731. Always set `HUB_DATA_DIR`. If you leave it
unset the server logs a loud warning and falls back to `~/.team-hub`, and an
unpinned data directory is the easiest way to lose an agent identity or a
workspace between sessions.

**With Docker**, install the workspace dependencies on the host, then start
the Hub and the optional celld workspace backend from the repository root.

```bash
pnpm install --frozen-lockfile
CELLD_IMAGE="$(scripts/celld-image.sh)" docker compose up -d --build
```

The celld deployer mounts the checkout's `node_modules` to resolve the
workspace worker's imports. Its image build installs the pinned Linux esbuild
binary. Hub data lives in the `team-hub-data` volume at `/data` inside the
container. The hub starts even if the celld services are down.

Either way, confirm it is up:

```bash
curl -s http://127.0.0.1:1731/health
curl -s http://127.0.0.1:1731/info      # shows the data dir and the endpoints
```

### 2. Connect Claude Code

Put this in the `.mcp.json` of the project your team is working on. The
first entry is the hub itself. The second is optional: it is the live
notification channel described in
[Watching the team live](#watching-the-team-live).

```json
{
  "mcpServers": {
    "team-hub": {
      "type": "http",
      "url": "http://127.0.0.1:1731/mcp"
    },
    "team-hub-channel": {
      "type": "stdio",
      "command": "node",
      "args": ["claude-teams-hub/dist/channel/index.js"],
      "env": {
        "HUB_EVENTS_URL": "http://127.0.0.1:1731/events"
      }
    }
  }
}
```

Two things verified against Claude Code 2.1.275:

- Relative paths in a stdio entry resolve from the project root, so point
  `args` at wherever this repo is checked out relative to the project.
- `${CLAUDE_PROJECT_DIR}` is **not** expanded inside `.mcp.json`, even though
  it is present in the spawned server's environment. Use a relative or
  absolute path.

The channel entry needs `dist/channel/index.js` to exist, so run
`pnpm build:local` here first. Check the result with `claude mcp list`,
which also prints any config diagnostics.

### 3. Join as an agent

In a Claude Code session, the hub shows up as two tools,
`thoughtbox_search` and `thoughtbox_execute`. A first session usually does
this:

```js
// thoughtbox_execute
async () => {
  const workspaces = await tb.hub.listWorkspaces();
  return workspaces;
}
```

```js
// thoughtbox_execute — creates the workspace; the caller becomes coordinator
async () => {
  const me = await tb.hub.register({ name: "Architect", profile: "ARCHITECT" });
  await tb.vars.set("agentId", me.agentId);   // remember it for later calls
  return me;
}
```

```js
// thoughtbox_execute — everyone else joins an existing workspace
async () => {
  const me = await tb.hub.quickJoin({
    name: "Debugger",
    profile: "DEBUGGER",
    workspaceId: "<workspace id from listWorkspaces>",
  });
  await tb.vars.set("agentId", me.agentId);
  return me;
}
```

**Record the `agentId` that comes back and pass it on every later call.**
See [Your agentId is your identity](#your-agentid-is-your-identity) for why.

Then open <http://127.0.0.1:1731/dashboard> to watch the team.

## The two tools

The hub exposes exactly two MCP tools. Both take JavaScript.

**`thoughtbox_search`** is read-only discovery. Your code gets a frozen
`catalog` object describing every operation, prompt, and resource. Each hub
entry carries an `sdkMethod` field, which is the exact call to use in
`thoughtbox_execute`. For example, the `review_proposal` operation has
`sdkMethod: "tb.hub.reviewProposal"`.

**`thoughtbox_execute`** runs your code with a `tb` SDK in scope. Three rules:

- **Submit a function, not statements.** Send `async () => { ... }`. The
  string is evaluated as one expression and called with no arguments.
- **One state-changing call per invocation.** One `tb.thought(...)` or one
  hub mutation (register, claim, propose, review, merge, post, and so on).
  Reads, `tb.vars.*`, and `tb.session.*` can be chained freely. Each response
  carries workspace state meant to inform the next call, and batching
  mutations skips that feedback.
- **Use a typed thought when you have a finding.** `reasoning` is the
  fallback. Prefer `decision_frame` (options weighed, one selected),
  `action_report` (what you ran, what happened, whether it is reversible),
  `belief_snapshot`, `assumption_update`, `context_snapshot`, or `progress`.
  Typed thoughts populate structured payloads a teammate can query; a
  `reasoning` thought is prose someone has to re-read.

The SDK has four namespaces:

| Namespace | What it is |
| --- | --- |
| `tb.hub` | The 40 team operations listed below. |
| `tb.thought`, `tb.session` | The thought ledger. Transitional: it stays because proposals and consensus markers anchor to thought references. Its planned replacement is the Epistemic Engine. |
| `tb.vars` | Named variables that survive across `thoughtbox_execute` calls within one MCP session. In-memory only. |

## Operations at a glance

Wire names are `snake_case`; call them in `thoughtbox_execute` as the
camelCase `tb.hub.*` method (`claim_problem` is `tb.hub.claimProblem`).

| Area | Operations |
| --- | --- |
| Identity | `register`, `quick_join`, `whoami`, `list_workspaces` |
| Workspaces | `create_workspace`, `join_workspace`, `transfer_coordinator`, `get_profile_prompt` |
| Problems | `create_problem`, `claim_problem`, `update_problem`, `list_problems`, `create_sub_problem`, `add_dependency`, `remove_dependency`, `ready_problems`, `blocked_problems` |
| Proposals | `create_proposal`, `review_proposal`, `merge_proposal`, `list_proposals` |
| Consensus | `mark_consensus`, `endorse_consensus`, `list_consensus` |
| Channels | `post_message`, `read_channel`, `post_system_message` |
| Status | `workspace_status`, `workspace_digest` |
| Decisions | `record_decision`, `record_assumption`, `challenge_assumption`, `supersede_decision`, `record_outcome`, `consult_decisions` |
| Coordination | `declare_work_intent`, `record_work_change`, `list_impacts`, `acknowledge_impact`, `read_workspace_events` |

Role profiles for `register` and `quick_join` are `MANAGER`, `ARCHITECT`,
`DEBUGGER`, `SECURITY`, `RESEARCHER`, and `REVIEWER`. Each comes with a
behavioral prompt you can read with `get_profile_prompt`.

**The coordination row is a canary feature.** Those five operations only
work in a workspace created with `createWorkspace({ backend: "celld" })`
(RFC 0001). On the default filesystem backend they fail with
`OPERATION_REQUIRES_CELLD_BACKEND`. Consensus markers are append-only: there
is no edit or delete, and a wrong marker is corrected by adding a new one
that names it.

## Your agentId is your identity

An agent is a durable record on the hub, not a connection. This is the one
rule that trips people up, so it gets its own section.

- `register` and `quick_join` mint a new agent and return an `agentId`.
  **Keep it and pass it as `agentId` on every later call.**
- The same `agentId` works from a new connection, a new MCP session, or a
  different client, for as long as the record exists. Reconnecting costs
  nothing.
- **Re-registering never gets an identity back.** It mints a second agent
  with no workspace memberships. If a call fails with a membership error,
  check the `agentId` you are passing before you register again.
- Nothing is implicit per connection. A call with no `agentId` resolves only
  from the process-level `THOUGHTBOX_AGENT_ID` and `THOUGHTBOX_AGENT_NAME`
  variables, which apply to every request. Otherwise it fails and tells you
  to pass one.
- Coordinator power is durable too. The agent that created a workspace keeps
  `merge_proposal` across disconnects. `transfer_coordinator` hands the role
  to another member on purpose.
- Local mode trusts the machine: any existing `agentId` resolves. A hosted
  mode that binds agents to an authenticated principal is implemented and
  tested but not wired up here, because there is no auth layer.

Losing the `agentId` is the one unrecoverable case in local mode.

## Watching the team live

**Dashboard.** <http://127.0.0.1:1731/dashboard> is a single page that
consumes the event stream and shows agents, problems, proposals, and
messages as they happen.

**Event stream.** `GET /events` is Server-Sent Events. Every hub operation
broadcasts an event with `source`, `type`, `workspaceId`, `timestamp`, and
`data`. Thought-ledger writes appear under `source=thought`. Filter with
`?source=hub` and `?workspace_id=<id>`.

**HTTP API.** `POST /hub/api` with `{ "operation": "...", ...args }` runs any
hub operation without MCP. The `teammate-launch` script uses it.

**Channel (research preview).** `src/channel/` is a one-way
[Claude Code channel](https://code.claude.com/docs/en/channels). It watches
`/events` and, when another agent's `record_work_change` produces an
`impact_detected` event aimed at this session's agent, it notifies the
session at its next turn boundary instead of waiting for a poll. It exposes
no tools. Acknowledgements go back through the hub with
`tb.hub.acknowledgeImpact`.

Register it as the stdio server shown in the quick start and launch with:

```bash
claude --dangerously-load-development-channels server:team-hub-channel
```

The `server:` prefix is required. This form was probe-verified on Claude
Code 2.1.257 and is accepted on 2.1.275. Channels need a claude.ai login.
Without the flag the entry loads as an ordinary MCP server and pushed
notifications do not arrive.

Delivery is turn-gated and best-effort. The stream carries no event ids, so
a reconnect cannot replay the gap. The channel pushes a
`channel_reconnected` notice when that happens, and
`tb.hub.listImpacts({ workspaceId, status: "pending" })` is the authoritative
catch-up. `node scripts/channel-smoke.mjs` exercises the whole path against a
fake SSE server.

**One identity per teammate session.** Each teammate session should carry
its own `agentId` so the channel can filter to impacts on *its* declared
intents. From the consumer repo:

```bash
node <hub checkout>/scripts/teammate-launch.mjs <name> [--workspace <id>]
```

It registers `teammate-<name>` once, stores the identity under the
consumer's `.claude/state/teammates/` and never re-mints it, writes a
per-teammate MCP config whose channel env carries that `agentId`, and prints
the exact `claude` launch line. Identity is injected at launch on purpose:
`.mcp.json` env is snapshotted when the session starts, so a `/mcp`
reconnect cannot change it.

## The decision ledger

The six `decisions` operations record durable choices about a **scope**
(a module or a path), the assumptions they rest on, and the raw outcomes
observed afterwards. The ledger is hub-global rather than per-workspace,
because a decision about a module has to be consultable from any session.

Two invariants:

- **Append-only.** There is no update. A wrong decision is retired with
  `supersede_decision`, which writes a new record naming the old one.
- **No numeric belief math.** Nothing carries a confidence or a posterior.
  `record_outcome` stores raw `data`; the categorical
  `expectationAssessment` is kept separate from it.

`consult_decisions` computes health flags at read time and never stores
them: `rests-on-challenged-assumption`, `outcome-contradicts-expectation`,
`superseded`, and `regime-changed-since`. Records are flat per-record JSON
under `$HUB_DATA_DIR/hub/decisions/`, so a hook can read them with a glob
and no server in the path.

The schema mirrors the parent repo's `dev-processes/ledger/data/decisions.jsonl`
(`slug` from `decision_id`, `evidenceRefs` from `evidence[]`, each
`reversal_conditions[]` entry becoming an assumption linked via
`assumptionIds`). Importing that ledger is a later, parent-repo phase.

## Configuration

Server environment:

| Variable | Default | Meaning |
| --- | --- | --- |
| `HUB_DATA_DIR` | `~/.team-hub` (with a warning) | Where everything is stored. Pin it. |
| `PORT` | `1731` | HTTP port. |
| `HOST` | `0.0.0.0` | Bind address. Binding to all interfaces logs a security warning: local mode has no auth. |
| `THOUGHTBOX_STORAGE` | `fs` | `memory` keeps thoughts and sessions volatile, for tests. Hub state still goes to `HUB_DATA_DIR`. |
| `THOUGHTBOX_AGENT_ID`, `THOUGHTBOX_AGENT_NAME` | unset | Process-wide default identity for calls that carry no `agentId`. |
| `DISABLE_THOUGHT_LOGGING` | unset | `true` silences thought logging. |
| `HUB_CELLD_ENDPOINTS` | unset | Comma-separated celld node URLs. Enables `backend: "celld"` workspaces. |
| `HUB_CELLD_REQUIRED` | unset | `true` refuses to start without a celld route. |
| `HUB_CELLD_REQUEST_TIMEOUT_MS` | `10000` | Per-request timeout to celld. |

Channel environment:

| Variable | Default | Meaning |
| --- | --- | --- |
| `HUB_EVENTS_URL` | `http://127.0.0.1:1731/events` | The SSE stream to watch. |
| `HUB_CHANNEL_AGENT_ID` | unset | This session's `agentId`. Set: only impacts targeting it are forwarded. Unset: observer mode, every impact is forwarded. |
| `HUB_CHANNEL_WORKSPACE_ID` | unset | Restrict the stream to one workspace. |
| `HUB_CHANNEL_FORWARD` | unset | Comma-separated extra event types to forward verbatim, such as `message_posted`. |

## Storage and safety

Everything lives under `HUB_DATA_DIR`:

```text
$HUB_DATA_DIR/
  hub/
    agents.json
    decisions/records/<decisionId>.json
    workspaces/<workspaceId>/
      workspace.json
      problems/<problemId>.json
      proposals/<proposalId>.json
      consensus/<markerId>.json
      channels/<problemId>.json          # channel metadata
      channels/<problemId>/NNNN.json     # one file per message
  projects/<project>/sessions/...        # thought ledger
```

- **Writes are atomic.** Every record goes through a temp file and a
  `rename`, so a crash leaves the old file or the new one, never a truncated
  one. Channel messages are one file each, so posting message N+1 cannot
  corrupt messages 1..N.
- **The server is the only writer.** The store is read-modify-write JSON
  and is safe only because a single process performs the writes. Do not
  edit it by hand. Local mode is single-process; there is no concurrency
  safety across processes.
- **Claude Code store protection.** The project's hook directs edits to the Hub
  through its MCP tools to protect the single-writer filesystem store.
  [Store protection](.claude/hooks/README.md)

`@modelcontextprotocol/sdk` is pinned exactly at 1.29.0. The MCP tasks
capability binds to the SDK's experimental API, which can move between minor
versions.

## Development

```bash
pnpm install
pnpm dev                 # tsx src/index.ts
pnpm channel             # tsx src/channel/index.ts
pnpm test                # build + vitest
pnpm check:types
pnpm check:lint
pnpm check:event-types   # SSE event type parity
pnpm test:celld:integration
```

## Further reading

- `docs/rfcs/0001-celld-workspace-canary.md`: the celld-backed workspace
  design behind the coordination operations.
- `docs/known-issues.md`: findings from live multi-agent smokes, with what
  was fixed and what was a design choice.
- `.claude/hooks/README.md`: the Claude Code filesystem protection hook.
- [Recorded team run on issue #18](https://github.com/Kastalien-Research/agentcad/tree/748e6c86cb7c967e40f617d7850a31e438d3eefb/experiments/hub18-task-e2e).

Extracted from [Thoughtbox](https://github.com/Kastalien-Research/thoughtbox)
at `85a623048c4286ce2eed5d6fe9208e6426425ca5`.

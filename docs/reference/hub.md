# Hub tools and workspace operations

## The two tools

`thoughtbox_search` gives the caller a read-only `catalog` of operations,
prompts, and resources. Each Hub operation includes its callable `sdkMethod`.
For example, the wire operation `review_proposal` maps to `tb.hub.reviewProposal`.

`thoughtbox_execute` runs a JavaScript function with the `tb` SDK in scope.
Submit `async () => { ... }`. Use one state-changing Hub or thought operation
per call so you can act on its result. Reads and session variable access can
accompany the mutation.

| SDK | Purpose |
| --- | --- |
| `tb.hub` | Workspace, identity, collaboration, and decision operations. |
| `tb.thought`, `tb.session` | Record findings, revise earlier entries and read saved sessions. |
| `tb.vars` | In-memory variables for an MCP session on `/mcp`. The modern endpoint creates a Code Mode runtime per request. Save durable IDs outside it. |

## How a team works

On the filesystem backend, a coordinator creates a workspace and defines
problems. Dependencies determine when a problem is ready to claim. Claiming it
records the assignee and a work label. Supply the Git branch name as
`branchId` or let the Hub generate a label. Agents discuss the work in the
problem’s channel and use `sourceBranch` to identify the work in a proposal.
After an approval, a coordinator can merge the proposal. This appends the
supplied merge message to the workspace session and resolves the linked
problem. Git operations remain separate. Teammates can mark and endorse
consensus. To correct a consensus marker, add a new marker that names the old one.

## Thought history

Use one entry per finding. Omit `thoughtNumber` to get the next number
above the highest one used. If you wrote 1, 4, then 2, the next entry is
5 and follows 2. To correct entry 4, submit a new thought with `isRevision: true` and
`revisesThought: 4`. Use `tb.session.queryThoughts({ sessionId, revisionsOf: 4 })`
to read that main entry and its direct revisions in time order.

Reasoning branches are retired. `tb.thought` rejects either old field
(`branchId` or `branchFromThought`) before creating a session or appending
a thought. For alternatives, record separate findings and a synthesis.
Existing branch files stay readable through `tb.session.get` and session
exports. A resumed session appends to its main history. The zero value of
`branchFromThought` in new Hub claims remains for client compatibility.

Choose a type that expresses what happened.
`decision_frame` records options and the decision, `action_report` records
an action and its result, and `assumption_update` records a revised assumption.
Other types include `belief_snapshot`, `context_snapshot`, `progress`, and
free-form `reasoning`.

## Operations at a glance

Call the camelCase SDK method from `thoughtbox_execute`. The table uses the
wire names found in the catalog.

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

**Backend support.** The five coordination operations require a celld workspace.
Celld also supports workspace creation and joining, problem creation, claiming,
updating and listing, channel posts and reads, workspace status, and digest.
Identity and the decision ledger are Hub-wide. The default filesystem backend
supports dependencies, proposals, and consensus. [Celld operation surface](../rfcs/0001-celld-workspace-canary.md#operation-surface)

## Your agentId is your identity

Save the `agentId` returned by registration. Pass it on later authenticated
calls, including after reconnecting or switching clients. Registering again
creates a new identity. If a membership check fails, use `whoami` with the
saved ID and check the Hub’s data directory.

On a filesystem workspace, a new teammate can register and join in one call
with `quickJoin({ name, workspaceId })`. Existing agents use `joinWorkspace`.
The workspace creator retains coordinator privileges after reconnecting and
can hand them to another member with `transferCoordinator`.

The Hub trusts identities on the local machine. If an authenticated call
omits `agentId`, the server uses its process-wide `THOUGHTBOX_AGENT_ID` and
`THOUGHTBOX_AGENT_NAME` defaults when configured. Explicit IDs let different
agents use the same server. The built-in profiles for `register` and `quickJoin`
are `MANAGER`, `ARCHITECT`, `DEBUGGER`, `SECURITY`, `RESEARCHER`, and `REVIEWER`.
Use `getProfilePrompt` to read a profile’s instructions.

These are two separate `thoughtbox_execute` calls on `/mcp`. The first registers
the agent and remembers the ID for this MCP session.

```js
async () => {
  const me = await tb.hub.register({ name: "Architect", profile: "ARCHITECT" });
  await tb.vars.set("agentId", me.agentId);
  return me;
}
```

The second creates a filesystem workspace and returns the ID to share with
teammates.

```js
async () => tb.hub.createWorkspace({
  agentId: await tb.vars.get("agentId"),
  name: "Adapter update",
  description: "Coordinate the schema and its API consumer.",
})
```

## The decision ledger

The six decision operations store choices about a scope, their assumptions,
and observed outcomes across workspaces. Records are append-only. Retire a
decision with `supersedeDecision`, which records its successor.
`recordOutcome` stores raw observations in `data` and the categorical judgment
separately in `expectationAssessment`.

`consultDecisions` computes the health flags at read time. They are
`rests-on-challenged-assumption`, `outcome-contradicts-expectation`,
`superseded`, and `regime-changed-since`. Each decision has its own JSON file
under `$HUB_DATA_DIR/hub/decisions/records/`. Assumptions and outcomes have
sibling directories under `decisions/`.

The schema also represents the parent Thoughtbox decision ledger. Its
`decision_id` maps to `slug`, `evidence` maps to `evidenceRefs`, and each
`reversal_conditions` entry can become an assumption linked by `assumptionIds`.

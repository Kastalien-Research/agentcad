# Try the impact-handoff skill

Unicomplex serves one [SKILL.md](../../skills/impact-handoff/SKILL.md) at
`skill://impact-handoff/SKILL.md`. The Hub reads it at startup. Both endpoints
advertise the [MCP Skills extension](https://modelcontextprotocol.io/extensions/skills/overview).
`skills/list` and `skills/get` return metadata, byte length and a SHA-256 digest.
The host reads the instructions with `resources/read` on demand.

The skill guides an agent through an existing celld impact. It needs the
recipient's workspace ID, durable agent ID and impact ID. Joining a workspace
doesn't install a helper. The normal plugin still handles wake-up and enrollment.
The following tests use a separate Hub and leave the installed plugin alone.

## Start a disposable Hub

Run these commands from the repository root in one shell. Use free ports.

```sh
pnpm install --frozen-lockfile
trial=$(mktemp -d)
stack="unicomplex-skill-$$"
CELLD_IMAGE="$(scripts/celld-image.sh)" HUB_PORT=127.0.0.1:17439 \
  CELLD_A_PORT=127.0.0.1:18439 CELLD_B_PORT=127.0.0.1:18440 \
  docker compose -p "$stack" -f docker-compose.celld.yml up -d --build
curl -fsS --retry 10 --retry-connrefused http://127.0.0.1:17439/health
mkdir "$trial/project"
```

## Claude Code

Start an interactive session with the modern endpoint. Claude Code 2.1.358
discovered the skill there. The session endpoint negotiated an older protocol
and Claude skipped Skills discovery. [Claude Code's MCP guide](https://code.claude.com/docs/en/mcp#use-skills-from-mcp-servers)
describes the interactive requirement.

```sh
(
  cd "$trial/project" || exit 1
  UNICOMPLEX_STATE_DIR="$trial/state" claude --strict-mcp-config --setting-sources "" \
    --mcp-config '{"mcpServers":{"unicomplex":{"type":"http","url":"http://127.0.0.1:17439/mcp/modern"}}}'
)
```

After [creating a test impact](#verify-a-handoff), supply the recipient's
binding and review each requested operation. Include the run ID when available.

```text
/unicomplex:impact-handoff Handle impact <impactId> in workspaceId <workspaceId> as agentId <recipientId> with command.teamRunId <runId>. Update only the Hub draft and channel. Read back the stored result.
```

## Codex with AgentPolyfill

Use [AgentPolyfill Skills for Codex 0.1.13](https://github.com/idosal/AgentPolyfill/tree/048d72aa891b93d6bca20c1e8251b94b9d44c2f1/polyfills/skills/codex)
in a fresh home. Its standalone adapter can see configured MCP servers, so add
only the test Hub. Review the pinned plugin before installing it.

```sh
git clone https://github.com/idosal/AgentPolyfill.git "$trial/polyfill"
git -C "$trial/polyfill" checkout --detach 048d72aa891b93d6bca20c1e8251b94b9d44c2f1
(
  set -e
  export HOME="$trial/home" CODEX_HOME="$trial/home/.codex" UNICOMPLEX_STATE_DIR="$trial/state"
  mkdir -p "$CODEX_HOME"
  cd "$trial/project"
  codex plugin marketplace add "$trial/polyfill"
  codex plugin add mcp-skills@agent-polyfill
  codex mcp add unicomplex --url http://127.0.0.1:17439/mcp
  codex
)
```

Look for `mcp-skills:unicomplex:impact-handoff`. A fresh home has no saved
login. The pilot used `codex app-server` in place of `codex` and exercised
`skills/list` and the helper's `list_skills` and `load_skill` tools without a
model turn. It checked that declining withheld the body, then requested a
preview and approved the matching instructions. Compare the digest to
`shasum -a 256 skills/impact-handoff/SKILL.md` at the repository root.

### Can the Unicomplex plugin bundle the adapter?

| Codex version | Standalone with explicit Hub URL | Bundled with Unicomplex |
| --- | --- | --- |
| 0.144.6 | Loaded | No skill listed |
| 0.162.1 | Loaded | Loaded |
| 0.172.0 | Loaded | Loaded |
| 0.180.0-alpha.5.1 | Loaded | No skill listed |

To repeat the [bundled trial](https://agentpolyfill.com/guide/plugin-authors),
stage a copy from the repository root. Then repeat the subshell above with
a different temporary home and the two commands below in place of the three
installation commands.

```sh
market="$trial/marketplace"
mkdir -p "$market/.agents/plugins" "$market/plugins"
cp .agents/plugins/marketplace.json "$market/.agents/plugins/"
cp -R plugins/unicomplex-impact "$market/plugins/"
plugin="$market/plugins/unicomplex-impact"
sed 's/127.0.0.1:1731/127.0.0.1:17439/' plugins/unicomplex-impact/.mcp.json > "$plugin/.mcp.json"
node "$trial/polyfill/examples/plugin-with-polyfill/add-polyfill.cjs" \
  --from "$trial/polyfill" --plugin "$plugin" skills@codex --no-combine
```

```sh
codex plugin marketplace add "$market"
codex plugin add unicomplex-impact@unicomplex
```

## Verify a handoff

1. Adapt the [payment handoff](../../examples/payment-handoff/README.md) in
   the test Hub. Create a celld workspace with separate writer and recipient
   identities. Have the recipient claim a problem, declare a read intent on
   `billing/charge`, and save a draft with a numeric payment ID, missing status
   400 and `emitAudit: true`.
2. Have the writer record a blocking change on that scope requiring string IDs
   and status 422. Save its impact ID. Record a later unrelated change for
   `reports/legacy` specifying numeric IDs and 409.
3. Invoke the skill as the recipient with the first impact ID. From the writer's
   session, check the problem, its channel and the impact. Expect one explanation,
   one accepted acknowledgment and a resolved draft with a string ID, 422,
   `emitAudit: true` and the exact `sourceImpactId`.
4. Deliver the same ID again. Verify that the journal has no new mutations.

Exit the test clients and remove the disposable Compose project and its volumes.
The temporary client homes and checkout are under `$trial`.

```sh
CELLD_IMAGE="$(scripts/celld-image.sh)" docker compose -p "$stack" -f docker-compose.celld.yml down -v
```

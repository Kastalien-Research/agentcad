---
module: plugin
globs: [.claude-plugin/**, hooks/**, skills/**, bin/**]
gate: false
generated_hashes:
  decisions: 2752183363f98344
  edges: 3cd06624f82d43fc
  global: 5393b6777e1ec8d6
generated_at: 2026-12-28T09:07:58.866Z
---
# plugin

The Claude Code-facing surface: the manifest under `.claude-plugin/`, `hooks/hooks.json`, the
three skills, and the `bin/decision-wiki` shim. Hooks are declared in exec form (`command`
plus `args`) so the plugin root placeholder is substituted without a shell [D-0001]; the
handlers they invoke live in [[core]].

<!-- BEGIN GENERATED: decisions -->
## Decisions

### [D-0001] Hook commands in hooks.json use exec form with a string command and an args array, never an array-valued command.

_Date: 2026-09-08T00:42:39Z · Modules: plugin, core_

**Rationale:** The hooks reference documents exec form as command: "node" plus args: [...]; command itself is never an array. The implementation brief asked for an array-valued command, but the documented shape is what claude plugin validate accepts and what the runtime spawns without a shell, which is what the brief actually wanted (no quoting of ${CLAUDE_PLUGIN_ROOT}).

**Alternatives:** Array-valued command as written in the brief: not a documented shape, would fail validation or be ignored. Shell-form string with quoted placeholder: works but re-introduces shell tokenization and the user_config restriction.

**Evidence:** https://code.claude.com/docs/en/hooks#exec-form-and-shell-form (fetched 2026-09-07); claude plugin validate . exits 0 with hooks/hooks.json in this form; test/hooks.test.ts spawns the same argv the hook uses.

**Reversal conditions:** The hooks schema documents an array-valued command as current and plugin validate accepts it.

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

- [D-0001] shared with [[core]]
- [D-0008] shared with [[core]]
- [D-0009] shared with [[core]] (superseded)
- [D-0010] shared with [[core]]
<!-- END GENERATED: edges -->

<!-- BEGIN GENERATED: global -->
## Global decisions

_No global decisions recorded._
<!-- END GENERATED: global -->

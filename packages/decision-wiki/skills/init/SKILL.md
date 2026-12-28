---
name: init
description: Set up decision-wiki in the current repository. Runs the CLI init, then inspects the repo layout and proposes real module globs to replace the placeholder module. Use when a repo has no .claude/decision-wiki.json yet.
argument-hint: "[optional notes about how the repo is organised]"
---

# decision-wiki: init

Bootstrap the decision ledger and wiki for this repository, then map its modules.

## Steps

1. Run the initializer from the repository root:

   ```bash
   node "${CLAUDE_PLUGIN_ROOT}/src/cli.ts" -C "${CLAUDE_PROJECT_DIR}" init
   ```

   It writes `.claude/decision-wiki.json` with one `placeholder` module, `docs/wiki/index.md`,
   `docs/wiki/SCHEMA.md`, `docs/wiki/placeholder.md`, an empty `decisions/` directory, and a
   `.gitignore` entry for the state directory. It refuses to overwrite an existing config; if it
   does, skip to step 2 and treat the existing modules as the starting point.

2. Inspect the repository layout (top-level directories, `package.json` workspaces, `src/*`
   subtrees, language-specific conventions) and propose a module map. Aim for 3 to 8 modules
   that a reviewer would recognise as units of ownership. For each module propose:
   - `name`: lowercase kebab-case matching `^[a-z0-9]+(?:-[a-z0-9]+)*$`
   - `globs`: paths relative to the repo root, for example `src/core/**`
   - `why`: one sentence on why this is a unit worth its own decision page
   - `gate`: `true` only where a session should be blocked from stopping until it records a
     decision (core logic, public APIs, schemas). Default `false`.

   Present the proposal as a table and any arguments the user passed (`$ARGUMENTS`) as extra
   hints. Ask for confirmation before writing.

3. On confirmation, edit `.claude/decision-wiki.json`: replace the `placeholder` entry with the
   agreed modules. Then remove the placeholder page and regenerate:

   ```bash
   trash docs/wiki/placeholder.md 2>/dev/null || rm docs/wiki/placeholder.md
   node "${CLAUDE_PLUGIN_ROOT}/src/cli.ts" -C "${CLAUDE_PROJECT_DIR}" generate
   node "${CLAUDE_PLUGIN_ROOT}/src/cli.ts" -C "${CLAUDE_PROJECT_DIR}" lint
   ```

   Lint must report zero errors. A `gated-empty` warning is expected until the first decision
   is recorded for a gated module.

4. Tell the user what was written and that the first Edit/Write in each module will be denied
   once with the module page injected, then allowed on retry.

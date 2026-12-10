#!/usr/bin/env bash
set -euo pipefail

if [[ ${1:-} == --help ]]; then
  echo "Usage: $0 [project-directory]"
  exit 0
fi
if [[ $# -gt 1 ]]; then
  echo "Usage: $0 [project-directory]" >&2
  exit 2
fi
project=$(cd "${1:-.}" && pwd -P)
repo=$(cd "$(dirname "$0")/.." && pwd -P)
codex_bin=$(command -v codex || true)
if [[ -z $codex_bin && -x /Applications/ChatGPT.app/Contents/Resources/codex-cli/bin/codex ]]; then
  codex_bin=/Applications/ChatGPT.app/Contents/Resources/codex-cli/bin/codex
fi
claude_bin=$(command -v claude || true)
if [[ -z $codex_bin && -z $claude_bin ]]; then
  echo "Install Claude Code or Codex, then run setup again." >&2
  exit 1
fi
if ! node -e 'require("node:sqlite")' 2>/dev/null; then
  echo "AgentCAD project setup requires Node with built-in SQLite (22.13 or newer)." >&2
  exit 1
fi

cd "$repo"
health=http://127.0.0.1:1731/health
running=$(docker compose ps --services --status running team-hub minio celld-a celld-b | sort -u | wc -l)
if (( running < 4 )) || ! curl -fsS --max-time 3 "$health" >/dev/null 2>&1; then
  pnpm install --frozen-lockfile
  CELLD_IMAGE=$(./scripts/celld-image.sh) docker compose up -d --build
else
  # Pick up Hub fixes from this checkout without rerunning the cell deployment.
  docker compose up -d --build --no-deps team-hub
fi
curl -fsS --max-time 3 --retry 20 --retry-all-errors --retry-delay 1 "$health" >/dev/null

if [[ -n $codex_bin ]]; then
  "$codex_bin" plugin marketplace add "$repo"
  "$codex_bin" plugin add agentcad-impact@agentcad
fi
if [[ -n $claude_bin ]]; then
  "$claude_bin" plugin install agentcad-impact --marketplace "$repo"
fi
node "$repo/plugins/agentcad-impact/project.mjs" enable "$project" "${codex_bin:-codex}"
echo "AgentCAD is ready for $project. Open a new session there in each client you use."

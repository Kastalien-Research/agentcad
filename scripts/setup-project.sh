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
  echo "Unicomplex project setup requires Node with built-in SQLite (22.13 or newer)." >&2
  exit 1
fi

cd "$repo"
pnpm install --frozen-lockfile
pnpm build:wiki
health=http://127.0.0.1:1731/health
running=$(docker compose ps --services --status running team-hub minio celld-a celld-b | sort -u | wc -l)
if (( running < 4 )) || ! curl -fsS --max-time 3 "$health/coordination" >/dev/null 2>&1; then
  # The worker profile labels refresh old node containers after deployment.
  # Keep the named volumes and route index in the selected Compose project.
  CELLD_IMAGE=$(./scripts/celld-image.sh) docker compose up -d --build
else
  # Pick up Hub fixes from this checkout without rerunning the cell deployment.
  docker compose up -d --build --no-deps team-hub
fi
curl -fsS --max-time 3 --retry 20 --retry-all-errors --retry-delay 1 "$health" >/dev/null
if ! curl -fsS --max-time 4 --retry 20 --retry-all-errors --retry-delay 1 "$health/coordination" >/dev/null; then
  echo "The Hub needs the matching celld worker on both nodes. Check the Compose project and celld-deployer logs before installing clients." >&2
  exit 1
fi

if [[ -n $codex_bin ]]; then
  "$codex_bin" plugin marketplace add "$repo"
  "$codex_bin" plugin add unicomplex-impact@unicomplex
fi
if [[ -n $claude_bin ]]; then
  "$claude_bin" plugin install unicomplex-impact --marketplace "$repo"
fi
node "$repo/plugins/unicomplex-impact/project.mjs" enable "$project" "${codex_bin:-codex}"
echo "Unicomplex is installed for $project. Open a new session there in each client you use."
clients=()
if [[ -n $claude_bin ]]; then clients+=("$claude_bin"); fi
if [[ -n $codex_bin ]]; then clients+=("$codex_bin"); fi
node "$repo/scripts/check-wiki.mjs" "$project" "${clients[@]}"

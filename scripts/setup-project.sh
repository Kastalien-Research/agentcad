#!/usr/bin/env bash
set -euo pipefail

usage="Usage: $0 [--sandvault|--host-only] [project-directory]"
if [[ ${1:-} == --help ]]; then
  echo "$usage"
  exit 0
fi
mode=auto
case ${1:-} in
  --sandvault) mode=sandvault; shift ;;
  --host-only) mode=host; shift ;;
esac
if [[ $mode == auto && $(uname -s) == Darwin ]]; then mode=sandvault; fi
if [[ $mode == sandvault && ! -x /opt/homebrew/bin/sv ]]; then
  echo "Managed setup requires SandVault in /opt/homebrew/bin. Use --host-only for manual clients." >&2
  exit 1
fi
if [[ $# -gt 1 ]]; then
  echo "$usage" >&2
  exit 2
fi
project=$(cd "${1:-.}" && pwd -P)
repo=$(cd "$(dirname "$0")/.." && pwd -P)
if ! node -e 'require("node:sqlite"); if (!require("node:zlib").zstdDecompressSync) process.exit(1)' 2>/dev/null; then
  echo "Unicomplex project setup requires Node with SQLite and Zstandard support (tested with 22.21.1 and 24.15.0)." >&2
  exit 1
fi
codex_bin=$(node "$repo/scripts/host-codex.mjs")
claude_bin=$(command -v claude || true)
if [[ -z $codex_bin && -z $claude_bin ]]; then
  echo "Install Claude Code or Codex, then run setup again." >&2
  exit 1
fi

echo "Enrolled projects retain complete native event logs, including sensitive tool output, in local project.sqlite."
cd "$repo"
pnpm install --frozen-lockfile
pnpm build:wiki
health=http://127.0.0.1:1731/health
if [[ $mode == sandvault ]]; then
  node scripts/supervisor.mjs setup "$project"
else
  if [[ $(curl -s --max-time 3 -o /dev/null -w '%{http_code}' http://127.0.0.1:1731/info || true) == 401 ]]; then
    echo "A protected Hub is running. Use --sandvault to preserve its access controls." >&2
    exit 1
  fi
  running=$(docker compose ps --services --status running team-hub minio celld-a celld-b | sort -u | wc -l)
  if (( running < 4 )) || ! curl -fsS --max-time 3 "$health" >/dev/null 2>&1; then
    CELLD_IMAGE=$(./scripts/celld-image.sh) docker compose up -d --build
  else
    # Pick up Hub fixes from this checkout without rerunning the cell deployment.
    docker compose up -d --build --no-deps team-hub
  fi
  curl -fsS --max-time 3 --retry 20 --retry-all-errors --retry-delay 1 "$health" >/dev/null
fi

if [[ -n $codex_bin ]]; then
  "$codex_bin" plugin marketplace add "$repo"
  "$codex_bin" plugin add unicomplex-impact@unicomplex
fi
if [[ -n $claude_bin ]]; then
  "$claude_bin" plugin install unicomplex-impact --marketplace "$repo"
fi
if [[ $mode == sandvault ]]; then
  echo "Unicomplex is installed. Start a trusted supervisor from $repo with pnpm supervisor codex '$project' or pnpm supervisor claude '$project'."
else
  node "$repo/plugins/unicomplex-impact/project.mjs" enable "$project" "${codex_bin:-codex}"
  echo "Unicomplex is installed for $project. Open a new session there in each client you use."
fi
clients=()
if [[ -n $claude_bin ]]; then clients+=("$claude_bin"); fi
if [[ -n $codex_bin ]]; then clients+=("$codex_bin"); fi
node "$repo/scripts/check-wiki.mjs" "$project" "${clients[@]}"

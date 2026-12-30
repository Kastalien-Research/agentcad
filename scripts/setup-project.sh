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
if ! node -e 'require("node:sqlite")' 2>/dev/null; then
  echo "Unicomplex project setup requires Node with built-in SQLite (22.13 or newer)." >&2
  exit 1
fi
codex_bin=$(node "$repo/scripts/host-codex.mjs")
claude_bin=$(command -v claude || true)
if [[ -z $codex_bin && -z $claude_bin ]]; then
  echo "Install Claude Code or Codex, then run setup again." >&2
  exit 1
fi

cd "$repo"
# Setup normally reads only an existing pin. First-time managed setup
# needs the bundler to prepare the private guest pipe.
if [[ $mode == sandvault && -n ${UNICOMPLEX_VERIFIER_STATE:-} && -z ${UNICOMPLEX_REVIEW_KEY_FILE:-} ]]; then
  pnpm install --frozen-lockfile
  installed_dependencies=1
fi
UNICOMPLEX_REVIEW_KEY_FILE=$(node --disable-sigusr1 scripts/enforcement/key.mjs "$project" "$mode")
export UNICOMPLEX_REVIEW_KEY_FILE
if [[ -z ${installed_dependencies:-} ]]; then pnpm install --frozen-lockfile; fi
pnpm build:wiki
health=http://127.0.0.1:1731/health
if [[ $mode == sandvault ]]; then
  node scripts/supervisor.mjs setup "$project"
else
  if [[ $(curl -s --max-time 3 -o /dev/null -w '%{http_code}' http://127.0.0.1:1731/info || true) == 401 ]]; then
    echo "A protected Hub is running. Use --sandvault to preserve its access controls." >&2
    exit 1
  fi
  # Rebuild the Hub and cell deployment together with the public verifier.
  CELLD_IMAGE=$(./scripts/celld-image.sh) docker compose up -d --build
  curl -fsS --max-time 3 --retry 20 --retry-all-errors --retry-delay 1 "$health" >/dev/null
fi

if [[ -n $codex_bin ]]; then
  "$codex_bin" plugin marketplace add "$repo"
  "$codex_bin" plugin add unicomplex-impact@unicomplex
fi
if [[ -n $claude_bin ]]; then
  # Update in place to retain the original scope and enabled/disabled state.
  installed=$("$claude_bin" plugin list --json | node -e '
    const plugins = JSON.parse(require("node:fs").readFileSync(0, "utf8"))
    console.log(plugins.some(p => p.id === "unicomplex-impact@unicomplex") ? "yes" : "no")')
  if [[ $installed == yes ]]; then
    "$claude_bin" plugin update unicomplex-impact@unicomplex
  else
    "$claude_bin" plugin install unicomplex-impact --marketplace "$repo"
  fi
fi
if [[ $mode != sandvault ]]; then
  node "$repo/plugins/unicomplex-impact/project.mjs" enable "$project" "${codex_bin:-codex}"
fi
node "$repo/scripts/enforcement/install-git.mjs" "$project"
clients=()
if [[ -n $claude_bin ]]; then clients+=("$claude_bin"); fi
if [[ -n $codex_bin ]]; then clients+=("$codex_bin"); fi
node "$repo/scripts/check-wiki.mjs" "$project" "${clients[@]}"
if [[ $mode == sandvault ]]; then
  echo "Unicomplex is installed. Start a trusted supervisor from $repo with pnpm supervisor codex '$project' or pnpm supervisor claude '$project'."
else
  echo "Unicomplex is installed for $project. Open a new session there in each client you use."
fi

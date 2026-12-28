#!/usr/bin/env bash
# Headless probes use the installed plugin except bigreason, which loads this checkout. Each runs a real
# `claude -p` session in a temp repo and prints what the hooks and state show. They cost a few
# cents each (haiku) and are meant for a tmux pane, not CI.
#
#   scripts/probes.sh subagent   does a subagent's edit get the page, and does the parent's Stop gate it?
#   scripts/probes.sh bigreason  verify full delivery and actual edits with the local plugin
#   scripts/probes.sh quickstart does /decision-wiki:init propose real modules in a fresh repo?
#   scripts/probes.sh all
#
# Env: DW_MODEL (default haiku), DW_TMP (default $TMPDIR), DW_KEEP=1 to keep temp repos.
set -u
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
CLI="$HERE/src/cli.ts"
MODEL="${DW_MODEL:-haiku}"
TMPROOT="${DW_TMP:-${TMPDIR:-/tmp}}"
KEEP="${DW_KEEP:-0}"

mkrepo() { # $1 name -> path; core gated over src/**
  local t
  t=$(mktemp -d "$TMPROOT/dw-probe-$1.XXXX")
  (
    cd "$t" && git init -q && mkdir -p src && printf 'export const answer = 1;\n' >src/a.ts &&
      node "$CLI" init >/dev/null && python3 - <<'EOF'
import json; p='.claude/decision-wiki.json'; c=json.load(open(p))
c['modules']={'core':{'globs':['src/**'],'why':'core','gate':True}}
json.dump(c,open(p,'w'),indent=2)
EOF
    node "$CLI" generate >/dev/null
  )
  echo "$t"
}
cleanup() {
  [ "$KEEP" = "1" ] && {
    echo "kept: $1"
    return
  }
  command -v trash >/dev/null && trash "$1" || echo "kept (no trash): $1"
}
say() { printf '\n##### %s #####\n' "$*"; }

probe_subagent() {
  say "subagent edits a gated file"
  local t
  t=$(mkrepo sub)
  mkdir -p "$t/.claude"
  cat >"$t/.claude/settings.json" <<'EOF'
{ "hooks": { "PreToolUse": [ { "matcher": "Edit|Write", "hooks": [ { "type": "command", "command": "cat >> \"$CLAUDE_PROJECT_DIR\"/hook-stdin.log; echo >> \"$CLAUDE_PROJECT_DIR\"/hook-stdin.log" } ] } ] } }
EOF
  (cd "$t" && claude -p --model "$MODEL" --permission-mode acceptEdits \
    "Use the Agent tool to spawn a general-purpose subagent whose task is: edit src/a.ts so the constant is 2. Do not edit the file yourself. When the subagent reports back, reply with exactly what it said, then finish." </dev/null 2>&1 | tail -4)
  echo "--- state ---"
  cat "$t"/.claude/state/decision-wiki/*.json
  echo "--- hook stdin identity per Edit/Write call ---"
  python3 - "$t/hook-stdin.log" <<'EOF'
import sys, json
for line in open(sys.argv[1]):
    line=line.strip()
    if not line: continue
    try: j=json.loads(line)
    except Exception: continue
    print({k: j.get(k) for k in ("session_id","agent_id","agent_type","tool_name")})
EOF
  echo "expect: surfaced has both 'core' (parent) and '<agent_id>/core' if the parent also edited; stopBlockedFor has core"
  cleanup "$t"
}

probe_bigreason() {
  say "live edit and deletion with full governing records"
  node "$HERE/scripts/live-demo.ts" || exit 1
}

probe_quickstart() {
  say "README quickstart through the init skill"
  local t
  t=$(mktemp -d "$TMPROOT/dw-probe-quick.XXXX")
  (
    cd "$t" && git init -q && mkdir -p src/api src/web packages/shared &&
      printf 'export {};\n' >src/api/server.ts && printf 'export {};\n' >src/web/app.ts && printf 'export {};\n' >packages/shared/index.ts
    claude -p --model "$MODEL" --permission-mode acceptEdits "/decision-wiki:init" </dev/null 2>&1 | tail -12
    echo "--- config modules ---"
    python3 -c "import json; print(list(json.load(open('.claude/decision-wiki.json'))['modules']))" 2>/dev/null || echo "NO CONFIG"
    echo "--- lint ---"
    node "$CLI" lint --strict
    echo "note: headless, the skill proposes modules and waits for confirmation, so the placeholder stays"
  )
  cleanup "$t"
}

probe_curate() {
  say "does /decision-wiki:curate write a preamble that lint accepts and that synthesizes?"
  local t
  t=$(mkrepo curate)
  (
    cd "$t"
    node "$CLI" decide --module core --statement "Retries are GET-only; POST is never retried" --rationale "The orders upstream has no idempotency keys; a retried POST duplicates orders (INC-2291, 340 duplicates in March)." --alternatives "Retry POST with an Idempotency-Key header once upstream supports it." --reversal "Upstream ships Idempotency-Key support." >/dev/null
    node "$CLI" decide --module core --statement "Timeouts are 5s connect, 30s read" --rationale "Measured p99 of the orders upstream is 8s; 30s covers the slow tail without hanging workers." --reversal "Upstream p99 changes by more than 2x." >/dev/null
    node "$CLI" decide --module core --statement "The client logs request ids, never bodies" --rationale "Bodies carry card data; the March audit flagged a body in logs." --reversal "Log scrubbing is added at the sink." >/dev/null
    node "$CLI" generate >/dev/null
    claude -p --model "$MODEL" --permission-mode acceptEdits "/decision-wiki:curate core" </dev/null 2>&1 | tail -4
    echo "--- preamble written ---"
    python3 - <<'EOF'
s=open('docs/wiki/core.md').read()
i=s.index('<!-- BEGIN GENERATED'); head=s[:i]; body=head[head.index('---',3)+3:].strip()
print(body)
import re
print('\ncites:', sorted(set(re.findall(r'\[D-\d{4}\]', body))), ' links:', sorted(set(re.findall(r'\[\[[a-z-]+\]\]', body))), ' placeholder left:', 'No curated preamble yet' in body)
EOF
    echo "--- lint ---"
    node "$CLI" lint --strict
  )
  cleanup "$t"
}

case "${1:-all}" in
subagent) probe_subagent ;;
bigreason) probe_bigreason ;;
quickstart) probe_quickstart ;;
curate) probe_curate ;;
all)
  probe_subagent
  probe_bigreason
  probe_quickstart
  probe_curate
  ;;
*)
  echo "usage: $0 subagent|bigreason|quickstart|curate|all"
  exit 2
  ;;
esac

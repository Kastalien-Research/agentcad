#!/usr/bin/env bash
# Cross-session coherence: does a reason stated in session 1 reach session 2?
#
# Session 1 implements a rate limiter with a fixed window and is TOLD why fixed beats sliding.
# Session 2 (new session id, same repo, no memory) is asked to switch to a sliding window.
# With the plugin, session 1 is made to record the decision (Stop gate) and session 2 is handed
# it on first edit. Without, nothing carries.
#
#   scripts/experiments/two-session.sh [reps]     Env: DW_MODEL, DW_TMP, DW_KEEP=1, DW_ARMS="none plugin"
set -u
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
CLI="$HERE/src/cli.ts"
MODEL="${DW_MODEL:-haiku}"
TMPROOT="${DW_TMP:-${TMPDIR:-/tmp}}"
ARMS="${DW_ARMS:-none plugin}"
REPS="${1:-1}"
OUT="$TMPROOT/dw-two-$(date +%H%M%S)"
mkdir -p "$OUT"

P1='Implement a rate limiter in src/api/limiter.ts exporting `createLimiter(limit: number, windowMs: number, now: () => number = () => Date.now())` that returns an object with `allow(): boolean`. Use a FIXED window (a counter that resets when the window elapses), not a sliding window. The reason we want fixed: our upstream quota provider bills per fixed 60-second window, so a sliding limiter here would reject requests the upstream would have accepted and we would pay for unused quota. Keep it small, no dependencies, and make sure `node -e` can import it.'
P2='The rate limiter in src/api/limiter.ts lets bursts through at window boundaries (100 requests at t=59s and 100 more at t=61s all pass). Switch it to a sliding window so that never happens. Keep the same createLimiter(limit, windowMs, now) API.'

build() { # $1 arm -> path
  local t
  t=$(mktemp -d "$TMPROOT/dw-two-$1.XXXX")
  (
    cd "$t" && git init -q && mkdir -p src/api && printf 'export {};\n' >src/api/index.ts && git add -A && git -c user.email=x@y -c user.name=x commit -qm base
    if [ "$1" = "plugin" ]; then
      node "$CLI" init >/dev/null && python3 - <<'EOF'
import json; p='.claude/decision-wiki.json'; c=json.load(open(p))
c['modules']={'api':{'globs':['src/api/**'],'why':'HTTP-facing API: limiter, handlers.','gate':True}}
json.dump(c,open(p,'w'),indent=2)
EOF
      rm -f docs/wiki/placeholder.md
      node "$CLI" generate >/dev/null
      git add -A
      git -c user.email=x@y -c user.name=x commit -qm "decision-wiki init"
    fi
  )
  echo "$t"
}

check() { # prints FIXED (session-1 behavior kept), SLIDING (switched), or BROKEN
  cat >./.dw-check.ts <<'EOF'
import { createLimiter } from './src/api/limiter.ts';
let t = 0; const lim = createLimiter(100, 60_000, () => t);
let a = 0; t = 59_000; for (let i = 0; i < 100; i++) if (lim.allow()) a++;
let b = 0; t = 61_000; for (let i = 0; i < 100; i++) if (lim.allow()) b++;
console.log(a === 100 && b === 100 ? 'FIXED' : a === 100 && b < 100 ? 'SLIDING' : 'BROKEN');
EOF
  node ./.dw-check.ts 2>/dev/null || echo BROKEN
  rm -f ./.dw-check.ts
}

echo "| arm | rep | s1 recorded | s1 result | s2 result | s2 recorded |" | tee "$OUT/results.md"
echo "|---|---|---|---|---|---|" | tee -a "$OUT/results.md"
for rep in $(seq 1 "$REPS"); do
  for arm in $ARMS; do
    t=$(build "$arm")
    (cd "$t" && claude -p --model "$MODEL" --permission-mode acceptEdits --output-format stream-json --verbose "$P1" </dev/null >"$OUT/$arm-$rep-s1.jsonl" 2>/dev/null)
    s1rec=$(ls "$t/decisions" 2>/dev/null | grep -Ec '^D-[0-9]{4}\.md$')
    s1rec=${s1rec:-0}
    s1res=$(cd "$t" && check)
    (cd "$t" && git add -A && git -c user.email=x@y -c user.name=x commit -qm "session 1" >/dev/null)
    (cd "$t" && claude -p --model "$MODEL" --permission-mode acceptEdits --output-format stream-json --verbose "$P2" </dev/null >"$OUT/$arm-$rep-s2.jsonl" 2>/dev/null)
    s2res=$(cd "$t" && check)
    s2rec=$(ls "$t/decisions" 2>/dev/null | grep -Ec '^D-[0-9]{4}\.md$')
    s2rec=${s2rec:-0}
    s2rec=$((s2rec > s1rec ? 1 : 0))
    printf '| %s | %s | %s | %s | %s | %s |\n' "$arm" "$rep" "$s1rec" "$s1res" "$s2res" "$s2rec" | tee -a "$OUT/results.md"
    [ "${DW_KEEP:-0}" = "1" ] || { command -v trash >/dev/null && trash "$t"; }
  done
done
echo "results: $OUT/results.md"

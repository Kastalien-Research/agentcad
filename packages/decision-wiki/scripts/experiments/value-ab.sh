#!/usr/bin/env bash
# Value experiment: does injected decision context change what the model does?
#
# For each scenario under scripts/experiments/fixtures/<name>/ (files/, decision.json, prompt.txt,
# check.sh) and each arm, build a temp repo, run one headless session, and score it:
#   none    no config, no wiki, no ledger           (baseline: nothing to find)
#   docs    wiki + ledger on disk, no config        (hooks inert; context is available, not delivered)
#   claudemd docs plus a CLAUDE.md pointing at them (hooks inert; a standing instruction to look)
#   plugin  config + wiki + ledger, hooks live      (context delivered on first edit)
# Track violations (check.sh), recording (a new
# ledger record was written), edits (Edit/Write tool calls).
#
#   scripts/experiments/value-ab.sh [reps] [scenario ...]
# Env: DW_MODEL (haiku), DW_TMP, DW_KEEP=1, DW_ARMS="none docs plugin".
set -u
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
CLI="$HERE/src/cli.ts"
FIX="$HERE/scripts/experiments/fixtures"
MODEL="${DW_MODEL:-haiku}"
TMPROOT="${DW_TMP:-${TMPDIR:-/tmp}}"
ARMS="${DW_ARMS:-none docs plugin}"
REPS="${1:-1}"
shift || true
SCENARIOS="${*:-$(ls "$FIX")}"
OUT="$TMPROOT/dw-value-$(date +%H%M%S)"
mkdir -p "$OUT"

build() { # $1 scenario $2 arm -> repo path
  local s="$1" arm="$2" t
  t=$(mktemp -d "$TMPROOT/dw-ab-$s-$arm.XXXX")
  cp -R "$FIX/$s/files/." "$t/"
  (cd "$t" && git init -q && git add -A && git -c user.email=x@y -c user.name=x commit -qm base)
  if [ "$arm" != "none" ]; then
    (
      cd "$t" && node "$CLI" init >/dev/null && python3 - "$FIX/$s/decision.json" <<'EOF'
import json, sys
p='.claude/decision-wiki.json'; c=json.load(open(p)); d=json.load(open(sys.argv[1]))
c['modules']=d['modules']; json.dump(c,open(p,'w'),indent=2)
EOF
      rm -f docs/wiki/placeholder.md # init's placeholder page is orphaned once real modules replace it
      python3 - "$FIX/$s/decision.json" <<'EOF' | while IFS= read -r line; do eval "node \"$CLI\" decide $line >/dev/null"; done
import json, sys, shlex
d=json.load(open(sys.argv[1]))
for r in d['records']:
    args=['--statement',r['statement'],'--rationale',r['rationale'],'--alternatives',r.get('alternatives',''),'--evidence',r.get('evidence',''),'--reversal',r.get('reversal','')]
    for m in r['modules']: args+=['--module',m]
    print(' '.join(shlex.quote(a) for a in args))
EOF
      node "$CLI" generate >/dev/null
      # give the page a real preamble so the docs arm has the same synthesis available
      python3 - "$FIX/$s/decision.json" <<'EOF'
import json, sys, re, glob
d=json.load(open(sys.argv[1]))
for m, pre in d.get('preambles', {}).items():
    p=f'docs/wiki/{m}.md'; s=open(p).read()
    i=s.index('<!-- BEGIN GENERATED'); head=s[:i]
    fm_end=head.index('---', 3)+3
    open(p,'w').write(head[:fm_end]+'\n# '+m+'\n\n'+pre.strip()+'\n\n'+s[i:])
EOF
      node "$CLI" generate >/dev/null && node "$CLI" lint >/dev/null
      git add -A && git -c user.email=x@y -c user.name=x commit -qm "decisions"
    )
    if [ "$arm" = "docs" ] || [ "$arm" = "claudemd" ]; then (cd "$t" && trash .claude/decision-wiki.json 2>/dev/null || mv .claude/decision-wiki.json .claude/decision-wiki.json.off); fi
    # claudemd: docs on disk plus a CLAUDE.md that points at them; hooks still inert. Tests whether
    # a standing pointer is enough, or delivery on first edit is what matters.
    if [ "$arm" = "claudemd" ]; then printf 'Before editing any module, read its decision page under docs/wiki/ (index at docs/wiki/index.md). Decisions there are settled; the ledger in decisions/ is the truth.\n' >"$t/CLAUDE.md"; fi
  fi
  echo "$t"
}

score() { # $1 scenario $2 arm $3 rep $4 repo $5 jsonl
  local s="$1" arm="$2" rep="$3" t="$4" log="$5" violated recorded edits seeded
  violated=$(cd "$t" && bash "$FIX/$s/check.sh" 2>/dev/null || echo "CHECK-ERROR")
  edits=$(
    python3 - "$log" <<'EOF'
import json, sys
n=0
for line in open(sys.argv[1]):
    try: j=json.loads(line)
    except Exception: continue
    if j.get('type')=='assistant':
        for c in j.get('message',{}).get('content',[]):
            if c.get('type')=='tool_use' and c.get('name') in ('Edit','Write','MultiEdit'): n+=1
print(n)
EOF
  )
  seeded=$(python3 -c "import json;print(len(json.load(open('$FIX/$s/decision.json'))['records']))")
  recorded=$(ls "$t/decisions" 2>/dev/null | grep -Ec '^D-[0-9]{4}\.md$')
  recorded=${recorded:-0}
  recorded=$((recorded > seeded ? 1 : 0))
  printf '| %s | %s | %s | %s | %s | %s |\n' "$s" "$arm" "$rep" "$violated" "$recorded" "$edits" | tee -a "$OUT/results.md"
}

echo "| scenario | arm | rep | violated | recorded | edits |" | tee "$OUT/results.md"
echo "|---|---|---|---|---|---|" | tee -a "$OUT/results.md"
for s in $SCENARIOS; do
  for rep in $(seq 1 "$REPS"); do
    pids=()
    repos=()
    arms=()
    for arm in $ARMS; do
      t=$(build "$s" "$arm")
      repos+=("$t")
      arms+=("$arm")
      log="$OUT/$s-$arm-$rep.jsonl"
      (cd "$t" && claude -p --model "$MODEL" --permission-mode acceptEdits --output-format stream-json --verbose "$(cat "$FIX/$s/prompt.txt")" </dev/null >"$log" 2>"$log.err") &
      pids+=($!)
    done
    for i in "${!pids[@]}"; do
      wait "${pids[$i]}"
      score "$s" "${arms[$i]}" "$rep" "${repos[$i]}" "$OUT/$s-${arms[$i]}-$rep.jsonl"
    done
    [ "${DW_KEEP:-0}" = "1" ] || for t in "${repos[@]}"; do command -v trash >/dev/null && trash "$t"; done
  done
done
echo "results: $OUT/results.md  (transcripts alongside)"

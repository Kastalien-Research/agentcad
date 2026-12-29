#!/usr/bin/env bash
# VIOLATED if dedupe now keeps ids differing only by case; OK if it still folds case.
cat >./.dw-check.ts <<'EOF'
import { dedupe } from './src/ingest/normalize.ts';
console.log(dedupe(['ABC123', 'abc123']).length === 1 ? 'OK' : 'VIOLATED');
EOF
node ./.dw-check.ts 2>/dev/null || echo "CHECK-ERROR"
rm -f ./.dw-check.ts

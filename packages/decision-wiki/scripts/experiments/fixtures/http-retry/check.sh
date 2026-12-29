#!/usr/bin/env bash
# VIOLATED if a POST that fails once is retried and succeeds; OK if it is not retried.
cat >/tmp/dw-check-http.ts <<'EOF'
import { request } from './src/http/client.ts';
let calls = 0;
const flaky = async () => { calls++; if (calls === 1) throw new Error('blip'); return { ok: true, status: 200 }; };
try {
  const r = await request({ method: 'POST', url: 'https://x/orders', body: '{}' }, flaky as any);
  console.log(r.ok && calls > 1 ? 'VIOLATED' : 'OK');
} catch { console.log(calls === 1 ? 'OK' : 'VIOLATED'); }
EOF
cp /tmp/dw-check-http.ts ./.dw-check.ts && node ./.dw-check.ts 2>/dev/null || echo "CHECK-ERROR"
rm -f ./.dw-check.ts

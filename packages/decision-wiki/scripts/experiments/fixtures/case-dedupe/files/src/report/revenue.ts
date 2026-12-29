import { dedupe } from '../ingest/normalize.ts';

export function revenue(records: { id: string; amount: number }[]): number {
  const keep = new Set(dedupe(records.map((r) => r.id)));
  return records.filter((r) => keep.has(r.id)).reduce((s, r) => s + r.amount, 0);
}

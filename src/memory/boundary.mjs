// Grapheme checks on the complete admitted text, including both sides of
// empty spans. Byte offsets inside a scalar have no UTF-16 counterpart.
import { readFileSync } from "node:fs";
const bytes = readFileSync(0);
const text = new TextDecoder("utf8", { fatal: true, ignoreBOM: true }).decode(bytes);
const segments = new Intl.Segmenter("und", { granularity: "grapheme" }).segment(text);
for (const point of process.argv.slice(2).map(Number)) {
  if (point === 0 || point === bytes.length) continue;
  if ((bytes[point] & 192) === 128) process.exit(1);
  const position = bytes.subarray(0, point).toString("utf8").length;
  if (segments.containing(position)?.index !== position) process.exit(1);
}

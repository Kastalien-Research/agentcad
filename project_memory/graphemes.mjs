// Local, stateless ICU adapter. Each frame is a byte length, two byte offsets
// (all uint32 BE), then the full authenticated UTF-8 representation. No text
// is accepted from command-line arguments or returned by this helper.
import { readFileSync } from "node:fs";

const input = readFileSync(0);
const segmenter = new Intl.Segmenter("und", { granularity: "grapheme" });
const windows = [];
let pos = 0;
while (pos < input.length) {
  const size = input.readUInt32BE(pos);
  const lo = input.readUInt32BE(pos + 4);
  const hi = input.readUInt32BE(pos + 8);
  pos += 12;
  if (lo > hi || hi > size || size > input.length - pos) throw new RangeError();
  const body = input.subarray(pos, pos + size);
  pos += size;
  const text = body.toString("utf8");
  const segments = segmenter.segment(text);

  // Translate only the two queried positions to UTF-16. Segmenting the whole
  // representation preserves context across any number of storage chunks.
  function edges(offset) {
    if (offset === 0 || offset === size) return [offset, offset];
    let scalar = offset;
    while ((body[scalar] & 0xc0) === 0x80) scalar--;
    const index = body.toString("utf8", 0, scalar).length;
    const cluster = segments.containing(index);
    if (index === cluster.index && scalar === offset) return [offset, offset];
    const begin = scalar - Buffer.byteLength(text.slice(cluster.index, index));
    return [begin, begin + Buffer.byteLength(cluster.segment)];
  }

  const [, start] = edges(lo);
  const [end] = edges(hi);
  // If a preview contains no complete character, omit its text. Exact reads
  // reject every adjustment, including a collapsed invalid empty span.
  windows.push(start <= end ? [start, end] : null);
}
process.stdout.write(JSON.stringify(windows));

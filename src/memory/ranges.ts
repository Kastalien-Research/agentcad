import { isUtf8 } from "node:buffer";
import { check } from "./core.js";

const graphemes = new Intl.Segmenter("en", { granularity: "grapheme" });

// Segment in context. A slice ending before a combining mark can decode
// cleanly on its own. Intl indexes UTF-16 code units, the protocol counts bytes.
function floor(bytes: Buffer, segments: Intl.Segments, at: number) {
  if (at === 0 || at === bytes.length) return at;
  while (at && (bytes[at] & 0xc0) === 0x80) at--;
  const prefix = bytes.toString("utf8", 0, at);
  const start = segments.containing(prefix.length)!.index;
  return at - Buffer.byteLength(prefix.slice(start));
}

export function exactText(bytes: Buffer, lo: number, hi: number) {
  check(isUtf8(bytes), "BYTE_BOUNDARY");
  const segments = graphemes.segment(bytes.toString("utf8"));
  check(floor(bytes, segments, lo) === lo && floor(bytes, segments, hi) === hi, "BYTE_BOUNDARY");
  return bytes.toString("utf8", lo, hi);
}

// Display excerpts choose their own range and publish its actual endpoints.
// The input is admitted text or its first chunk, with lookahead past the cap.
export function excerpt(bytes: Buffer, max: number, hit = 0) {
  let lo = 0;
  let hi = bytes.length;
  if (hi > max) {
    const segments = graphemes.segment(bytes.toString("utf8"));
    lo = floor(bytes, segments, Math.max(0, hit - 48));
    hi = floor(bytes, segments, Math.min(lo + max, bytes.length));
  }
  return { text: bytes.toString("utf8", lo, hi), range: [lo, hi] as [number, number] };
}

import { isUtf8 } from "node:buffer";
import { check } from "./trust.js";

const graphemes = new Intl.Segmenter("und", { granularity: "grapheme" });

function atScalar(bytes: Buffer, offset: number) {
  return offset === bytes.length || (bytes[offset] & 0xc0) !== 0x80;
}

// The caller has authorized, verified and bounds-checked this entire representation.
// A slice alone cannot tell us whether its endpoints split a cluster or whether an
// empty range sits inside a scalar. ICU indexes the decoded text in UTF-16 units.
export function exactText(bytes: Buffer, lo: number, hi: number) {
  check(atScalar(bytes, lo) && atScalar(bytes, hi) && isUtf8(bytes), "BYTE_BOUNDARY");
  const text = bytes.toString("utf8");
  const segments = graphemes.segment(text);
  const start = bytes.toString("utf8", 0, lo).length;
  const value = bytes.toString("utf8", lo, hi);
  for (const index of [start, start + value.length]) {
    if (index > 0 && index < text.length) check(segments.containing(index)?.index === index, "BYTE_BOUNDARY");
  }
  return value;
}

// Display ranges are chosen here. Never silently change the caller's exact range.
export function preview(body: Buffer, terms: string[]) {
  const text = body.toString("utf8");
  const literal = terms.map((word) => word.replace(/[.*+?^{}$()|[\]\\]/g, "\\$&")).join("|");
  const match = literal ? new RegExp(literal, "iu").exec(text)?.index : 0;
  const segments = graphemes.segment(text);
  const start = segments.containing(match ?? 0)?.index ?? 0;
  const lo = Buffer.byteLength(text.slice(0, start));
  let hi = Math.min(lo + 256, body.length);
  while (!atScalar(body, hi)) hi--;
  const end = start + body.toString("utf8", lo, hi).length;
  const snippet = text.slice(start, segments.containing(end)?.index ?? text.length);
  return { range: [lo, lo + Buffer.byteLength(snippet)], snippet };
}

// SQL fetches one scalar beyond the 256-scalar display limit. Omit the entire
// cluster containing that extra scalar, even if it continues beyond the prefix.
export function excerpt(prefix: string | null) {
  if (!prefix || [...prefix].length <= 256) return prefix;
  const end = graphemes.segment(prefix).containing(prefix.length - 1)!.index;
  return prefix.slice(0, end);
}

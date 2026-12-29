import { afterEach, expect, test } from "vitest";
import { revoke } from "../trust.js";
import { fixture } from "./fixture.js";

const active: ReturnType<typeof fixture>[] = [];
function setup() {
  const f = fixture();
  active.push(f);
  const writer = f.handle(f.bind("alice", { standing: ["observation"] }).profile);
  const grant = f.bind("bob", { roles: ["read"], audiences: ["project"] });
  const reader = f.handle(grant.profile);
  const save = (native: string, value: string) =>
    writer("capture", { kind: "observation", native, body: { type: "text", value } });
  return { f, save, writer, reader, grant };
}
afterEach(() => {
  for (const f of active.splice(0)) f.close();
});

test("exact text checks both boundaries at a page edge, after authorization and before returning any text", () => {
  const { f, save, writer, reader, grant } = setup();
  const value = "x".repeat(65535) + "€e\u0301🌊1234567890";
  const bytes = Buffer.from(value);
  expect(bytes.length).toBe(65555);
  const { ref, publication } = save("edge", value);
  const text = (lo: number, hi?: number, target = publication) =>
    reader("read", { ref: target, lo, hi, encoding: "text" }, "project").items[0].value;
  expect(text(65535, 65545)).toBe("€e\u0301🌊");
  for (const n of [0, 65535, 65538, 65541, 65545, bytes.length]) expect(text(n, n)).toBe("");
  expect(() => text(0)).toThrow("BYTE_BOUNDARY");
  for (const n of [65536, 65537, 65539, 65540, 65542, 65543, 65544]) {
    expect(() => text(65535, n)).toThrow("BYTE_BOUNDARY");
    expect(() => text(n, 65545)).toThrow("BYTE_BOUNDARY");
    expect(() => text(n, n)).toThrow("BYTE_BOUNDARY");
  }
  const spans = [0, 65536, 65539, 65540, 65542, bytes.length];
  const parts = spans.slice(1).map((hi, i) => {
    const result = reader("read", { ref: publication, lo: spans[i], hi }, "project").items[0];
    expect(result.range).toEqual([spans[i], hi]);
    return Buffer.from(result.value, "base64");
  });
  expect(Buffer.concat(parts).equals(bytes)).toBe(true);
  expect(() => text(65539, 65539, ref)).toThrow("UNAVAILABLE");
  writer("withdrawEvidence", { ref });
  expect(() => text(65539, 65539)).toThrow("UNAVAILABLE");
  revoke(f.home, grant.id);
  expect(() => text(65539, 65539)).toThrow("UNAUTHENTICATED");
});

test("text rejects splits inside combined graphemes, even with a scalar-aligned empty range", () => {
  const { save, writer } = setup();
  const clusters = ["\uFEFF", "e\u0301", "👩🏽‍💻", "🇨🇦", "🇵🇭", "\r\n", "한", "1️⃣", "\0"];
  const { ref } = save("clusters", clusters.join(""));
  const text = (lo: number, hi: number) => writer("read", { ref, lo, hi, encoding: "text" }).items[0].value;
  let lo = 0;
  for (const cluster of clusters) {
    const hi = lo + Buffer.byteLength(cluster);
    expect(text(lo, hi)).toBe(cluster);
    expect(text(lo, lo)).toBe("");
    let split = lo;
    for (const scalar of [...cluster].slice(0, -1)) {
      split += Buffer.byteLength(scalar);
      expect(() => text(lo, split)).toThrow("BYTE_BOUNDARY");
      expect(() => text(split, hi)).toThrow("BYTE_BOUNDARY");
      expect(() => text(split, split)).toThrow("BYTE_BOUNDARY");
    }
    lo = hi;
  }
  const edge = save("edge", "x".repeat(65535) + "e\u0301");
  expect(() => writer("read", { ref: edge.ref, encoding: "text" })).toThrow("BYTE_BOUNDARY");
  const empty = save("empty", "");
  expect(writer("read", { ref: empty.ref, encoding: "text" }).items[0].value).toBe("");
});

test("search spans reopen as exact text and SQL excerpts end at a complete grapheme", () => {
  const { save, writer } = setup();
  const prefix = "match " + ".".repeat(249);
  const { ref } = save("snippet", prefix + "e\u0301 tail");
  const page = writer("search", { terms: ["match"] }).items[0];
  expect(page.snippet).toBe(prefix);
  const [lo, hi] = page.range;
  expect(writer("read", { ref, lo, hi, encoding: "text" }).items[0].value).toBe(prefix);
  expect(writer("query", { sql: "SELECT text FROM events" }).items[0].text).toBe(prefix);
  save("long-cluster", "a" + "\u0301".repeat(300));
  expect(writer("select").items[1]).toMatchObject({ snippet: "", range: [0, 0] });
});

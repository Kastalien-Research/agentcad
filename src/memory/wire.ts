import { requireThat } from "./authority.js";

/** Reject duplicate JSON member names (including escaped aliases) before
 * parsing a versioned envelope. JSON.parse alone would keep the last one. */
export function decode(raw: Buffer) {
  requireThat(raw.length <= 12 * 1024 * 1024, "LIMIT");
  const text = raw.toString();
  requireThat(Buffer.from(text).equals(raw));
  const stack: Set<string>[] = [];
  const token = /"(?:[^"\\]|\\.)*"|[{}[\]]|-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?/g;
  let part: RegExpExecArray | null;
  while ((part = token.exec(text))) {
    const value = part[0];
    if (value === "{" || value === "[") {
      requireThat(stack.length < 32, "LIMIT");
      stack.push(new Set());
    } else if (value === "}" || value === "]") stack.pop();
    else if (value.startsWith('"')) {
      if (!/^\s*:/.test(text.slice(token.lastIndex))) continue;
      const key = JSON.parse(value) as string;
      const keys = stack.at(-1);
      requireThat(keys && !keys.has(key) && !["constructor", "prototype", "__proto__"].includes(key));
      keys.add(key);
    } else requireThat(Number.isFinite(Number(value)) && Math.abs(Number(value)) <= Number.MAX_SAFE_INTEGER);
  }
  return JSON.parse(text) as unknown;
}

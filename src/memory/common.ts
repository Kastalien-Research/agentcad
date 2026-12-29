import { createHash, randomUUID } from "node:crypto";
import type { DatabaseSync, SQLInputValue } from "node:sqlite";
import { z } from "zod";

export const uid = (): string => randomUUID();
export const sha = (input: string | Uint8Array) => createHash("sha256").update(input).digest("hex");
export const id = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9@_:.~-]{0,159}$/);
export const int = z.number().int().nonnegative().safe();
export const label = z
  .string()
  .min(1)
  .max(512)
  .refine((s) => !s.includes("\0") && Buffer.from(s).toString() === s);
export const distinct = <T>(list: T[]) => [...new Set(list)];

export class Refusal extends Error {}
export function check(condition: unknown, code = "INVALID"): asserts condition {
  if (!condition) throw new Refusal(code);
}
export function fault(error: unknown) {
  if (error instanceof Refusal) return error.message;
  if (error instanceof z.ZodError || error instanceof SyntaxError) return "INVALID";
  if (error instanceof Error && "errcode" in error && error.errcode === 5) return "BUSY";
  return "UNAVAILABLE";
}

export function canonical(value: unknown): string {
  const encoded = JSON.stringify(value, (_k, v) => {
    if (typeof v === "number") check(Number.isSafeInteger(v));
    if (v && typeof v === "object" && !Array.isArray(v)) {
      return Object.fromEntries(
        Object.keys(v)
          .sort()
          .map((key) => [key, v[key]]),
      );
    }
    return v;
  });
  check(typeof encoded === "string");
  return encoded;
}

// Detect duplicates (including escaped keys) before JSON.parse discards them.
// JSON.parse remains the grammar validator. No comments or permissive numbers.
export function parseWire(raw: string): unknown {
  check(Buffer.byteLength(raw) <= 12 * 1024 * 1024, "LIMIT");
  const stack: Set<string>[] = [];
  for (const match of raw.matchAll(/"(?:[^"\\]|\\.)*"\s*:?|[{}[\]]|-?\d+(?:[.eE][+-]?\d+)*/g)) {
    const part = match[0];
    if (part === "{" || part === "[") {
      check(stack.length < 32, "LIMIT");
      stack.push(new Set());
    } else if (part === "}" || part === "]") stack.pop();
    else if (part.endsWith(":")) {
      const key = JSON.parse(part.slice(0, -1)) as string;
      const seen = stack[stack.length - 1];
      check(seen && !seen.has(key) && !["__proto__", "constructor", "prototype"].includes(key));
      seen.add(key);
    } else if (!part.startsWith('"')) check(/^-?\d+$/.test(part) && Number.isSafeInteger(Number(part)));
  }
  return JSON.parse(raw);
}

export class Sql {
  readonly db: DatabaseSync;
  constructor(db: DatabaseSync) {
    this.db = db;
  }
  all<T>(sql: string, ...args: SQLInputValue[]) {
    return this.db.prepare(sql).all(...args) as T[];
  }
  one<T>(sql: string, ...args: SQLInputValue[]) {
    return this.db.prepare(sql).get(...args) as T | undefined;
  }
  need<T>(sql: string, ...args: SQLInputValue[]) {
    const row = this.one<T>(sql, ...args);
    check(row, "UNAVAILABLE");
    return row;
  }
  run(sql: string, ...args: SQLInputValue[]) {
    return this.db.prepare(sql).run(...args);
  }
}

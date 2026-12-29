import { createHash, createHmac, randomBytes, randomUUID } from "node:crypto";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import { z } from "zod";

export class Fault extends Error {
  readonly reason?: "QUERY_TIMEOUT";
  constructor(code: string, reason?: unknown) {
    super(code);
    if (code === "BUSY" && reason === "QUERY_TIMEOUT") this.reason = reason;
  }
}
export function faultReply(error: unknown) {
  return error instanceof Fault ? { error: error.message, reason: error.reason } : { error: "UNAVAILABLE" };
}
export function expect(condition: unknown, code = "INVALID"): asserts condition {
  if (!condition) throw new Fault(code);
}

export const uid = () => randomUUID() as string;
export const secret = () => randomBytes(32).toString("base64url");
export const hash = (value: string | Uint8Array) => createHash("sha256").update(value).digest("hex");
export const mac = (key: string, value: unknown) =>
  createHmac("sha256", key).update(canonical(value)).digest("hex");
export const id = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_:.-]{0,179}$/);
export const natural = z.number().int().safe().nonnegative();
export const label = z
  .string()
  .min(1)
  .max(512)
  .refine((s) => !/\p{Cc}/u.test(s));
export const digest = z.string().regex(/^[a-f0-9]{64}$/);
export const host = z.enum(["claude", "codex", "executor", "hub", "cooperator"]);
export const schema = "uc.memory/1";
export const request = z
  .object({
    schema: z.literal(schema),
    requestId: id,
    op: id,
    params: z.record(z.unknown()),
    view: id.optional(),
  })
  .strict();
export type Call = z.infer<typeof request>;

export function canonical(input: unknown): string {
  return JSON.stringify(input, (_key, value) => {
    if (!value || typeof value !== "object" || Array.isArray(value)) return value;
    return Object.fromEntries(
      Object.keys(value)
        .sort()
        .map((k) => [k, value[k]]),
    );
  });
}

// Scan before parsing. JSON.parse otherwise silently keeps the last duplicate
// key, loses large integers and accepts malformed surrogate pairs.
export function decode(text: string): unknown {
  expect(Buffer.byteLength(text) <= 12 * 1024 * 1024, "LIMIT");
  const stack: Set<string>[] = [];
  let last = 0;
  for (const m of text.matchAll(/"(?:\\.|[^"\\])*"|[{}\[\]]|[-+.0-9Ee]+/g)) {
    expect(!text.slice(last, m.index).includes('"'));
    last = m.index + m[0].length;
    const token = m[0];
    if (token.startsWith('"')) {
      const s: string = JSON.parse(token);
      expect(!/[\uD800-\uDFFF]/u.test(s));
      if (/^\s*:/.test(text.slice(last))) {
        const keys = stack.at(-1);
        expect(keys && !keys.has(s) && !["__proto__", "constructor", "prototype"].includes(s));
        keys.add(s);
      }
    } else if (token === "[" || token === "{") {
      expect(stack.push(new Set()) <= 32, "LIMIT");
    } else if (token === "]" || token === "}") stack.pop();
    else if (/\d/.test(token)) {
      const n = Number(token);
      expect(Number.isFinite(n) && (!Number.isInteger(n) || Number.isSafeInteger(n)));
    }
  }
  return JSON.parse(text);
}

export function parse<T extends z.ZodTypeAny>(shape: T, input: unknown): z.output<T> {
  const result = shape.safeParse(input);
  if (!result.success) throw new Fault("INVALID");
  return result.data;
}

export function connect(file: string, create = false): DatabaseSync {
  if (!create) {
    const { lstatSync } = process.getBuiltinModule("node:fs")!;
    expect(lstatSync(file, { throwIfNoEntry: false })?.isFile(), "UNAVAILABLE");
  }
  const db = new DatabaseSync(file, { allowExtension: false });
  try {
    db.exec(
      "PRAGMA busy_timeout=750; PRAGMA foreign_keys=ON; PRAGMA trusted_schema=OFF; PRAGMA temp_store=MEMORY; PRAGMA secure_delete=ON; PRAGMA synchronous=FULL",
    );
    expect(db.prepare("PRAGMA foreign_keys").get()?.foreign_keys === 1, "UNAVAILABLE");
    return db;
  } catch (e) {
    db.close();
    throw e;
  }
}
export type DB = DatabaseSync;
export function rows<T>(db: DB, stmt: string, ...args: SQLInputValue[]): T[] {
  return db.prepare(stmt).all(...args) as T[];
}
export function row<T>(db: DB, stmt: string, ...args: SQLInputValue[]): T | undefined {
  return db.prepare(stmt).get(...args) as T | undefined;
}
export function required<T>(db: DB, stmt: string, ...args: SQLInputValue[]): T {
  const found = row<T>(db, stmt, ...args);
  expect(found, "UNAVAILABLE");
  return found;
}
export function run(db: DB, stmt: string, ...args: SQLInputValue[]) {
  return db.prepare(stmt).run(...args);
}
export function atomic<T>(db: DB, fn: () => T): T {
  db.exec("BEGIN IMMEDIATE");
  try {
    const result = fn();
    db.exec("COMMIT");
    return result;
  } catch (e) {
    db.exec("ROLLBACK");
    throw e;
  }
}

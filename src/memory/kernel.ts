import { createHash, createHmac, randomBytes, randomUUID } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, realpathSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";

// No raw input, engine diagnostic or filesystem location crosses this boundary.
export class Failure extends Error {}
export function requireThat(ok: unknown, code = "INVALID"): asserts ok {
  if (!ok) throw new Failure(code);
}
export function errorCode(e: unknown): string {
  if (e instanceof Failure) return e.message;
  return e instanceof Error && /locked|busy/i.test(e.message) ? "BUSY" : "UNAVAILABLE";
}
export type Data = Record<string, any>;
export const random = () => randomUUID();
export const secret = () => randomBytes(32).toString("hex");
export const hash = (data: string | Uint8Array) => createHash("sha256").update(data).digest("hex");
export const key = (salt: string, data: unknown) => createHmac("sha256", salt).update(canonical(data)).digest("hex");

export function object(value: unknown, allowed?: string): Data {
  requireThat(typeof value === "object" && value && !Array.isArray(value));
  const names = allowed?.split(" ");
  for (const name of Object.keys(value)) {
    requireThat(!["__proto__", "prototype", "constructor"].includes(name) && (!names || names.includes(name)));
  }
  return value as Data;
}

export function canonical(value: unknown, depth = 0): string {
  requireThat(depth <= 20);
  if (value === null || typeof value === "boolean") return JSON.stringify(value);
  if (typeof value === "number") {
    requireThat(Number.isSafeInteger(value));
    return String(value);
  }
  if (typeof value === "string") {
    requireThat(Buffer.from(value).toString() === value);
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    requireThat(value.length <= 2048, "LIMIT");
    return "[" + value.map(v => canonical(v, depth + 1)).join(",") + "]";
  }
  const row = object(value);
  requireThat(Object.keys(row).length <= 128, "LIMIT");
  return "{" + Object.keys(row).sort().map(k => JSON.stringify(k) + ":" + canonical(row[k], depth + 1)).join(",") + "}";
}

// JSON.parse keeps the last duplicate. Inspect the original key tokens too,
// including escaped spellings, before allowing a logical request to proceed.
export function decode(raw: string): Data {
  requireThat(Buffer.byteLength(raw) <= 12 * 1024 * 1024, "LIMIT");
  const stack: Set<string>[] = [];
  try {
    for (const match of raw.matchAll(/"[^"\\]*(?:\\.[^"\\]*)*"\s*:?|[{}]/gs)) {
      const token = match[0];
      if (token === "{") { requireThat(stack.length < 21); stack.push(new Set()); }
      else if (token === "}") stack.pop();
      else if (token.endsWith(":")) {
        const field = JSON.parse(token.slice(0, -1));
        requireThat(stack.length && !stack[stack.length - 1].has(field));
        stack[stack.length - 1].add(field);
      }
    }
    const value = object(JSON.parse(raw));
    canonical(value);
    return value;
  } catch { throw new Failure("INVALID"); }
}

export function id(value: unknown): string {
  requireThat(typeof value === "string" && /^[a-zA-Z0-9][a-zA-Z0-9._:@-]{0,127}$/.test(value));
  requireThat(!["constructor", "prototype"].includes(value));
  return value;
}
export function integer(value: unknown, min = 0, max = Number.MAX_SAFE_INTEGER): number {
  requireThat(typeof value === "number" && Number.isSafeInteger(value) && value >= min && value <= max);
  return value;
}
export function list<T>(value: unknown, read: (item: any) => T, max = 64): T[] {
  requireThat(Array.isArray(value) && value.length <= max);
  return value.map(v => read(v));
}
export function oneOf(value: unknown, choices: string): string {
  requireThat(typeof value === "string" && choices.split(" ").includes(value));
  return value;
}
export function text(value: unknown, max = 1024): string {
  requireThat(typeof value === "string" && value.trim() && Buffer.byteLength(value) <= max && !value.includes("\0"));
  return value;
}
export function base64(value: unknown, max = 8 * 1024 * 1024): Buffer {
  requireThat(typeof value === "string");
  requireThat(value.length <= Math.ceil(max / 3) * 4, "LIMIT");
  const data = Buffer.from(value, "base64");
  requireThat(data.toString("base64") === value);
  requireThat(data.length <= max, "LIMIT");
  return data;
}

export function privateRoot(directory: string, create = false): string {
  const path = resolve(directory);
  if (create) {
    let parent = realpathSync(dirname(path));
    while (dirname(parent) !== parent) {
      requireThat(!existsSync(join(parent, ".git")), "OUTSIDE_GIT_REQUIRED");
      parent = dirname(parent);
    }
    mkdirSync(path, { mode: 0o700, recursive: false });
  }
  const stat = lstatSync(path);
  requireThat(stat.isDirectory() && stat.uid === process.getuid?.() && !(stat.mode & 0o077), "UNAUTHENTICATED");
  return realpathSync(path);
}
export function treeIdentity(directory: string) {
  const path = realpathSync(directory);
  const stat = statSync(path, { bigint: true });
  requireThat(stat.isDirectory());
  return hash(canonical([path, String(stat.dev), String(stat.ino)]));
}

export class Store {
  readonly db: DatabaseSync;
  constructor(file: string, create = false) {
    requireThat(create ? !existsSync(file) : lstatSync(file).isFile(), "UNAVAILABLE");
    this.db = new DatabaseSync(file);
    this.db.exec("PRAGMA busy_timeout=2000; PRAGMA trusted_schema=OFF; PRAGMA foreign_keys=ON; PRAGMA secure_delete=ON; PRAGMA temp_store=MEMORY; PRAGMA synchronous=FULL;");
    requireThat(this.one("PRAGMA foreign_keys")?.foreign_keys === 1
      && this.one("PRAGMA trusted_schema")?.trusted_schema === 0
      && this.one("PRAGMA secure_delete")?.secure_delete === 1
      && this.one("PRAGMA synchronous")?.synchronous === 2
      && this.one("PRAGMA journal_mode")?.journal_mode === "delete", "UNSUPPORTED");
  }
  one(sql: string, ...args: SQLInputValue[]): Data | undefined { return this.db.prepare(sql).get(...args); }
  all(sql: string, ...args: SQLInputValue[]): Data[] { return this.db.prepare(sql).all(...args); }
  run(sql: string, ...args: SQLInputValue[]) { return this.db.prepare(sql).run(...args); }
  transaction<T>(fn: () => T): T {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const result = fn();
      requireThat(!(result instanceof Promise));
      this.db.exec("COMMIT");
      return result;
    } catch (e) {
      if (this.db.isTransaction) this.db.exec("ROLLBACK");
      throw e;
    }
  }
  close() { this.db.close(); }
}

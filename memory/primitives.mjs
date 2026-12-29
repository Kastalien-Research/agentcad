import { createHash, randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { z } from "zod";

export { z };
export const uuid = randomUUID;
export const hash = (bytes) => createHash("sha256").update(bytes).digest("hex");
export const id = z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9_.:-]{0,127}$/);
export const name = z.string().regex(/^[a-z][a-z0-9-]{0,63}$/);
export const integer = z.number().int().safe().nonnegative();
export const digest = z.string().regex(/^[a-f0-9]{64}$/);
export const ids = z.array(id).max(64);
export const note = z.string().trim().min(1).max(2048);
export const schema = (fields) => z.object(fields).strict();
export const now = () => Date.now();
export class Fault extends Error {}
export class QueryFault extends Fault {
  constructor(code, stopReason) {
    super(stopReason);
    this.code = code;
    this.stopReason = stopReason;
  }
}
export function check(condition, code = "INVALID") {
  if (!condition) throw new Fault(code);
}
export function requireAccess(ctx, permission, feature) {
  check(!feature || ctx.policy.features.includes(feature), "UNSUPPORTED");
  check(ctx.permissions.includes(permission), "UNAUTHENTICATED");
}
export function parse(shape, value) {
  const parsed = shape.safeParse(value);
  check(parsed.success);
  return parsed.data;
}

// Versioned input canonicalization for receipts and run manifests. Text bytes
// are never normalized. The RPC ingress also checks repeated object keys.
export function canonical(value) {
  if (Array.isArray(value)) return "[" + value.map(canonical).join(",") + "]";
  if (value && typeof value === "object") {
    return (
      "{" +
      Object.keys(value)
        .sort()
        .filter((k) => value[k] !== undefined)
        .map((k) => JSON.stringify(k) + ":" + canonical(value[k]))
        .join(",") +
      "}"
    );
  }
  check(typeof value !== "number" || Number.isSafeInteger(value));
  return JSON.stringify(value);
}

export function decode(text) {
  const stack = [];
  for (const m of text.matchAll(/"(?:[^"\\]|\\.)*"|[{}\[\]]/g)) {
    const part = m[0];
    if (part === "{" || part === "[") {
      check(stack.length < 24);
      stack.push(new Set());
    } else if (part === "}" || part === "]") stack.pop();
    else {
      let i = m.index + part.length;
      while (i < text.length && /\s/.test(text[i])) i++;
      if (text[i] === ":") {
        const key = JSON.parse(part);
        check(!["__proto__", "constructor", "prototype"].includes(key) && !stack.at(-1)?.has(key));
        stack.at(-1)?.add(key);
      }
    }
  }
  try {
    return JSON.parse(text, (_, value) => {
      if (typeof value === "number") check(Number.isSafeInteger(value));
      if (typeof value === "string") check(value.isWellFormed());
      return value;
    });
  } catch {
    throw new Fault("INVALID");
  }
}

export function open(file) {
  const db = new DatabaseSync(file, { allowExtension: false });
  // DELETE journal permits atomic commits across attached local vaults.
  db.exec(
    "PRAGMA busy_timeout=1500; PRAGMA foreign_keys=ON; PRAGMA secure_delete=ON;" +
      "PRAGMA trusted_schema=OFF; PRAGMA temp_store=MEMORY; PRAGMA synchronous=FULL;",
  );
  check(db.prepare("PRAGMA foreign_keys").get().foreign_keys === 1, "UNAVAILABLE");
  return db;
}
export const get = (db, sql, ...params) => db.prepare(sql).get(...params);
export const rows = (db, sql, ...params) => db.prepare(sql).all(...params);
export const run = (db, sql, ...params) => db.prepare(sql).run(...params);

export function transaction(db, operation) {
  db.exec("BEGIN IMMEDIATE");
  try {
    const result = operation();
    check(!result?.then);
    db.exec("COMMIT");
    return result;
  } catch (e) {
    db.exec("ROLLBACK");
    throw e;
  }
}

export function bodyBytes(body) {
  check(body.isWellFormed());
  return Buffer.from(body, "utf8");
}
export function unbase64(value) {
  const bytes = Buffer.from(value, "base64");
  check(bytes.toString("base64") === value);
  return bytes;
}

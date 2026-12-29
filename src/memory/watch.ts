import { closeSync, constants, fstatSync, openSync, readFileSync, realpathSync } from "node:fs";
import type { Owner } from "./authority.js";
import { notice } from "./contacts.js";
import { type Data, hash, id, object, random, requireThat } from "./kernel.js";

// An owner explicitly permits one regular file as a change source. Never
// follow a redirect at poll time. Only its identity and digest stay here.
// An observation of equal bytes cannot establish uninterrupted equivalence.
function fingerprint(path: string) {
  requireThat(path === realpathSync(path), "UNAVAILABLE");
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const before = fstatSync(fd);
    requireThat(before.isFile() && before.size <= 8 * 1024 * 1024, "UNAVAILABLE");
    const bytes = readFileSync(fd);
    const after = fstatSync(fd);
    requireThat(bytes.length === before.size && before.size === after.size
      && before.ctimeMs === after.ctimeMs && before.mtimeMs === after.mtimeMs, "BUSY");
    return hash(bytes);
  } finally { closeSync(fd); }
}

export function track(a: Owner, params: Data) {
  a.require("contacts");
  const p = object(params, "source producer path");
  const file = realpathSync(p.path);
  const digest = fingerprint(file);
  return a.db.transaction(() => {
    requireThat(!a.db.one("SELECT 1 FROM families WHERE id=?", id(p.source)), "FENCED");
    a.db.run("INSERT INTO watch VALUES(?,?,?,?,?)", p.source, id(p.producer), file, digest, a.now());
    return { source: p.source, baseline: true, at: a.now() };
  });
}

export function poll(a: Owner) {
  a.require("contacts");
  return a.db.all("SELECT * FROM watch ORDER BY source").map(row => {
    try {
      const digest = fingerprint(row.path);
      return a.db.transaction(() => {
        const current = a.db.one("SELECT * FROM watch WHERE source=?", row.source);
        requireThat(current?.digest === row.digest, "BUSY");
        const at = a.now();
        a.db.run("UPDATE watch SET digest=?,checked=? WHERE source=?", digest, at, row.source);
        const info = { source: row.source, previousCheck: row.checked, at, coverage: "sampled bytes" };
        if (row.digest === digest) return { ...info, status: "same_sample" };
        const cursor = a.db.one("SELECT serial FROM polls WHERE source=?", row.source)?.serial ?? 0;
        return { ...info, status: "changed", ...notice(a, row.producer, {
          source: row.source, change: random(), serial: cursor + 1,
          summary: "Source bytes changed since the previous sample. Check the retained reference and its properties.",
        }) };
      });
    } catch { return { source: row.source, status: "unknown", previousCheck: row.checked }; }
  });
}

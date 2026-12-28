// Owner-only, offline recovery of an archive matching the independent authority.
// A stale or unproven snapshot stays fenced. Never accept a caller-supplied
// database path, override an external checkpoint or recycle an evidence URI.
import { existsSync, lstatSync } from "node:fs";
import { join } from "node:path";
import { openAuthority } from "./authority.mjs";
import { check, digest, get, integer, parse, rows, run, schema, transaction, uuid, z } from "./primitives.mjs";
import { verifiedBytes } from "./vault.mjs";

export function recover(home, input, time = Date.now()) {
  const options = parse(schema({ expected: integer.positive(), confirm: z.literal("retire-grants") }), input);
  const db = openAuthority(home);
  try {
    return transaction(db, () => {
      check(!existsSync(join(home, "broker.pid")) && !existsSync(join(home, "broker.sock")), "BUSY");
      const control = get(db, "SELECT id,generation FROM control");
      check(
        control.generation === options.expected && get(db, "PRAGMA integrity_check").integrity_check === "ok",
        "FENCED",
      );
      const vaults = rows(db, "SELECT * FROM vaults ORDER BY id");
      check(vaults.length > 0 && vaults.length <= 8, "LIMIT");
      db.exec("PRAGMA defer_foreign_keys=ON");
      for (const [i, v] of vaults.entries()) {
        v.alias = "archive" + i;
        const file = join(home, parse(digest, v.id) + ".sqlite");
        check(lstatSync(file, { throwIfNoEntry: false })?.isFile(), "FENCED");
        run(db, "ATTACH DATABASE ? AS " + v.alias, file);
        db.exec("PRAGMA " + v.alias + ".secure_delete=ON");
        const pragma = (name) => get(db, "PRAGMA " + v.alias + "." + name);
        check(
          pragma("journal_mode").journal_mode === "delete" &&
            pragma("integrity_check").integrity_check === "ok" &&
            !pragma("foreign_key_check"),
          "FENCED",
        );
        check(
          get(
            db,
            "SELECT 1 FROM " + v.alias + ".meta WHERE incarnation=? AND watermark=? AND stamp=?",
            v.incarnation,
            v.watermark,
            v.stamp,
          ),
          "FENCED",
        );
        const prefix = "ucmem://local/" + control.id + "/" + v.id + "/";
        v.old = prefix + v.incarnation + "/e/";
        v.incarnation = uuid();
        v.next = prefix + v.incarnation + "/e/";
      }
      for (const v of vaults) {
        const a = v.alias + ".";
        db.exec(
          "DROP TABLE IF EXISTS " +
            a +
            "search; CREATE VIRTUAL TABLE " +
            a +
            "search USING fts5(text,tokenize='unicode61')",
        );
        run(db, "INSERT INTO " + a + "search(search,rank) VALUES('secure-delete',1)");
        for (const row of rows(db, "SELECT * FROM " + a + "events ORDER BY seq")) {
          check(
            row.ref === v.old + row.eid + "/r1" &&
              !get(db, "SELECT 1 FROM blocks WHERE id=? AND source=?", v.id, row.source),
            "FENCED",
          );
          if (!row.digest) continue;
          const body = verifiedBytes(
            row,
            rows(db, "SELECT part,body FROM " + a + "chunks WHERE eid=? ORDER BY part", row.eid),
          );
          if (row.media === "text/plain" && row.expires > time) {
            run(db, "INSERT INTO " + a + "search(rowid,text) VALUES(?,?)", row.seq, body.toString());
          }
        }
        run(db, "INSERT INTO " + a + "search(search) VALUES('integrity-check')");
        for (const [relation, field] of [
          ["events", "ref"],
          ["edges", "source"],
          ["edges", "target"],
          ["fences", "ref"],
        ]) {
          run(db, "UPDATE " + a + relation + " SET " + field + "=replace(" + field + ",?,?)", v.old, v.next);
        }
        for (const other of vaults) {
          run(
            db,
            "UPDATE " + a + "offered SET alias=replace(alias,?,?) WHERE destination=?",
            other.old,
            other.next,
            other.id,
          );
        }
        db.exec("DELETE FROM " + a + "exposure");
        const stamp = uuid();
        run(
          db,
          "UPDATE " + a + "meta SET incarnation=?,watermark=watermark+1,stamp=?,retention=retention+1",
          v.incarnation,
          stamp,
        );
        run(
          db,
          "UPDATE vaults SET incarnation=?,watermark=watermark+1,stamp=? WHERE id=?",
          v.incarnation,
          stamp,
          v.id,
        );
        check(!get(db, "PRAGMA " + v.alias + ".foreign_key_check"), "FENCED");
      }
      db.exec("DELETE FROM grants; UPDATE control SET generation=generation+1");
      return { generation: control.generation + 1, vaults: vaults.length, retired: true };
    });
  } finally {
    db.close();
  }
}

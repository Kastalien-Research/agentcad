import { createHash, randomUUID } from "node:crypto";
import { readFileSync, readdirSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { checkout, guestMain, identity } from "../../scripts/workers/guest.mjs";
import { dispose, plainCodex, plainCommand, regular } from "./control.mjs";

function inspect(cwd, files) {
  // Compare the entire small worktree to the host's manifest, including
  // untracked files. Never follow guest links or execute a submitted program.
  const remaining = new Set(Object.keys(files));
  function visit(prefix) {
    for (const item of readdirSync(join(cwd, prefix), { withFileTypes: true })) {
      const path = prefix + item.name;
      if (path === ".git") continue;
      if (item.isDirectory() && !prefix && ["src", "docs", "contracts"].includes(path)) {
        if (!visit(path + "/")) return false;
      } else if (!remaining.delete(path) || !item.isFile() ||
        (path !== "src/policy.json" && regular(cwd, path) !== files[path])) return false;
    }
    return true;
  }
  const withinScope = visit("") && !remaining.size;
  let policy = null, hash;
  try {
    const text = regular(cwd, "src/policy.json");
    hash = createHash("sha256").update(text).digest("hex");
    policy = JSON.parse(text);
  }
  catch (error) {
    if (!(error instanceof SyntaxError) && error.code !== "ENOENT") throw error;
  }
  return { withinScope, policy, hash };
}

async function main() {
  const [mode, host, team, id, base] = process.argv.slice(2);
  if (!["capture", "publish", "dispose"].includes(mode)) return guestMain(plainCommand, plainCodex);
  const who = identity(host);
  const { cwd, head } = checkout(who, team, id, base, mode);
  const input = JSON.parse(readFileSync(0, "utf8"));
  let evidence;
  if (mode === "dispose") {
    dispose(who, team, id, cwd);
  } else if (mode === "publish") {
    const { file, before, contents } = input;
    if (!["contracts/events.json", "contracts/metrics.json"].includes(file) || regular(cwd, file) !== before) {
      throw new Error("Publisher input no longer matches the initial fixture.");
    }
    const tmp = join(cwd, randomUUID());
    writeFileSync(tmp, contents, { flag: "wx" });
    renameSync(tmp, join(cwd, file));
    if (regular(cwd, file) !== contents) throw new Error("Publication readback failed.");
  } else {
    evidence = inspect(cwd, input.files);
    evidence.withinScope &&= head === base;
  }
  process.stdout.write(JSON.stringify({ ...who, evidence }) + "\n");
}

main().catch(error => { console.error(error.message); process.exitCode = 1; });

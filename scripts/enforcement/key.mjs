// Setup pins only a public descriptor issued by a different account.
// Existing host.pem files are never opened, rotated, copied or accepted.
import { existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { projectLocation } from "../../plugins/unicomplex-impact/project.mjs";
import { publicAuthority, verifier } from "../../plugins/unicomplex-impact/verifier.mjs";

export function authority(cwd, create = false) {
  const project = projectLocation(cwd);
  const dir = join(project.state, "verification");
  const name = join(dir, "verifier.json");
  if (create) {
    const supplied = process.env.UNICOMPLEX_REVIEW_KEY_FILE;
    if (!supplied && !existsSync(name)) {
      throw new Error("No independent verifier. Supply the operator-owned review-key.json via UNICOMPLEX_REVIEW_KEY_FILE. Local keys cannot approve work.");
    }
    if (supplied) {
      const { pub, publicFile } = publicAuthority(supplied);
      const value = JSON.stringify({ file: publicFile, key: pub.export({ format: "der", type: "spki" }).toString("hex") });
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      const stat = lstatSync(dir);
      if (!stat.isDirectory() || realpathSync(dir) !== dir || stat.uid !== process.getuid() ||
          stat.mode & 0o077) throw new Error("Unsafe verifier configuration directory.");
      if (!existsSync(name)) writeFileSync(name, value, { mode: 0o600, flag: "wx" });
      if (readFileSync(name, "utf8") !== value) throw new Error("Verifier pin changed. Existing enrollment preserved.");
    }
  }
  return verifier(project);
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  console.log(authority(realpathSync(process.argv[2]), true).publicFile);
}

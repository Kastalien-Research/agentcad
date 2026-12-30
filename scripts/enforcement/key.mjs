// Setup pins only a public descriptor issued by a different account.
// Existing host.pem files are never opened, rotated, copied or accepted.
import { existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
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
      const { pub, publicFile, managed, socket } = publicAuthority(supplied);
      const value = JSON.stringify({ file: publicFile, managed, socket, key: pub.export({ format: "der", type: "spki" }).toString("hex") });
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
  const [cwd, mode] = process.argv.slice(2);
  const source = process.env.UNICOMPLEX_VERIFIER_STATE;
  if (source && mode === "sandvault" && !process.env.UNICOMPLEX_REVIEW_KEY_FILE) {
    const { openAuthority } = await import("./authority.mjs");
    const first = await openAuthority(realpathSync(source));
    try {
      if (!first.policy.managedSource || !first.policy.repository || !first.policy.base) {
        throw new Error("Configure a managed request, trusted mirror and initial commit before setup.");
      }
      process.env.UNICOMPLEX_REVIEW_KEY_FILE = first.publication;
    } finally { first.close(); }
  }
  const supplied = process.env.UNICOMPLEX_REVIEW_KEY_FILE;
  if (supplied && mode && publicAuthority(supplied).managed !== (mode === "sandvault")) {
    throw new Error("The verifier does not match the requested deployment mode.");
  }
  const pin = authority(realpathSync(cwd), true);
  if (mode && pin.managed !== (mode === "sandvault")) throw new Error("Existing deployment mode differs.");
  if (pin.managed) {
    const { configuredApplications } = await import("./authority.mjs");
    if (!configuredApplications(dirname(pin.socket)).length) {
      console.error("No approved application in the private verifier policy. Only built-in observations are available. " +
        "Other requirements stay held. Configure applications for direct use of a tracked entry point.");
    }
  }
  console.log(pin.publicFile);
}

// The managed host alone signs results. Never put the signing key in the
// worktree, Docker context, agent environment, registry, guest or Hub.
import { createPublicKey, generateKeyPairSync, createPrivateKey } from "node:crypto";
import { lstatSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { join, resolve, sep } from "node:path";
import { pathToFileURL } from "node:url";
import { projectLocation } from "../../plugins/unicomplex-impact/project.mjs";

export function authority(cwd, create = false) {
  const { state, root, worktree } = projectLocation(cwd);
  const dir = join(state, "verification");
  if (create) mkdirSync(dir, { recursive: true, mode: 0o700 });
  const real = realpathSync(dir);
  for (const base of [root, worktree, resolve(import.meta.dirname, "../.."), "/Users/Shared"]) {
    if (real === base || real.startsWith(base + sep)) throw new Error("Keep the review key outside shared or project directories.");
  }
  const check = (path, directory = false) => {
    const st = lstatSync(path);
    if (!(directory ? st.isDirectory() : st.isFile() && st.nlink === 1) ||
        st.uid !== process.getuid() || (st.mode & 0o077)) throw new Error("Insecure verification authority.");
  };
  check(dir, true);
  const file = join(dir, "host.pem");
  const publicFile = join(dir, "review-key.json");
  if (create) {
    try {
      const { privateKey } = generateKeyPairSync("ed25519");
      writeFileSync(file, privateKey.export({ format: "pem", type: "pkcs8" }), { flag: "wx", mode: 0o600 });
    } catch (e) { if (e.code !== "EEXIST") throw e; }
  }
  check(file);
  const key = createPrivateKey(readFileSync(file));
  const publicKey = createPublicKey(key).export({ format: "der", type: "spki" }).toString("hex");
  if (create) {
    try { writeFileSync(publicFile, JSON.stringify({ publicKey }), { flag: "wx", mode: 0o600 }); }
    catch (e) { if (e.code !== "EEXIST") throw e; }
  }
  check(publicFile);
  if (JSON.parse(readFileSync(publicFile)).publicKey !== publicKey) throw new Error("Deployment key mismatch.");
  return { publicFile, key };
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  console.log(authority(realpathSync(process.argv[2]), true).publicFile);
}

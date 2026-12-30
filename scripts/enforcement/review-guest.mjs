// The review client receives a public descriptor and bounded review packets.
// It has no private key, application invocation or command for granting a seal.
import { chmodSync, lstatSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { userInfo } from "node:os";
import { join } from "node:path";
import { runProvider } from "./reviewer/providers.mjs";

function requireMatch(condition) {
  if (!condition) throw new Error("Review session binding mismatch.");
}

export async function reviewGuest({ host, clientUid, guestUid, socket, publicKey, managed }) {
  const { uid: verifierUid, username } = userInfo();
  const root = "/Users/Shared/sv-" + host + "-review";
  const ids = [clientUid, guestUid, verifierUid];
  requireMatch(username === "sandvault-" + host + "-review" &&
    ids.every(n => Number.isSafeInteger(n) && n > 0) && new Set(ids).size === 3 &&
    !process.env.SV_NO_SANDBOX && process.env.SV_HOST_USER === host &&
    process.env.SV_PROFILE === "review" && process.env.SV_WORKSPACE === root &&
    realpathSync(process.cwd()) === root && process.execArgv.includes("--disable-sigusr1"));
  requireMatch(/^302a300506032b6570032100[a-f0-9]{64}$/.test(publicKey));
  const dir = join(root, "verifier-" + publicKey.slice(-64));
  if (!lstatSync(dir, { throwIfNoEntry: false })) mkdirSync(dir, { mode: 0o700 });
  const parent = lstatSync(dir);
  requireMatch(parent.isDirectory() && parent.uid === verifierUid && !(parent.mode & 0o022) && realpathSync(dir) === dir);
  const publication = join(dir, "review-key.json");
  const descriptor = { version: "uc.verifier/4", signerUid: clientUid, profile: "review", managed,
    verifierUid, clientUid, guestUid, publicKey, socket };
  if (!lstatSync(publication, { throwIfNoEntry: false })) {
    writeFileSync(publication, JSON.stringify(descriptor), { flag: "wx", mode: 0o644 });
    chmodSync(publication, 0o644);
  }
  const saved = lstatSync(publication);
  requireMatch(saved.isFile() && saved.uid === verifierUid && saved.nlink === 1 && saved.size < 4096 &&
    !(saved.mode & 0o022) && readFileSync(publication, "utf8") === JSON.stringify(descriptor));
  chmodSync(dir, 0o755);
  async function respond({ method, challenge, provider, prompt, schema }) {
    requireMatch(method === "review" && typeof challenge === "string" && ["claude", "codex"].includes(provider) &&
      typeof prompt === "string" && Buffer.byteLength(prompt) <= 512 * 1024 && schema?.type === "object");
    const result = await runProvider(provider, prompt, schema);
    return { challenge, provider, result };
  }
  return { descriptor, publication, respond };
}

// Public half of the review protocol. No signing credential, authority
// implementation, reviewer CLI or approval override is installed in a client.
import { execFileSync } from "node:child_process";
import { createPublicKey, verify } from "node:crypto";
import { lstatSync, readFileSync, realpathSync } from "node:fs";
import { request } from "node:http";
import { userInfo } from "node:os";
import { dirname, join } from "node:path";

const unavailable = "Independent verifier unavailable. Keep the task open. Check the operator's verifier deployment.";
const invalid = () => { throw new Error(unavailable); };
export function publicAuthority(file) {
  const stat = lstatSync(file, { throwIfNoEntry: false });
  if (!stat?.isFile() || stat.nlink !== 1 || stat.size > 4096 ||
      stat.uid === process.getuid() || stat.mode & 0o022 || realpathSync(file) !== file) invalid();
  const descriptor = JSON.parse(readFileSync(file, "utf8"));
  const { version, publicKey, verifierUid, clientUid, guestUid, socket } = descriptor;
  if (version !== "uc.verifier/4" || typeof descriptor.managed !== "boolean" ||
      descriptor.signerUid !== clientUid || descriptor.profile !== "review" || clientUid !== process.getuid() ||
      dirname(dirname(file)) !== "/Users/Shared/sv-" + userInfo().username + "-review" ||
      verifierUid !== stat.uid || ![verifierUid, clientUid, guestUid].every(n => Number.isSafeInteger(n) && n > 0) ||
      new Set([verifierUid, clientUid, guestUid]).size !== 3 ||
      !/^302a300506032b6570032100[a-f0-9]{64}$/.test(publicKey) ||
      typeof socket !== "string" || !socket.startsWith("/") || !socket.endsWith("/review.sock")) invalid();
  const parent = lstatSync(dirname(file));
  if (parent.uid !== verifierUid || parent.mode & 0o022) invalid();
  const pub = createPublicKey({ key: Buffer.from(publicKey, "hex"), type: "spki", format: "der" });
  return { pub, socket, managed: descriptor.managed, publicFile: file, clientUid, guestUid, verifierUid };
}

export function verifier(project) {
  const file = join(project.state, "verification", "verifier.json");
  if (!lstatSync(file, { throwIfNoEntry: false })?.isFile()) invalid();
  const pin = JSON.parse(readFileSync(file, "utf8"));
  const result = publicAuthority(pin.file);
  if (pin.managed !== result.managed || pin.socket !== result.socket ||
      pin.key !== result.pub.export({ format: "der", type: "spki" }).toString("hex")) invalid();
  return result;
}

export function verified(pub, { signed, signature }) {
  if (typeof signed !== "string" || !/^[a-f0-9]{128}$/.test(signature) ||
      !verify(null, Buffer.from(signed), pub, Buffer.from(signature, "hex"))) invalid();
  return JSON.parse(signed);
}

export function verifiedRenewal(pub, envelope) {
  try { return verified(pub, envelope); }
  catch (error) {
    if (error instanceof SyntaxError) throw new Error("The signed renewal is not valid JSON.");
    throw new Error("The renewal signature did not match the deployed verifier key.");
  }
}

export async function ask(authority, query) {
  const body = Buffer.from(JSON.stringify(query));
  if (body.length > 12 * 1024 * 1024) throw new Error("Review request exceeds 12 MiB.");
  const st = lstatSync(authority.socket);
  const parent = lstatSync(dirname(authority.socket));
  if (!st.isSocket() || st.uid !== process.getuid() || st.mode & 0o077 || !parent.isDirectory() ||
      parent.uid !== process.getuid() || parent.mode & 0o077 || realpathSync(authority.socket) !== authority.socket) invalid();
  const envelope = await new Promise((resolve, reject) => {
    const req = request({ socketPath: authority.socket, path: "/v2", method: "POST",
      headers: { "Content-Type": "application/json", "Content-Length": body.length },
      agent: false, signal: AbortSignal.timeout(["inspect", "renew", "coverage"].includes(query.method) ? 580000 : 25000) }, res => {
      const data = [];
      let size = 0;
      res.on("error", reject);
      res.on("data", b => {
        if ((size += b.length) > 1024 * 1024) res.destroy(new Error("Oversize verifier reply."));
        else data.push(b);
      });
      res.on("end", () => {
        try {
          const response = JSON.parse(Buffer.concat(data).toString("utf8"));
          if (res.statusCode !== 200) throw new Error(response.error || unavailable);
          resolve(response);
        } catch (error) { reject(error); }
      });
    });
    req.on("error", reject);
    req.end(body);
  });
  const record = query.method === "renew" ? verifiedRenewal(authority.pub, envelope) : verified(authority.pub, envelope);
  if (record.version !== ({ binding: "uc.binding/2", inspect: "uc.inspection/2", renew: "uc.inspection/2", finish: "uc.review/2",
    coverage: "uc.coverage/1", permit: "uc.permit/2", publication: "uc.main-history/1" })[query.method]) invalid();
  return { envelope, record };
}

// Only transfer changed, regular blobs. The verifier reconstructs the index
// against its own base and compares the complete tree, including file modes.
export function candidate(cwd, base, tree) {
  const git = (...args) => execFileSync("git", ["--no-replace-objects", "--literal-pathspecs", ...args],
    { cwd, timeout: 10000, maxBuffer: 8 * 1024 * 1024, stdio: ["ignore", "pipe", "pipe"] });
  const list = git("diff-tree", "-r", "-z", "--raw", "--no-abbrev", "--no-renames",
    "--no-ext-diff", "--no-textconv", base, tree, "--").toString("utf8").split("\0");
  const files = [];
  let size = 0;
  for (let i = 0; i < list.length - 1; i += 2) {
    const match = /^:\d{6} (100644|100755|000000) [0-9a-f]{40} ([0-9a-f]{40}) [AMD]$/.exec(list[i]);
    if (!match || files.length >= 256) throw new Error("Unsupported or oversize tree change.");
    const [, mode, id] = match;
    const data = mode === "000000" ? "" : git("cat-file", "blob", id).toString("base64");
    if ((size += data.length) > 10 * 1024 * 1024) throw new Error("Oversize tree change.");
    files.push({ path: list[i + 1], mode, data });
  }
  return files;
}

export function commitBytes(cwd, revision) {
  if (!/^[0-9a-f]{40}$/.test(revision)) invalid();
  return execFileSync("git", ["--no-replace-objects", "cat-file", "commit", revision], {
    cwd, timeout: 5000, maxBuffer: 65536, stdio: ["ignore", "pipe", "pipe"],
  }).toString("base64");
}

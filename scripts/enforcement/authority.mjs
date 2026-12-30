// Trusted operator process. It measures the work and maintains a private
// pipe to the reviewer. Neither the supervisor nor a client holds the pipe.
import { existsSync, lstatSync, readFileSync, realpathSync } from "node:fs";
import { isAbsolute, join, sep } from "node:path";
import { reviewSession } from "./review-session.mjs";
import { z } from "zod/v4";
import { oid } from "./snapshot.mjs";

const id = z.string().trim().min(1).max(512);
const uid = z.number().int().positive();
const application = z.array(z.string().regex(/^[a-zA-Z0-9_./:=+-]+$/)).min(1).max(12).refine(
  ([binary, ...args]) => {
    const script = binary.startsWith("./") ? binary.slice(2) :
      ["node", "python3", "ruby", "deno"].includes(binary) && args[0];
    return !!script && !script.startsWith("-") &&
      script.split("/").every(p => p && ![".", "..", ".git"].includes(p));
  });
const config = z.strictObject({
  clientUid: uid, guestUid: uid, repository: id.optional(), base: oid.optional(),
  workspaceId: id.optional(), teamRunId: id.optional(), hub: z.string().regex(/^http:\/\/127\.0\.0\.1:\d+\/mcp\/modern$/).optional(),
  applications: z.array(application).max(4).default([]),
  // A family binding must be independently provisioned. Without one the
  // service obtains both reviews, serially, regardless of the client's label.
  families: z.record(id, z.enum(["claude", "codex"])).default({}),
  managedSource: z.string().min(1).max(64000).refine(v => !!v.trim()).optional(),
  supervisor: id.optional(),
  managedChecks: z.array(z.json()).max(128).optional(),
});

function owned(name, directory, mode = 0o077) {
  const s = lstatSync(name);
  if ((directory ? !s.isDirectory() : !s.isFile() || s.nlink !== 1) ||
      s.uid !== process.getuid() || s.mode & mode || !isAbsolute(name) || realpathSync(name) !== name) {
    throw new Error("Unsafe verifier installation or state.");
  }
  return s;
}

export async function openAuthority(state) {
  if (!process.execArgv.includes("--disable-sigusr1") || process.execArgv.length !== 1 || process.env.NODE_OPTIONS) {
    throw new Error("Use node --disable-sigusr1 with no inspector, preloads or NODE_OPTIONS.");
  }
  owned(state, true);
  const settings = join(state, "policy.json");
  owned(settings, false);
  const raw = readFileSync(settings, "utf8");
  const policy = config.parse(JSON.parse(raw));
  const repo = realpathSync(join(import.meta.dirname, "../.."));
  if ([repo, "/Users/Shared"].some(root => state === root || state.startsWith(root + sep))) {
    throw new Error("Keep private verifier state outside repositories and shared folders.");
  }
  const socket = join(state, "review.sock");
  if (Buffer.byteLength(socket) > 100 || lstatSync(socket, { throwIfNoEntry: false })) {
    throw new Error("Verifier socket path is too long or already occupied.");
  }
  const credential = join(state, "hub-token");
  function token() {
    if (!existsSync(credential)) return "";
    owned(credential, false);
    const value = readFileSync(credential, "utf8").trim();
    if (!/^[a-f0-9]{64}$/.test(value)) throw new Error("Invalid Hub credential.");
    return value;
  }
  const reviewer = await reviewSession(policy, socket);
  const issued = { ...policy, verifierUid: reviewer.verifierUid, state };
  let bound, credentialPin;
  const check = () => {
    if (!bound || readFileSync(settings, "utf8") !== bound || token() !== credentialPin) {
      throw new Error("Verifier configuration changed or enrollment incomplete.");
    }
  };
  // A fresh deployment can pin the new public key before it has a workspace.
  // Only the operator's controlling terminal can confirm that initial identity.
  function bind() {
    if (bound) throw new Error("This verifier is already bound.");
    owned(settings, false);
    const contents = readFileSync(settings, "utf8");
    const next = config.parse(JSON.parse(contents));
    const { workspaceId, teamRunId, hub, repository, base } = next;
    if (!workspaceId || !teamRunId || !hub || !repository || !base ||
        Object.keys(policy).some(k => JSON.stringify(next[k]) !== JSON.stringify(policy[k]))) {
      throw new Error("Only previously absent enrollment fields may be bound.");
    }
    owned(repository, true, 0o022);
    owned(join(repository, "objects"), true, 0o022);
    if (state === repository || state.startsWith(repository + sep) ||
        repository.startsWith("/Users/Shared/") || existsSync(join(repository, "objects/info/alternates"))) {
      throw new Error("Use a self-contained trusted mirror.");
    }
    Object.assign(issued, next);
    credentialPin = token();
    bound = contents;
  }
  try {
    if (policy.workspaceId && policy.teamRunId && policy.hub) bind();
    return { ...reviewer, policy: issued, bind, socket, check, token: () => credentialPin };
  } catch (error) { reviewer.close(); throw error; }
}

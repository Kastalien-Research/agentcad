// Trusted operator process. It measures the work and maintains a private
// pipe to the reviewer. Neither the supervisor nor a client holds the pipe.
import { existsSync, lstatSync, readFileSync, realpathSync, unlinkSync, writeFileSync } from "node:fs";
import { connect } from "node:net";
import { dirname, isAbsolute, join, sep } from "node:path";
import { reviewSession } from "./review-session.mjs";
import { z } from "zod/v4";
import { oid } from "./snapshot.mjs";
import { original } from "../acceptance/files.mjs";

const id = z.string().trim().min(1).max(512);
const uid = z.number().int().positive();
const enrollment = z.strictObject({
  workspaceId: id, teamRunId: id, supervisor: id, credential: id, pauseFile: id,
  hub: z.string().regex(/^http:\/\/127\.0\.0\.1:\d+\/mcp\/modern$/),
});
const application = z.array(z.string().regex(/^[a-zA-Z0-9_./:=+-]+$/)).min(1).max(12).refine(
  ([binary, ...args]) => {
    const script = binary.startsWith("./") ? binary.slice(2) :
      ["node", "python3", "ruby", "deno"].includes(binary) && args[0];
    return !!script && !script.startsWith("-") &&
      script.split("/").every(p => p && ![".", "..", ".git"].includes(p));
  });
// A build is an operator choice, never a worker or proposal argument.
const build = z.union([application, z.tuple([z.enum(["npm", "pnpm"]), z.literal("run"),
  z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9_.:-]{0,127}$/)])]);
const config = z.strictObject({
  clientUid: uid, guestUid: uid, repository: id.optional(), base: oid.optional(),
  trustedMain: z.string().regex(/^https:\/\/[a-zA-Z0-9.-]+\/[a-zA-Z0-9._-]+\/[a-zA-Z0-9._-]+$/).optional(),
  workspaceId: id.optional(), teamRunId: id.optional(), hub: z.string().regex(/^http:\/\/127\.0\.0\.1:\d+\/mcp\/modern$/).optional(),
  applications: z.array(application).max(4).default([]), build: build.optional(),
  // A family binding must be independently provisioned. Without one the
  // service obtains both reviews, serially, regardless of the client's label.
  families: z.record(id, z.enum(["claude", "codex"])).default({}),
  managedSource: z.string().min(1).max(64000).refine(v => !!v.trim()).optional(),
  managedRequest: id.optional(),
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

export function configuredApplications(state) {
  owned(state, true);
  const file = join(state, "policy.json");
  owned(file, false);
  return config.parse(JSON.parse(readFileSync(file, "utf8"))).applications;
}

function activeBinding(file) {
  owned(file, false);
  const bound = enrollment.parse(JSON.parse(readFileSync(file, "utf8")));
  if (!isAbsolute(bound.pauseFile) || lstatSync(bound.pauseFile, { throwIfNoEntry: false })) {
    throw new Error("Managed supervision is paused by the owner.");
  }
  return bound;
}

export function managedPolicy(state, project) {
  owned(state, true);
  const settings = join(state, "policy.json"), enrollmentFile = join(state, "enrollment.json");
  owned(settings, false);
  const actor = activeBinding(enrollmentFile);
  const policy = config.parse(JSON.parse(readFileSync(settings, "utf8")));
  if (actor.teamRunId !== project.teamRunId || actor.workspaceId !== project.workspaceId ||
      actor.supervisor !== project.agentId || actor.hub !== project.url ||
      policy.clientUid !== process.getuid() || !policy.repository || !policy.base ||
      !(policy.managedRequest || policy.managedSource)) throw new Error("Unexpected managed deployment.");
  owned(policy.repository, true, 0o022);
  owned(join(policy.repository, "objects"), true, 0o022);
  if (policy.repository.startsWith("/Users/Shared/")) throw new Error("Expected a private Git mirror.");
  return { ...policy, state, teamRunId: actor.teamRunId, workspaceId: actor.workspaceId, supervisor: actor.supervisor };
}

// The supervisor cannot add arguments or supply its own observations.
export function applicationPolicy(state, project, source) {
  return applicationBinding(state, project, source).applications;
}

export function applicationBinding(state, project, source) {
  const policy = managedPolicy(state, project);
  if (policy.managedRequest) {
    if (policy.managedSource) throw new Error("Use a single operator source.");
    owned(policy.managedRequest, false);
    policy.managedSource = original(policy.managedRequest, project.cwd);
  }
  if (!source?.trim() || source !== policy.managedSource) {
    throw new Error("Unexpected managed application binding.");
  }
  if (!policy.applications.length) {
    throw Object.assign(new Error("No approved application for this project. Configure applications in the private verifier policy."),
      { code: "NO_APPROVED_APPLICATION" });
  }
  return policy;
}

// Only explicit managed setup binds the freshly joined host supervisor
// to its own protected Hub. Never update a previous binding in place.
export function bindManaged(pin, project, credential) {
  const state = dirname(pin.socket);
  owned(state, true);
  owned(credential, false);
  const file = join(state, "enrollment.json");
  const value = enrollment.parse({ workspaceId: project.workspaceId, teamRunId: project.teamRunId,
    supervisor: project.agentId, hub: project.url, credential, pauseFile: join(dirname(project.state), "managed-paused.json") });
  const raw = JSON.stringify(value);
  if (!lstatSync(file, { throwIfNoEntry: false })) writeFileSync(file, raw, { flag: "wx", mode: 0o600 });
  owned(file, false);
  if (readFileSync(file, "utf8") !== raw) throw new Error("Existing verifier enrollment differs. Preserved.");
}

// A crash can leave a socket inode. Never unlink a live service, a link,
// another user's listener or a path that changed during the probe.
async function checkSocket(socket) {
  if (Buffer.byteLength(socket) > 100) throw new Error("Verifier socket path too long.");
  const was = lstatSync(socket, { throwIfNoEntry: false });
  if (!was) return;
  const busy = () => new Error("Verifier socket is occupied.");
  if (!was.isSocket() || was.uid !== process.getuid() || was.mode & 0o077 || was.nlink !== 1) throw busy();
  await new Promise((resolve, reject) => {
    const probe = connect(socket);
    probe.setTimeout(1500, () => probe.destroy(busy()));
    probe.once("connect", () => { probe.destroy(); reject(busy()); });
    probe.once("error", e => e.code === "ECONNREFUSED" ? resolve() : reject(e));
  });
  const now = lstatSync(socket);
  if (!now.isSocket() || was.dev !== now.dev || was.ino !== now.ino || was.ctimeMs !== now.ctimeMs) throw busy();
  unlinkSync(socket);
}

export async function openAuthority(state) {
  if (!process.execArgv.includes("--disable-sigusr1") || process.execArgv.length !== 1 || process.env.NODE_OPTIONS) {
    throw new Error("Use node --disable-sigusr1 with no inspector, preloads or NODE_OPTIONS.");
  }
  owned(state, true);
  const settings = join(state, "policy.json");
  owned(settings, false);
  const installed = join(state, "enrollment.json");
  function readBinding() {
    if (!lstatSync(installed, { throwIfNoEntry: false })) return;
    return activeBinding(installed);
  }
  let linked = readBinding();
  function settingsAt(contents, binding) {
    const result = config.parse(JSON.parse(contents));
    if (result.managedRequest) {
      if (result.managedSource) throw new Error("Use a single operator source.");
      owned(result.managedRequest, false);
      result.managedSource = original(result.managedRequest, realpathSync(join(import.meta.dirname, "../..")));
      if (!result.managedSource.trim()) throw new Error("Empty operator request.");
    }
    if (!binding) return result;
    const { credential, pauseFile, ...actor } = binding;
    if (!result.managedSource || Object.keys(actor).some(k => result[k] && actor[k] !== result[k])) {
      throw new Error("Managed project identity differs from verifier policy.");
    }
    return { ...result, ...actor };
  }
  const policy = settingsAt(readFileSync(settings, "utf8"), linked);
  const repo = realpathSync(join(import.meta.dirname, "../.."));
  if ([repo, "/Users/Shared"].some(root => state === root || state.startsWith(root + sep))) {
    throw new Error("Keep private verifier state outside repositories and shared folders.");
  }
  const socket = join(state, "review.sock");
  await checkSocket(socket);
  function token() {
    const credential = linked?.credential ?? join(state, "hub-token");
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
    if (!bound || readFileSync(settings, "utf8") !== bound ||
        (issued.managedRequest && original(issued.managedRequest, repo) !== issued.managedSource) ||
        JSON.stringify(readBinding()) !== JSON.stringify(linked) || token() !== credentialPin) {
      throw new Error("Verifier configuration changed or enrollment incomplete.");
    }
  };
  // A fresh deployment can pin the new public key before it has a workspace.
  // Only the operator's controlling terminal can confirm that initial identity.
  function bind() {
    if (bound) throw new Error("This verifier is already bound.");
    owned(settings, false);
    const contents = readFileSync(settings, "utf8");
    linked = readBinding();
    const next = settingsAt(contents, linked);
    const { workspaceId, teamRunId, hub, repository, base } = next;
    if (!workspaceId || !teamRunId || !hub || !repository || !base ||
        !!policy.managedSource !== !!next.managedSource || (next.managedSource && !next.supervisor) ||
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
    if (next.managedSource && !credentialPin) throw new Error("Managed verifier requires its protected Hub binding.");
    bound = contents;
  }
  try {
    if (policy.workspaceId && policy.teamRunId && policy.hub) bind();
    return { ...reviewer, policy: issued, bind, socket, check, token: () => credentialPin };
  } catch (error) { reviewer.close(); throw error; }
}

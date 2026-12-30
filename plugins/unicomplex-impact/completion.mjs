// The ordinary host has two independent native hooks. PostToolUse captures
// application output. PreToolUse reviews the exact index before commit,
// and Stop checks the actual commit before sending a terminal Hub command.
import { execFileSync } from "node:child_process";
import { createHash, randomUUID, verify } from "node:crypto";
import { lstatSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { pathToFileURL } from "node:url";
import { ask, candidate, commitBytes, verifier } from "./verifier.mjs";
import { invocation } from "./exercise.mjs";
import { hookActor, projectLocation } from "./project.mjs";
import { acceptanceFor, destination, destinationId } from "./accepted.mjs";
import { checkOutgoing } from "./outgoing.mjs";

const missing = "UNVERIFIED. Claim one Hub assignment, declare its intent, stage only that change and run the actual application with UC_DIRECT_USE=1 in Bash. Its output goes to the independent reviewer. Then run git commit -m separately.";
const hash = v => createHash("sha256").update(JSON.stringify(v)).digest("hex");
const command = input => input.tool_input?.command?.trim() ?? "";
function git(cwd, ...args) {
  return execFileSync("git", ["--no-replace-objects", ...args], { cwd,
    encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: 10000 }).trimEnd();
}

function journal(project) {
  const db = new DatabaseSync(project.file);
  db.exec(`PRAGMA busy_timeout=4000;
    CREATE TABLE IF NOT EXISTS local_observations (
      id TEXT PRIMARY KEY, session TEXT, tree TEXT, body TEXT
    );
    CREATE TABLE IF NOT EXISTS direct_use (
      id TEXT PRIMARY KEY, session TEXT, tree TEXT, body TEXT, signature TEXT
    )`);
  return db;
}
// Local observations are triggers only. They cannot authorize a write.
// Only a reply already checked against the deployment pin enters direct_use.
function record(db, { record: r, envelope }) {
  db.prepare("INSERT INTO direct_use VALUES (?,?,?,?,?)").run(r.id, r.session, r.tree,
    envelope.signed, envelope.signature);
}
function history(db, pub, session, tree) {
  return db.prepare("SELECT * FROM direct_use WHERE session=? AND tree=? ORDER BY rowid DESC LIMIT 32")
    .all(session, tree).flatMap(row => {
      // Retain older signatures for the audit trail, without accepting
      // them for a new reviewer lifetime.
      if (!verify(null, Buffer.from(row.body), pub, Buffer.from(row.signature, "hex"))) return [];
      const value = JSON.parse(row.body);
      if (value.session !== session || value.tree !== tree || value.id !== row.id) throw new Error("Observation binding changed.");
      return [value];
    });
}
const identity = actor => ({ workspaceId: actor.workspaceId, agentId: actor.agentId });
async function assignment(actor, problem) {
  let after = 0, intent;
  for (;;) {
    const { events } = await actor.hub("readWorkspaceEvents", { ...identity(actor), after, limit: 100 });
    for (const event of events) {
      const value = event.data?.intent;
      if (event.type === "work_intent_declared" && value?.problemId === problem.id &&
          value.agentId === actor.agentId) intent = value;
    }
    if (!events.length) break;
    if (events.at(-1).sequence <= after) throw new Error("Incomplete Hub journal.");
    after = events.at(-1).sequence;
  }
  if (intent?.teamRunId !== actor.teamRunId || !(Date.parse(intent?.leaseUntil) > Date.now())) throw new Error(missing);
  return { ...identity(actor), teamRunId: actor.teamRunId, problemId: problem.id,
    generation: intent.generation, scopes: intent.writeScopes, task: problem.description };
}
async function tasks(actor) {
  const { problems } = await actor.hub("listProblems", { ...identity(actor) });
  const open = problems.filter(p => p.assignedTo === actor.agentId && p.status === "in-progress");
  return { problems, open };
}

async function observe(host, input) {
  const cmd = command(input);
  const prefix = /^UC_DIRECT_USE=(1|report) /.exec(cmd);
  if (!prefix) return;
  const project = projectLocation(input.cwd);
  if (!project.file) return;
  const actor = hookActor(host, input.cwd, input.session_id);
  if (!actor || (await actor.pending()).some(i => i.severity === "blocking")) throw new Error(missing);
  const { open } = await tasks(actor);
  if (open.length !== 1) throw new Error(missing);
  const binding = await assignment(actor, open[0]);
  const response = input.tool_response;
  let stdout = typeof response === "string" ? response : response?.stdout ?? response?.output;
  if (typeof stdout !== "string" || !stdout.trim() || response?.interrupted ||
      response?.exit_code || response?.exitCode || Buffer.byteLength(stdout) > 64000) throw new Error(missing);
  const cwd = project.worktree;
  const tree = git(cwd, "write-tree");
  if (realpathSync(input.cwd) !== cwd || git(cwd, "diff", "--no-ext-diff", "--no-textconv", "--name-only", tree, "--")) throw new Error(missing);
  const base = git(cwd, "rev-parse", "HEAD");
  const reportOnly = prefix[1] === "report";
  if (reportOnly && tree !== git(cwd, "rev-parse", "HEAD^{tree}")) throw new Error("A report may not include file changes.");
  const launch = cmd.slice(prefix[0].length);
  const launcher = "node " + join(import.meta.dirname, "exercise.mjs") + " ";
  const lossless = launch.startsWith(launcher);
  const args = (lossless ? launch.slice(launcher.length) : launch).split(/ +/);
  const entry = invocation(args, cwd);
  // Include the executable source even when the change only touched data.
  const source = git(cwd, "show", tree + ":" + entry);
  if (!source || source.length > 65536) throw new Error("Incomplete program source.");
  if (lossless) {
    const result = JSON.parse(stdout);
    if (hash(result.args) !== hash(args) || result.byteLength !== Buffer.byteLength(result.stdout) ||
        result.sha256 !== createHash("sha256").update(result.stdout).digest("hex")) throw new Error(missing);
    stdout = result.stdout;
  }
  const db = journal(project);
  try {
    const local = { id: randomUUID(), session: input.session_id, tree, host, binding,
      base, reportOnly, entry, source, command: cmd, stdout, lossless,
      ...(lossless && { launcherSource: readFileSync(join(import.meta.dirname, "exercise.mjs"), "utf8"),
        result: JSON.parse(typeof response === "string" ? response : response.stdout ?? response.output) }),
      at: Date.now() };
    db.prepare("INSERT INTO local_observations VALUES (?,?,?,?)").run(local.id, local.session, local.tree, JSON.stringify(local));
  } finally { db.close(); }
}

function published(problem, actor, project, pub, tree, head, signedPermit) {
  if (!["resolved", "closed"].includes(problem.status)) return false;
  const { signed, signature } = problem.completion ?? {};
  if (!signed || !signature || !verify(null, Buffer.from(signed), pub, Buffer.from(signature, "hex"))) return false;
  const claim = JSON.parse(signed);
  const out = claim.update.output;
  if (claim.version !== "uc.review/2" || claim.workspaceId !== actor.workspaceId ||
      claim.teamRunId !== actor.teamRunId || claim.agentId !== problem.assignedTo ||
      claim.update.problemId !== problem.id || !claim.directUse || !claim.approved ||
      out.tree !== tree || out.attempt !== problem.output?.attempt) return false;
  if (claim.agentId === actor.agentId) return out.kind === "commit" && out.revision === head;
  if (claim.supervisor !== actor.agentId || !out.pin || out.revision !== head ||
      signedPermit?.host !== "supervisor" || signedPermit.reviewId !== out.reviewId) return false;
  const receipt = acceptanceFor(join(project.state, project.id, "workers"), claim, signature, undefined,
    { pub, renewal: signedPermit.renewal });
  return receipt.approval.targetId === destination(project.worktree).targetId;
}

// Only forms for which the checked tree is the object being published.
// Untracked files cannot enter an ordinary staged commit.
function exactCommand(cwd, action, input) {
  const cmd = command(input);
  if (action === "stop") return true;
  if (input.tool_name !== "Bash") return false;
  // Lex literal arguments. A quoted newline or trailer is message data.
  const token = /(?:'[^']*'|"[^"$`\\]*"|[a-zA-Z0-9_./:=+@-])+/gy;
  const parts = [];
  for (let i = 0; i < cmd.length;) {
    if (/[ \t]/.test(cmd[i])) { i++; continue; }
    token.lastIndex = i;
    const word = token.exec(cmd);
    if (!word) return false;
    parts.push(word[0]);
    i = token.lastIndex;
  }
  if (action === "commit") {
    if (parts.shift() !== "git" || parts.shift() !== "commit" || !parts.length) return false;
    while (parts.length) {
      const flag = parts.shift();
      if (["-s", "--signoff", "-S", "--gpg-sign", "-q", "--quiet"].includes(flag)) continue;
      if (!["-m", "--message", "-F", "--file", "--trailer"].includes(flag) || !parts.shift()) return false;
    }
    return true;
  }
  const branch = git(cwd, "symbolic-ref", "--short", "HEAD");
  if (action === "push") return ["git push origin ", "git push -u origin ", "git push --set-upstream origin "]
    .some(prefix => cmd === prefix + branch || cmd === prefix + "HEAD");
  return /^gh pr create /.test(cmd) && !/\s(?:--repo|-R|--head|-H)\b/.test(cmd);
}

// A turn may end to report an unresolved question. A held completion must
// never be converted to a successful Hub update or trap the client in Stop.
export async function completionHold(context) {
  if (context.action !== "stop") return checkCompletion(context);
  try {
    const held = await checkCompletion(context);
    if (held) console.error("Assignment remains open.", held);
  } catch (error) { console.error("Assignment remains open.", error.message); }
  return null;
}

async function checkCompletion({ host, cwd, input, action, actor }) {
  const project = projectLocation(cwd);
  cwd = project.worktree;
  const { problems, open } = await tasks(actor);
  if (action === "stop" && !open.length) return null;
  if (!exactCommand(cwd, action, input)) return "Use a separate git commit -m, git push origin HEAD or gh pr create for this branch.";
  const head = git(cwd, "rev-parse", "HEAD");
  const tree = action === "commit" ? git(cwd, "write-tree") : git(cwd, "rev-parse", "HEAD^{tree}");
  const authority = verifier(project);
  if (!open.length) {
    const accepted = problems.find(p => published(p, actor, project, authority.pub, tree, head));
    if (!accepted || action === "commit") return missing;
    await permit(project, input, actor, host, action, tree, head, authority, accepted.output.reviewId);
    return null;
  }
  if (open.length !== 1 || process.env.UNICOMPLEX_SUPERVISOR) return missing;
  const binding = await assignment(actor, open[0]);
  const session = input.session_id;
  const db = journal(project);
  try {
    const current = async () => head === git(cwd, "rev-parse", "HEAD") &&
      tree === git(cwd, "write-tree") && !(await actor.pending()).some(i => i.severity === "blocking") &&
      hash(binding) === hash(await assignment(actor, open[0]));
    const match = r => r.host === host && r.agentId === binding.agentId &&
      r.workspaceId === binding.workspaceId && r.teamRunId === binding.teamRunId &&
      r.problemId === binding.problemId && r.generation === binding.generation &&
      r.tree === tree && r.session === session;
    let review = history(db, authority.pub, session, tree).find(r =>
      r.version === "uc.inspection/2" && match(r) && r.kind === "commit");
    const local = db.prepare("SELECT body FROM local_observations WHERE session=? AND tree=? ORDER BY rowid DESC LIMIT 32")
      .all(session, tree).map(row => JSON.parse(row.body)).find(r =>
        r.host === host && r.base === head && r.stdout && hash(r.binding) === hash(binding));
    if (action === "commit" || (action === "stop" && local?.reportOnly)) {
      if (!local || local.reportOnly !== (action === "stop") ||
          git(cwd, "diff", "--no-ext-diff", "--no-textconv", "--name-only", tree, "--") || !(await current())) return missing;
      const files = candidate(cwd, head, tree);
      if (action === "commit" && (!files.length || !files.every(f =>
        binding.scopes.some(s => f.path === s || f.path.startsWith(s + "/"))))) {
        return "The staged files do not match the declared write scopes.";
      }
      const kind = action === "commit" ? "commit" : "report";
      const reply = await ask(authority, { method: "inspect", ...identity(actor), teamRunId: actor.teamRunId,
        problemId: binding.problemId, generation: binding.generation, host, session, base: head,
        tree, files, candidate: { kind } });
      review = reply.record;
      if (!match(review) || review.kind !== kind || review.base !== head) return missing;
      record(db, reply);
      if (!review.report.approved) return "Independent review refused. " + review.report.findings.join(" ");
      if (!(await current())) return missing;
      if (kind === "commit") {
        await permit(project, input, actor, host, action, tree, head, authority, review.id);
        return null;
      }
      if (review.answer.trimEnd() !== local.stdout.trimEnd()) return "Report output changed during independent use.";
    } else if (action !== "stop" || !review?.report.approved || review.report.revision !== tree ||
        git(cwd, "show", "-s", "--format=%P", head) !== review.base) return missing;
    if (!(await current())) return missing;
    const { envelope, record: sealed } = await ask(authority, { method: "finish", reviewId: review.id,
      revision: head, ...(review.kind === "commit" && { commit: commitBytes(cwd, head) }) });
    const { update } = sealed;
    if (sealed.agentId !== actor.agentId || sealed.workspaceId !== actor.workspaceId ||
        sealed.teamRunId !== actor.teamRunId || update.problemId !== binding.problemId ||
        update.intentGeneration !== binding.generation || update.output.tree !== tree ||
        update.output.revision !== head || update.output.reviewId !== review.id || !(await current())) return missing;
    await actor.hub("updateProblem", { ...identity(actor), ...update, completion: envelope,
      command: { teamRunId: actor.teamRunId, id: "verified-" + review.id } });
    const after = await tasks(actor);
    if (!after.problems.some(p => p.id === binding.problemId && p.status === "resolved" &&
        p.completion?.signature === envelope.signature && p.output?.revision === head)) return missing;
    return null;
  } finally { db.close(); }
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href && process.argv[2] === "observe") {
  try { await observe(process.argv[3], JSON.parse(readFileSync(0, "utf8"))); }
  catch (error) { console.log(JSON.stringify({ systemMessage: "No direct-use evidence recorded. " + error.message })); }
}

// The native review hook authorizes a single exact Git action. Git itself
// consumes the signed permit, including when invoked from a shell script.
export async function permit(project, input, actor, host, action, tree, head, authority, reviewId, targetId) {
  if (action !== "commit" && action !== "push") return;
  if ((await actor.pending()).some(i => i.severity === "blocking")) throw new Error(missing);
  const reply = await ask(authority, { method: "permit", reviewId, action, tree, head, host, session: input.session_id,
    agentId: actor.agentId, worktree: project.worktree, ...(targetId && { targetId }) });
  const r = reply.record;
  if (r.action !== action || r.tree !== tree || r.head !== head || r.reviewId !== reviewId ||
      r.session !== input.session_id || r.host !== host || r.targetId !== targetId || r.expires <= Date.now()) throw new Error(missing);
  const db = journal(project);
  try { record(db, reply); } finally { db.close(); }
}

// Git is also used by people working outside a client. A tty or the
// absence of an environment variable alone does not identify that case.
// Require a direct chain through the system's terminal and login shell.
// A nested agent, interpreter, background job or unavailable ancestry fails
// this test. The manual path has no credential and cannot complete a task.
export function manualTerminal(direct = false) {
  if (process.platform !== "darwin" ||
      Object.keys(process.env).some(name => /^(?:CODEX_(?:THREAD_ID|SANDBOX|INTERNAL_ORIGINATOR)|CLAUDECODE|CLAUDE_CODE_SESSION_ID|UNICOMPLEX_SUPERVISOR)$/.test(name))) return false;
  try {
    const parent = pid => {
      const row = execFileSync("/bin/ps", ["-ww", "-p", String(pid), "-o", "ppid=,tty=,comm="],
        { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 1500 }).trim();
      const [, ppid, tty, file] = row.match(/^(\d+)\s+(\S+)\s+(.+)$/);
      return { ppid: Number(ppid), tty, file };
    };
    const git = parent(direct ? process.pid : process.ppid);
    if ((!direct && !/(?:^|\/)git$/.test(git.file)) || !/^ttys\d+$/.test(git.tty)) return false;
    const shell = parent(git.ppid);
    if (shell.tty !== git.tty || !/^(?:-|\/bin\/|\/(?:opt\/homebrew|usr\/local)\/bin\/)(?:zsh|bash|sh|fish)$/.test(shell.file)) return false;
    let app = parent(shell.ppid);
    if (app.file === "/usr/bin/login" || app.file === "login") app = parent(app.ppid);
    const code = "/Applications/Visual Studio Code.app/Contents/";
    if (app.file === code + "Frameworks/Code Helper.app/Contents/MacOS/Code Helper") {
      app = parent(app.ppid);
      if (app.file !== code + "MacOS/Code") return false;
    } else if (!["/System/Applications/Utilities/Terminal.app/Contents/MacOS/Terminal",
      "/Applications/iTerm.app/Contents/MacOS/iTerm2"].includes(app.file)) return false;
    // Reject extra ancestors, including an agent launching its own copy
    // of the application. The observed GUI process is owned by launchd.
    return app.ppid === 1;
  } catch { return false; }
}

async function gitCheck(event) {
  if (!process.env.UNICOMPLEX_SUPERVISOR && manualTerminal()) {
    console.error("Unicomplex manual terminal. No task approval or completion recorded.");
    return;
  }
  const project = projectLocation(process.cwd());
  if (!project.file) throw new Error("Missing project enrollment.");
  const action = event === "pre-push" ? "push" : "commit";
  const cwd = project.worktree;
  const head = git(cwd, "rev-parse", "HEAD");
  const tree = action === "commit" ? git(cwd, "write-tree") : git(cwd, "rev-parse", "HEAD^{tree}");
  let previous;
  if (action === "push") {
    const refs = readFileSync(0, "utf8").trim().split("\n").map(s => s.split(" "));
    if (refs.length !== 1 || refs[0][1] !== head || refs[0][2] !== git(cwd, "symbolic-ref", "HEAD")) {
      throw new Error("Only the reviewed HEAD may be pushed to its matching branch.");
    }
    previous = refs[0][3];
    if (!/^[a-f0-9]{40}$/.test(previous)) throw new Error("Missing remote branch state.");
  }
  const db = new DatabaseSync(project.file, { readOnly: true });
  try {
    const { pub } = verifier(project);
    if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='direct_use'").get()) throw new Error(missing);
    const permit = db.prepare("SELECT session FROM direct_use WHERE tree=? ORDER BY rowid DESC LIMIT 1").get(tree);
    if (!permit) throw new Error(missing);
    const [r] = history(db, pub, permit.session, tree);
    if (r?.version !== "uc.permit/2" || r.action !== action || r.head !== head || r.expires <= Date.now() || r.worktree !== cwd) throw new Error(missing);
    if (r.host === "supervisor" && (action !== "push" || process.argv[3] !== "origin" ||
        !r.targetId || r.targetId !== destinationId(cwd, git(cwd, "symbolic-ref", "HEAD"), process.argv[4]))) {
      throw new Error("The current branch or push destination differs from the acceptance.");
    }
    const actor = hookActor(r.host, cwd, r.session);
    if (r.workspace !== actor.workspaceId || r.agent !== actor.agentId || r.team !== actor.teamRunId ||
        !/^[a-f0-9-]{36}$/.test(r.id)) throw new Error(missing);
    const dir = join(git(cwd, "rev-parse", "--path-format=absolute", "--git-common-dir"), "unicomplex-used");
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    if (realpathSync(dir) !== dir || r.expires <= Date.now()) throw new Error(missing);
    const file = join(dir, r.id);
    if (event === "prepare-commit-msg") {
      // Git still calls this hook when pre-commit was skipped. Recheck the
      // exact tree, signature and Git process. Never consume another permit.
      const stat = lstatSync(file, { throwIfNoEntry: false });
      if (!stat?.isFile() || stat.nlink !== 1 || stat.uid !== process.getuid() ||
          stat.size > 512 || stat.mode & 0o077) throw new Error(missing);
      const used = JSON.parse(readFileSync(file, "utf8"));
      if (used.id !== r.id || used.process !== process.ppid || used.event !== "pre-commit" ||
          !Number.isSafeInteger(used.used_at) || used.used_at > r.expires) throw new Error(missing);
      return;
    }
    // Atomic across Git processes. No write access to private host data is required.
    writeFileSync(file, JSON.stringify({ id: r.id, event, process: process.ppid, used_at: Date.now() }),
      { flag: "wx", mode: 0o600 });
    if (r.host === "supervisor") {
      // Consume the short-lived permit before the network read. A held
      // push must obtain a fresh permit and verify the branch again.
      const target = destination(cwd);
      if (target.targetId !== r.targetId) throw new Error("Destination changed.");
      const { problems } = await actor.hub("listProblems", { ...identity(actor), status: "resolved" });
      const problem = problems.find(p => p.output?.reviewId === r.reviewId);
      if (!problem || !published(problem, actor, project, pub, tree, head, r)) throw new Error(missing);
      await checkOutgoing({ ...actor, cwd, state: join(project.state, project.id, "workers") },
        { ...target, head }, pub, { tip: head, previous });
    }
  } finally { db.close(); }
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href &&
    ["pre-commit", "prepare-commit-msg", "pre-push"].includes(process.argv[2])) {
  try { await gitCheck(process.argv[2]); }
  catch (error) { console.error("Unicomplex Git hook held publication.", error.message); process.exitCode = 1; }
}

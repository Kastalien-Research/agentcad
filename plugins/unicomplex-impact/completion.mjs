// The ordinary host has two independent native hooks. PostToolUse captures
// application output. PreToolUse reviews the exact index before commit,
// and Stop checks the actual commit before sending a terminal Hub command.
import { execFileSync } from "node:child_process";
import { createHash, createPrivateKey, createPublicKey, randomUUID, sign, verify } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { pathToFileURL } from "node:url";
import { invocation } from "./exercise.mjs";
import { hookActor, projectLocation } from "./project.mjs";

const missing = "UNVERIFIED. Claim one Hub assignment, declare its intent, stage only that change and run the actual application with UC_DIRECT_USE=1 in Bash. Its output goes to the independent reviewer. Then run git commit -m separately.";
const unavailable = "The project has no host verification key. Run Unicomplex project setup on the intended Hub before publishing. Existing enrollments are preserved.";
const hash = v => createHash("sha256").update(JSON.stringify(v)).digest("hex");
const command = input => input.tool_input?.command?.trim() ?? "";
function git(cwd, ...args) {
  return execFileSync("git", ["--no-replace-objects", ...args], { cwd,
    encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: 10000 }).trimEnd();
}

function keys(project) {
  const dir = join(project.state, "verification");
  const file = join(dir, "host.pem");
  if (!existsSync(file)) throw new Error(unavailable);
  for (const name of [dir, file]) {
    const s = lstatSync(name);
    if (s.uid !== process.getuid() || s.mode & 0o077 || realpathSync(name) !== name ||
        (name === dir ? !s.isDirectory() : !s.isFile() || s.nlink !== 1)) throw new Error("Unsafe host verification key.");
  }
  const key = createPrivateKey(readFileSync(file));
  const pub = createPublicKey(key);
  if (pub.export({ format: "der", type: "spki" }).toString("hex") !==
      JSON.parse(readFileSync(join(dir, "review-key.json"))).publicKey) throw new Error("Deployment key mismatch.");
  return { key, pub };
}
function journal(project) {
  const db = new DatabaseSync(project.file);
  db.exec(`PRAGMA busy_timeout=4000;
    CREATE TABLE IF NOT EXISTS direct_use (
      id TEXT PRIMARY KEY, session TEXT, tree TEXT, body TEXT, signature TEXT
    )`);
  return db;
}
function record(db, key, body) {
  const json = JSON.stringify(body);
  db.prepare("INSERT INTO direct_use VALUES (?,?,?,?,?)").run(body.id, body.session, body.tree, json,
    sign(null, Buffer.from(json), key).toString("hex"));
}
function history(db, pub, session, tree) {
  return db.prepare("SELECT * FROM direct_use WHERE session=? AND tree=? ORDER BY rowid DESC LIMIT 32")
    .all(session, tree).map(row => {
      if (!verify(null, Buffer.from(row.body), pub, Buffer.from(row.signature, "hex"))) throw new Error("Invalid observation.");
      const value = JSON.parse(row.body);
      if (value.session !== session || value.tree !== tree || value.id !== row.id) throw new Error("Observation binding changed.");
      return value;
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
    record(db, keys(project).key, { id: randomUUID(), session: input.session_id, tree, host, binding,
      base, reportOnly, entry, source, command: cmd, stdout, lossless,
      ...(lossless && { launcherSource: readFileSync(join(import.meta.dirname, "exercise.mjs"), "utf8"),
        result: JSON.parse(typeof response === "string" ? response : response.stdout ?? response.output) }),
      at: Date.now() });
  } finally { db.close(); }
}

function published(problem, actor, project, pub, tree, head) {
  if (!["resolved", "closed"].includes(problem.status)) return false;
  const { signed, signature } = problem.completion ?? {};
  if (!signed || !signature || !verify(null, Buffer.from(signed), pub, Buffer.from(signature, "hex"))) return false;
  const claim = JSON.parse(signed);
  const out = claim.update.output;
  if (claim.version !== "uc.review/1" || claim.workspaceId !== actor.workspaceId ||
      claim.teamRunId !== actor.teamRunId || claim.agentId !== problem.assignedTo ||
      claim.update.problemId !== problem.id || !claim.directUse || !claim.approved ||
      out.tree !== tree || out.attempt !== problem.output?.attempt) return false;
  if (claim.agentId === actor.agentId) return out.kind === "commit" && out.revision === head;
  if (claim.supervisor !== actor.agentId || !out.pin) return false;
  const db = new DatabaseSync(join(project.state, project.id, "workers/acceptance.sqlite"), { readOnly: true });
  try {
    const row = db.prepare("SELECT receipt FROM acceptances ORDER BY rowid DESC LIMIT 1").get();
    if (!row || db.prepare("SELECT pin FROM plans ORDER BY rowid DESC LIMIT 1").get()?.pin !== out.pin) return false;
    const { selected, actor: supervisor } = JSON.parse(row.receipt);
    return supervisor === actor.agentId && selected.pin === out.pin && selected.candidate.id === out.worker &&
      selected.candidate.attempt === out.attempt && selected.candidate.revision === out.revision;
  } finally { db.close(); }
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
  const { key, pub } = keys(project);
  if (!open.length && problems.some(p => published(p, actor, project, pub, tree, head))) {
    await permit(project, input, actor, host, action, tree, head, key);
    return null;
  }
  if (open.length !== 1 || process.env.UNICOMPLEX_SUPERVISOR) return missing;
  const binding = await assignment(actor, open[0]);
  const db = journal(project);
  try {
    const rows = history(db, pub, input.session_id, tree)
      .filter(r => !r.action && r.host === host && hash(r.binding) === hash(binding));
    const latest = rows[0];
    const session = input.session_id;
    if (action === "commit") {
      const evidence = rows.filter(r => r.base === head && r.stdout);
      if (!evidence.length || git(cwd, "diff", "--no-ext-diff", "--no-textconv", "--name-only", tree, "--")) return missing;
      const names = git(cwd, "diff", "--no-renames", "--name-only", "-z", head, tree).split("\0").filter(Boolean);
      if (!names.length || !names.every(name => binding.scopes.some(s => name === s || name.startsWith(s + "/")))) return "The staged files do not match the declared write scopes.";
      const artifact = git(cwd, "diff", "--no-ext-diff", "--no-textconv", "--binary", head, tree);
      const { adversarialReview } = await import("./dist/reviewer.mjs");
      const report = await adversarialReview({ implementer: host, revision: tree, task: binding.task, artifact,
        evidence: { base: head, tree, session, observations: evidence } });
      record(db, key, { id: report.runId, session, host, tree, binding, base: head, report, at: Date.now() });
      if (!report.approved) return "Independent review refused. " + report.findings.join(" ");
      if (tree !== git(cwd, "write-tree") || head !== git(cwd, "rev-parse", "HEAD") ||
          hash(binding) !== hash(await assignment(actor, open[0])) || (await actor.pending()).some(i => i.severity === "blocking")) return missing;
      await permit(project, input, actor, host, action, tree, head, key);
      return null;
    }
    if (latest?.reportOnly && action === "stop" && latest.base === head && latest.stdout) {
      const { adversarialReview } = await import("./dist/reviewer.mjs");
      const report = await adversarialReview({ implementer: host, revision: head, task: binding.task,
        artifact: latest.stdout, evidence: { observation: latest, tree, revision: head } });
      record(db, key, { id: report.runId, session, host, tree, binding, base: head, report, at: Date.now() });
      if (!report.approved) return report.findings.join(" ");
      latest.report = report;
    } else if (!latest?.report?.approved || latest.report.provider === host || latest.report.revision !== tree ||
        git(cwd, "show", "-s", "--format=%P", head) !== latest.base) return missing;
    if (head !== git(cwd, "rev-parse", "HEAD") || (await actor.pending()).some(i => i.severity === "blocking") ||
        hash(binding) !== hash(await assignment(actor, open[0]))) return missing;
    // Stop checks the result of the commit, never the agent's account of it.
    const report = latest.report;
    const update = { problemId: binding.problemId, status: "resolved", intentGeneration: binding.generation,
      resolution: "Independently verified " + (latest.reportOnly ? "report at " : "commit ") + head,
      output: { tree, revision: head, kind: latest.reportOnly ? "report" : "commit",
        attempt: latest.id, reviewId: report.runId, ...(latest.reportOnly && { answer: latest.stdout }) } };
    const reviewedAt = Date.now();
    const signed = JSON.stringify({ version: "uc.review/1", ...identity(actor), teamRunId: actor.teamRunId,
      implementer: host, reviewer: report.provider, reviewDigest: hash(report), evidenceDigest: report.evidenceSha256,
      directUse: true, approved: true, reviewedAt, expires: reviewedAt + 60_000, update });
    const signature = sign(null, Buffer.from(signed), key).toString("hex");
    await actor.hub("updateProblem", { ...identity(actor), ...update, completion: { signed, signature },
      command: { teamRunId: actor.teamRunId, id: "verified-" + latest.id + "-" + reviewedAt } });
    const after = await tasks(actor);
    if (!after.problems.some(p => p.id === binding.problemId && p.completion?.signature === signature)) return missing;
    await permit(project, input, actor, host, action, tree, head, key);
    return null;
  } finally { db.close(); }
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href && process.argv[2] === "observe") {
  try { await observe(process.argv[3], JSON.parse(readFileSync(0, "utf8"))); }
  catch (error) { console.log(JSON.stringify({ systemMessage: "No direct-use evidence recorded. " + error.message })); }
}

// The native review hook authorizes a single exact Git action. Git itself
// consumes the signed permit, including when invoked from a shell script.
async function permit(project, input, actor, host, action, tree, head, key) {
  if (!["commit", "push"].includes(action)) return;
  // The trusted native hook has Hub access. Git can run inside a network-
  // restricted client. Check live immediately before issuing its permit.
  if ((await actor.pending()).some(i => i.severity === "blocking")) throw new Error(missing);
  const db = journal(project);
  try {
    record(db, key, { id: randomUUID(), session: input.session_id, tree, head, host,
      agent: actor.agentId, workspace: actor.workspaceId, team: actor.teamRunId, action,
      worktree: project.worktree, expires: Date.now() + 5000 });
  } finally { db.close(); }
}

// Git is also used by people working outside a client. A tty or the
// absence of an environment variable alone does not identify that case.
// Require a direct chain through the system's terminal and login shell.
// A nested agent, interpreter, background job or unavailable ancestry fails
// this test. The manual path has no credential and cannot complete a task.
function manualTerminal() {
  if (process.platform !== "darwin" ||
      Object.keys(process.env).some(name => /^(?:CODEX_(?:THREAD_ID|SANDBOX|INTERNAL_ORIGINATOR)|CLAUDECODE|CLAUDE_CODE_SESSION_ID|UNICOMPLEX_SUPERVISOR)$/.test(name))) return false;
  try {
    const parent = pid => {
      const row = execFileSync("/bin/ps", ["-ww", "-p", String(pid), "-o", "ppid=,tty=,comm="],
        { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 1500 }).trim();
      const [, ppid, tty, file] = row.match(/^(\d+)\s+(\S+)\s+(.+)$/);
      return { ppid: Number(ppid), tty, file };
    };
    const git = parent(process.ppid);
    if (!/(?:^|\/)git$/.test(git.file) || !/^ttys\d+$/.test(git.tty)) return false;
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

async function gitCheck(action) {
  if (manualTerminal()) {
    console.error("Unicomplex manual terminal. No task approval or completion recorded.");
    return;
  }
  const project = projectLocation(process.cwd());
  if (!project.file) throw new Error("Missing project enrollment.");
  const cwd = project.worktree;
  const head = git(cwd, "rev-parse", "HEAD");
  const tree = action === "commit" ? git(cwd, "write-tree") : git(cwd, "rev-parse", "HEAD^{tree}");
  if (action === "push") {
    const refs = readFileSync(0, "utf8").trim().split("\n").map(s => s.split(" "));
    if (refs.length !== 1 || refs[0][1] !== head || refs[0][2] !== git(cwd, "symbolic-ref", "HEAD")) {
      throw new Error("Only the reviewed HEAD may be pushed to its matching branch.");
    }
  }
  const db = new DatabaseSync(project.file, { readOnly: true });
  try {
    const keyFile = join(project.state, "verification", "review-key.json");
    const pub = createPublicKey({ key: Buffer.from(JSON.parse(readFileSync(keyFile)).publicKey, "hex"),
      format: "der", type: "spki" });
    if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='direct_use'").get()) throw new Error(missing);
    const permit = db.prepare("SELECT session FROM direct_use WHERE tree=? ORDER BY rowid DESC LIMIT 1").get(tree);
    if (!permit) throw new Error(missing);
    const [r] = history(db, pub, permit.session, tree);
    if (r?.action !== action || r.head !== head || r.expires <= Date.now() || r.worktree !== cwd) throw new Error(missing);
    const actor = hookActor(r.host, cwd, r.session);
    if (r.workspace !== actor.workspaceId || r.agent !== actor.agentId || r.team !== actor.teamRunId ||
        !/^[a-f0-9-]{36}$/.test(r.id)) throw new Error(missing);
    const dir = join(git(cwd, "rev-parse", "--path-format=absolute", "--git-common-dir"), "unicomplex-used");
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    if (realpathSync(dir) !== dir || r.expires <= Date.now()) throw new Error(missing);
    // Atomic across Git processes. No write access to private host data is required.
    writeFileSync(join(dir, r.id), JSON.stringify({ id: r.id, used_at: Date.now() }), { flag: "wx", mode: 0o600 });
  } finally { db.close(); }
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href && ["pre-commit", "pre-push"].includes(process.argv[2])) {
  try { await gitCheck(process.argv[2].slice(4)); }
  catch (error) { console.error("Unicomplex Git hook held publication.", error.message); process.exitCode = 1; }
}

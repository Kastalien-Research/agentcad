// Data-only checks shared by the managed supervisor, Git and the verifier.
// The caller authenticates the original signed completion and inspection.
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { isDeepStrictEqual as equal } from "node:util";
import { verified, verifiedRenewal } from "./verifier.mjs";

const hash = value => createHash("sha256").update(JSON.stringify(value)).digest("hex");
export const destinationId = (cwd, ref, url) => hash([cwd, ref, url]);
export function destination(cwd) {
  const git = (...args) => execFileSync("/usr/bin/git", args, { cwd, encoding: "utf8",
    timeout: 4000, stdio: ["ignore", "pipe", "pipe"] }).trimEnd();
  const ref = git("symbolic-ref", "--quiet", "HEAD");
  const url = git("remote", "get-url", "--all", "origin");
  if (!/^refs\/heads\/[A-Za-z0-9][A-Za-z0-9._/-]*$/.test(ref) ||
      !url || /[\r\n]/.test(url) || git("remote", "get-url", "--push", "--all", "origin") !== url) {
    throw new Error("Use one matching fetch and push destination on a named branch.");
  }
  return { ref, branch: ref.slice(11), url, targetId: destinationId(cwd, ref, url) };
}
function requireFact(value, reason) {
  if (!value) throw new Error("Publication held. " + reason);
}

// Older receipts may predate destination preflight. A repair has its own
// single-use row. Never rewrite the original acceptance or its signature.
export function boundApproval(db, approval) {
  if (!approval) return;
  const row = db.prepare("SELECT * FROM publication_bindings WHERE attempt=?").get(approval.attempt);
  if (!row) return approval;
  requireFact(row.review === approval.reviewId && row.signature === approval.signature &&
    (row.previous ?? undefined) === approval.targetId, "Destination repair does not match its acceptance.");
  return { ...approval, targetId: row.target };
}

export function availableDestination(db, approval) {
  if (!approval.targetId) return;
  const others = db.prepare("SELECT receipt FROM acceptances WHERE attempt<>?").all(approval.attempt);
  for (const row of others) {
    const a = boundApproval(db, JSON.parse(row.receipt).approval);
    if (a?.targetId === approval.targetId && a.base === approval.base) {
      throw new Error("This branch and base already have an accepted result at " + a.revision +
        ". Apply or publish that result first.");
    }
  }
}

function matchesCurrentPlan(saved, current, out, id) {
  if (!current || !saved || hash(saved) !== id) return false;
  if (equal(saved, current)) return true;
  // Applying the accepted child can change the checkout's base and make
  // a required deletion inapplicable to a second implementation. It cannot
  // authorize a sibling, a changed evaluator or a different requirement.
  if (current.base !== out.revision) return false;
  const { absentDeletes, ...now } = current;
  const deleted = saved.checks.filter(c => c.method === "git-delete").map(c => c.path);
  return equal(absentDeletes ?? [], deleted) && equal({ ...now, base: saved.base }, saved);
}

// A control can be an empty edit, meaning "run the original program".
// Once that program is fixed the checkout can no longer supply the example.
// This identifies a base for repeating controls only. It grants no authority.
export function appliedProgramBase(cwd, saved, current, revision, manifestId) {
  if (current?.base !== revision || !current?.checks.some(c => c.method === "program") ||
      !matchesCurrentPlan(saved, current, { revision }, manifestId)) return;
  const line = execFileSync("/usr/bin/git", ["--no-replace-objects", "rev-list", "--parents", "-1", "HEAD"],
    { cwd, encoding: "utf8", timeout: 4000, stdio: ["ignore", "pipe", "pipe"],
      env: { PATH: "/usr/bin:/bin", GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" } }).trim();
  if (line === revision + " " + saved.base) return saved.base;
}

export function acceptanceFor(state, claim, signature, inspection, currentReview) {
  return validate(state, claim, signature, inspection, false, currentReview);
}

// A historical acceptance proves only that this assignment went through
// both the signed completion and the separate protected acceptance write.
export function historicalAcceptance(state, pub, project, envelope) {
  const claim = verified(pub, envelope);
  requireFact(claim.version === "uc.review/2" && claim.approved && claim.directUse &&
    claim.reviewer !== claim.implementer && claim.workspaceId === project.workspaceId &&
    claim.teamRunId === project.teamRunId && claim.supervisor === project.agentId &&
    claim.update.status === "resolved" && claim.reviewId === claim.update.output.reviewId,
  "Wrong historical assignment.");
  return { claim, receipt: validate(state, claim, envelope.signature, undefined, true, { pub }) };
}

// A parent must itself have been accepted. Its original plan can prove
// that fact, but cannot authorize the current tip or a new acceptance.
export function acceptedParent(state, pub, project, problem, revision, targetId) {
  try {
    const { claim, receipt } = historicalAcceptance(state, pub, project, problem.completion);
    const out = claim.update.output;
    if (problem.status !== "resolved" || claim.agentId !== problem.assignedTo ||
        claim.update.problemId !== problem.id || out.revision !== revision || !equal(problem.output, out)) return false;
    return receipt.approval.targetId === targetId;
  } catch { return false; }
}

export function requireEvaluator(origin, current, currentReview, claim, out, a) {
  if (current.evaluator !== origin.evaluator || current.collector !== origin.collector || currentReview?.renewal) {
    // A new inspection can replace only the evaluator comparison. Its
    // signature is checked here too, including inside the Git hook.
    const r = currentReview?.renewal && verifiedRenewal(currentReview.pub, currentReview.renewal);
    requireFact(r?.version === "uc.inspection/2" && r.kind === "renewal" && r.prior === out.reviewId &&
      r.id !== r.prior && r.report.runId === r.id && r.report.approved === true && r.host === claim.implementer &&
      r.report.provider === claim.reviewer && r.report.provider !== r.host &&
      r.workspaceId === claim.workspaceId && r.teamRunId === claim.teamRunId && r.supervisor === claim.supervisor &&
      r.agentId === claim.agentId && r.problemId === claim.update.problemId && r.generation === claim.update.intentGeneration &&
      r.worker === out.worker && r.attempt === out.attempt && r.pin === out.pin && r.base === a.base &&
      r.tree === out.tree && r.report.revision === out.revision && r.manifestId === a.manifestId && r.sourceId === a.sourceId &&
      r.evaluator === current.evaluator && r.collector === current.collector,
    "Evaluator or collector changed. Use review_worker on the finished worker for a new review.");
  }
}

// Program examples already include a clean, specifically wrong output.
// Built-in checks also require a separate same-cardinality substitution.
export const rolesFor = check => check.method === "program" ? ["good", "bad"] : ["good", "bad", "substitution"];

export function calibratedControls(checks, controls, base) {
  if (!checks.length || controls.length !== checks.reduce((n, c) => n + rolesFor(c).length, 0) ||
      new Set(controls.map(row => row.observation.trial)).size !== controls.length) return false;
  return checks.every(c => {
    const rows = controls.filter(row => row.check === c.id);
    if (c.method === "program" && rows[0]?.wire?.inputId === rows[1]?.wire?.inputId) return false;
    return rolesFor(c).every(role => {
      const test = rows.find(row => row.role === role);
      if (!test?.weakPassed || !equal(test.expected, c.expected)) return false;
      const o = test.observation;
      if (o.by !== "runner" || o.basis !== "external") return false;
      if (c.method === "program" && (!base || test.wire?.revision !== base ||
          test.wire.exit !== (c.expectedExit ?? 0) || !test.wire.inputId ||
          test.wire.entry !== c.path || !equal(test.wire.argv, c.argv) ||
          !equal(test.wire.environment, c.environment) ||
          (c.environment && !/^[0-9a-f]{64}$/.test(test.wire.sourceId)))) return false;
      if (role === "good") return o.value === "PASS" && o.reason === null && equal(test.actual, c.expected);
      if (o.value !== "FAIL") return false;
      return role === "bad" ? o.reason === (c.negativeCode ?? "missing") &&
        equal(test.actual, c.method === "program" ? c.negative : c.expected.slice(0, c.omit)) :
        o.reason === "mismatch" && test.actual.length === c.expected.length && !equal(test.actual, c.expected);
    });
  });
}

// This is a judgment about scope and contrasts only. It cannot serve as
// direct-use evidence, a completion, a nomination or a publication grant.
export function coverageReview(db, pub, plan, subject) {
  const row = db.prepare("SELECT envelope FROM plan_reviews WHERE pin=?").get(plan.pin);
  if (!row) return;
  const record = verified(pub, JSON.parse(row.envelope));
  const manifest = JSON.parse(plan.manifest);
  requireFact(record.version === "uc.coverage/1" && record.pin === plan.pin &&
    record.sourceId === hash(manifest.source) && record.sourceId === plan.source &&
    record.manifestId === hash(manifest) && record.base === manifest.base && record.controlsId === plan.controls &&
    Object.entries(subject).every(([key, value]) => value === record[key]) &&
    record.reviews.length > 0 && record.reviews.every(r => r.revision === record.manifestId &&
      r.provider !== r.implementer && r.session && r.runId) &&
    (record.approved === false || (record.approved === true && record.reviews.every(r => r.approved === true) &&
      (record.familyPinned ? record.reviews.length === 1 :
        ["claude", "codex"].every(provider => record.reviews.some(r => r.provider === provider))))),
  "Invalid plan coverage review.");
  return record;
}

function validate(state, claim, signature, inspection, historical, currentReview) {
  const out = claim.update.output;
  const db = new DatabaseSync(join(state, "acceptance.sqlite"), { readOnly: true });
  try {
    const row = db.prepare("SELECT receipt FROM acceptances WHERE attempt=?").get(out.attempt);
    requireFact(row, "This signed assignment has not been accepted.");
    const receipt = JSON.parse(row.receipt);
    receipt.approval = boundApproval(db, receipt.approval);
    const { actor, approval: a, selected, evidence } = receipt;
    const c = selected?.candidate;
    requireFact(a && actor === claim.supervisor && a.attempt === out.attempt && a.pin === out.pin &&
      a.reviewId === out.reviewId && a.worker === out.worker && a.tree === out.tree &&
      a.revision === out.revision && a.signature === signature && a.evidenceDigest === claim.evidenceDigest &&
      c?.id === out.worker && c.revision === out.revision, "Acceptance and signed result differ.");
    if (inspection) requireFact(a.manifestId === inspection.manifestId && a.sourceId === inspection.sourceId &&
      a.base === inspection.base && a.reviewId === inspection.id, "Review and acceptance differ.");
    const plan = db.prepare("SELECT * FROM plans WHERE pin=?").get(selected.pin);
    const active = historical ? plan : db.prepare("SELECT * FROM plans ORDER BY rowid DESC LIMIT 1").get();
    requireFact(plan && active && plan.source === a.sourceId && active.source === a.sourceId, "Request changed.");
    const saved = JSON.parse(plan.manifest);
    const latest = JSON.parse(active.manifest);
    requireFact(saved?.base === a.base && [a.base, out.revision].includes(latest?.base), "Base changed.");
    requireFact(matchesCurrentPlan(saved, latest, out, a.manifestId), "Checks changed.");
    const provenance = pin => JSON.parse(db.prepare("SELECT provenance FROM generations WHERE pin=?").get(pin).provenance);
    const origin = provenance(plan.pin);
    const current = provenance(active.pin);
    requireFact(origin.workspace === claim.workspaceId && origin.team === claim.teamRunId &&
      current.workspace === origin.workspace && current.team === origin.team && current.checkout === origin.checkout,
    "Project, team or checkout changed.");
    requireEvaluator(origin, current, currentReview, claim, out, a);
    const attempt = db.prepare("SELECT binding,seal FROM attempts WHERE worker=? AND pin=? ORDER BY rowid DESC LIMIT 1")
      .get(c.id, selected.pin);
    const trials = db.prepare("SELECT evidence FROM trials WHERE pin=? AND attempt IS ? ORDER BY rowid");
    const facts = (id, pin = selected.pin) => trials.all(pin, id).map(v => JSON.parse(v.evidence));
    const calibrated = p => {
      const controls = facts(null, p.pin);
      return p.controls === hash(controls) && calibratedControls(saved.checks, controls, saved.base);
    };
    if (saved.checks.some(c => c.method === "program")) {
      const context = { supervisor: actor, workspaceId: claim.workspaceId, teamRunId: claim.teamRunId };
      for (const pin of new Set([plan.pin, a.pin])) {
        const original = db.prepare("SELECT * FROM plans WHERE pin=?").get(pin);
        requireFact(original && original.manifest === plan.manifest && calibrated(original) &&
          coverageReview(db, currentReview?.pub, original, context)?.approved === true,
        "The signed plan review is missing or changed.");
      }
    }
    requireFact(plan.inventory && calibrated(plan), "Acceptance controls changed.");
    requireFact(active.inventory === plan.inventory && calibrated(active),
      "Current controls failed or were withdrawn.");
    const measured = facts(c.attempt);
    requireFact(attempt && equal(JSON.parse(attempt.binding), c) && attempt.seal === hash(measured.map(hash)) &&
      measured.length > 0 && measured.length === saved.checks.length &&
      measured.every((m, i) => m.check === saved.checks[i].id && m.observation.value === "PASS" &&
        m.observation.basis === "external" && m.observation.by === "runner" && equal(m.actual, saved.checks[i].expected) &&
        (saved.checks[i].method !== "program" || m.wire?.revision === c.revision && m.wire.entry === saved.checks[i].path &&
          equal(m.wire.argv, saved.checks[i].argv) && m.wire.exit === (saved.checks[i].expectedExit ?? 0) &&
          equal(m.wire.environment, saved.checks[i].environment) &&
          (!saved.checks[i].environment || /^[0-9a-f]{64}$/.test(m.wire.sourceId)))) &&
      equal(measured.map(m => ({ check: m.check, trial: m.observation.trial })), evidence),
    "Required observations changed or were withdrawn.");
    return receipt;
  } finally { db.close(); }
}

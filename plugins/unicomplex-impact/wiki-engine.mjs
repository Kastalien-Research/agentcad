// Built with the same decision-wiki sources used by the standalone plugin.
// Only project data is loaded from the checkout. No project code is imported.
import { existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join, relative, sep } from "node:path";
import { reviewGate } from "../../src/memory/gate.ts";
import { check } from "../../packages/decision-wiki/src/core/check.ts";
import { newRecords, loadLedger } from "../../packages/decision-wiki/src/core/ledger.ts";
import { readState } from "../../packages/decision-wiki/src/core/state.ts";
import { CONFIG_RELATIVE_PATH, loadRepoAt, formatFrontmatter, moduleTable, runHook,
  contentHash, loadContextLedger, writeDecision, generate, modulePagePath, parsePage,
  renderContext, renderModulePage, modulesForPath, withLedgerWrite } from "../../packages/decision-wiki/index.ts";

const contract = name => "decision-wiki:" + name;

function checkPath(root, path) {
  const parts = relative(root, path).split(sep);
  if (parts[0] === ".." || parts[0] === "") throw new Error("A wiki path must be inside this project.");
  for (let current = path; current !== root; current = dirname(current)) {
    if (lstatSync(current, { throwIfNoEntry: false })?.isSymbolicLink()) {
      throw new Error("A project wiki path cannot be a symbolic link. " + current);
    }
  }
}

// Keep the original project lock for compatibility with other MCP writers.
// The selected wiki's own lock also coordinates independent CLI processes.
function write(file, repo, action) {
  const { DatabaseSync } = require("node:sqlite");
  const db = new DatabaseSync(file);
  try {
    db.exec("PRAGMA busy_timeout = 5000; BEGIN IMMEDIATE");
    return withLedgerWrite(repo, action);
  } finally { db.close(); }
}

function validatePaths(source, repo) {
  for (const dir of [repo.decisionsDir, repo.wikiDir, repo.stateDir]) {
    checkPath(source, dir);
    if (existsSync(dir)) {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        if (entry.isSymbolicLink()) throw new Error("Unexpected symbolic link in " + dir);
      }
    }
  }
}

function page(repo, module) {
  if (!Object.hasOwn(repo.config.modules, module)) throw new Error("Unknown module " + module);
  const path = modulePagePath(repo, module);
  const existing = existsSync(path) ? readFileSync(path, "utf8") : null;
  const ledger = loadContextLedger(repo);
  const { text } = renderModulePage(repo, ledger, module, existing, new Date());
  const parsed = parsePage(text);
  return { path, parsed, ledger, revision: contentHash(parsed.body) };
}

export function open(project, source) {
  checkPath(source, join(source, CONFIG_RELATIVE_PATH));
  const repo = { ...loadRepoAt(source), root: project.worktree };
  validatePaths(source, repo);
  const names = Object.keys(repo.config.modules);
  return {
    mapping(path) {
      return { revision: contentHash(JSON.stringify(repo.config)), modules: modulesForPath(repo, path) };
    },
    // The guest can request a decision but cannot append to the host ledger.
    // Recheck the actual diff and the saved records before resolving its task.
    review(sessionId, files) {
      const state = readState(repo, sessionId, new Date());
      const governed = files.filter(file => modulesForPath(repo, file).length);
      if (governed.some(file => !state?.touched.includes(file))) {
        throw new Error("Missing Decision Wiki receipt for a changed file.");
      }
      return check(repo, governed, newRecords(loadLedger(repo), state?.knownIds ?? [], sessionId)).uncovered;
    },
    hook(event, input) {
      const now = new Date();
      if (event === "post-compact") {
        runHook("session-start", { ...input, session_start_kind: "compact" }, now, repo);
        return;
      }
      const profile = process.env.UNICOMPLEX_REVIEW_CREDENTIAL;
      const review = profile && ["pre-tool-use", "post-tool-batch", "pre-model-request"].includes(event)
        ? reviewGate(project.worktree, input, profile) : undefined;
      const result = runHook(event, review ? { ...input, agent_id: review.agent } : input, now, repo, review?.pending);
      if (event === "session-start") {
        result.hookSpecificOutput.additionalContext = [
          "Unicomplex uses this project's Decision Wiki. Before your first edit or deletion in each module this session you must receive every governing decision, full rationale and reversal conditions. Review each held result and retry for any remaining context.",
          "Use list_modules, read_module and read_decision to consult the wiki. Use record_decision to append an authorized decision or supersede one. update_preamble edits the module introduction. Gated modules require a decision before Stop.",
          "Use decision-wiki:<module> as a contract reference for governing decisions your work depends on. Report relevant changes with recordWorkChange and discuss impacts in the affected task's channel.",
          moduleTable(repo),
        ].join("\n");
      }
      if (event === "stop" && result?.decision === "block") {
        result.reason = "Use the Unicomplex wiki tool record_decision for the modules below.\n" + result.reason;
      }
      return result;
    },
    list() {
      return names.map(module => ({ module, contractRef: contract(module), ...repo.config.modules[module] }));
    },
    read(module) {
      const { ledger, revision, parsed } = page(repo, module);
      return { module, revision, contractRef: contract(module), preamble: parsed.preamble,
        context: renderContext(repo, ledger, [module]) };
    },
    decision(id) {
      const ledger = loadContextLedger(repo);
      const record = ledger.byId.get(id);
      if (!record) throw new Error("Unknown decision " + id);
      const { raw, ...fields } = record;
      return { ...fields, supersededBy: ledger.supersededBy.get(id) };
    },
    record(input) {
      return write(project.file, repo, () => {
        validatePaths(source, repo);
        const before = loadContextLedger(repo);
        if (input.modules.some(m => m !== "*" && !names.includes(m))) throw new Error("Unknown module");
        const previous = before.byId.get(input.supersedes);
        const record = writeDecision(repo, input, new Date());
        try {
          const pages = generate(repo);
          const saved = loadContextLedger(repo).byId.get(record.id);
          if (saved?.raw !== record.raw) throw new Error("The saved decision did not match the submitted entry.");
          const affected = new Set([...record.modules, ...(previous?.modules ?? [])]);
          const modules = affected.has("*") ? names : [...affected];
          return { id: record.id, supersedes: record.supersedes, path: record.path, pages,
            contractRefs: modules.map(contract) };
        } catch (error) {
          throw new Error(record.id + " was appended. Inspect it before retrying. " + error.message);
        }
      });
    },
    curate({ module, revision, preamble }) {
      return write(project.file, repo, () => {
        validatePaths(source, repo);
        const current = page(repo, module);
        if (current.revision !== revision) throw new Error("The module changed. Read it again before editing.");
        if (/<!--\s*(BEGIN|END) GENERATED/.test(preamble)) throw new Error("Generated markers are reserved.");
        const { parsed, path } = current;
        const intro = preamble.trim() + "\n\n";
        const next = formatFrontmatter(parsed.frontmatter) + intro + parsed.body.slice(parsed.preamble.length);
        mkdirSync(repo.wikiDir, { recursive: true });
        const temp = path + "." + process.pid + ".tmp";
        writeFileSync(temp, next, { flag: "wx" });
        renameSync(temp, path);
        const saved = page(repo, module);
        if (saved.parsed.preamble !== intro) throw new Error("Preamble readback failed");
        return { module, revision: saved.revision, contractRef: contract(module) };
      });
    },
  };
}

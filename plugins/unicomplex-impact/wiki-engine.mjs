// Built with the same decision-wiki sources used by the standalone plugin.
// Only project data is loaded from the checkout. No project code is imported.
import { existsSync, lstatSync, mkdirSync, readFileSync, readdirSync } from "node:fs";
import { dirname, join, relative, sep } from "node:path";
import {
  CONFIG_RELATIVE_PATH, loadRepoAt, modulesForPath, formatFrontmatter, moduleTable, runHook, publishFile, withWriter,
  contentHash, loadContextLedger, writeDecision, generate, modulePagePath, parsePage,
  renderContext, renderModulePage,
} from "../../packages/decision-wiki/src/index.ts";

import { review } from "../../src/memory/review-gate.ts";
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

// History needs the same mapping semantics but never a decision body.
export function mapping(tree, root, paths) {
  const source = existsSync(join(tree, CONFIG_RELATIVE_PATH)) ? tree : root;
  if (!existsSync(join(source, CONFIG_RELATIVE_PATH))) return;
  checkPath(source, join(source, CONFIG_RELATIVE_PATH));
  const repo = { ...loadRepoAt(source), root: tree };
  return { revision: contentHash(JSON.stringify(repo.config)), source,
    matches: paths.map(path => modulesForPath(repo, path)) };
}

export function open(project, source) {
  checkPath(source, join(source, CONFIG_RELATIVE_PATH));
  const repo = { ...loadRepoAt(source), root: project.worktree };
  validatePaths(source, repo);
  const names = Object.keys(repo.config.modules);
  return {
    hook(event, input, host) {
      const route = review(project, host, input);
      if (route) input = { ...input, agent_id: route.scope };
      const now = new Date();
      if (event === "post-compact") {
        runHook("session-start", { ...input, session_start_kind: "compact" }, now, repo);
        return;
      }
      const result = runHook(event, input, now, repo, route?.pending);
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
      return withWriter(repo, () => {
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
      return withWriter(repo, () => {
        validatePaths(source, repo);
        const current = page(repo, module);
        if (current.revision !== revision) throw new Error("The module changed. Read it again before editing.");
        if (/<!--\s*(BEGIN|END) GENERATED/.test(preamble)) throw new Error("Generated markers are reserved.");
        const { parsed, path } = current;
        const intro = preamble.trim() + "\n\n";
        const next = formatFrontmatter(parsed.frontmatter) + intro + parsed.body.slice(parsed.preamble.length);
        mkdirSync(repo.wikiDir, { recursive: true });
        publishFile(path, next);
        const saved = page(repo, module);
        if (saved.parsed.preamble !== intro) throw new Error("Preamble readback failed");
        return { module, revision: saved.revision, contractRef: contract(module) };
      });
    },
  };
}

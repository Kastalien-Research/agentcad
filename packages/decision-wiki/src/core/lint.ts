import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import type { Repo } from './config.ts';
import { GLOBAL_MODULE, LedgerError, contentHash, loadLedger, readIndex } from './ledger.ts';
import type { Ledger } from './ledger.ts';
import { BEGIN_MARKER, END_MARKER, INDEX_PAGE, MODULE_BLOCKS, SCHEMA_PAGE, parsePage } from './render.ts';

export type Severity = 'error' | 'warning';

export interface LintFinding {
  severity: Severity;
  rule: string;
  file: string;
  message: string;
}

export interface LintResult {
  findings: LintFinding[];
  /** True when the run should exit non-zero for the given strictness. */
  failed: boolean;
}

/** Rules that stay warnings even under --strict. */
export const ADVISORY_RULES = new Set(['uncited-assertion']);

const LINK_RE = /\[\[([^\]\n]+)\]\]/g;
const CITE_RE = /\[(D-\d{4})\]/g;
const ASSERTION_RE = /^(We decided|Always|Never|Must)\b/;

export function lint(repo: Repo, strict: boolean = false): LintResult {
  const findings: LintFinding[] = [];
  const err = (rule: string, file: string, message: string) => findings.push({ severity: 'error', rule, file, message });
  const warn = (rule: string, file: string, message: string) => findings.push({ severity: 'warning', rule, file, message });

  const wikiRel = repo.config.paths.wikiDir;
  let ledger: Ledger | null = null;
  try {
    ledger = loadLedger(repo);
  } catch (e) {
    if (e instanceof LedgerError || e instanceof Error) err('ledger-parse', repo.config.paths.decisionsDir, `${e.message}; fix the record's frontmatter and sections (see ${wikiRel}/SCHEMA.md) or move the file out of the ledger directory`);
    else throw e;
  }

  const knownIds = new Set(ledger ? ledger.records.map((r) => r.id) : []);

  if (ledger) {
    // ledger-index: record content hash differs from index
    const index = readIndex(repo);
    for (const r of ledger.records) {
      const h = contentHash(r.raw);
      if (index[r.id] === undefined) err('ledger-index', r.path, `record ${r.id} is not in .index.json (run generate)`);
      else if (index[r.id] !== h) err('ledger-index', r.path, `record ${r.id} content hash ${h} differs from indexed ${index[r.id]}; records are append-only: revert the edit (git checkout ${r.path}) and record a superseding decision with /decision-wiki:decide --supersedes ${r.id}, or if the edit was deliberate set "${r.id}": "${h}" in ${repo.config.paths.decisionsDir}/.index.json`);
    }
    // supersedes-unknown
    for (const r of ledger.records) {
      if (r.supersedes && !knownIds.has(r.supersedes)) err('supersedes-unknown', r.path, `${r.id} supersedes unknown id ${r.supersedes}; point supersedes at an existing id or remove the field`);
    }
    // unmapped-decision (warning; error under --strict)
    for (const r of ledger.records) {
      const mapped = r.modules.some((m) => m === GLOBAL_MODULE || repo.config.modules[m] !== undefined);
      if (!mapped) warn('unmapped-decision', r.path, `${r.id} maps to no configured module (${r.modules.join(', ')}) and is reachable only via the ledger; add one of those modules to .claude/decision-wiki.json or record a superseding decision mapped to a current module`);
    }
    // gated-empty (warning; error under --strict)
    for (const [name, mod] of Object.entries(repo.config.modules)) {
      if (mod.gate && !ledger.records.some((r) => r.modules.includes(name))) {
        warn('gated-empty', `${wikiRel}/${name}.md`, `gated module "${name}" has zero decisions; record one with /decision-wiki:decide --module ${name} or set "gate": false in .claude/decision-wiki.json`);
      }
    }
  }

  // pages
  const pageFiles = existsSync(repo.wikiDir) ? readdirSync(repo.wikiDir).filter((n) => n.endsWith('.md')) : [];
  const modulePages = new Set(pageFiles.filter((n) => n !== INDEX_PAGE && n !== SCHEMA_PAGE).map((n) => n.slice(0, -3)));
  for (const name of Object.keys(repo.config.modules)) {
    if (!modulePages.has(name)) err('page-missing', `${wikiRel}/${name}.md`, `module "${name}" is in config but has no page (run generate)`);
  }
  for (const name of modulePages) {
    if (!repo.config.modules[name]) err('page-orphan', `${wikiRel}/${name}.md`, `page exists for module "${name}" which is not in config; remove ${wikiRel}/${name}.md or add module ${name} to .claude/decision-wiki.json`);
  }

  for (const fileName of pageFiles) {
    if (fileName === SCHEMA_PAGE) continue;
    const rel = `${wikiRel}/${fileName}`;
    const text = readFileSync(join(repo.wikiDir, fileName), 'utf8');
    const page = parsePage(text);

    // links and citations over the whole page
    for (const m of text.matchAll(LINK_RE)) {
      if (!repo.config.modules[m[1]]) err('link-unknown', rel, `[[${m[1]}]] links to a module not in config; fix the link to one of ${Object.keys(repo.config.modules).join(', ') || '(no modules)'} or add module ${m[1]} to .claude/decision-wiki.json`);
    }
    for (const m of text.matchAll(CITE_RE)) {
      if (!knownIds.has(m[1])) err('cite-unknown', rel, `[${m[1]}] cites an unknown decision id; fix the id to one in ${repo.config.paths.decisionsDir}/ or remove the citation`);
    }

    // marker text inside the preamble
    if (page.preamble.includes(BEGIN_MARKER) || page.preamble.includes(END_MARKER)) {
      err('marker-in-preamble', rel, `preamble contains generated-block marker text; remove the literal "${BEGIN_MARKER}" / "${END_MARKER}" text from the prose (write it as \`BEGIN GENERATED\` if you must mention it)`);
    }

    // generated block hashes
    const expectedBlocks = fileName === INDEX_PAGE ? ['index'] : [...MODULE_BLOCKS];
    const hashes = page.frontmatter.generated_hashes;
    const hashMap: Record<string, string> =
      hashes && typeof hashes === 'object' && !Array.isArray(hashes)
        ? Object.fromEntries(Object.entries(hashes).map(([k, v]) => [k, String(v)]))
        : {};
    for (const name of expectedBlocks) {
      const inner = page.blocks.get(name);
      if (inner === undefined) {
        err('block-missing', rel, `generated block "${name}" is missing (run generate)`);
        continue;
      }
      const actual = contentHash(inner);
      if (hashMap[name] === undefined) err('block-hash', rel, `no frontmatter hash for block "${name}" (run generate)`);
      else if (hashMap[name] !== actual) err('block-hash', rel, `block "${name}" hash ${actual} differs from frontmatter ${hashMap[name]}; the block was edited by hand (run generate)`);
    }

    // uncited assertions in the preamble (advisory)
    page.preamble.split('\n').forEach((line, i) => {
      if (ASSERTION_RE.test(line.trim()) && !/\[D-\d{4}\]/.test(line)) {
        warn('uncited-assertion', rel, `line ${i + 2 + frontmatterLines(text)}: "${line.trim().slice(0, 60)}" carries no [D-NNNN] citation; cite the decision that backs it or reword it as description rather than rule`);
      }
    });
  }

  const failed = findings.some((f) => f.severity === 'error' || (strict && !ADVISORY_RULES.has(f.rule)));
  return { findings, failed };
}

function frontmatterLines(text: string): number {
  if (!text.startsWith('---\n')) return 0;
  const end = text.indexOf('\n---\n', 3);
  return end === -1 ? 0 : text.slice(0, end + 5).split('\n').length - 1;
}

export function formatFinding(f: LintFinding, strict: boolean): string {
  const sev = f.severity === 'warning' && strict && !ADVISORY_RULES.has(f.rule) ? 'error' : f.severity;
  return `${sev}: ${f.rule}: ${f.file}: ${f.message}`;
}

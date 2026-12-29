// Who imports the file being edited. The decision page says what a module is for; this says
// what else leans on the specific file, so "everything relevant that code touches" reaches the
// model with the page. Deliberately shallow: relative import specifiers in JS/TS-family files
// under mapped modules, resolved by path with the usual extension and index conventions.

import { readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, extname, join, relative, resolve, sep } from 'node:path';
import type { Repo } from './config.ts';
import { modulesForPath } from './modules.ts';

export interface Importer {
  /** Repo-relative path of the importing file. */
  file: string;
  /** Modules the importing file belongs to (may be empty for a mapped-but-unmodular file). */
  modules: string[];
}

const SOURCE_EXT = new Set(['.ts', '.tsx', '.mts', '.cts', '.js', '.jsx', '.mjs', '.cjs']);
const SKIP_DIRS = new Set(['node_modules', '.git', 'dist', 'build', 'coverage']);
const SPEC_RE = /(?:from\s+|import\s*\(?\s*|require\s*\(\s*)['"]([^'"\n]+)['"]/g;
const MAX_FILES = 5000;

function stripExt(p: string): string {
  const e = extname(p);
  const base = SOURCE_EXT.has(e) ? p.slice(0, -e.length) : p;
  return base.endsWith(`${sep}index`) ? base.slice(0, -6) : base;
}

function* walk(root: string, dir: string, budget: { left: number }): Generator<string> {
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch {
    return;
  }
  for (const name of names) {
    if (budget.left <= 0) return;
    if (SKIP_DIRS.has(name) || name.startsWith('.')) continue;
    const p = join(dir, name);
    let st;
    try {
      st = statSync(p);
    } catch {
      continue;
    }
    if (st.isDirectory()) yield* walk(root, p, budget);
    else if (SOURCE_EXT.has(extname(name))) {
      budget.left--;
      yield p;
    }
  }
}

/**
 * Files under the repo (within the file budget) whose relative imports resolve to `rel`.
 * Only files that belong to at least one configured module are considered, so the answer is
 * phrased in the same vocabulary as the decision pages.
 */
export function importersOf(repo: Repo, rel: string): Importer[] {
  const target = stripExt(resolve(repo.root, rel));
  const out: Importer[] = [];
  for (const abs of walk(repo.root, repo.root, { left: MAX_FILES })) {
    const importerRel = relative(repo.root, abs).split(sep).join('/');
    if (importerRel === rel) continue;
    const modules = modulesForPath(repo, importerRel);
    if (modules.length === 0) continue;
    let text: string;
    try {
      text = readFileSync(abs, 'utf8');
    } catch {
      continue;
    }
    for (const m of text.matchAll(SPEC_RE)) {
      const spec = m[1];
      if (!spec.startsWith('.')) continue;
      if (stripExt(resolve(dirname(abs), spec)) === target) {
        out.push({ file: importerRel, modules });
        break;
      }
    }
  }
  out.sort((a, b) => a.file.localeCompare(b.file));
  return out;
}

/** One markdown line for the injection, or empty when nothing imports the file. */
export function formatImporters(rel: string, importers: Importer[], limit = 12): string {
  if (importers.length === 0) return '';
  const shown = importers.slice(0, limit).map((i) => `${i.file}${i.modules.length ? ` ([[${i.modules.join(']], [[')}]])` : ''}`);
  const more = importers.length > limit ? `, and ${importers.length - limit} more` : '';
  return `**Imported by** (${rel} is used here; check these before changing its behavior): ${shown.join(', ')}${more}`;
}

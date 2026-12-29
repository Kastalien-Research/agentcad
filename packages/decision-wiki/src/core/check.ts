import { execFileSync } from 'node:child_process';
import type { Repo } from './config.ts';
import { GLOBAL_MODULE, parseRecord } from './ledger.ts';
import { gatedModules, modulesForPath, modulesForPaths } from './modules.ts';

/** The part of a decision record that coverage needs. */
export interface AddedDecision {
  id: string;
  modules: string[];
}

export interface CheckResult {
  ok: boolean;
  /** All modules that changed. */
  changed: string[];
  /** Gated modules that changed. */
  gatedChanged: string[];
  /** Gated changed modules with no new decision mapped to them (or to `*`). */
  uncovered: string[];
  /** Changed files per uncovered module. */
  uncoveredFiles: Record<string, string[]>;
  /** New decisions considered. */
  decisionsAdded: AddedDecision[];
}

export function covers(d: AddedDecision, module: string): boolean {
  return d.modules.includes(GLOBAL_MODULE) || d.modules.includes(module);
}

/**
 * Pure core, per module: every gated module that changed must have a new decision whose
 * modules include it or `*`. Ungated modules never fail. A decision mapped only to an
 * unrelated module does not cover a change. Changed files are repo-relative paths.
 */
export function check(repo: Repo, changedFiles: Iterable<string>, added: Iterable<AddedDecision>): CheckResult {
  const files = [...changedFiles];
  const decisionsAdded = [...added];
  const changed = modulesForPaths(repo, files);
  const gatedChanged = gatedModules(repo, changed);
  const uncovered = gatedChanged.filter((m) => !decisionsAdded.some((d) => covers(d, m)));
  const uncoveredFiles: Record<string, string[]> = {};
  for (const m of uncovered) uncoveredFiles[m] = files.filter((f) => modulesForPath(repo, f).includes(m));
  return { ok: uncovered.length === 0, changed, gatedChanged, uncovered, uncoveredFiles, decisionsAdded };
}

function gitLines(repo: Repo, args: string[]): string[] {
  const out = execFileSync('git', args, { cwd: repo.root, encoding: 'utf8' });
  return out.split('\n').map((l) => l.trim()).filter((l) => l !== '');
}

function isRecordPath(repo: Repo, rel: string): boolean {
  const d = repo.config.paths.decisionsDir;
  return rel.startsWith(d + '/') && /\/D-\d{4}\.md$/.test(rel);
}

/** CI form: diff base..head via git; added records are read from `head` so the check is about the range, not the worktree. */
export function checkRange(repo: Repo, base: string, head: string): CheckResult {
  const range = `${base}..${head}`;
  const changed = gitLines(repo, ['diff', '--name-only', range]);
  const addedPaths = gitLines(repo, ['diff', '--name-only', '--diff-filter=A', range]).filter((p) => isRecordPath(repo, p));
  const added: AddedDecision[] = [];
  for (const p of addedPaths) {
    const raw = execFileSync('git', ['show', `${head}:${p}`], { cwd: repo.root, encoding: 'utf8' });
    const rec = parseRecord(raw, p);
    added.push({ id: rec.id, modules: rec.modules });
  }
  return check(repo, changed, added);
}

/** Per-module remedy lines used by both the CLI check and the Stop hook. */
export function formatUncovered(result: CheckResult): string {
  return result.uncovered
    .map((m) => {
      const files = result.uncoveredFiles[m] ?? [];
      return `- ${m}: ${files.length === 0 ? '(no files listed)' : files.join(', ')}\n  record with: /decision-wiki:decide --module ${m}`;
    })
    .join('\n');
}

export function formatCheck(result: CheckResult): string {
  if (result.ok) {
    if (result.gatedChanged.length === 0) return 'ok: no gated module changed';
    const ids = result.decisionsAdded.map((d) => d.id).join(', ');
    return `ok: gated module(s) ${result.gatedChanged.join(', ')} changed and covered by ${ids}`;
  }
  return `fail: gated module(s) ${result.uncovered.join(', ')} changed with no decision record mapped to them\n${formatUncovered(result)}`;
}

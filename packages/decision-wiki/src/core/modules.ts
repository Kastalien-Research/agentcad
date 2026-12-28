import { isAbsolute, matchesGlob, relative, resolve, sep } from 'node:path';
import type { Repo } from './config.ts';

/** Normalise a path to a repo-relative, forward-slash form; null when outside the repo. */
export function toRepoRelative(repo: Repo, filePath: string, cwd?: string): string | null {
  const abs = isAbsolute(filePath) ? filePath : resolve(cwd ?? repo.root, filePath);
  const rel = relative(repo.root, abs);
  if (rel === '' || rel === '..' || rel.startsWith('..' + sep) || isAbsolute(rel)) return null;
  return rel.split(sep).join('/');
}

function isUnder(rel: string, dir: string): boolean {
  return rel === dir || rel.startsWith(dir + '/');
}

/** Paths the plugin owns; edits there never trigger module logic. */
export function isSelfPath(repo: Repo, rel: string): boolean {
  const { decisionsDir, wikiDir, stateDir } = repo.config.paths;
  return isUnder(rel, decisionsDir) || isUnder(rel, wikiDir) || isUnder(rel, stateDir);
}

/** Module names whose globs match the repo-relative path, in config order. Self paths match nothing. */
export function modulesForPath(repo: Repo, rel: string): string[] {
  if (isSelfPath(repo, rel)) return [];
  const out: string[] = [];
  for (const [name, mod] of Object.entries(repo.config.modules)) {
    if (mod.globs.some((g) => matchesGlob(rel, g))) out.push(name);
  }
  return out;
}

/** Resolve a set of repo-relative paths to the modules they touch, preserving config order. */
export function modulesForPaths(repo: Repo, rels: Iterable<string>): string[] {
  const seen = new Set<string>();
  for (const rel of rels) for (const m of modulesForPath(repo, rel)) seen.add(m);
  return Object.keys(repo.config.modules).filter((m) => seen.has(m));
}

export function gatedModules(repo: Repo, names: Iterable<string>): string[] {
  return [...names].filter((n) => repo.config.modules[n]?.gate === true);
}

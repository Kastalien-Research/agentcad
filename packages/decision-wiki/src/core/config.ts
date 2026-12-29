import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';

export const CONFIG_RELATIVE_PATH = '.claude/decision-wiki.json';
export const MODULE_NAME_PATTERN = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

export interface ModuleConfig {
  globs: string[];
  why: string;
  gate: boolean;
}

export interface Config {
  version: 1;
  paths: { decisionsDir: string; wikiDir: string; stateDir: string };
  modules: Record<string, ModuleConfig>;
}

export interface Repo {
  root: string;
  configPath: string;
  decisionsDir: string;
  wikiDir: string;
  stateDir: string;
  config: Config;
}

export const DEFAULT_PATHS = {
  decisionsDir: 'decisions',
  wikiDir: 'docs/wiki',
  stateDir: '.claude/state/decision-wiki',
} as const;

export class ConfigError extends Error {}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function relPath(name: string, value: unknown, fallback: string): string {
  if (value === undefined) return fallback;
  if (typeof value !== 'string' || value.trim() === '') {
    throw new ConfigError(`paths.${name} must be a non-empty string`);
  }
  const v = value.replace(/\\/g, '/').replace(/\/+$/, '');
  if (v.startsWith('/') || v.startsWith('../') || v === '..' || v.includes('/../')) {
    throw new ConfigError(`paths.${name} must be a relative path inside the repo`);
  }
  return v;
}

export function validateConfig(raw: unknown): Config {
  if (!isPlainObject(raw)) throw new ConfigError('config must be a JSON object');
  if (raw.version !== 1) throw new ConfigError(`unsupported config version: ${String(raw.version)} (expected 1)`);

  const rawPaths = raw.paths === undefined ? {} : raw.paths;
  if (!isPlainObject(rawPaths)) throw new ConfigError('paths must be an object');
  const paths = {
    decisionsDir: relPath('decisionsDir', rawPaths.decisionsDir, DEFAULT_PATHS.decisionsDir),
    wikiDir: relPath('wikiDir', rawPaths.wikiDir, DEFAULT_PATHS.wikiDir),
    stateDir: relPath('stateDir', rawPaths.stateDir, DEFAULT_PATHS.stateDir),
  };

  // Older project configs may still contain budgets. No size setting can omit a governing record.
  if (!isPlainObject(raw.modules)) throw new ConfigError('modules must be an object');
  const modules: Record<string, ModuleConfig> = {};
  for (const [name, value] of Object.entries(raw.modules)) {
    if (!MODULE_NAME_PATTERN.test(name)) {
      throw new ConfigError(`module name "${name}" does not match ${MODULE_NAME_PATTERN.source}`);
    }
    if (!isPlainObject(value)) throw new ConfigError(`module "${name}" must be an object`);
    const globs = value.globs;
    if (!Array.isArray(globs) || globs.length === 0 || !globs.every((g) => typeof g === 'string' && g.trim() !== '')) {
      throw new ConfigError(`module "${name}": globs must be a non-empty array of strings`);
    }
    const why = value.why === undefined ? '' : value.why;
    if (typeof why !== 'string') throw new ConfigError(`module "${name}": why must be a string`);
    const gate = value.gate === undefined ? false : value.gate;
    if (typeof gate !== 'boolean') throw new ConfigError(`module "${name}": gate must be a boolean`);
    modules[name] = { globs: globs.map((g) => g.replace(/\\/g, '/')), why, gate };
  }

  return { version: 1, paths, modules };
}

/** Walk up from `start` looking for the config file; returns the repo root or null. */
export function findRepoRoot(start: string): string | null {
  let dir = resolve(start);
  for (;;) {
    if (existsSync(join(dir, CONFIG_RELATIVE_PATH))) return dir;
    const parent = dirname(dir);
    if (parent === dir) return null;
    dir = parent;
  }
}

export function loadRepoAt(root: string): Repo {
  const configPath = join(root, CONFIG_RELATIVE_PATH);
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(configPath, 'utf8'));
  } catch (err) {
    throw new ConfigError(`cannot read ${CONFIG_RELATIVE_PATH}: ${(err as Error).message}`);
  }
  const config = validateConfig(raw);
  return {
    root,
    configPath,
    decisionsDir: join(root, config.paths.decisionsDir),
    wikiDir: join(root, config.paths.wikiDir),
    stateDir: join(root, config.paths.stateDir),
    config,
  };
}

/** Find and load the repo containing `start`; throws ConfigError when none is found. */
export function loadRepo(start: string): Repo {
  const root = findRepoRoot(start);
  if (!root) throw new ConfigError(`no ${CONFIG_RELATIVE_PATH} found in ${start} or any parent (run init)`);
  return loadRepoAt(root);
}

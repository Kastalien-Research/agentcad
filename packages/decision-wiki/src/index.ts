/** Versioned, dependency-free interface shared by both distributions. */
export const engineVersion = 1;
export { CONFIG_RELATIVE_PATH, loadRepoAt, validateConfig } from './core/config.ts';
export { formatFrontmatter } from './core/frontmatter.ts';
export { moduleTable, runHook } from './core/hooks.ts';
export { contentHash, loadContextLedger, writeDecision } from './core/ledger.ts';
export { modulesForPath, modulesForPaths } from './core/modules.ts';
export { generate, modulePagePath, parsePage, renderContext, renderModulePage } from './core/render.ts';
export { publishFile, withWriter } from './core/writer.ts';

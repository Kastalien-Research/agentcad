// The only import surface shared by Unicomplex and the standalone distribution.
export const engineVersion = 1;
export { CONFIG_RELATIVE_PATH, loadRepoAt } from './core/config.ts';
export { formatFrontmatter } from './core/frontmatter.ts';
export { moduleTable, runHook } from './core/hooks.ts';
export { contentHash, loadContextLedger, writeDecision } from './core/ledger.ts';
export { modulesForPath, modulesForPaths } from './core/modules.ts';
export { generate, modulePagePath, parsePage, renderContext, renderModulePage } from './core/render.ts';
export { changePaths } from './core/targets.ts';
export { withLedgerWrite } from './core/write.ts';

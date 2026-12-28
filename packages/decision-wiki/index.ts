// Bundled integration contract. The standalone CLI uses the same core.
export const engineVersion = 1;
export { CONFIG_RELATIVE_PATH, loadRepoAt } from './src/core/config.ts';
export { formatFrontmatter } from './src/core/frontmatter.ts';
export { moduleTable, runHook } from './src/core/hooks.ts';
export { contentHash, loadContextLedger, withLedgerLock, appendLocked } from './src/core/ledger.ts';
export { modulesForPath, toRepoRelative } from './src/core/modules.ts';
export { generate, modulePagePath, parsePage, renderContext, renderModulePage } from './src/core/render.ts';

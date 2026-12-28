// Standalone and bundled clients share the version 1 interface and delivery rules.
export const engineVersion = 1;
export { CONFIG_RELATIVE_PATH, loadRepoAt } from './src/core/config.ts';
export { formatFrontmatter } from './src/core/frontmatter.ts';
export { moduleTable, runHook } from './src/core/hooks.ts';
export { contentHash, loadContextLedger, writeDecision } from './src/core/ledger.ts';
export { generate, modulePagePath, parsePage, renderContext, renderModulePage } from './src/core/render.ts';
export { modulesForPath } from './src/core/modules.ts';
export { withLedgerWrite } from './src/core/publication.ts';

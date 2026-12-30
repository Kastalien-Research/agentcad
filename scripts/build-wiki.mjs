// Plugin installs copy a directory without the Hub's node_modules. Package the
// local Decision Wiki engine once for both hosts and keep the SDK off the hook path.
import { build } from "esbuild";
import { copyFileSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const plugin = join(root, "plugins/unicomplex-impact");
const outdir = join(plugin, "dist");
await build({
  entryPoints: [join(plugin, "wiki-engine.mjs"), join(plugin, "wiki-server.mjs")],
  outdir,
  bundle: true,
  platform: "node",
  target: "node22",
  format: "cjs",
  outExtension: { ".js": ".cjs" },
  legalComments: "linked",
});
await build({
  entryPoints: [join(root, "scripts/enforcement/reviewer.mjs")],
  outfile: join(outdir, "reviewer.mjs"), bundle: true, platform: "node", target: "node22",
  format: "esm", legalComments: "linked",
});
copyFileSync(join(root, "packages/decision-wiki/LICENSE"), join(outdir, "decision-wiki.LICENSE"));

// Codex resolves relative MCP cwd against the plugin and does not interpolate
// plugin variables in args. Preserve the session cwd, which identifies the
// project, and bind the script path at setup time.
const config = JSON.parse(readFileSync(join(plugin, ".mcp.json"), "utf8"));
const wiki = config.mcpServers["unicomplex-wiki"];
wiki.args[0] = join(plugin, "wiki.mjs");
wiki.env_vars = ["UNICOMPLEX_STATE_DIR", "AGENTCAD_STATE_DIR", "XDG_STATE_HOME"];
writeFileSync(join(outdir, "codex-mcp.json"), JSON.stringify(config, null, 2) + "\n");

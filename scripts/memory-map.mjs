// Local resolver for the trusted observer. Never opens module pages or decisions.
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { createRequire } from "node:module";
import { projectLocation } from "../plugins/unicomplex-impact/project.mjs";

const project = projectLocation(process.cwd());
const configured = path => existsSync(join(path, ".claude/decision-wiki.json"));
const source = configured(project.worktree) ? project.worktree : project.root;
const paths = JSON.parse(readFileSync(0, "utf8"));
if (!configured(source)) {
  console.log(JSON.stringify({ revision: "unmapped", targets: paths.map(path => ({ path, modules: [] })) }));
} else {
  const { open } = createRequire(import.meta.url)("../plugins/unicomplex-impact/dist/wiki-engine.cjs");
  console.log(JSON.stringify(open(project, source).mapping(paths)));
}

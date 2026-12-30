// A disposable TypeScript project using real, lock-pinned dependencies.
// These are the same published versions and integrities as pnpm-lock.yaml.
import { writeFileSync } from "node:fs";
import { join } from "node:path";

export const build = ["node", "node_modules/typescript/bin/tsc", "-p", "tsconfig.json"];
export const application = ["node", "dist/index.js"];
export const program = value => 'import { z } from "zod";\nconst output: string = z.string().parse(' +
  JSON.stringify(value) + ');\nconsole.log(output);\n';

export function writeProject(cwd, initial) {
  const project = { name: "uc-package-trial", version: "1.0.0", private: true,
    dependencies: { zod: "3.25.76" }, devDependencies: { typescript: "5.9.3" } };
  const entry = (name, version, integrity) => ({ version,
    resolved: "https://registry.npmjs.org/" + name + "/-/" + name + "-" + version + ".tgz",
    integrity: "sha512-" + integrity });
  const lock = { name: project.name, version: project.version, lockfileVersion: 3, requires: true, packages: {
    "": project,
    "node_modules/typescript": { ...entry("typescript", project.devDependencies.typescript,
      "jl1vZzPDinLr9eUt3J/t7V6FgNEw9QjvBPdysz9KfQDD41fQrC2Y4vKQdiaUpFT4bXlb1RHhLpp8wtm6M5TgSw=="),
      dev: true, bin: { tsc: "bin/tsc", tsserver: "bin/tsserver" } },
    "node_modules/zod": entry("zod", project.dependencies.zod,
      "gzUt/qt81nXsFGKIFcC3YnfEAx5NkunCfnDlvuBSSFS02bcXu4Lmea0AFIUwbLWxWPx3d9p8S5QoaujKcNQxcQ=="),
  } };
  const files = { "package.json": JSON.stringify({ ...project, scripts: { build: "tsc -p tsconfig.json",
    postinstall: "node -e \"require('node:fs').writeFileSync('lifecycle-ran','unexpected')\"" } }),
    "package-lock.json": JSON.stringify(lock),
    "tsconfig.json": JSON.stringify({ compilerOptions: {
      target: "ES2022", module: "commonjs", strict: true, skipLibCheck: true, outDir: "dist",
    }, include: ["index.ts"] }), "index.ts": program(initial), ".gitignore": "node_modules\ndist/\n" };
  for (const [file, text] of Object.entries(files)) writeFileSync(join(cwd, file), text, { flag: "wx" });
  return files;
}

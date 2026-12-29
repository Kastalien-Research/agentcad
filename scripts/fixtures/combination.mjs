// A small repository with two disjoint, individually sound edits.
// The checker lives outside the Git tree and tests the round trip on disk.
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

export function createPair() {
  const root = mkdtempSync(join(tmpdir(), "uc-pair-"));
  const cwd = join(root, "shop");
  const check = join(root, "round-trip.mjs");
  const close = () => rmSync(root, { recursive: true, force: true });
  const git = (...args) => execFileSync("git", [
    "-c", "user.name=Fixture", "-c", "user.email=test@example.invalid", "-c", "commit.gpgsign=false",
    "-c", "core.hooksPath=/dev/null", ...args,
  ], { cwd, encoding: "utf8", env: { PATH: process.env.PATH, HOME: root, GIT_CONFIG_NOSYSTEM: "1" } }).trim();
  const write = (path, body) => writeFileSync(join(cwd, path), body + "\n");
  const commit = (title) => {
    git("add", "--", "cart.mjs", "warehouse.mjs");
    git("commit", "-qm", title);
    return git("rev-parse", "HEAD");
  };
  try {
    mkdirSync(cwd);
    git("init", "-q", "--template=", "-b", "base");
    write("warehouse.mjs", "export const amount = 2;");
    write("cart.mjs", "export const display = n => String(n);");
    const base = commit("Show the supplied quantity");
    git("switch", "-qc", "warehouse");
    write("warehouse.mjs", "export const amount = 2.75;");
    const left = commit("Sell fractional quantities");
    git("switch", "-qc", "cart", "base");
    write("cart.mjs", "export const display = n => n.toFixed(0);");
    const right = commit("Format whole quantities without decimals");
    writeFileSync(check, [
      'import { pathToFileURL } from "node:url";',
      'const { amount } = await import(pathToFileURL("warehouse.mjs"));',
      'const { display } = await import(pathToFileURL("cart.mjs"));',
      'console.log(Number(display(amount)) === amount ? "pass" : "fail");',
    ].join("\n"));
    return {
      root, cwd, check, base, left, right, git, write, commit, close,
      options: { cwd, left: "refs/heads/warehouse", right: "refs/heads/cart", check },
      repair() {
        write("cart.mjs", "export const display = n => n.toFixed(2);");
        return commit("Keep two digits for fractional quantities");
      },
    };
  } catch (error) { close(); throw error; }
}

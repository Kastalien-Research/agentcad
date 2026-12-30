import { pathToFileURL } from "node:url";
import { findHostCodex } from "../plugins/unicomplex-impact/host-codex.mjs";
export { findHostCodex };

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  const bin = findHostCodex();
  if (!bin && process.env.CODEX_BIN) {
    console.error("CODEX_BIN does not identify an executable:", process.env.CODEX_BIN);
    process.exitCode = 1;
  } else if (bin) console.log(bin);
}

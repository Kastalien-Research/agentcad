import assert from "node:assert/strict";
import { mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";

// As with the managed Codex worker, trust only the hashes Codex computed
// for the exact session handlers from this checkout. Discover twice in an
// empty temporary home without an account, then run with the signed-in CLI.
const toml = value => Array.isArray(value) ? "[" + value.map(toml).join(",") + "]" :
  value && typeof value === "object" ? "{" + Object.entries(value)
    .map(([k, v]) => JSON.stringify(k) + "=" + toml(v)).join(",") + "}" : JSON.stringify(value);

export async function hookFlags({ plugin, codex, cwd, root, launch, stop }) {
  const { hooks } = JSON.parse(readFileSync(join(plugin, "codex-hooks.json"), "utf8")
    .replaceAll("$" + "{PLUGIN_ROOT}", plugin));
  const expected = Object.entries(hooks).flatMap(([event, groups]) => groups.flatMap(g =>
    g.hooks.map(h => ({ ...h, matcher: g.matcher, eventName: event[0].toLowerCase() + event.slice(1) }))));
  const flags = Object.entries(hooks).flatMap(([event, groups]) => ["-c", "hooks." + event + "=" + toml(groups)]);
  const home = join(root, "discovery");
  mkdirSync(home, { mode: 0o700 });
  for (const trusted of [false, true]) {
    const child = launch(codex, ["app-server", "--stdio", ...flags], { ...process.env, CODEX_HOME: home });
    const send = request => child.stdin.write(JSON.stringify(request) + "\n");
    const timer = setTimeout(() => child.kill(), 15000);
    let listed;
    try {
      send({ id: 1, method: "initialize", params: {
        clientInfo: { name: "unicomplex-handoff", version: "1" }, capabilities: { experimentalApi: true },
      } });
      for await (const line of createInterface({ input: child.stdout })) {
        const response = JSON.parse(line);
        if (response.error) throw new Error(response.error.message);
        if (response.id === 1) {
          send({ method: "initialized" });
          send({ id: 2, method: "hooks/list", params: { cwds: [cwd] } });
        } else if (response.id === 2) {
          listed = response.result.data[0];
          break;
        }
      }
    } finally { clearTimeout(timer); await stop(child); }
    assert.ok(listed && !listed.errors.length && !listed.warnings.length, "Hook inspection failed");
    assert.equal(listed.hooks.length, expected.length);
    for (const hook of expected) {
      const found = listed.hooks.find(h => h.command === hook.command && h.eventName === hook.eventName);
      assert.ok(found?.source === "sessionFlags" && found.enabled && found.handlerType === "command" &&
        (found.matcher ?? undefined) === hook.matcher && !!found.async === !!hook.async &&
        found.timeoutSec === hook.timeout && found.currentHash &&
        (hook.additionalContextLimit === undefined || found.additionalContextLimit === hook.additionalContextLimit) &&
        (!trusted || found.trustStatus === "trusted"), "Unverified " + hook.command);
    }
    if (!trusted) flags.push("-c", "hooks.state=" + toml(Object.fromEntries(
      listed.hooks.map(h => [h.key, { trusted_hash: h.currentHash }]))));
  }
  return flags;
}

import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";

export const SKILLS_EXTENSION = "io.modelcontextprotocol/skills";

// A single packaged file, independent of the caller's project and working directory.
// The manifest and resource always refer to the same snapshot until the Hub restarts.
const text = readFileSync(new URL("../../skills/impact-handoff/SKILL.md", import.meta.url), "utf8");
const uri = "skill://impact-handoff/SKILL.md";

// This skill uses exactly two plain, single-line fields. Fail on an unexpected
// header instead of silently dropping metadata from the advertised manifest.
const header = /^---\r?\nname: (impact-handoff)\r?\ndescription: ([^\r\n]+)\r?\n---\r?\n/.exec(text);
if (!header) throw new Error("Invalid impact-handoff SKILL.md frontmatter");
const [, name, description] = header;

export const impactHandoff = {
  uri,
  frontmatter: { name, description },
  resources: [{
    uri,
    digest: "sha256:" + createHash("sha256").update(text).digest("hex"),
    size: Buffer.byteLength(text),
  }],
};

export const impactResource = { uri, mimeType: "text/markdown", text };

const cache = { resultType: "complete", ttlMs: 0, cacheScope: "public" } as const;
export const skillList = { ...cache, skills: [impactHandoff] };
export const skillResult = { ...cache, skill: impactHandoff };

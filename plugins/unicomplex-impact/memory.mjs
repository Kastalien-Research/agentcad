// Optional, separately launched stdio server. Never enabled by standard setup.
import { createRequire } from "node:module";
import { connect } from "./memory-client.mjs";
import { projectLocation } from "./project.mjs";

const { serve } = createRequire(import.meta.url)("./dist/memory-server.cjs");
const { worktree } = projectLocation(process.cwd());
if (!process.env.UNICOMPLEX_MEMORY_PROFILE) throw new Error("Missing explicit project-memory binding.");
await serve(connect(process.env.UNICOMPLEX_MEMORY_PROFILE, worktree));

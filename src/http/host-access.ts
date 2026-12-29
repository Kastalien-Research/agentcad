import { randomBytes, timingSafeEqual } from "node:crypto";
import { readFileSync } from "node:fs";
import type { RequestHandler } from "express";

/** The general-purpose Hub accepts only the host key. Workers use a separate
 * bridge with a narrower, short-lived credential. */
export function requireHostToken(path: string): RequestHandler {
  const token = readFileSync(path, "utf8").trim();
  if (!/^[a-f0-9]{64}$/.test(token)) throw new Error("Invalid Unicomplex host credential");
  const expected = Buffer.from("Bearer " + token);
  // Browsers can reuse HTTP Basic auth for the dashboard's same-origin
  // fetches and EventSource. Keep this separate from the host bearer key.
  const viewers = new Map<string, number>();
  return (req, res, next) => {
    if (req.method === "GET" && req.path === "/health") return next();
    const actual = Buffer.from(req.headers.authorization ?? "");
    if (actual.length === expected.length && timingSafeEqual(actual, expected)) {
      if (req.method === "POST" && req.path === "/dashboard/access") {
        const password = randomBytes(24).toString("base64url");
        const expires = Date.now() + 8 * 3600_000;
        const key = "Basic " + Buffer.from("viewer:" + password).toString("base64");
        if (viewers.size >= 32) viewers.delete(viewers.keys().next().value!);
        viewers.set(key, expires);
        res.set("Cache-Control", "no-store").json({ password, expires });
        return;
      }
      return next();
    }
    if (req.method === "GET" && /^\/(dashboard|events|hub\/workspaces(\/[^/]+\/snapshot)?)$/.test(req.path)) {
      if ((viewers.get(actual.toString()) ?? 0) > Date.now()) return next();
      res.set("WWW-Authenticate", 'Basic realm="Unicomplex dashboard"').sendStatus(401);
      return;
    }
    res.set("WWW-Authenticate", "Bearer").status(401).json({ error: "Host authorization required" });
  };
}

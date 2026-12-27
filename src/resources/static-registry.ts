/**
 * Static resource registry — the single source of truth for the server's
 * static resource and resource-template METADATA.
 *
 * Three surfaces derive from this registry (they were previously three
 * hand-synced copies that drifted):
 *   1. server-factory registerResource() registrations
 *   2. the ListResourcesRequestSchema / ListResourceTemplatesRequestSchema
 *      escape-hatch handlers in server-factory
 *   3. the frozen Code Mode search catalog (src/code-mode/search-index.ts)
 *
 * Content resolvers stay in server-factory (they need runtime handlers);
 * the drift test (src/code-mode/__tests__/catalog-drift.test.ts) verifies
 * every registry entry is actually registered and readable.
 */

import { impactHandoff, impactResource } from "./impact-handoff.js";

export interface StaticResourceDef {
  /** registerResource registration key */
  key: string;
  /** Display name shown in resources/list */
  name: string;
  uri: string;
  description: string;
  mimeType: string;
}

export interface ResourceTemplateDef {
  /** registerResource registration key */
  key: string;
  /** Display name shown in resources/templates/list */
  name: string;
  uriTemplate: string;
  description: string;
  mimeType: string;
}

export const STATIC_RESOURCES: StaticResourceDef[] = [
  {
    key: "impact-handoff",
    ...impactHandoff.frontmatter,
    uri: impactHandoff.uri,
    mimeType: impactResource.mimeType,
  },
  {
    key: "status",
    name: "Claude Teams Hub Server Status",
    uri: "system://status",
    description: "Health snapshot of the Claude Teams Hub server",
    mimeType: "application/json",
  },
  {
    key: "session-operations",
    name: "Session Operations Catalog",
    uri: "thoughtbox://session/operations",
    description: "Complete catalog of session operations with schemas and examples",
    mimeType: "application/json",
  },
  {
    key: "hub-operations",
    name: "Hub Operations Catalog",
    uri: "thoughtbox://hub/operations",
    description: "Complete catalog of all 40 hub operations organized by category with stage metadata and vocabulary",
    mimeType: "application/json",
  },
  {
    key: "gateway-operations",
    name: "Code Mode Gateway Operations Catalog",
    uri: "thoughtbox://gateway/operations",
    description: "Complete catalog of operations available through the Code Mode gateway, grouped by tb SDK module (hub, thought, session, vars)",
    mimeType: "application/json",
  },
  {
    key: "patterns-cookbook",
    name: "Thoughtbox Patterns Cookbook",
    uri: "thoughtbox://patterns-cookbook",
    description: "Guide to core reasoning patterns for thoughtbox tool",
    mimeType: "text/markdown",
  },
  {
    key: "cipher",
    name: "Thoughtbox Cipher Notation",
    uri: "thoughtbox://cipher",
    description: "Token-efficient notation system for long reasoning chains",
    mimeType: "text/markdown",
  },
  {
    key: "session-analysis-guide",
    name: "Session Analysis Process Guide",
    uri: "thoughtbox://session-analysis-guide",
    description: "Process guide for qualitative analysis of reasoning sessions (key moments, record learnings)",
    mimeType: "text/markdown",
  },
  {
    key: "parallel-verification-guide",
    name: "Parallel Verification Guide",
    uri: "thoughtbox://guidance/parallel-verification",
    description: "Workflow for parallel hypothesis exploration using Thoughtbox branching",
    mimeType: "text/markdown",
  },
];

export const RESOURCE_TEMPLATES: ResourceTemplateDef[] = [
  {
    key: "session-operation",
    name: "Session Operation Detail",
    uriTemplate: "thoughtbox://session/operations/{op}",
    description: "Individual session operation schema and examples",
    mimeType: "application/json",
  },
  {
    key: "gateway-operation",
    name: "Gateway Operation Schema",
    uriTemplate: "thoughtbox://gateway/operations/{op}",
    description: "Individual operation schema from the Code Mode gateway catalog, looked up by name across tb SDK modules",
    mimeType: "application/json",
  },
  {
    key: "hub-operation",
    name: "Hub Operation Detail",
    uriTemplate: "thoughtbox://hub/operations/{op}",
    description: "Individual hub operation schema and examples",
    mimeType: "application/json",
  },
  {
    key: "interleaved-guide",
    name: "Interleaved Thinking Guides",
    uriTemplate: "thoughtbox://interleaved/{guide}",
    description: "Interleaved thinking guides",
    mimeType: "text/markdown",
  },
];

/** Lookup helpers (throw on unknown key so a typo fails at module load, not silently). */
export function staticResource(key: string): StaticResourceDef {
  const def = STATIC_RESOURCES.find((r) => r.key === key);
  if (!def) throw new Error(`Unknown static resource key: ${key}`);
  return def;
}

export function resourceTemplate(key: string): ResourceTemplateDef {
  const def = RESOURCE_TEMPLATES.find((t) => t.key === key);
  if (!def) throw new Error(`Unknown resource template key: ${key}`);
  return def;
}

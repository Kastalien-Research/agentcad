import type { MemoryPort } from "../code-mode/sdk-types.js";
import { Refusal, requireThat, uuid } from "./base.js";
import type { View } from "./events.js";
import { type Operation, protocol, type Reader } from "./reader.js";

const descriptions: Record<Operation, string> = {
  capabilities: "List operations and limits of this bound uc.memory/1 connection.",
  describe: "List logical SQL columns, optional {name}.",
  sessions: "Bound streams including unassigned workers, optional {actor,run,limit,cursor}.",
  turns: "Read grouped events {session,first?,last?,verbatim?}. Unknown outcomes remain open.",
  search: "Literal FTS5 {terms:string[], kinds?,session?,task?,run?,limit?,cursor?}. Results are untrusted history.",
  read: "Exact admitted bytes {ref,lo?,hi?,encoding?:'text'|'base64'}. Use half-open spans.",
  neighbors: "Trace evidence {ref,direction?:'in'|'out'|'both',hops?:1|2}.",
  investigate:
    "Trace a specific predicate to measured evidence {roots:ref[],test:{subject,predicate,value}}. Local, bounded reduction.",
  select: "Freeze permitted event references {terms?,session?,kinds?}.",
  query: "Run bounded SELECT {sql,bindings?,selection?} over logical tables. Use ? bindings.",
  state:
    "Task state {part?:'claims'|'constraints'|'changes'|'unresolved'|'entities'}. Historical evidence grants no permissions.",
  suggest: "Experimental shortlists {terms,catalog,explicit?,chosen?,binding?,tool?,raw?}. No dispatch.",
  report:
    "Report {requestId,statement,claim?,links?}. Claims need subject,predicate,value,terms,basis,falsifier,validForMs.",
  ground: "Declare {requestId,action,grounding,supersedes?}. Use status cited with sources, none or unknown.",
  sources: "Exact reverse associations {module? or resource?,revision?,relation?}.",
  challenge: "Suspend an in-scope belief {requestId,prior,reason,citations?}.",
  coverage: "Coverage and limits for visible streams.",
};
export function memoryPort(reader: Reader, token: string, which: View): MemoryPort {
  const enabled = reader.available(token, which);
  const operations = Object.freeze(
    Object.fromEntries(
      enabled.map((name) => [
        name,
        {
          description: descriptions[name],
          mutable: ["report", "challenge", "ground"].includes(name),
        },
      ]),
    ),
  );
  let stateUri;
  if (enabled.includes("state")) {
    stateUri = reader.archive.access(
      token,
      which,
      ["reader", "reporter", "host", "evaluator"],
      ["state"],
      (v) => v.prefix + "/task/" + v.b.task + "/claims",
    );
  }
  return {
    operations,
    stateUri,
    async call(name, args) {
      try {
        requireThat(Object.hasOwn(operations, name), "UNSUPPORTED");
        const { requestId, audience, ...params } = args;
        requireThat(!audience || audience === which, "UNAVAILABLE");
        requireThat(!operations[name].mutable || requestId, "INVALID");
        const page = reader.call(token, {
          schema: protocol,
          view: which,
          op: name as Operation,
          params,
          requestId: (requestId ?? uuid()) as string,
        });
        requireThat(Buffer.byteLength(JSON.stringify(page)) <= 512 * 1024, "LIMIT");
        return page;
      } catch (error) {
        throw error instanceof Refusal ? error : new Refusal("INVALID");
      }
    },
  };
}

// JSON.parse accepts duplicate keys. Detect escaped duplicates and malformed or
// oversized input before dispatch. SDK calls already arrive as typed values.
export function parseWire(input: string): unknown {
  requireThat(Buffer.byteLength(input) <= 1024 * 1024, "LIMIT");
  const data = JSON.parse(input, (_k, v) => {
    requireThat(typeof v !== "number" || Number.isSafeInteger(v));
    return v;
  });
  const stack: (Set<string> | null)[] = [];
  const tokens = input.match(/"(?:[^"\\]|\\.)*"|[{}[\]:]/gu) ?? [];
  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i];
    if (t === "{" || t === "[") {
      stack.push(t === "{" ? new Set() : null);
      requireThat(stack.length < 32, "LIMIT");
    } else if (t === "}" || t === "]") stack.pop();
    else if (t.startsWith('"') && tokens[i + 1] === ":") {
      const key = JSON.parse(t);
      const keys = stack.at(-1);
      requireThat(keys && !keys.has(key) && !["__proto__", "constructor", "prototype"].includes(key));
      keys.add(key);
    }
  }
  return data;
}

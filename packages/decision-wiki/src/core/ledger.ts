import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, readdirSync, rmdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Repo } from './config.ts';
import { MODULE_NAME_PATTERN } from './config.ts';
import { asStringList, formatFrontmatter, splitDocument } from './frontmatter.ts';

export const ID_PATTERN = /^D-\d{4}$/;
export const GLOBAL_MODULE = '*';

export const SECTION_NAMES = ['Statement', 'Rationale', 'Alternatives', 'Evidence', 'Reversal conditions'] as const;
export type SectionName = (typeof SECTION_NAMES)[number];

export interface DecisionRecord {
  id: string;
  date: string;
  modules: string[];
  supersedes?: string;
  provisional: boolean;
  session?: string;
  files: string[];
  sections: Record<SectionName, string>;
  /** Repo-relative path of the record file. */
  path: string;
  /** Raw file content; hashed for the index. */
  raw: string;
}

export interface NewDecision {
  statement: string;
  rationale: string;
  alternatives?: string;
  evidence?: string;
  reversal?: string;
  modules: string[];
  supersedes?: string;
  provisional?: boolean;
  session?: string;
  files?: string[];
}

export interface Ledger {
  records: DecisionRecord[];
  byId: Map<string, DecisionRecord>;
  /** id -> id of the record that supersedes it. */
  supersededBy: Map<string, string>;
}

export class LedgerError extends Error {}

export function contentHash(text: string): string {
  return createHash('sha256').update(text).digest('hex').slice(0, 16);
}

export function recordFileName(id: string): string {
  return `${id}.md`;
}

export function indexPath(repo: Repo): string {
  return join(repo.decisionsDir, '.index.json');
}

export function parseRecord(raw: string, path: string): DecisionRecord {
  const { frontmatter, body, hasFrontmatter } = splitDocument(raw);
  if (!hasFrontmatter) throw new LedgerError(`${path}: missing frontmatter`);
  const id = String(frontmatter.id ?? '');
  if (!ID_PATTERN.test(id)) throw new LedgerError(`${path}: invalid or missing id "${id}"`);
  const modules = asStringList(frontmatter.modules);
  if (modules.length === 0) throw new LedgerError(`${path}: modules must be a non-empty list`);
  for (const m of modules) {
    if (m !== GLOBAL_MODULE && !MODULE_NAME_PATTERN.test(m)) throw new LedgerError(`${path}: bad module name "${m}"`);
  }
  if (modules.includes(GLOBAL_MODULE) && modules.length > 1) {
    throw new LedgerError(`${path}: "*" must be the only module entry`);
  }
  const supersedes = frontmatter.supersedes == null || frontmatter.supersedes === '' ? undefined : String(frontmatter.supersedes);
  if (supersedes !== undefined && !ID_PATTERN.test(supersedes)) {
    throw new LedgerError(`${path}: invalid supersedes id "${supersedes}"`);
  }

  const sections = parseSections(body, path);
  if (sections.Statement.trim() === '') throw new LedgerError(`${path}: Statement section is required`);
  if (sections.Rationale.trim() === '') throw new LedgerError(`${path}: Rationale section is required`);

  return {
    id,
    date: String(frontmatter.date ?? ''),
    modules,
    supersedes,
    provisional: frontmatter.provisional === true,
    session: frontmatter.session == null || frontmatter.session === '' ? undefined : String(frontmatter.session),
    files: asStringList(frontmatter.files),
    sections,
    path,
    raw,
  };
}

function parseSections(body: string, path: string): Record<SectionName, string> {
  const out = {} as Record<SectionName, string>;
  for (const name of SECTION_NAMES) out[name] = '';
  let current: SectionName | null = null;
  const buf: string[] = [];
  const flush = () => {
    if (current) out[current] = buf.join('\n').trim();
    buf.length = 0;
  };
  for (const line of body.split('\n')) {
    const m = /^## (.+?)\s*$/.exec(line);
    if (m) {
      flush();
      const name = SECTION_NAMES.find((s) => s.toLowerCase() === m[1].toLowerCase());
      if (!name) throw new LedgerError(`${path}: unknown section "${m[1]}"`);
      current = name;
      continue;
    }
    if (current) buf.push(line);
  }
  flush();
  return out;
}

export function formatRecord(d: Omit<DecisionRecord, 'path' | 'raw'>): string {
  const fm: Record<string, string | boolean | string[]> = { id: d.id, date: d.date, modules: d.modules };
  if (d.supersedes) fm.supersedes = d.supersedes;
  fm.provisional = d.provisional;
  if (d.session) fm.session = d.session;
  if (d.files.length > 0) fm.files = d.files;
  const parts = [formatFrontmatter(fm)];
  for (const name of SECTION_NAMES) {
    const text = d.sections[name].trim();
    parts.push(`## ${name}\n${text === '' ? '' : text + '\n'}`);
  }
  return parts.join('');
}

/** Read every D-NNNN.md under decisionsDir. Throws LedgerError on the first unparsable record. */
export function loadLedger(repo: Repo): Ledger {
  const records: DecisionRecord[] = [];
  if (existsSync(repo.decisionsDir)) {
    const names = readdirSync(repo.decisionsDir)
      .filter((n) => /^D-\d{4}\.md$/.test(n))
      .sort();
    for (const name of names) {
      const abs = join(repo.decisionsDir, name);
      const rel = `${repo.config.paths.decisionsDir}/${name}`;
      const rec = parseRecord(readFileSync(abs, 'utf8'), rel);
      if (rec.id !== name.slice(0, -3)) throw new LedgerError(`${rel}: id ${rec.id} does not match file name`);
      records.push(rec);
    }
  }
  const byId = new Map(records.map((r) => [r.id, r]));
  const supersededBy = new Map<string, string>();
  for (const r of records) if (r.supersedes) supersededBy.set(r.supersedes, r.id);
  return { records, byId, supersededBy };
}

/** Never interpret a lost record or a broken supersession chain as an empty module. */
export function loadContextLedger(repo: Repo, knownIds: string[] = []): Ledger {
  const ledger = loadLedger(repo);
  for (const id of new Set([...knownIds, ...Object.keys(readIndex(repo))])) {
    if (!ledger.byId.has(id)) throw new LedgerError(`Missing decision ${id}`);
  }
  const checked = new Set<string>();
  for (const record of ledger.records) {
    let current = record;
    const chain = new Set<string>();
    while (current.supersedes && !checked.has(current.id)) {
      const older = ledger.byId.get(current.supersedes);
      if (!older || chain.has(current.id) || ledger.supersededBy.get(older.id) !== current.id) {
        throw new LedgerError(`Invalid supersession ${current.id} -> ${current.supersedes}`);
      }
      chain.add(current.id);
      current = older;
    }
    for (const id of chain) checked.add(id);
  }
  return ledger;
}

export function allocateId(ledger: Ledger): string {
  let max = 0;
  for (const r of ledger.records) max = Math.max(max, Number(r.id.slice(2)));
  return `D-${String(max + 1).padStart(4, '0')}`;
}

export function isGoverning(ledger: Ledger, id: string): boolean {
  return !ledger.supersededBy.has(id);
}

export function governing(ledger: Ledger): DecisionRecord[] {
  return ledger.records.filter((r) => isGoverning(ledger, r.id));
}

export function recordsForModule(ledger: Ledger, module: string): DecisionRecord[] {
  return ledger.records.filter((r) => r.modules.includes(module));
}

export function globalRecords(ledger: Ledger): DecisionRecord[] {
  return ledger.records.filter((r) => r.modules.includes(GLOBAL_MODULE));
}

export function readIndex(repo: Repo): Record<string, string> {
  const p = indexPath(repo);
  if (!existsSync(p)) return {};
  try {
    const raw = JSON.parse(readFileSync(p, 'utf8'));
    return typeof raw === 'object' && raw !== null ? (raw as Record<string, string>) : {};
  } catch {
    return {};
  }
}

/**
 * Add index entries for records that have none. Existing entries are preserved so a
 * hand-edited record keeps failing lint until the index is deliberately corrected.
 * Returns true when the file changed.
 */
export function updateIndex(repo: Repo, ledger: Ledger, overwrite: Set<string> = new Set()): boolean {
  const index = readIndex(repo);
  const next: Record<string, string> = {};
  for (const r of ledger.records) {
    next[r.id] = index[r.id] !== undefined && !overwrite.has(r.id) ? index[r.id] : contentHash(r.raw);
  }
  const text = JSON.stringify(next, null, 2) + '\n';
  const p = indexPath(repo);
  if (existsSync(p) && readFileSync(p, 'utf8') === text) return false;
  mkdirSync(repo.decisionsDir, { recursive: true });
  writeFileSync(p, text);
  return true;
}

// Both distributions share a lock at the actual ledger, independent of any
// enrollment or MCP process. Never steal from a slow writer by elapsed time.
export function withLedgerLock<T>(repo: Repo, work: () => T): T {
  mkdirSync(repo.decisionsDir, { recursive: true });
  const path = join(repo.decisionsDir, '.write-lock');
  const until = Date.now() + 3000;
  for (;;) {
    try { mkdirSync(path); break; } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e;
      if (Date.now() >= until) throw new LedgerError('Ledger busy. Check for an interrupted writer before clearing .write-lock.');
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);
    }
  }
  try { return work(); } finally { rmdirSync(path); }
}

export function writeDecision(repo: Repo, input: NewDecision, now: Date): DecisionRecord {
  return withLedgerLock(repo, () => appendLocked(repo, input, now));
}

export function appendLocked(repo: Repo, input: NewDecision, now: Date): DecisionRecord {
  const ledger = loadLedger(repo);
  if (input.modules.length === 0) throw new LedgerError('at least one module is required');
  for (const m of input.modules) {
    if (m === GLOBAL_MODULE) continue;
    if (!MODULE_NAME_PATTERN.test(m)) throw new LedgerError(`bad module name "${m}"`);
    if (!repo.config.modules[m]) throw new LedgerError(`unknown module "${m}" (not in config)`);
  }
  if (input.modules.includes(GLOBAL_MODULE) && input.modules.length > 1) {
    throw new LedgerError('"*" must be the only module entry');
  }
  if (input.supersedes !== undefined) {
    if (!ledger.byId.has(input.supersedes)) throw new LedgerError(`supersedes: unknown id ${input.supersedes}`);
    const by = ledger.supersededBy.get(input.supersedes);
    if (by) throw new LedgerError(`supersedes: ${input.supersedes} is already superseded by ${by}`);
  }
  if (input.statement.trim() === '') throw new LedgerError('statement is required');
  if (input.rationale.trim() === '') throw new LedgerError('rationale is required');
  for (const [label, text] of Object.entries({
    statement: input.statement,
    rationale: input.rationale,
    alternatives: input.alternatives ?? '',
    evidence: input.evidence ?? '',
    reversal: input.reversal ?? '',
  })) {
    validateSectionText(label, text);
  }

  const date = now.toISOString();
  const draft = {
    id: allocateId(ledger),
    date,
    modules: [...input.modules],
    supersedes: input.supersedes,
    provisional: input.provisional === true,
    session: input.session,
    files: [...(input.files ?? [])],
    sections: {
      Statement: input.statement.trim(),
      Rationale: input.rationale.trim(),
      Alternatives: (input.alternatives ?? '').trim(),
      Evidence: (input.evidence ?? '').trim(),
      'Reversal conditions': (input.reversal ?? '').trim(),
    },
  };
  mkdirSync(repo.decisionsDir, { recursive: true });
  // Exclusive create: two concurrent decide calls that computed the same next id cannot both
  // win; the loser moves to the next id. Ids are re-derived from the directory listing, not the
  // parsed ledger, so an unparseable record still reserves its number.
  let id = allocateId(ledger);
  for (let attempt = 0; attempt < 50; attempt++) {
    const raw = formatRecord({ ...draft, id });
    const rel = `${repo.config.paths.decisionsDir}/${recordFileName(id)}`;
    const abs = join(repo.decisionsDir, recordFileName(id));
    try {
      writeFileSync(abs, raw, { flag: 'wx' });
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === 'EEXIST') {
        if (input.supersedes) throw new LedgerError('Concurrent ledger change. Recheck the predecessor.');
        id = nextIdAfter(id, ledgerIds(repo));
        continue;
      }
      throw e;
    }
    const rec = parseRecord(raw, rel);
    updateIndex(repo, loadLedger(repo));
    return rec;
  }
  throw new LedgerError('could not allocate a decision id after 50 attempts');
}

function nextIdAfter(id: string, taken: string[]): string {
  let n = Number(id.slice(2));
  for (const t of taken) n = Math.max(n, Number(t.slice(2)));
  return `D-${String(n + 1).padStart(4, '0')}`;
}

const MARKER_RE = /<!--\s*(BEGIN|END) GENERATED/;

/**
 * Section text is embedded in a markdown record whose sections are split on `## ` headings and
 * rendered into pages whose generated blocks are delimited by marker comments. A heading line
 * or marker text inside a flag would silently re-section the record or truncate a block, so
 * they are rejected with a remedy rather than escaped.
 */
export function validateSectionText(label: string, text: string): void {
  const lines = text.split('\n');
  const heading = lines.find((l) => /^\s{0,3}#{1,6}\s/.test(l));
  if (heading !== undefined) {
    throw new LedgerError(`--${label}: a line starting with "#" would be read as a section heading (${JSON.stringify(heading.trim().slice(0, 40))}); rephrase it or indent it as a list item`);
  }
  if (MARKER_RE.test(text)) {
    throw new LedgerError(`--${label}: generated-marker text (<!-- BEGIN/END GENERATED -->) is not allowed inside a record; describe it in words`);
  }
}

const RECORD_FILE_RE = /^D-\d{4}\.md$/;

/** Ids present in the ledger directory by file name, without parsing. Used for state snapshots. */
export function ledgerIds(repo: Repo): string[] {
  if (!existsSync(repo.decisionsDir)) return [];
  return readdirSync(repo.decisionsDir)
    .filter((n) => RECORD_FILE_RE.test(n))
    .sort()
    .map((n) => n.slice(0, -3));
}

/**
 * Records that count as new for a session: id not in the session's knownIds snapshot, or
 * `session` frontmatter equal to the session id. No file times are consulted.
 */
export function newRecords(ledger: Ledger, knownIds: Iterable<string>, sessionId?: string): DecisionRecord[] {
  const known = new Set(knownIds);
  return ledger.records.filter((r) => !known.has(r.id) || (sessionId !== undefined && r.session === sessionId));
}

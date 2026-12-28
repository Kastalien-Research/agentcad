// Minimal YAML-subset frontmatter reader/writer.
//
// Supported: `key: scalar`, `key: [a, b, "c"]`, and one level of nested map
// (`key:` followed by indented `sub: scalar` lines). Scalars may be quoted with
// double or single quotes. Booleans and null are recognised when unquoted.
// This is deliberately small: the plugin only ever reads what it wrote.

export type Scalar = string | number | boolean | null;
export type FrontmatterValue = Scalar | Scalar[] | Record<string, Scalar>;
export type Frontmatter = Record<string, FrontmatterValue>;

export interface SplitDocument {
  frontmatter: Frontmatter;
  body: string;
  hasFrontmatter: boolean;
}

function parseScalar(raw: string): Scalar {
  const s = raw.trim();
  if (s === '') return '';
  if ((s.startsWith('"') && s.endsWith('"')) || (s.startsWith("'") && s.endsWith("'"))) {
    return s.slice(1, -1).replace(/\\"/g, '"');
  }
  if (s === 'true') return true;
  if (s === 'false') return false;
  if (s === 'null' || s === '~') return null;
  if (/^-?\d+(\.\d+)?$/.test(s)) return Number(s);
  return s;
}

function parseInlineList(raw: string): Scalar[] {
  const inner = raw.trim().slice(1, -1).trim();
  if (inner === '') return [];
  const out: Scalar[] = [];
  let current = '';
  let quote: string | null = null;
  for (const ch of inner) {
    if (quote) {
      current += ch;
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      current += ch;
      continue;
    }
    if (ch === ',') {
      out.push(parseScalar(current));
      current = '';
      continue;
    }
    current += ch;
  }
  if (current.trim() !== '') out.push(parseScalar(current));
  return out;
}

export function parseFrontmatterBlock(text: string): Frontmatter {
  const fm: Frontmatter = {};
  const lines = text.split('\n');
  let i = 0;
  while (i < lines.length) {
    const line = lines[i];
    i++;
    if (line.trim() === '' || line.trim().startsWith('#')) continue;
    const m = /^([A-Za-z0-9_-]+):(.*)$/.exec(line);
    if (!m) throw new Error(`frontmatter: cannot parse line: ${line}`);
    const key = m[1];
    const rest = m[2].trim();
    if (rest === '') {
      // nested map or empty
      const nested: Record<string, Scalar> = {};
      while (i < lines.length && /^\s+\S/.test(lines[i])) {
        const sub = /^\s+([A-Za-z0-9_-]+):\s*(.*)$/.exec(lines[i]);
        if (!sub) throw new Error(`frontmatter: cannot parse nested line: ${lines[i]}`);
        nested[sub[1]] = parseScalar(sub[2]);
        i++;
      }
      fm[key] = nested;
      continue;
    }
    if (rest.startsWith('[') && rest.endsWith(']')) {
      fm[key] = parseInlineList(rest);
      continue;
    }
    fm[key] = parseScalar(rest);
  }
  return fm;
}

export function splitDocument(text: string): SplitDocument {
  if (!text.startsWith('---\n')) return { frontmatter: {}, body: text, hasFrontmatter: false };
  const end = text.indexOf('\n---\n', 3);
  if (end === -1) return { frontmatter: {}, body: text, hasFrontmatter: false };
  const block = text.slice(4, end);
  const body = text.slice(end + 5);
  return { frontmatter: parseFrontmatterBlock(block), body, hasFrontmatter: true };
}

function needsQuotes(s: string): boolean {
  return (
    s === '' ||
    s === '*' ||
    /^[\s"'#&*!|>%@`{}[\],:?-]/.test(s) ||
    /(: |\s#|[,\[\]{}])/.test(s) ||
    /\s$/.test(s) ||
    ['true', 'false', 'null', '~'].includes(s) ||
    /^-?\d+(\.\d+)?$/.test(s)
  );
}

export function formatScalar(v: Scalar): string {
  if (v === null) return 'null';
  if (typeof v === 'boolean' || typeof v === 'number') return String(v);
  return needsQuotes(v) ? JSON.stringify(v) : v;
}

export function formatFrontmatter(fm: Frontmatter): string {
  const lines: string[] = ['---'];
  for (const [key, value] of Object.entries(fm)) {
    if (value === undefined) continue;
    if (Array.isArray(value)) {
      lines.push(`${key}: [${value.map(formatScalar).join(', ')}]`);
    } else if (value !== null && typeof value === 'object') {
      lines.push(`${key}:`);
      for (const [k, v] of Object.entries(value)) lines.push(`  ${k}: ${formatScalar(v)}`);
    } else {
      lines.push(`${key}: ${formatScalar(value)}`);
    }
  }
  lines.push('---');
  return lines.join('\n') + '\n';
}

export function asStringList(v: FrontmatterValue | undefined): string[] {
  if (v === undefined || v === null) return [];
  if (Array.isArray(v)) return v.map((x) => String(x));
  if (typeof v === 'object') return [];
  return [String(v)];
}

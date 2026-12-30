// Resolve the paths a supported tool will change. Never run a shell to discover them.
import { globSync, lstatSync, readdirSync } from 'node:fs';
import { basename, join, resolve } from 'node:path';
import type { Repo } from './config.ts';
import type { HookInput } from './hooks.ts';
import { isSelfPath, toRepoRelative } from './modules.ts';

function patchPaths(patch: string): string[] {
  const paths: string[] = [];
  for (const line of patch.split(/\r?\n/)) {
    const header = /^\*\*\* (?:Add File|Delete File|Update File|Move to): (.+)$/.exec(line);
    if (header) paths.push(header[1]);
  }
  if (!paths.length) throw new Error('Cannot resolve the paths in this patch.');
  return paths;
}

interface Word { value: string; dynamic?: boolean; glob?: boolean; operator?: boolean }

// A small literal-command lexer for direct filesystem operations. Quoted shell
// snippets and comments are data. Variables in mutation targets require explicit paths.
function* words(source: string): Generator<Word> {
  let w: Word = { value: '' };
  let quote = '';
  for (let i = 0; i < source.length; i++) {
    const c = source[i];
    if (c === '\\' && quote !== "'") {
      const next = source[++i];
      if (next && next !== '\n') w.value += next;
    } else if (quote && quote === c) quote = '';
    else if (!quote && (c === "'" || c === '"')) quote = c;
    else if (!quote && c === '#' && !w.value) {
      while (i + 1 < source.length && source[i + 1] !== '\n') i++;
    } else if (!quote && /[\s;|&>()]/.test(c)) {
      if (w.value) yield w;
      w = { value: '' };
      if (c === '>' && source[i + 1] === '>') i++;
      if (c === '>' && source[i + 1] === '&') { i++; continue; }
      if (c === '\n' || !/\s/.test(c)) yield { value: c, operator: true };
    } else {
      if (quote !== "'" && (c === '$' || c === '`')) w.dynamic = true;
      if (!quote && /[*?[{]/.test(c)) w.glob = true;
      w.value += c;
    }
  }
  if (w.value) yield w;
  yield { value: ';', operator: true };
}

interface Target { path: string; moveTo?: string }

function shellPaths(repo: Repo, source: string, base: string): Target[] {
  const paths: Target[] = [];
  let cwd = base;
  const explicit = () => { throw new Error('Use explicit paths or a file editing tool for this change.'); };
  function expand(word: Word, dir = cwd): string[] {
    if (word.dynamic || !dir || word.value.startsWith('~')) return explicit();
    const abs = resolve(dir, word.value);
    if (abs === repo.root) return explicit();
    const rel = toRepoRelative(repo, abs);
    if (!rel) return [];
    return word.glob ? globSync(rel, { cwd: repo.root }).map(file => resolve(repo.root, file)) : [abs];
  }

  function command(args: Word[]) {
    while (args.length && (/^[A-Za-z_]\w*=/.test(args[0].value) || ['command', 'env', 'sudo'].includes(args[0].value))) args.shift();
    if (!args.length) return;
    let tool = basename(args.shift()!.value);
    if (tool === 'cd') {
      const dest = args.at(-1);
      cwd = !dest || dest.dynamic || dest.glob ? '' : resolve(cwd, dest.value);
      return;
    }
    let dest = cwd;
    if (tool === 'git') {
      while (args[0]?.value === '-C') {
        args.shift();
        const dir = args.shift();
        if (!dir || dir.dynamic) return explicit();
        dest = resolve(dest, dir.value);
      }
      tool = args.shift()?.value ?? '';
      if (tool !== 'rm' && tool !== 'mv') return;
    }
    if (['sh', 'bash', 'zsh'].includes(tool) && args[0]?.value.includes('c') && args[1]) {
      paths.push(...shellPaths(repo, args[1].value, cwd));
      return;
    }
    if (tool === 'find' && args.some(w => w.value === '-delete')) return explicit();
    if (tool === 'apply_patch') {
      for (const path of patchPaths(source)) paths.push({ path: resolve(cwd, path) });
      return;
    }
    const operands: Word[] = [];
    let options = true;
    for (const w of args) {
      if (options && w.value === '--') { options = false; continue; }
      if (options && w.value.startsWith('-')) continue;
      operands.push(w);
    }
    const inPlace = ['sed', 'perl'].includes(tool) && args.some(a => /^-[a-z]*i/.test(a.value));
    if (!inPlace && !['rm', 'unlink', 'rmdir', 'mv', 'cp', 'touch', 'tee', 'truncate'].includes(tool)) return;
    if ((tool === 'cp' || tool === 'mv') && operands.length >= 2) {
      const destination = expand(operands.pop()!, dest)[0];
      const dir = destination && lstatSync(destination, { throwIfNoEntry: false })?.isDirectory();
      for (const word of operands) {
        const sources = expand(word, dest);
        if (!sources.length && destination) paths.push({ path: dir ? join(destination, basename(word.value)) : destination });
        for (const path of sources) {
          const moveTo = dir ? join(destination, basename(path)) : destination;
          if (tool === 'mv') paths.push({ path, moveTo });
          else if (moveTo) paths.push({ path: moveTo });
        }
      }
      return;
    }
    for (const op of operands) for (const path of expand(op, dest)) paths.push({ path });
  }

  const tokens = words(source);
  let args: Word[] = [];
  for (const w of tokens) {
    if (!w.operator) args.push(w);
    else if (w.value === '>') {
      const dest = tokens.next().value;
      if (dest && !dest.operator) for (const path of expand(dest)) paths.push({ path });
    } else {
      command(args);
      args = [];
    }
  }
  return paths;
}

export function changePaths(repo: Repo, input: HookInput): string[] {
  const ti = input.tool_input;
  if (!ti) return [];
  const cwd = input.cwd || repo.root;
  const name = input.tool_name;
  let paths: Target[];
  if (name === 'apply_patch' || name === 'Bash') {
    if (typeof ti.command !== 'string') throw new Error('Missing tool command.');
    paths = name === 'apply_patch' ? patchPaths(ti.command).map(path => ({ path })) : shellPaths(repo, ti.command, cwd);
  } else if (name?.endsWith('__move_file')) {
    if (typeof ti.source !== 'string' || typeof ti.destination !== 'string') throw new Error('Missing move targets.');
    paths = [{ path: ti.source }, { path: ti.destination }];
  } else {
    const path = ti.file_path ?? ti.notebook_path ?? ti.path;
    if (typeof path !== 'string' || !path) return [];
    paths = [{ path }];
  }
  const result = new Set<string>();
  function collect(path: string, moveTo?: string) {
    const rel = toRepoRelative(repo, path, cwd);
    if (!rel) return;
    const abs = resolve(repo.root, rel);
    if (name === 'Bash' && lstatSync(abs, { throwIfNoEntry: false })?.isDirectory()) {
      for (const child of readdirSync(abs)) {
        if (child === '.git') continue;
        collect(join(abs, child), moveTo && join(moveTo, child));
      }
    } else {
      if (!isSelfPath(repo, rel)) result.add(rel);
      if (moveTo) {
        const moved = toRepoRelative(repo, moveTo, cwd);
        if (moved && !isSelfPath(repo, moved)) result.add(moved);
      }
    }
  }
  for (const { path, moveTo } of paths) collect(path, moveTo);
  return [...result];
}

import { existsSync, mkdirSync, readFileSync, writeFileSync, readdirSync, statSync, unlinkSync } from 'node:fs';
import { join, relative, isAbsolute } from 'node:path';
import Database from 'better-sqlite3';
import { findProjectRoot, getProjectIndexPath, getPindexHome } from './project-detector.js';
import { hashContent, isDocumentLanguage } from '../indexer/parser.js';
import { stripUnsafe, sanitizeName } from '../util/sanitize.js';
import { resolveWithinRoot, normalizeRelPath } from '../util/paths.js';

export interface HookIO {
  stdin: string;
  env: NodeJS.ProcessEnv;
  /** Per-session strict-mode state; default `<pindex home>/hook-state`. */
  stateDir?: string;
}

const MAX_SYMBOLS = 40;
const MAX_NAME = 80;
const MAX_CONTEXT = 4096;
const STATE_TTL_MS = 7 * 24 * 3600 * 1000;
const HINT = 'Use get_context(file, line) or Read with offset/limit for the part you need.';

interface HookInput {
  session_id?: string;
  cwd?: string;
  tool_name?: string;
  tool_input?: { file_path?: unknown; offset?: unknown; limit?: unknown; command?: unknown; pattern?: unknown };
}

const strip = stripUnsafe;
const cap = (text: string) => (text.length > MAX_CONTEXT ? text.slice(0, MAX_CONTEXT - 1) + '…' : text);

/** Bash whole-file readers (one file operand → treated like a whole-file Read). */
const WHOLE_FILE_READERS = new Set(['cat', 'bat', 'less', 'more', 'nl']);
/** grep/rg flags whose value is the next token (skipped when looking for the pattern). */
const VALUE_FLAGS = new Set([
  '-A', '-B', '-C', '-m', '-g', '-t', '-T', '--glob', '--type', '--type-not', '--max-count',
  '--context', '--after-context', '--before-context',
]);
const IDENTIFIER = /^[A-Za-z_$][\w$]*$/;

/**
 * Splits ONE simple shell command into words (single/double quotes, backslash outside quotes).
 * null for anything compound (pipes, lists, redirections, substitutions, newlines) or unbalanced.
 */
function tokenize(command: string): string[] | null {
  if (/[|;><`\n\r]|&&|\$\(/.test(command)) return null;
  const words: string[] = [];
  let cur = '';
  let inWord = false;
  let quote: '"' | "'" | null = null;
  for (let i = 0; i < command.length; i++) {
    const ch = command[i];
    if (quote) {
      if (ch === quote) quote = null;
      else cur += ch;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
      inWord = true;
    } else if (ch === '\\' && i + 1 < command.length) {
      cur += command[++i];
      inWord = true;
    } else if (/\s/.test(ch)) {
      if (inWord) words.push(cur);
      cur = '';
      inWord = false;
    } else {
      cur += ch;
      inWord = true;
    }
  }
  if (quote) return null;
  if (inWord) words.push(cur);
  return words;
}

/** The file path of a whole-file read (Read without offset/limit, or a single Bash reader); else null. */
function wholeFileReadPath(input: HookInput): string | null {
  const ti = input.tool_input;
  if (!ti) return null;
  if (input.tool_name === 'Read') {
    if (typeof ti.file_path !== 'string') return null;
    if (ti.offset !== undefined || ti.limit !== undefined) return null;
    return ti.file_path;
  }
  if (input.tool_name !== 'Bash' || typeof ti.command !== 'string') return null;
  const words = tokenize(ti.command);
  if (!words || words.length === 0 || !WHOLE_FILE_READERS.has(words[0])) return null;
  const operands = words.slice(1).filter((w) => !w.startsWith('-'));
  return operands.length === 1 && operands[0] !== '' ? operands[0] : null;
}

/** The search pattern of a Grep call or a single Bash `grep`/`rg`/`git grep`; else null. */
function searchPattern(input: HookInput): string | null {
  const ti = input.tool_input;
  if (!ti) return null;
  if (input.tool_name === 'Grep') return typeof ti.pattern === 'string' ? ti.pattern : null;
  if (input.tool_name !== 'Bash' || typeof ti.command !== 'string') return null;
  const words = tokenize(ti.command);
  if (!words || words.length === 0) return null;
  let args: string[];
  if (words[0] === 'grep' || words[0] === 'rg') args = words.slice(1);
  else if (words[0] === 'git' && words[1] === 'grep') args = words.slice(2);
  else return null;
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === '-e' || a === '--regexp') return args[i + 1] ?? null;
    if (a === '--') return args[i + 1] ?? null;
    if (a === '-f' || a === '--file') return null; // patterns come from a file
    if (VALUE_FLAGS.has(a)) { i++; continue; }
    if (!a.startsWith('-')) return a;
  }
  return null;
}

/** Plain identifier (≥3 chars) behind optional `\b…\b` / `\<…\>` word-boundary markers; else null. */
function identifierOf(pattern: string): string | null {
  const m = /^\\b(.*)\\b$/.exec(pattern) ?? /^\\<(.*)\\>$/.exec(pattern);
  const name = m ? m[1] : pattern;
  return name.length >= 3 && IDENTIFIER.test(name) ? name : null;
}

/** Definitions hint for an indexed identifier; '' when the index has no symbol of that name. */
function buildDefinitions(db: Database.Database, name: string): string {
  const rows = db
    .prepare(
      `SELECT f.path AS path, s.kind AS kind, s.start_line AS line FROM symbols s
       JOIN files f ON f.id = s.file_id WHERE s.name = ? ORDER BY f.path, s.start_line LIMIT 10`,
    )
    .all(name) as { path: string; kind: string; line: number }[];
  if (rows.length === 0) return '';
  const defs = rows.map((r) => `${strip(r.path)}:${r.line} (${strip(r.kind).slice(0, MAX_NAME)})`);
  return cap(
    `[PindeX] \`${name}\` is indexed: ${defs.join(', ')}. ` +
      `Use find_usages("${name}") for call sites, get_symbol for the signature.`,
  );
}

/** Compact symbol outline; '' when the file has no indexed symbols (nothing to offer). */
function buildOutline(db: Database.Database, fileId: number, rel: string, content: string): string {
  const rows = db
    .prepare('SELECT name, kind, start_line, end_line FROM symbols WHERE file_id = ? ORDER BY start_line, id')
    .all(fileId) as { name: string; kind: string; start_line: number; end_line: number }[];
  if (rows.length === 0) return '';
  const lines = content.split('\n').length - (content.endsWith('\n') ? 1 : 0);
  const clean = (n: string) => sanitizeName(n, MAX_NAME);
  const shown = rows.slice(0, MAX_SYMBOLS).map((s) => `${clean(s.name)}(${s.kind})@${s.start_line}-${s.end_line}`);
  if (rows.length > MAX_SYMBOLS) shown.push(`… +${rows.length - MAX_SYMBOLS} more`);
  return cap(`[PindeX] ${strip(rel)} (${lines} lines) symbols: ${shown.join(', ')}\n${HINT}`);
}

/** Best effort: drops strict-mode state files untouched for 7 days. */
function pruneState(stateDir: string): void {
  try {
    const cutoff = Date.now() - STATE_TTL_MS;
    for (const f of readdirSync(stateDir)) {
      const p = join(stateDir, f);
      if (f.endsWith('.json') && statSync(p).mtimeMs < cutoff) unlinkSync(p);
    }
  } catch { /* ignore */ }
}

/** Strict mode: true the first time `rel` is seen in this session (and records it). */
function firstFullRead(stateDir: string, sessionId: string, rel: string): boolean {
  const safeId = sessionId.replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 128) || 'session';
  const file = join(stateDir, `${safeId}.json`);
  let seen: string[] = [];
  if (existsSync(file)) {
    const parsed = JSON.parse(readFileSync(file, 'utf-8'));
    if (Array.isArray(parsed)) seen = parsed.filter((x): x is string => typeof x === 'string');
  }
  if (seen.includes(rel)) return false;
  mkdirSync(stateDir, { recursive: true });
  pruneState(stateDir);
  writeFileSync(file, JSON.stringify([...seen, rel]), 'utf-8');
  return true;
}

/**
 * Claude Code PreToolUse hook (matcher Read|Bash|Grep). Whole-file reads of an indexed source file
 * (Read without offset/limit, or a single Bash `cat`/`bat`/`less`/`more`/`nl`) get a compact symbol
 * outline (or, with PINDEX_HOOK_STRICT=1, the first such read per session and file is denied).
 * Searches (Grep, Bash `grep`/`rg`/`git grep`) for a plain indexed identifier get a hint with its
 * definitions; searches are never denied. Returns the stdout text; '' means "say nothing".
 * Fails open on any error.
 */
export function runPreToolUseHook(io: HookIO): string {
  let db: Database.Database | null = null;
  try {
    const input = JSON.parse(io.stdin) as HookInput;
    const cwd = typeof input.cwd === 'string' ? input.cwd : process.cwd();

    const pattern = searchPattern(input);
    if (pattern !== null) {
      const name = identifierOf(pattern);
      if (!name) return '';
      db = new Database(getProjectIndexPath(findProjectRoot(cwd)), { readonly: true, fileMustExist: true });
      const hint = buildDefinitions(db, name);
      return hint
        ? JSON.stringify({ hookSpecificOutput: { hookEventName: 'PreToolUse', additionalContext: hint } })
        : '';
    }

    const filePath = wholeFileReadPath(input);
    if (filePath === null) return '';

    const root = findProjectRoot(cwd);
    const abs = isAbsolute(filePath) ? filePath : join(typeof input.cwd === 'string' ? input.cwd : root, filePath);
    const rel = normalizeRelPath(relative(root, abs));
    if (!rel || resolveWithinRoot(root, rel) === null || rel === '..' || rel.startsWith('../')) return '';

    db = new Database(getProjectIndexPath(root), { readonly: true, fileMustExist: true });
    const file = db.prepare('SELECT id, language, hash FROM files WHERE path = ?').get(rel) as
      | { id: number; language: string; hash: string | null }
      | undefined;
    if (!file || isDocumentLanguage(file.language)) return '';

    const content = readFileSync(abs, 'utf-8');
    if (hashContent(content) !== file.hash) return '';

    const outline = buildOutline(db, file.id, rel, content);
    if (!outline) return '';
    if (io.env.PINDEX_HOOK_STRICT === '1') {
      const stateDir = io.stateDir ?? join(getPindexHome(), 'hook-state');
      if (firstFullRead(stateDir, input.session_id ?? '', rel)) {
        return JSON.stringify({
          hookSpecificOutput: {
            hookEventName: 'PreToolUse',
            permissionDecision: 'deny',
            permissionDecisionReason: outline,
          },
        });
      }
    }
    return JSON.stringify({
      hookSpecificOutput: { hookEventName: 'PreToolUse', additionalContext: outline },
    });
  } catch {
    return '';
  } finally {
    try { db?.close(); } catch { /* ignore */ }
  }
}

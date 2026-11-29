import { execFileSync } from 'node:child_process';
import { realpathSync } from 'node:fs';
import { isAbsolute, relative, resolve } from 'node:path';
import type Database from 'better-sqlite3';
import type { AffectedSymbol, ChangedSymbol, GetAffectedInput, GetAffectedOutput } from '../types.js';
import type { RepoSet } from '../federation/repo-set.js';
import { buildCallGraph, type CallEdge } from '../graph/call-graph.js';
import { normalizeRelPath, resolveWithinRoot } from '../util/paths.js';

export const DEFAULT_AFFECTED_DEPTH = 3;
export const DEFAULT_AFFECTED_LIMIT = 100;

/** Runs git with `args` in `cwd` and returns stdout; throws on failure. Injectable for tests. */
export type RunGit = (args: string[], cwd: string) => string;

export const defaultRunGit: RunGit = (args, cwd) =>
  execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    timeout: 10_000,
    maxBuffer: 20 * 1024 * 1024,
    stdio: ['ignore', 'pipe', 'pipe'],
  });

const BASE_RE = /^[A-Za-z0-9_.\/~^@{}-]+$/;

export interface LineRange {
  start: number;
  end: number;
}

const FULL: LineRange = { start: 1, end: Number.POSITIVE_INFINITY };

/** Parses `git diff -U0` output into changed line ranges of the new file, keyed by
 *  repo-root relative path. Pure deletions (`+c,0`) count as line c; a deleted
 *  file (`+++ /dev/null`) counts as fully changed under its old path. */
export function parseDiff(diff: string): Map<string, LineRange[]> {
  const out = new Map<string, LineRange[]>();
  let oldPath: string | null = null;
  let current: string | null = null;
  // `---`/`+++` are file headers only between `diff --git` and the first `@@`; inside a hunk a
  // removed `-- x` / added `++x` line looks the same.
  let inHeader = true;
  for (const line of diff.split('\n')) {
    if (line.startsWith('diff --git ')) {
      inHeader = true;
      oldPath = null;
      current = null;
      continue;
    }
    if (!inHeader && !line.startsWith('@@')) continue;
    if (line.startsWith('--- ')) {
      const p = line.slice(4).trim();
      oldPath = p.startsWith('a/') ? p.slice(2) : null;
      continue;
    }
    if (line.startsWith('+++ ')) {
      const p = line.slice(4).trim();
      if (p === '/dev/null') {
        current = null;
        if (oldPath) out.set(oldPath, [FULL]);
      } else {
        current = p.startsWith('b/') ? p.slice(2) : p;
        if (!out.has(current)) out.set(current, []);
      }
      continue;
    }
    if (line.startsWith('@@')) inHeader = false;
    if (current && line.startsWith('@@')) {
      const m = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,(\d+))? @@/.exec(line);
      if (!m) continue;
      const c = Number(m[1]);
      const d = m[2] === undefined ? 1 : Number(m[2]);
      out.get(current)!.push({ start: c, end: d === 0 ? c : c + d - 1 });
    }
  }
  return out;
}

function realRoot(p: string): string {
  try {
    return realpathSync(p);
  } catch {
    return resolve(p);
  }
}

function shortMessage(err: unknown): string {
  const e = err as { stderr?: string | Buffer; message?: string };
  const stderr = e?.stderr ? String(e.stderr).trim() : '';
  const text = stderr || e?.message || String(err);
  return text.split('\n')[0].slice(0, 200);
}

/** Changed ranges keyed by project-relative path (from git, repo-root relative). */
function changedRangesFromGit(
  projectRoot: string,
  base: string,
  runGit: RunGit,
): Map<string, LineRange[]> | Extract<GetAffectedOutput, { error: string }> {
  let toplevel: string;
  let diff: string;
  let untracked: string;
  try {
    toplevel = runGit(['rev-parse', '--show-toplevel'], projectRoot).trim();
    diff = runGit(['-c', 'core.quotePath=false', 'diff', '-U0', '--no-color', base, '--'], projectRoot);
    untracked = runGit(['-c', 'core.quotePath=false', 'ls-files', '--others', '--exclude-standard', '--full-name'], projectRoot);
  } catch (err) {
    return { error: 'git_failed', message: shortMessage(err) };
  }

  const repoRanges = parseDiff(diff);
  for (const p of untracked.split('\n').map((s) => s.trim()).filter(Boolean)) repoRanges.set(p, [FULL]);

  const root = realRoot(projectRoot);
  const top = realRoot(toplevel);
  const out = new Map<string, LineRange[]>();
  for (const [repoPath, ranges] of repoRanges) {
    const rel = relative(root, resolve(top, repoPath));
    if (rel === '' || rel.startsWith('..') || isAbsolute(rel)) continue; // outside the project
    const key = normalizeRelPath(rel);
    out.set(key, [...(out.get(key) ?? []), ...ranges]);
  }
  return out;
}

interface SymbolRow {
  id: number;
  name: string;
  kind: string;
  start_line: number | null;
  end_line: number | null;
  path: string;
}

function changedSymbols(db: Database.Database, ranges: Map<string, LineRange[]>): SymbolRow[] {
  const stmt = db.prepare(
    `SELECT s.id, s.name, s.kind, s.start_line, s.end_line, f.path
     FROM symbols s JOIN files f ON s.file_id = f.id
     WHERE f.path = ? ORDER BY s.start_line, s.id`,
  );
  const out: SymbolRow[] = [];
  for (const [path, list] of ranges) {
    if (list.length === 0) continue;
    for (const s of stmt.all(path) as SymbolRow[]) {
      const hit = list.some((r) => {
        if (r.end === Number.POSITIVE_INFINITY) return true;
        if (s.start_line === null) return false;
        const end = s.end_line ?? s.start_line;
        return s.start_line <= r.end && end >= r.start;
      });
      if (hit) out.push(s);
    }
  }
  return out;
}

function importersOf(db: Database.Database, files: string[]): string[] {
  if (files.length === 0) return [];
  const placeholders = files.map(() => '?').join(', ');
  const rows = db
    .prepare(
      `SELECT DISTINCT ff.path AS path
       FROM dependencies d
       JOIN files ft ON d.to_file = ft.id
       JOIN files ff ON d.from_file = ff.id
       WHERE ft.path IN (${placeholders})`,
    )
    .all(...files) as Array<{ path: string }>;
  return rows.map((r) => r.path);
}

/** Impact analysis: symbols changed by `files` (all their symbols) or by the git diff
 *  against `base` (+ untracked files), and their transitive callers up to `max_depth`.
 *  Primary repo only. */
export function getAffected(
  repoSet: RepoSet,
  input: GetAffectedInput,
  runGit: RunGit = defaultRunGit,
): GetAffectedOutput {
  const repo = repoSet.primary;
  const projectRoot = repo.path || process.cwd();
  const maxDepth = input.max_depth ?? DEFAULT_AFFECTED_DEPTH;
  const limit = input.limit ?? DEFAULT_AFFECTED_LIMIT;

  let ranges: Map<string, LineRange[]>;
  if (input.files && input.files.length > 0) {
    ranges = new Map();
    for (const f of input.files) {
      const abs = resolveWithinRoot(projectRoot, f);
      if (!abs) continue;
      const rel = normalizeRelPath(relative(resolve(projectRoot), abs));
      if (rel) ranges.set(rel, [FULL]);
    }
  } else {
    const base = input.base ?? 'HEAD';
    if (!BASE_RE.test(base) || base.startsWith('-')) return { error: 'invalid_base' };
    const fromGit = changedRangesFromGit(projectRoot, base, runGit);
    if (!(fromGit instanceof Map)) return fromGit;
    ranges = fromGit;
  }

  const changedRows = changedSymbols(repo.db, ranges);
  const empty = { changed: [], affected: [], affected_files: [], truncated: false };
  if (changedRows.length === 0) return empty;

  const changedAll: ChangedSymbol[] = changedRows.map((s) => ({
    symbol: s.name,
    kind: s.kind,
    file: s.path,
    line: s.start_line ?? 0,
  }));

  // Reverse BFS over caller edges (module-level calls have no caller symbol).
  const incoming = new Map<number, CallEdge[]>();
  for (const e of buildCallGraph(repo.db).edges) {
    if (!e.from) continue;
    const list = incoming.get(e.to.id);
    if (list) list.push(e);
    else incoming.set(e.to.id, [e]);
  }

  const inferred = new Map<number, boolean>(); // symbol id → path contains an INFERRED edge
  for (const s of changedRows) inferred.set(s.id, false);
  const found = new Map<number, AffectedSymbol>();
  let frontier = changedRows.map((s) => s.id);
  for (let depth = 1; depth <= maxDepth && frontier.length > 0; depth++) {
    const next: number[] = [];
    for (const id of frontier) {
      for (const e of incoming.get(id) ?? []) {
        const caller = e.from!;
        const isInferred = inferred.get(id)! || e.confidence === 'INFERRED';
        const prev = found.get(caller.id);
        if (inferred.has(caller.id)) {
          // Same-depth alternative with a fully EXTRACTED path wins.
          if (prev && prev.depth === depth && prev.confidence === 'INFERRED' && !isInferred) {
            prev.confidence = 'EXTRACTED';
            prev.via = e.to.name;
            inferred.set(caller.id, false);
          }
          continue;
        }
        inferred.set(caller.id, isInferred);
        found.set(caller.id, {
          symbol: caller.name,
          kind: caller.kind,
          file: caller.file,
          line: caller.line,
          depth,
          via: e.to.name,
          confidence: isInferred ? 'INFERRED' : 'EXTRACTED',
        });
        next.push(caller.id);
      }
    }
    frontier = next;
  }

  const all = [...found.values()].sort(
    (a, b) => a.depth - b.depth || (a.file < b.file ? -1 : a.file > b.file ? 1 : 0) || a.line - b.line,
  );
  // `changed` is capped too: an untracked tree or a big `files` list must not blow up the response.
  const changed = changedAll.slice(0, limit);
  const truncated = all.length > limit || changedAll.length > limit;
  const affected = all.slice(0, limit);

  const changedFiles = [...new Set(changedAll.map((c) => c.file))];
  const changedFileSet = new Set(changedFiles);
  const files = new Set<string>(all.map((a) => a.file));
  for (const p of importersOf(repo.db, changedFiles)) files.add(p);
  const affected_files = [...files].filter((f) => !changedFileSet.has(f)).sort();

  return { changed, affected, affected_files, truncated };
}

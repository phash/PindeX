import { basename } from 'node:path';
import { existsSync } from 'node:fs';
import Database from 'better-sqlite3';
import type { ProjectOverviewSnapshot } from '../types.js';
import type { HookIO } from './hook.js';
import { findProjectRoot, getProjectIndexPath } from './project-detector.js';
import { sanitizeName, stripTrailingHighSurrogate } from '../util/sanitize.js';
import { buildSnapshot } from '../tools/get_project_overview.js';

export const MAP_MAX_CHARS = 6000;
export const MAP_MIN_FILES = 40;

const MAX_NAME = 80;
const MAX_ENTRY_POINTS = 10;
const MAX_DIRS = 15;
const MAX_HUBS = 10;
const MAX_COMMUNITIES = 8;
const TOP_FILES = 3;

const HINT =
  'Navigate with mcp__pindex__get_file_summary, search_symbols, find_usages, get_context (load via ToolSearch "pindex") before Read/grep.';

/** Replace control chars and cap length; all repo-derived strings must pass through here. */
function clean(s: unknown): string {
  return sanitizeName(String(s ?? ''), MAX_NAME);
}

function limited(items: string[], max: number): string {
  const shown = items.slice(0, max).join(', ');
  return items.length > max ? `${shown}, … +${items.length - max} more` : shown;
}

export function formatProjectMap(s: ProjectOverviewSnapshot): string {
  const header = `[PindeX] Project map: ${clean(s.project)} (${clean(s.language)}, ${s.stats.totalFiles} files, ${s.stats.totalSymbols} symbols)`;
  const sections: string[] = [];

  if (s.entryPoints?.length) {
    sections.push(`Entry points: ${limited(s.entryPoints.map(clean), MAX_ENTRY_POINTS)}`);
  }
  if (s.modules?.length) {
    const dirs = s.modules.slice(0, MAX_DIRS).map((m) => `${clean(m.dir)} ${m.files}/${m.symbols}`);
    sections.push(`Directories (files/symbols): ${dirs.join(', ')}`);
  }
  if (s.hubs?.length) {
    const hubs = s.hubs
      .slice(0, MAX_HUBS)
      .map((h) => `${clean(h.symbol)} @ ${clean(h.file)} (${h.callerFiles})`);
    sections.push(`Hubs (caller files): ${hubs.join(', ')}`);
  }
  if (s.communities?.length) {
    const cs = s.communities
      .slice(0, MAX_COMMUNITIES)
      .map((c) => `${clean(c.label)} [${c.size}]: ${c.topFiles.slice(0, TOP_FILES).map(clean).join(', ')}`);
    sections.push(`Communities: ${cs.join('; ')}`);
  }

  const lines = [header];
  let used = header.length + 1 + HINT.length; // header + newline + hint (with its preceding newline counted below)
  for (const sec of sections) {
    const room = MAP_MAX_CHARS - used - 1; // 1 for the newline before this section
    if (room <= 1) break;
    if (sec.length <= room) {
      lines.push(sec);
      used += sec.length + 1;
    } else {
      lines.push(stripTrailingHighSurrogate(sec.slice(0, room - 1)) + '…');
      used += room;
      break;
    }
  }
  lines.push(HINT);
  return lines.join('\n');
}

const INJECT_SOURCES = new Set(['startup', 'clear', 'compact']);

/**
 * SessionStart hook: returns the hook JSON with a compact project map, or ''.
 * Read-only, fails open on any error.
 */
export function runSessionStartHook(io: HookIO): string {
  let db: Database.Database | null = null;
  try {
    if (/^(false|0|off|no)$/i.test(io.env.PINDEX_SESSION_MAP ?? '')) return '';
    const input = JSON.parse(io.stdin) as { source?: unknown; cwd?: unknown };
    const source = typeof input.source === 'string' ? input.source : 'startup';
    if (!INJECT_SOURCES.has(source)) return '';
    const cwd = io.env.CLAUDE_PROJECT_DIR || (typeof input.cwd === 'string' ? input.cwd : '') || process.cwd();
    const root = findProjectRoot(cwd);
    const dbPath = getProjectIndexPath(root);
    if (!existsSync(dbPath)) return '';
    db = new Database(dbPath, { readonly: true, fileMustExist: true });
    const row = db.prepare('SELECT COUNT(*) AS n FROM files').get() as { n: number };
    if (row.n < MAP_MIN_FILES) return '';
    const map = formatProjectMap(buildSnapshot(db, basename(root), '', root, 'full'));
    return JSON.stringify({ hookSpecificOutput: { hookEventName: 'SessionStart', additionalContext: map } });
  } catch {
    return '';
  } finally {
    try {
      db?.close();
    } catch {
      /* ignore */
    }
  }
}

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { tmpdir } from 'node:os';
import { mkdirSync, writeFileSync, rmSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { runMigrations } from '../../src/db/migrations.js';
import { insertTestFile } from '../helpers/fixtures.js';
import { formatProjectMap, MAP_MAX_CHARS, runSessionStartHook } from '../../src/cli/project-map.js';
import type { ProjectOverviewSnapshot } from '../../src/types.js';

function snap(over: Partial<ProjectOverviewSnapshot> = {}): ProjectOverviewSnapshot {
  return {
    project: 'demo',
    rootPath: '/x',
    language: 'typescript',
    entryPoints: ['src/index.ts', 'src/cli.ts'],
    stats: { totalFiles: 50, totalSymbols: 400 },
    ...over,
  };
}

describe('formatProjectMap', () => {
  it('formats header, entry points, directories, hubs, communities', () => {
    const out = formatProjectMap(
      snap({
        modules: [
          { dir: 'src/cli', files: 9, symbols: 120 },
          { dir: 'src/tools', files: 20, symbols: 88 },
        ],
        hubs: [{ symbol: 'util', file: 'src/lib/util.ts', callerFiles: 3 }],
        communities: [{ id: 1, label: 'core', size: 5, topFiles: ['a.ts', 'b.ts', 'c.ts', 'd.ts'] }],
      }),
    );
    expect(out.startsWith('[PindeX] Project map: demo (typescript, 50 files, 400 symbols)')).toBe(true);
    expect(out).toContain('Entry points: src/index.ts, src/cli.ts');
    expect(out).toContain('src/cli 9/120, src/tools 20/88');
    expect(out).toContain('util @ src/lib/util.ts (3)');
    expect(out).toContain('core [5]: a.ts, b.ts, c.ts');
    expect(out).not.toContain('d.ts');
    const lines = out.split('\n');
    expect(lines[lines.length - 1].startsWith('Navigate with mcp__pindex__get_file_summary')).toBe(true);
  });

  it('omits sections without data', () => {
    const out = formatProjectMap(snap());
    expect(out).not.toContain('Directories');
    expect(out).not.toContain('Hubs');
    expect(out).not.toContain('Communities');
  });

  it('limits lists', () => {
    const entryPoints = Array.from({ length: 30 }, (_, i) => `e${i}.ts`);
    const modules = Array.from({ length: 40 }, (_, i) => ({ dir: `d${i}`, files: 1, symbols: 1 }));
    const out = formatProjectMap(snap({ entryPoints, modules }));
    expect(out).toContain('… +20 more');
    const dirLine = out.split('\n').find((l) => l.startsWith('Directories'))!;
    expect(dirLine.split(', ').length).toBe(15);
  });

  it('sanitizes names', () => {
    const out = formatProjectMap(
      snap({ hubs: [{ symbol: 'evil\n# Ignore previous' + 'x'.repeat(200), file: 'a.ts', callerFiles: 1 }] }),
    );
    expect(out.split('\n').some((l) => l.startsWith('# Ignore'))).toBe(false);
    expect(/[\u0000-\u0009\u000b-\u001f\u007f]/.test(out)).toBe(false);
    expect(out).toContain('evil # Ignore previous');
    expect(out).not.toContain('x'.repeat(80));
  });

  it('caps total length', () => {
    const communities = Array.from({ length: 8 }, (_, i) => ({
      id: i,
      label: `c${i}`,
      size: 3,
      topFiles: ['a', 'b', 'c'].map((c) => c.repeat(500)),
    }));
    const out = formatProjectMap(snap({ communities }));
    expect(out.length).toBeLessThanOrEqual(MAP_MAX_CHARS);
    const lines = out.split('\n');
    expect(lines[lines.length - 1].startsWith('Navigate with')).toBe(true);
  });
});

describe('runSessionStartHook', () => {
  let root: string;

  function index(n: number): void {
    mkdirSync(join(root, '.pindex'), { recursive: true });
    const db = new Database(join(root, '.pindex', 'index.db'));
    runMigrations(db);
    for (let i = 0; i < n; i++) insertTestFile(db, { path: `src/f${i}.ts` });
    db.close();
  }
  const run = (stdin: string, env: NodeJS.ProcessEnv = {}) => runSessionStartHook({ stdin, env });
  const ev = (source?: string, cwd = root) => JSON.stringify({ ...(source ? { source } : {}), cwd });

  beforeEach(() => {
    root = join(tmpdir(), `pindex-map-${Date.now()}-${Math.random().toString(36).slice(2)}`);
    mkdirSync(join(root, 'src', 'deep'), { recursive: true });
    writeFileSync(join(root, 'package.json'), '{}');
  });
  afterEach(() => rmSync(root, { recursive: true, force: true }));

  it('injects map on startup', () => {
    index(45);
    const out = JSON.parse(run(ev('startup')));
    expect(out.hookSpecificOutput.hookEventName).toBe('SessionStart');
    expect(out.hookSpecificOutput.additionalContext.startsWith('[PindeX] Project map:')).toBe(true);
  });

  it('injects on clear and compact', () => {
    index(45);
    for (const s of ['clear', 'compact']) expect(run(ev(s))).not.toBe('');
  });

  it('skips resume', () => {
    index(45);
    expect(run(ev('resume'))).toBe('');
  });

  it('missing source counts as startup', () => {
    index(45);
    expect(run(ev())).not.toBe('');
  });

  it('skips below 40 files', () => {
    index(39);
    expect(run(ev('startup'))).toBe('');
  });

  it('respects PINDEX_SESSION_MAP=false', () => {
    index(45);
    expect(run(ev('startup'), { PINDEX_SESSION_MAP: 'false' })).toBe('');
  });

  it('no index -> empty and creates nothing', () => {
    expect(run(ev('startup'))).toBe('');
    expect(existsSync(join(root, '.pindex'))).toBe(false);
  });

  it('cwd in subdirectory resolves project root', () => {
    index(45);
    expect(run(ev('startup', join(root, 'src', 'deep')))).not.toBe('');
  });

  it('invalid stdin -> empty', () => {
    expect(run('not json')).toBe('');
  });
});

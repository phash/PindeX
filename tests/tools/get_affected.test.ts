import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import type Database from 'better-sqlite3';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync, mkdirSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createTestDb } from '../helpers/db.js';
import { insertTestFile, insertTestSymbol, insertTestRef, insertTestDependency } from '../helpers/fixtures.js';
import { RepoSet } from '../../src/federation/repo-set.js';
import { getAffected, parseDiff, type RunGit } from '../../src/tools/get_affected.js';

const ROOT = '/tmp/proj';

/** Fake git: answers by subcommand; records the calls. */
function fakeGit(diff: string, untracked = '', toplevel = ROOT): RunGit & { calls: string[][] } {
  const calls: string[][] = [];
  const fn = ((args: string[]) => {
    calls.push(args);
    if (args.includes('rev-parse')) return `${toplevel}\n`;
    if (args.includes('ls-files')) return untracked;
    if (args.includes('diff')) return diff;
    throw new Error('unexpected git call');
  }) as unknown as RunGit & { calls: string[][] };
  fn.calls = calls;
  return fn;
}

describe('parseDiff', () => {
  it('parses multiple hunks, deletions (d=0) and omitted counts', () => {
    const diff = [
      'diff --git a/src/a.ts b/src/a.ts',
      '--- a/src/a.ts',
      '+++ b/src/a.ts',
      '@@ -1,2 +1,3 @@ foo',
      '+x',
      '@@ -10,3 +11,0 @@',
      '-y',
      '@@ -20 +20 @@',
      'diff --git a/src/b.ts b/src/b.ts',
      'new file mode 100644',
      '--- /dev/null',
      '+++ b/src/b.ts',
      '@@ -0,0 +1,5 @@',
    ].join('\n');
    expect(parseDiff(diff)).toEqual(
      new Map([
        ['src/a.ts', [{ start: 1, end: 3 }, { start: 11, end: 11 }, { start: 20, end: 20 }]],
        ['src/b.ts', [{ start: 1, end: 5 }]],
      ]),
    );
  });

  it('does not mistake hunk lines starting with -- / ++ for file headers', () => {
    const diff = [
      'diff --git a/src/a.sql b/src/a.sql',
      '--- a/src/a.sql',
      '+++ b/src/a.sql',
      '@@ -3 +3 @@',
      '--- old comment',
      '+++ new comment',
      '@@ -9,0 +10,2 @@',
      '+x',
      '+y',
    ].join('\n');
    expect(parseDiff(diff)).toEqual(new Map([['src/a.sql', [{ start: 3, end: 3 }, { start: 10, end: 11 }]]]));
  });

  it('treats a deleted file as fully changed', () => {
    const diff = ['--- a/src/gone.ts', '+++ /dev/null', '@@ -1,4 +0,0 @@'].join('\n');
    expect(parseDiff(diff).get('src/gone.ts')).toEqual([{ start: 1, end: Number.POSITIVE_INFINITY }]);
  });
});

describe('getAffected', () => {
  let db: Database.Database;
  let repoSet: RepoSet;
  let core: number;
  let svc: number;
  let api: number;
  let leaf: number;
  let mid: number;
  let top: number;
  let other: number;

  beforeEach(() => {
    db = createTestDb();
    repoSet = RepoSet.fromServerConfig(db, 'local', [], ROOT);
    core = insertTestFile(db, { path: 'src/core.ts', hash: 'c' });
    svc = insertTestFile(db, { path: 'src/svc.ts', hash: 's' });
    api = insertTestFile(db, { path: 'src/api.ts', hash: 'a' });
    leaf = insertTestSymbol(db, { fileId: core, name: 'leaf', startLine: 1, endLine: 5 });
    other = insertTestSymbol(db, { fileId: core, name: 'other', startLine: 10, endLine: 15 });
    mid = insertTestSymbol(db, { fileId: svc, name: 'mid', startLine: 3, endLine: 8 });
    top = insertTestSymbol(db, { fileId: api, name: 'top', startLine: 2, endLine: 6 });
    insertTestDependency(db, svc, core, 'leaf');
    insertTestDependency(db, api, svc, 'mid');
    insertTestRef(db, svc, 'leaf', 4, { callerSymbolId: mid }); // EXTRACTED via import
    insertTestRef(db, api, 'mid', 3, { callerSymbolId: top }); // EXTRACTED via import
  });

  it('uses all symbols of the given files and walks callers transitively', () => {
    const res = getAffected(repoSet, { files: ['src/core.ts'] }, fakeGit(''));
    expect(res).toEqual({
      changed: [
        { symbol: 'leaf', kind: 'function', file: 'src/core.ts', line: 1 },
        { symbol: 'other', kind: 'function', file: 'src/core.ts', line: 10 },
      ],
      affected: [
        { symbol: 'mid', kind: 'function', file: 'src/svc.ts', line: 3, depth: 1, via: 'leaf', confidence: 'EXTRACTED' },
        { symbol: 'top', kind: 'function', file: 'src/api.ts', line: 2, depth: 2, via: 'mid', confidence: 'EXTRACTED' },
      ],
      affected_files: ['src/api.ts', 'src/svc.ts'],
      truncated: false,
    });
  });

  it('does not call git when files are given', () => {
    const git = fakeGit('');
    getAffected(repoSet, { files: ['src/core.ts'] }, git);
    expect(git.calls).toEqual([]);
  });

  it('ignores files escaping the project root', () => {
    const res = getAffected(repoSet, { files: ['../../etc/passwd'] }, fakeGit(''));
    expect(res).toEqual({ changed: [], affected: [], affected_files: [], truncated: false });
  });

  it('maps diff hunks onto overlapping symbols only', () => {
    const diff = ['--- a/src/core.ts', '+++ b/src/core.ts', '@@ -12,1 +12,2 @@'].join('\n');
    const res = getAffected(repoSet, {}, fakeGit(diff));
    expect('error' in res).toBe(false);
    if ('error' in res) return;
    expect(res.changed.map((c) => c.symbol)).toEqual(['other']);
    expect(res.affected).toEqual([]);
    // importers of the changed file still show up
    expect(res.affected_files).toEqual(['src/svc.ts']);
  });

  it('counts a pure deletion as its anchor line', () => {
    const diff = ['--- a/src/core.ts', '+++ b/src/core.ts', '@@ -3,2 +2,0 @@'].join('\n');
    const res = getAffected(repoSet, {}, fakeGit(diff));
    if ('error' in res) throw new Error('unexpected error');
    expect(res.changed.map((c) => c.symbol)).toEqual(['leaf']);
  });

  it('passes base to git diff and includes untracked files as fully changed', () => {
    const git = fakeGit('', 'src/api.ts\n');
    const res = getAffected(repoSet, { base: 'main~1' }, git);
    if ('error' in res) throw new Error('unexpected error');
    expect(res.changed.map((c) => c.symbol)).toEqual(['top']);
    const diffCall = git.calls.find((c) => c.includes('diff'));
    expect(diffCall).toContain('main~1');
    expect(diffCall?.indexOf('main~1')).toBeLessThan(diffCall!.indexOf('--'));
  });

  it('maps repo-root relative paths to project-relative and skips files outside', () => {
    const diff = [
      '--- a/pkg/src/core.ts', '+++ b/pkg/src/core.ts', '@@ -1 +1 @@',
      '--- a/elsewhere/x.ts', '+++ b/elsewhere/x.ts', '@@ -1 +1 @@',
    ].join('\n');
    const nested = RepoSet.fromServerConfig(db, 'local', [], '/tmp/repo/pkg');
    const res = getAffected(nested, {}, fakeGit(diff, '', '/tmp/repo'));
    if ('error' in res) throw new Error('unexpected error');
    expect(res.changed.map((c) => c.symbol)).toEqual(['leaf']);
  });

  it('respects max_depth', () => {
    const res = getAffected(repoSet, { files: ['src/core.ts'], max_depth: 1 }, fakeGit(''));
    if ('error' in res) throw new Error('unexpected error');
    expect(res.affected.map((a) => a.symbol)).toEqual(['mid']);
    expect(res.affected_files).toEqual(['src/svc.ts']);
  });

  it('terminates on cycles and never lists changed symbols as affected', () => {
    insertTestRef(db, core, 'top', 2, { callerSymbolId: leaf }); // leaf → top: cycle leaf→top→mid→leaf
    const res = getAffected(repoSet, { files: ['src/core.ts'], max_depth: 8 }, fakeGit(''));
    if ('error' in res) throw new Error('unexpected error');
    expect(res.affected.map((a) => a.symbol)).toEqual(['mid', 'top']);
  });

  it('propagates INFERRED along the path', () => {
    // A caller in a file without import relation → INFERRED (unique name)
    const ext = insertTestFile(db, { path: 'src/ext.ts', hash: 'e' });
    const far = insertTestSymbol(db, { fileId: ext, name: 'far', startLine: 1, endLine: 4 });
    const farther = insertTestSymbol(db, { fileId: ext, name: 'farther', startLine: 6, endLine: 9 });
    insertTestRef(db, ext, 'leaf', 2, { callerSymbolId: far }); // INFERRED
    insertTestRef(db, ext, 'far', 7, { callerSymbolId: farther }); // EXTRACTED (same file)
    const res = getAffected(repoSet, { files: ['src/core.ts'] }, fakeGit(''));
    if ('error' in res) throw new Error('unexpected error');
    const byName = Object.fromEntries(res.affected.map((a) => [a.symbol, a]));
    expect(byName.far).toMatchObject({ depth: 1, confidence: 'INFERRED' });
    expect(byName.farther).toMatchObject({ depth: 2, via: 'far', confidence: 'INFERRED' });
    expect(byName.top).toMatchObject({ confidence: 'EXTRACTED' });
  });

  it('caps at limit and sets truncated', () => {
    const res = getAffected(repoSet, { files: ['src/core.ts'], limit: 1 }, fakeGit(''));
    if ('error' in res) throw new Error('unexpected error');
    expect(res.affected).toHaveLength(1);
    expect(res.affected[0].symbol).toBe('mid');
    expect(res.truncated).toBe(true);
  });

  it('caps changed at limit too and keeps importers of all changed files', () => {
    const res = getAffected(repoSet, { files: ['src/core.ts'], limit: 1, max_depth: 1 }, fakeGit(''));
    if ('error' in res) throw new Error('unexpected error');
    expect(res.changed).toHaveLength(1);
    expect(res.truncated).toBe(true);
    expect(res.affected_files).toEqual(['src/svc.ts']);
  });

  it('rejects an invalid base', () => {
    const git = fakeGit('');
    expect(getAffected(repoSet, { base: '--output=/tmp/x' }, git)).toEqual({ error: 'invalid_base' });
    expect(getAffected(repoSet, { base: 'a b' }, git)).toEqual({ error: 'invalid_base' });
    expect(getAffected(repoSet, { base: 'x;rm' }, git)).toEqual({ error: 'invalid_base' });
    expect(git.calls).toEqual([]);
  });

  it('reports git failures', () => {
    const failing: RunGit = () => {
      throw new Error('fatal: not a git repository (or any of the parent directories): .git');
    };
    const res = getAffected(repoSet, {}, failing);
    expect(res).toMatchObject({ error: 'git_failed' });
    expect((res as { message: string }).message).toContain('not a git repository');
  });
});

describe('getAffected with a real git repo', () => {
  let dir: string;

  beforeEach(() => {
    dir = realpathSync(mkdtempSync(join(tmpdir(), 'pindex-affected-')));
    const git = (...args: string[]) =>
      execFileSync('git', args, { cwd: dir, stdio: 'pipe', env: { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null' } });
    git('init', '-q');
    git('config', 'user.email', 't@example.com');
    git('config', 'user.name', 't');
    mkdirSync(join(dir, 'src'));
    writeFileSync(join(dir, 'src/a.ts'), 'export function a() {\n  return 1;\n}\n\nexport function b() {\n  return 2;\n}\n');
    git('add', '.');
    git('commit', '-q', '-m', 'init');
    writeFileSync(join(dir, 'src/a.ts'), 'export function a() {\n  return 1;\n}\n\nexport function b() {\n  return 3;\n}\n');
    writeFileSync(join(dir, 'src/new.ts'), 'export function n() {}\n');
  });

  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it('finds changed symbols from the working tree diff and untracked files', () => {
    const db = createTestDb();
    const fa = insertTestFile(db, { path: 'src/a.ts', hash: 'a' });
    const fn = insertTestFile(db, { path: 'src/new.ts', hash: 'n' });
    insertTestSymbol(db, { fileId: fa, name: 'a', startLine: 1, endLine: 3 });
    insertTestSymbol(db, { fileId: fa, name: 'b', startLine: 5, endLine: 7 });
    insertTestSymbol(db, { fileId: fn, name: 'n', startLine: 1, endLine: 1 });
    const res = getAffected(RepoSet.fromServerConfig(db, 'local', [], dir), {});
    if ('error' in res) throw new Error(`unexpected error: ${JSON.stringify(res)}`);
    expect(res.changed.map((c) => c.symbol).sort()).toEqual(['b', 'n']);
  });

  it('reports an unknown ref as git_failed', () => {
    const db = createTestDb();
    const res = getAffected(RepoSet.fromServerConfig(db, 'local', [], dir), { base: 'nope-ref' });
    expect(res).toMatchObject({ error: 'git_failed' });
  });
});

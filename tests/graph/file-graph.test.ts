import { describe, it, expect } from 'vitest';
import type Database from 'better-sqlite3';
import { createTestDb } from '../helpers/db.js';
import {
  insertTestFile,
  insertTestSymbol,
  insertTestDependency,
  insertTestRef,
} from '../helpers/fixtures.js';
import { buildFileGraph, buildGraphView } from '../../src/graph/file-graph.js';

/** util.ts is imported by more.ts and called (twice) from c0, once from c1/c2. */
function graphDb(): Database.Database {
  const g = createTestDb();
  const lib = insertTestFile(g, { path: 'src/lib/util.ts' });
  const lib2 = insertTestFile(g, { path: 'src/lib/more.ts', language: 'javascript' });
  insertTestFile(g, { path: 'src/lonely.ts' });
  insertTestSymbol(g, { fileId: lib, name: 'util', kind: 'function', startLine: 1, endLine: 2 });
  insertTestDependency(g, lib2, lib);
  for (let i = 0; i < 3; i++) {
    const f = insertTestFile(g, { path: `src/app/c${i}.ts` });
    insertTestRef(g, f, 'util', 5);
    if (i === 0) insertTestRef(g, f, 'util', 7);
  }
  return g;
}

describe('buildFileGraph', () => {
  it('weights imports 1 per pair and calls +1 per edge', () => {
    const g = buildFileGraph(graphDb())!;
    expect(g.weighted).toEqual([
      ['src/app/c0.ts', 'src/lib/util.ts', 2],
      ['src/app/c1.ts', 'src/lib/util.ts', 1],
      ['src/app/c2.ts', 'src/lib/util.ts', 1],
      ['src/lib/more.ts', 'src/lib/util.ts', 1],
    ]);
    expect(g.degree.get('src/lib/util.ts')).toBe(5);
    expect(g.degree.has('src/lonely.ts')).toBe(false);
    expect(g.assignment.has('src/lonely.ts')).toBe(false);
    expect(g.edges).toHaveLength(4);
  });

  it('filters built-in method noise on foreign receivers', () => {
    const db = createTestDb();
    const rs = insertTestFile(db, { path: 'src/repo-set.ts' });
    insertTestSymbol(db, { fileId: rs, name: 'filter', kind: 'method', startLine: 1, endLine: 2 });
    const c = insertTestFile(db, { path: 'src/c.ts' });
    insertTestRef(db, c, 'filter', 3, { receiver: 'repos' });
    const g = buildFileGraph(db)!;
    expect(g.edges).toEqual([]);
    expect(g.weighted).toEqual([]);
  });

  it('requireCallEdges returns undefined without call edges, otherwise builds from imports', () => {
    const db = createTestDb();
    const a = insertTestFile(db, { path: 'a.ts' });
    const b = insertTestFile(db, { path: 'b.ts' });
    insertTestDependency(db, a, b);
    expect(buildFileGraph(db, { requireCallEdges: true })).toBeUndefined();
    const g = buildFileGraph(db)!;
    expect(g.weighted).toEqual([['a.ts', 'b.ts', 1]]);
    expect(g.assignment.get('a.ts')).toBe(g.assignment.get('b.ts'));
  });
});

describe('buildGraphView', () => {
  it('returns connected nodes sorted by degree with language and community', () => {
    const v = buildGraphView(graphDb());
    expect(v.nodes.map((n) => n.id)).toEqual([
      'src/lib/util.ts',
      'src/app/c0.ts',
      'src/app/c1.ts',
      'src/app/c2.ts',
      'src/lib/more.ts',
    ]);
    expect(v.nodes[0]).toMatchObject({ degree: 5, language: 'typescript' });
    expect(v.nodes.find((n) => n.id === 'src/lib/more.ts')!.language).toBe('javascript');
    expect(v.links).toHaveLength(4);
    expect(v.links[0]).toEqual({ source: 'src/app/c0.ts', target: 'src/lib/util.ts', weight: 2 });
    expect(v.truncated).toBe(false);
    expect(v.totalNodes).toBe(5);
    const ids = new Set(v.nodes.map((n) => n.community));
    expect(v.communities.map((c) => c.id).sort()).toEqual([...ids].sort());
    expect(v.communities[0].label).toBeTruthy();
  });

  it('truncates to maxNodes and keeps only links among kept nodes', () => {
    const v = buildGraphView(graphDb(), 2);
    expect(v.nodes.map((n) => n.id)).toEqual(['src/lib/util.ts', 'src/app/c0.ts']);
    expect(v.links).toEqual([{ source: 'src/app/c0.ts', target: 'src/lib/util.ts', weight: 2 }]);
    expect(v.truncated).toBe(true);
    expect(v.totalNodes).toBe(5);
  });

  it('works from imports alone and is empty for an edgeless project', () => {
    const db = createTestDb();
    const a = insertTestFile(db, { path: 'a.ts' });
    const b = insertTestFile(db, { path: 'b.ts' });
    insertTestDependency(db, a, b);
    expect(buildGraphView(db).nodes).toHaveLength(2);

    const empty = createTestDb();
    insertTestFile(empty, { path: 'x.ts' });
    expect(buildGraphView(empty)).toEqual({
      nodes: [], links: [], communities: [], truncated: false, totalNodes: 0,
    });
  });
});

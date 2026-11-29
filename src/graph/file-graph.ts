import type Database from 'better-sqlite3';
import { buildCallGraph, isBuiltinMethodNoise, type CallEdge } from './call-graph.js';
import { detectCommunities, summarizeCommunities, type Community } from './communities.js';

export interface FileGraph {
  /** Undirected file pairs (a < b), sorted by key, with summed weight. */
  weighted: Array<[string, string, number]>;
  /** Summed edge weight per file. */
  degree: Map<string, number>;
  /** File → community id (isolated files absent). */
  assignment: Map<string, number>;
  /** Call edges without built-in-method noise. */
  edges: CallEdge[];
}

export interface BuildFileGraphOptions {
  /** Paths fed to community detection; defaults to every indexed file. */
  files?: Array<{ path: string }>;
  /** Return undefined when the project has no call edges at all (overview semantics). */
  requireCallEdges?: boolean;
}

const pairKey = (a: string, b: string): string => (a < b ? `${a}\0${b}` : `${b}\0${a}`);

/**
 * Weighted file graph from import dependencies and call edges: each distinct import pair
 * weighs 1, every call edge (fromFile → callee file) adds 1. Built-in-named member calls on
 * foreign receivers (`arr.filter()`) are left out.
 */
export function buildFileGraph(
  db: Database.Database,
  opts: BuildFileGraphOptions = {},
): FileGraph | undefined {
  const all = buildCallGraph(db).edges;
  if (opts.requireCallEdges && all.length === 0) return undefined;
  const edges = all.filter((e) => !isBuiltinMethodNoise(e));

  const pairWeights = new Map<string, number>();
  // Imports: weight 1 per distinct file pair (either direction counts once).
  const deps = db
    .prepare(
      `SELECT DISTINCT f1.path AS a, f2.path AS b FROM dependencies d
       JOIN files f1 ON d.from_file = f1.id JOIN files f2 ON d.to_file = f2.id`,
    )
    .all() as Array<{ a: string; b: string }>;
  for (const { a, b } of deps) {
    if (a !== b) pairWeights.set(pairKey(a, b), 1);
  }
  // Calls: weight 1 per call edge, aggregated by (fromFile, to.file).
  for (const e of edges) {
    if (e.fromFile === e.to.file) continue;
    const k = pairKey(e.fromFile, e.to.file);
    pairWeights.set(k, (pairWeights.get(k) ?? 0) + 1);
  }

  const weighted: Array<[string, string, number]> = [];
  const degree = new Map<string, number>();
  for (const [k, w] of [...pairWeights.entries()].sort((x, y) => (x[0] < y[0] ? -1 : 1))) {
    const [a, b] = k.split('\0');
    weighted.push([a, b, w]);
    degree.set(a, (degree.get(a) ?? 0) + w);
    degree.set(b, (degree.get(b) ?? 0) + w);
  }

  const files =
    opts.files ?? (db.prepare('SELECT path FROM files').all() as Array<{ path: string }>);
  const assignment = detectCommunities(files.map((f) => f.path), weighted);
  return { weighted, degree, assignment, edges };
}

export interface GraphNode { id: string; community: number; degree: number; language: string }
export interface GraphLink { source: string; target: string; weight: number }
export interface GraphView {
  nodes: GraphNode[];
  links: GraphLink[];
  communities: Community[];
  truncated: boolean;
  totalNodes: number;
}

/**
 * Renderable view of the file graph: connected files only, the top `maxNodes` by degree
 * (ties path asc), links among the kept nodes, and the communities they belong to.
 * Works from imports alone when the project has no call edges.
 */
export function buildGraphView(db: Database.Database, maxNodes = 150): GraphView {
  const langRows = db.prepare('SELECT path, language FROM files').all() as Array<{
    path: string;
    language: string;
  }>;
  const language = new Map(langRows.map((r) => [r.path, r.language]));
  const g = buildFileGraph(db, { files: langRows })!;

  const connected = [...g.degree.entries()]
    .filter(([, d]) => d > 0)
    .sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
  const kept = connected.slice(0, Math.max(0, maxNodes));
  const keptSet = new Set(kept.map(([p]) => p));

  const nodes: GraphNode[] = kept.map(([id, degree]) => ({
    id,
    community: g.assignment.get(id) ?? -1,
    degree,
    language: language.get(id) ?? 'unknown',
  }));
  const links: GraphLink[] = g.weighted
    .filter(([a, b]) => keptSet.has(a) && keptSet.has(b))
    .map(([source, target, weight]) => ({ source, target, weight }));
  const usedIds = new Set(nodes.map((n) => n.community));
  const communities = summarizeCommunities(g.assignment, g.degree, Infinity).filter((c) =>
    usedIds.has(c.id),
  );

  return {
    nodes,
    links,
    communities,
    truncated: connected.length > kept.length,
    totalNodes: connected.length,
  };
}

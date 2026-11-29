import { describe, it, expect, afterEach } from 'vitest';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { parseFile } from '../../src/indexer/parser.js';
import { Indexer } from '../../src/indexer/index.js';
import { runMigrations } from '../../src/db/migrations.js';
import { RepoSet } from '../../src/federation/repo-set.js';
import { findUsages } from '../../src/tools/find_usages.js';
import type { ParsedFile } from '../../src/types.js';

// Real tree-sitter grammars (no tests/setup.ts mocks in the integration config).

function endLineOf(parsed: ParsedFile, name: string): number | undefined {
  return parsed.symbols.find((s) => s.name === name)?.endLine;
}

function refs(parsed: ParsedFile): string[] {
  return parsed.references.map((r) => `${r.kind}:${r.receiver ?? ''}.${r.callee}@${r.caller ?? '-'}`);
}

describe('tree-sitter enrichment for regex-parsed languages', () => {
  it('python: ranges + calls', () => {
    const p = parseFile('a.py', [
      'class Foo:',            // 1
      '    def bar(self):',    // 2
      '        self.baz()',    // 3
      '',                      // 4
      'def helper(n):',        // 5
      '    x = Foo()',         // 6
      '    return os.path.join(x)', // 7
      '',
    ].join('\n'));
    expect(endLineOf(p, 'Foo')).toBe(3);
    expect(endLineOf(p, 'helper')).toBe(7);
    // method missed by the regex parser is added from the AST
    expect(p.symbols.find((s) => s.name === 'bar')).toMatchObject({ kind: 'method', startLine: 2, endLine: 3 });
    expect(p.symbols.map((s) => s.startLine)).toEqual([1, 2, 5]);
    expect(refs(p)).toEqual(expect.arrayContaining([
      'call:self.baz@bar', 'call:.Foo@helper', 'call:os.path.join@helper',
    ]));
  });

  it('go: ranges + calls', () => {
    const p = parseFile('a.go', [
      'package main',          // 1
      'type S struct {',       // 2
      '  a int',               // 3
      '}',                     // 4
      'func (s *S) M() {',     // 5
      '  s.N()',               // 6
      '}',                     // 7
      'func F() {',            // 8
      '  G()',                 // 9
      '  fmt.Println(1)',      // 10
      '}',                     // 11
    ].join('\n'));
    expect(endLineOf(p, 'S')).toBe(4);
    expect(endLineOf(p, 'M')).toBe(7);
    expect(endLineOf(p, 'F')).toBe(11);
    expect(refs(p)).toEqual(expect.arrayContaining(['call:s.N@M', 'call:.G@F', 'call:fmt.Println@F']));
  });

  it('java: ranges, calls and new', () => {
    const p = parseFile('A.java', [
      '@Deprecated',           // 1
      'public class A {',      // 2
      '  public void m() {',   // 3
      '    this.x();',         // 4
      '    foo.bar();',        // 5
      '    B b = new B();',    // 6
      '  }',                   // 7
      '}',                     // 8
    ].join('\n'));
    expect(endLineOf(p, 'A')).toBe(8);
    expect(endLineOf(p, 'm')).toBe(7);
    expect(refs(p)).toEqual(expect.arrayContaining(['call:this.x@m', 'call:foo.bar@m', 'new:.B@m']));
  });

  it('rust: ranges + calls', () => {
    const p = parseFile('a.rs', [
      'pub struct S {',        // 1
      '    a: i32,',           // 2
      '}',                     // 3
      'fn f() {',              // 4
      '    g();',              // 5
      '    s.m();',            // 6
      '    Vec::new();',       // 7
      '}',                     // 8
    ].join('\n'));
    expect(endLineOf(p, 'S')).toBe(3);
    expect(endLineOf(p, 'f')).toBe(8);
    expect(refs(p)).toEqual(expect.arrayContaining(['call:.g@f', 'call:s.m@f', 'call:Vec.new@f']));
  });

  it('csharp: ranges, calls and new', () => {
    const p = parseFile('A.cs', [
      'public class A {',              // 1
      '    public void M() {',         // 2
      '        this.X();',             // 3
      '        Foo.Bar();',            // 4
      '        Init();',               // 5
      '        var l = new List<int>();', // 6
      '    }',                         // 7
      '}',                             // 8
    ].join('\n'));
    expect(endLineOf(p, 'A')).toBe(8);
    expect(endLineOf(p, 'M')).toBe(7);
    expect(refs(p)).toEqual(expect.arrayContaining([
      'call:this.X@M', 'call:Foo.Bar@M', 'call:.Init@M', 'new:.List@M',
    ]));
  });

  it('ruby: ranges, calls and Foo.new', () => {
    const p = parseFile('a.rb', [
      'module M',              // 1
      '  class C',             // 2
      '    def m(x)',          // 3
      '      foo(x)',          // 4
      '      self.bar',        // 5
      '      C.new',           // 6
      '    end',               // 7
      '  end',                 // 8
      'end',                   // 9
    ].join('\n'));
    expect(endLineOf(p, 'M')).toBe(9);
    expect(endLineOf(p, 'C')).toBe(8);
    expect(endLineOf(p, 'm')).toBe(7);
    expect(refs(p)).toEqual(expect.arrayContaining(['call:.foo@m', 'call:self.bar@m', 'new:.C@m']));
  });

  it('ruby: class Foo::Bar extends the regex symbol instead of adding a duplicate', () => {
    const p = parseFile('b.rb', ['class Foo::Bar', '  def go', '    run', '  end', 'end'].join('\n'));
    const classes = p.symbols.filter((s) => s.kind === 'class');
    expect(classes.map((s) => s.name)).toEqual(['Foo']);
    expect(classes[0].endLine).toBe(5);
    expect(p.symbols.some((s) => s.name.includes('::'))).toBe(false);
  });

  it('php: ranges, calls and new', () => {
    const p = parseFile('a.php', [
      '<?php',                     // 1
      'class A {',                 // 2
      '  public function m() {',   // 3
      '    $this->x();',           // 4
      '    B::s();',               // 5
      '    new \\App\\C();',       // 6
      '  }',                       // 7
      '}',                         // 8
      'function f() { g(); }',     // 9
    ].join('\n'));
    expect(endLineOf(p, 'A')).toBe(8);
    expect(endLineOf(p, 'm')).toBe(7);
    expect(endLineOf(p, 'f')).toBe(9);
    expect(refs(p)).toEqual(expect.arrayContaining([
      'call:$this.x@m', 'call:B.s@m', 'new:.C@m', 'call:.g@f',
    ]));
  });

  it('python: async methods, nested classes, no duplicates', () => {
    const p = parseFile('b.py', [
      'class Outer:',                 // 1
      '    class Inner:',             // 2
      '        def deep(self):',      // 3
      '            pass',             // 4
      '    async def run(self):',     // 5
      '        await self.go()',      // 6
      '',
    ].join('\n'));
    expect(p.symbols.map((s) => `${s.kind}:${s.name}:${s.startLine}-${s.endLine}`)).toEqual([
      'class:Outer:1-6', 'class:Inner:2-4', 'method:deep:3-4', 'method:run:5-6',
    ]);
    expect(p.symbols.find((s) => s.name === 'run')?.isAsync).toBe(true);
    expect(refs(p)).toContain('call:self.go@run');
  });

  it('rust: fn in impl/trait becomes a method with range and caller', () => {
    const p = parseFile('b.rs', [
      'struct S;',                    // 1
      'impl S {',                     // 2
      '    pub async fn load(&self) {', // 3
      '        self.parse();',        // 4
      '    }',                        // 5
      '    fn parse(&self) {',        // 6
      '        helper();',            // 7
      '    }',                        // 8
      '}',                            // 9
      'fn helper() {}',               // 10
    ].join('\n'));
    expect(p.symbols.find((s) => s.name === 'load')).toMatchObject({ kind: 'method', startLine: 3, endLine: 5, isAsync: true });
    expect(p.symbols.find((s) => s.name === 'parse')).toMatchObject({ kind: 'method', startLine: 6, endLine: 8 });
    expect(p.symbols.find((s) => s.name === 'helper')).toMatchObject({ kind: 'function', startLine: 10 });
    expect(p.symbols.filter((s) => s.name === 'helper')).toHaveLength(1);
    expect(refs(p)).toEqual(expect.arrayContaining(['call:self.parse@load', 'call:.helper@parse']));
  });

  it('java: new with generics + anonymous class body → base type name', () => {
    const body = Array.from({ length: 400 }, (_, i) => `    int f${i} = ${i};`).join('\n');
    const p = parseFile('N.java', [
      'class N {',
      '  void m() {',
      '    Foo<Bar> x = new Foo<Bar>() {',
      body,
      '    };',
      '    Object y = new a.b.Baz<T>();',
      '  }',
      '}',
    ].join('\n'));
    const news = p.references.filter((r) => r.kind === 'new').map((r) => r.callee);
    expect(news).toEqual(['Foo', 'Baz']);
  });

  it('csharp: new with qualified/generic types', () => {
    const p = parseFile('N.cs', 'class N { void M() { new A.B.C(); new X.Y<Z>(); } }');
    expect(p.references.filter((r) => r.kind === 'new').map((r) => r.callee)).toEqual(['C', 'Y']);
  });

  it('kotlin stays regex-only (no references)', () => {
    expect(parseFile('a.kt', 'fun a() {\n  b()\n}\n').references).toEqual([]);
  });
});

describe('call graph end-to-end for Python', () => {
  let root: string | null = null;
  afterEach(() => { if (root) rmSync(root, { recursive: true, force: true }); root = null; });

  it('find_usages returns Python call sites with their caller', async () => {
    root = mkdtempSync(join(tmpdir(), 'pindex-ts-langs-'));
    writeFileSync(join(root, 'util.py'), 'def validate(x):\n    return bool(x)\n');
    writeFileSync(join(root, 'app.py'), [
      'from util import validate',
      '',
      'def handle(req):',
      '    if validate(req):',
      '        return 1',
      '    return 0',
      '',
    ].join('\n'));

    const db = new Database(':memory:');
    runMigrations(db);
    await new Indexer({ db, projectRoot: root, languages: ['python'], lspEnabled: false }).indexAll();

    const result = findUsages(RepoSet.fromServerConfig(db, 'p', [], root), { symbol: 'validate' });
    expect(Array.isArray(result)).toBe(true);
    const usages = result as Array<{ file: string; line: number; caller: string | null }>;
    expect(usages).toEqual(expect.arrayContaining([
      expect.objectContaining({ file: 'app.py', line: 4, caller: 'handle' }),
    ]));
    db.close();
  });

  it('find_usages on a Python method (self call + call from another function)', async () => {
    root = mkdtempSync(join(tmpdir(), 'pindex-ts-langs-'));
    writeFileSync(join(root, 'repo.py'), [
      'class Repo:',                  // 1
      '    def persist(self, x):',    // 2
      '        return x',             // 3
      '    def update(self, x):',     // 4
      '        return self.persist(x)', // 5
      '',
      'def main():',                  // 7
      '    r = Repo()',               // 8
      '    r.persist(1)',             // 9
      '',
    ].join('\n'));

    const db = new Database(':memory:');
    runMigrations(db);
    await new Indexer({ db, projectRoot: root, languages: ['python'], lspEnabled: false }).indexAll();

    const result = findUsages(RepoSet.fromServerConfig(db, 'p', [], root), { symbol: 'persist' });
    expect(Array.isArray(result)).toBe(true);
    const usages = (result as Array<{ line: number; caller: string | null }>).map((u) => `${u.line}:${u.caller}`);
    expect(usages).toEqual(expect.arrayContaining(['5:update', '9:main']));
    db.close();
  });
});

import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import { getTsLanguageSpec, loadTsGrammar, type CallSite, type TsLanguageSpec } from './ts-languages.js';
import type { AstNode, ParsedFile, ParsedSymbol, ParsedImport, ParsedReference, SymbolKind, ParsedDocument, DocumentChunk } from '../types.js';

// CJS require wrapper — needed because tree-sitter ships as CommonJS but this
// package uses ESM ("type": "module"). createRequire gives us a proper require
// that also works with vi.mock() in Vitest (same module cache is used).
const _require = createRequire(import.meta.url);

// ─── Language Detection ───────────────────────────────────────────────────────

const EXTENSION_MAP: Record<string, string> = {
  ts: 'typescript',
  tsx: 'tsx',
  js: 'javascript',
  mjs: 'javascript',
  cjs: 'javascript',
  jsx: 'jsx',
  py: 'python',
  go: 'go',
  rs: 'rust',
  java: 'java',
  kt: 'kotlin',
  kts: 'kotlin',
  vue: 'vue',
  svelte: 'svelte',
  php: 'php',
  rb: 'ruby',
  cs: 'csharp',
  md: 'markdown',
  markdown: 'markdown',
  yaml: 'yaml',
  yml: 'yaml',
  txt: 'text',
};

/** Returns true for file types that should be indexed as text documents (not code). */
export function isDocumentLanguage(language: string): boolean {
  return language === 'markdown' || language === 'yaml' || language === 'text';
}

export function detectLanguage(filePath: string): string {
  const ext = filePath.split('.').pop()?.toLowerCase() ?? '';
  return EXTENSION_MAP[ext] ?? 'unknown';
}

// ─── Token Estimation ─────────────────────────────────────────────────────────

/** Estimates token count using the ~4 chars/token heuristic. */
export function estimateTokens(content: string): number {
  if (!content) return 0;
  return Math.ceil(content.length / 4);
}

// ─── Signature Building ───────────────────────────────────────────────────────

/** Builds a concise one-line signature for a declaration node. */
export function buildSignature(node: AstNode, kind: string): string {
  const namePart = node.childForFieldName('name');
  const name = namePart?.text ?? '';

  switch (kind) {
    case 'function':
    case 'method': {
      const params = node.childForFieldName('parameters');
      const returnType = node.childForFieldName('return_type');
      const paramText = params?.text ?? '()';
      const retText = returnType?.text ?? '';
      return `${name}${paramText}${retText}`.replace(/\s+/g, ' ').trim();
    }
    case 'class': {
      const heritage = node.childForFieldName('class_heritage');
      return heritage ? `class ${name} ${heritage.text}` : `class ${name}`;
    }
    case 'interface': {
      const heritage = node.childForFieldName('extends_clause');
      return heritage ? `interface ${name} ${heritage.text}` : `interface ${name}`;
    }
    case 'type': {
      const value = node.childForFieldName('value');
      const valueText = value?.text ?? '...';
      const truncated = valueText.length > 50 ? valueText.substring(0, 47) + '...' : valueText;
      return `type ${name} = ${truncated}`;
    }
    case 'enum': {
      return `enum ${name}`;
    }
    default:
      return name || node.text.split('\n')[0].trim().substring(0, 60);
  }
}

// ─── Symbol Extraction ────────────────────────────────────────────────────────

const DECLARATION_TYPES: Array<{ nodeType: string; kind: SymbolKind }> = [
  { nodeType: 'function_declaration', kind: 'function' },
  { nodeType: 'class_declaration', kind: 'class' },
  { nodeType: 'abstract_class_declaration', kind: 'class' },
  { nodeType: 'interface_declaration', kind: 'interface' },
  { nodeType: 'type_alias_declaration', kind: 'type' },
  { nodeType: 'enum_declaration', kind: 'enum' },
];

function nodeIsAsync(node: AstNode): boolean {
  return node.children.some((c) => c.type === 'async');
}

function nodeHasTryCatch(node: AstNode): boolean {
  return node.descendantsOfType('try_statement').length > 0;
}

function extractFromDeclarationNode(
  node: AstNode,
  kind: SymbolKind,
  isExported: boolean,
): ParsedSymbol | null {
  const nameNode = node.childForFieldName('name');
  if (!nameNode) return null;

  return {
    name: nameNode.text,
    kind,
    signature: buildSignature(node, kind),
    startLine: node.startPosition.row + 1, // convert 0-indexed to 1-indexed
    endLine: node.endPosition.row + 1,
    isExported,
    isAsync: nodeIsAsync(node),
    hasTryCatch: nodeHasTryCatch(node),
  };
}

function extractMethodsFromClass(classNode: AstNode): ParsedSymbol[] {
  const methods: ParsedSymbol[] = [];
  // Direct children of the class body only: nested classes (e.g. in method
  // bodies) must not leak their methods into this class.
  const body = classNode.childForFieldName('body');
  const methodNodes = (body?.namedChildren ?? []).filter((c) => c.type === 'method_definition');

  for (const methodNode of methodNodes) {
    const nameNode = methodNode.childForFieldName('name');
    if (!nameNode) continue;
    const methodName = nameNode.text;
    if (methodName === 'constructor') continue;

    methods.push({
      name: methodName,
      kind: 'method',
      signature: buildSignature(methodNode, 'method'),
      startLine: methodNode.startPosition.row + 1,
      endLine: methodNode.endPosition.row + 1,
      isExported: false,
      isAsync: nodeIsAsync(methodNode),
      hasTryCatch: nodeHasTryCatch(methodNode),
    });
  }
  return methods;
}

const FUNCTION_VALUE_TYPES = new Set([
  'arrow_function',
  'function_expression',
  'function',
  'generator_function',
]);

function isVariableDeclaration(node: AstNode): boolean {
  return node.type === 'lexical_declaration' || node.type === 'variable_declaration';
}

/**
 * Extracts symbols from the declarators that are direct children of a
 * top-level variable declaration (never descends into initializer bodies).
 * Function-valued declarators become `function` symbols; other declarators
 * become `const` symbols unless `skipNonFunctions` is set.
 */
function extractFromVariableDeclaration(
  declaration: AstNode,
  isExported: boolean,
  skipNonFunctions: boolean,
): ParsedSymbol[] {
  const symbols: ParsedSymbol[] = [];
  for (const decl of declaration.namedChildren) {
    if (decl.type !== 'variable_declarator') continue;
    const nameNode = decl.childForFieldName('name');
    if (!nameNode || nameNode.type !== 'identifier') continue;
    const valueNode = decl.childForFieldName('value');
    const isFunction = !!valueNode && FUNCTION_VALUE_TYPES.has(valueNode.type);
    if (!isFunction && skipNonFunctions) continue;

    let signature = nameNode.text;
    if (isFunction) {
      const params = valueNode.childForFieldName('parameters') ?? valueNode.childForFieldName('parameter');
      const paramText = params ? (params.type === 'identifier' ? `(${params.text})` : params.text) : '()';
      const retText = valueNode.childForFieldName('return_type')?.text ?? '';
      signature = `${nameNode.text}${paramText}${retText}`.replace(/\s+/g, ' ').trim();
    }
    symbols.push({
      name: nameNode.text,
      kind: isFunction ? 'function' : 'const',
      signature,
      startLine: declaration.startPosition.row + 1,
      endLine: declaration.endPosition.row + 1,
      isExported,
      isAsync: valueNode ? nodeIsAsync(valueNode) : false,
      hasTryCatch: valueNode ? nodeHasTryCatch(valueNode) : false,
    });
  }
  return symbols;
}

function extractFromExportStatement(node: AstNode): ParsedSymbol[] {
  const declaration = node.childForFieldName('declaration');
  if (!declaration) return [];

  const symbols: ParsedSymbol[] = [];
  for (const { nodeType, kind } of DECLARATION_TYPES) {
    if (declaration.type === nodeType) {
      const sym = extractFromDeclarationNode(declaration, kind, true);
      if (sym) {
        symbols.push(sym);
        if (kind === 'class') {
          symbols.push(...extractMethodsFromClass(declaration));
        }
      }
      return symbols;
    }
  }

  // export const x = ...
  if (isVariableDeclaration(declaration)) {
    symbols.push(...extractFromVariableDeclaration(declaration, true, false));
  }
  return symbols;
}

/** Extracts all symbols from a parsed AST root node. */
const HTTP_METHODS = new Set(['get', 'post', 'put', 'patch', 'delete', 'head', 'options', 'use']);

/** Tries to extract an Express-style route registration from an expression statement. */
function extractRouteFromExpression(node: AstNode): ParsedSymbol | null {
  // Look for a call_expression child
  const callNode = node.namedChildren.find((c) => c.type === 'call_expression');
  if (!callNode) return null;

  const fnNode = callNode.childForFieldName('function');
  if (!fnNode || fnNode.type !== 'member_expression') return null;

  const propNode = fnNode.childForFieldName('property');
  if (!propNode) return null;
  const method = propNode.text.toLowerCase();
  if (!HTTP_METHODS.has(method) || method === 'use') return null;

  // First argument should be the path string
  const argsNode = callNode.childForFieldName('arguments');
  if (!argsNode) return null;
  const firstArg = argsNode.namedChildren[0];
  if (!firstArg) return null;

  // Extract path — strip quotes
  let routePath = firstArg.text.replace(/^['"`]|['"`]$/g, '');
  if (!routePath.startsWith('/')) return null;

  const name = `${method.toUpperCase()} ${routePath}`;
  const handlerNode = argsNode.namedChildren[argsNode.namedChildren.length - 1];
  const hasTryCatch = handlerNode ? nodeHasTryCatch(handlerNode) : false;

  return {
    name,
    kind: 'route',
    signature: `${method.toUpperCase()} ${routePath}`,
    startLine: node.startPosition.row + 1,
    endLine: node.endPosition.row + 1,
    isExported: false,
    isAsync: handlerNode ? nodeIsAsync(handlerNode) : false,
    hasTryCatch,
  };
}

/** Extracts all symbols from a parsed AST root node. */
export function extractSymbols(rootNode: AstNode, _content: string): ParsedSymbol[] {
  const symbols: ParsedSymbol[] = [];

  for (const child of rootNode.namedChildren) {
    // Handle export statements
    if (child.type === 'export_statement') {
      symbols.push(...extractFromExportStatement(child));
      continue;
    }

    // Detect Express route registrations
    if (child.type === 'expression_statement') {
      const route = extractRouteFromExpression(child);
      if (route) {
        symbols.push(route);
        continue;
      }
    }

    // Non-exported top-level function-valued consts (const f = () => {})
    if (isVariableDeclaration(child)) {
      symbols.push(...extractFromVariableDeclaration(child, false, true));
      continue;
    }

    // Handle direct declarations
    for (const { nodeType, kind } of DECLARATION_TYPES) {
      if (child.type === nodeType) {
        const sym = extractFromDeclarationNode(child, kind, false);
        if (sym) {
          symbols.push(sym);
          if (kind === 'class') {
            symbols.push(...extractMethodsFromClass(child));
          }
        }
        break;
      }
    }
  }

  return symbols;
}

// ─── Import Extraction ────────────────────────────────────────────────────────

/** Extracts all import statements from a parsed AST root node. */
export function extractImports(rootNode: AstNode): ParsedImport[] {
  const imports: ParsedImport[] = [];

  const importNodes = rootNode.descendantsOfType('import_statement');
  for (const importNode of importNodes) {
    const sourceNode = importNode.childForFieldName('source');
    if (!sourceNode) continue;

    // Strip quotes from the source string
    const source = sourceNode.text.replace(/^['"`]|['"`]$/g, '');

    // Extract named imports
    const specifiers = importNode.descendantsOfType('import_specifier');
    const symbols = specifiers.map((spec) => {
      const nameNode = spec.childForFieldName('name');
      return nameNode?.text ?? spec.text;
    }).filter(Boolean);

    imports.push({ source, symbols });
  }

  return imports;
}

// ─── Regex-based Symbol Extraction ───────────────────────────────────────────
// Used for languages without a tree-sitter grammar. Each extractor returns
// symbols and imports parsed from the raw source text via regular expressions.

/** Returns the 1-based line number containing the given character offset, using
 *  a precomputed array of line-start offsets and binary search (O(log n)). */
function lineForOffset(lineStarts: number[], offset: number): number {
  let lo = 0;
  let hi = lineStarts.length - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (lineStarts[mid] <= offset) lo = mid;
    else hi = mid - 1;
  }
  return lo + 1;
}

function regexSymbols(
  content: string,
  patterns: Array<{ re: RegExp; kind: SymbolKind }>,
): ParsedSymbol[] {
  const symbols: ParsedSymbol[] = [];
  const lines = content.split('\n');
  // Precompute line-start offsets once. Per-match line numbers are then an
  // O(log n) binary search instead of an O(n) slice+split, avoiding the
  // O(n*matches) blow-up on files with many symbols (SEC-11).
  const lineStarts = new Array<number>(lines.length);
  let acc = 0;
  for (let i = 0; i < lines.length; i++) {
    lineStarts[i] = acc;
    acc += lines[i].length + 1; // +1 for the '\n' that split() consumed
  }
  for (const { re, kind } of patterns) {
    let m: RegExpExecArray | null;
    re.lastIndex = 0;
    while ((m = re.exec(content)) !== null) {
      const name = m[1] ?? m[2];
      if (!name) continue;
      const lineNum = lineForOffset(lineStarts, m.index);
      const rawLine = lines[lineNum - 1] ?? '';
      const sig = rawLine.trim().replace(/\s+/g, ' ').substring(0, 80);
      symbols.push({ name, kind, signature: sig, startLine: lineNum, endLine: lineNum, isExported: true, isAsync: false, hasTryCatch: false });
    }
  }
  return symbols;
}

function parseJava(content: string): { symbols: ParsedSymbol[]; imports: ParsedImport[] } {
  const symbols = regexSymbols(content, [
    { re: /^[ \t]*(?:(?:public|protected|private|static|abstract|final|sealed|non-sealed)\s+)*(?:class|interface|enum|record|@interface)\s+(\w+)/gm, kind: 'class' },
    { re: /^[ \t]+(?:(?:public|protected|private|static|abstract|final|synchronized|default|native)\s+)*(?:<[^>]+>\s+)?(?:void|boolean|int|long|double|float|String|[\w][\w.<>, \[\]]*?)\s+(\w+)\s*\(/gm, kind: 'method' },
  ]);
  const imports: ParsedImport[] = [];
  const importRe = /^import\s+(?:static\s+)?([^;]+);/gm;
  let m: RegExpExecArray | null;
  while ((m = importRe.exec(content)) !== null) {
    const parts = m[1].trim().split('.');
    const sym = parts.pop() ?? '';
    imports.push({ source: parts.join('.'), symbols: sym === '*' ? [] : [sym] });
  }
  return { symbols, imports };
}

function parseKotlin(content: string): { symbols: ParsedSymbol[]; imports: ParsedImport[] } {
  const symbols = regexSymbols(content, [
    { re: /^[ \t]*(?:(?:public|private|protected|internal|abstract|open|sealed|data|inner|inline|value|annotation|enum)\s+)*(?:class|interface|object)\s+(\w+)/gm, kind: 'class' },
    { re: /^[ \t]*(?:(?:public|private|protected|internal|override|abstract|open|suspend|inline|operator|infix|tailrec|external)\s+)*fun\s+(?:<[^>]+>\s+)?(\w+)\s*[(<]/gm, kind: 'function' },
  ]);
  const imports: ParsedImport[] = [];
  const importRe = /^import\s+([\w.]+)(?:\s+as\s+\w+)?/gm;
  let m: RegExpExecArray | null;
  while ((m = importRe.exec(content)) !== null) {
    const parts = m[1].split('.');
    const sym = parts.pop() ?? '';
    imports.push({ source: parts.join('.'), symbols: sym === '*' ? [] : [sym] });
  }
  return { symbols, imports };
}

function parsePython(content: string): { symbols: ParsedSymbol[]; imports: ParsedImport[] } {
  const symbols = regexSymbols(content, [
    { re: /^class\s+(\w+)/gm, kind: 'class' },
    { re: /^(?:async\s+)?def\s+(\w+)/gm, kind: 'function' },
  ]);
  const imports: ParsedImport[] = [];
  const fromRe = /^from\s+(\S+)\s+import\s+(.+)/gm;
  const plainRe = /^import\s+(\S+)/gm;
  let m: RegExpExecArray | null;
  while ((m = fromRe.exec(content)) !== null) {
    const syms = m[2].split(',').map((s) => s.trim().split(/\s+as\s+/)[0].trim()).filter(Boolean);
    imports.push({ source: m[1], symbols: syms });
  }
  while ((m = plainRe.exec(content)) !== null) {
    imports.push({ source: m[1], symbols: [] });
  }
  return { symbols, imports };
}

function parsePhp(content: string): { symbols: ParsedSymbol[]; imports: ParsedImport[] } {
  const symbols = regexSymbols(content, [
    { re: /^(?:(?:abstract|final|readonly)\s+)*(?:class|interface|trait|enum)\s+(\w+)/gm, kind: 'class' },
    { re: /^[ \t]*(?:(?:public|protected|private|static|abstract|final)\s+)*function\s+(\w+)\s*\(/gm, kind: 'function' },
  ]);
  const imports: ParsedImport[] = [];
  const useRe = /^use\s+([^;]+);/gm;
  let m: RegExpExecArray | null;
  while ((m = useRe.exec(content)) !== null) {
    const parts = m[1].trim().split('\\');
    const sym = parts.pop() ?? '';
    imports.push({ source: parts.join('\\'), symbols: [sym] });
  }
  return { symbols, imports };
}

function parseRuby(content: string): { symbols: ParsedSymbol[]; imports: ParsedImport[] } {
  const symbols = regexSymbols(content, [
    { re: /^[ \t]*(?:(?:module|class)\s+(\w+))/gm, kind: 'class' },
    { re: /^[ \t]*def\s+(?:self\.)?(\w+[?!]?)/gm, kind: 'method' },
  ]);
  const imports: ParsedImport[] = [];
  const requireRe = /^[ \t]*require(?:_relative)?\s+['"]([^'"]+)['"]/gm;
  let m: RegExpExecArray | null;
  while ((m = requireRe.exec(content)) !== null) {
    imports.push({ source: m[1], symbols: [] });
  }
  return { symbols, imports };
}

function parseCsharp(content: string): { symbols: ParsedSymbol[]; imports: ParsedImport[] } {
  const symbols = regexSymbols(content, [
    { re: /^[ \t]*(?:(?:public|private|protected|internal|static|abstract|sealed|partial|readonly)\s+)*(?:class|interface|struct|enum|record)\s+(\w+)/gm, kind: 'class' },
    { re: /^[ \t]*(?:(?:public|private|protected|internal|static|abstract|virtual|override|async|extern|sealed|new)\s+)*(?:<[^>]+>\s+)?[\w\[\]<>?,]+(?:\s+[\w\[\]<>?,]+)*\s+(\w+)\s*\(/gm, kind: 'method' },
  ]);
  const imports: ParsedImport[] = [];
  const usingRe = /^using(?:\s+static)?\s+([\w.]+);/gm;
  let m: RegExpExecArray | null;
  while ((m = usingRe.exec(content)) !== null) {
    const parts = m[1].split('.');
    const sym = parts.pop() ?? '';
    imports.push({ source: parts.join('.'), symbols: [sym] });
  }
  return { symbols, imports };
}

function parseGo(content: string): { symbols: ParsedSymbol[]; imports: ParsedImport[] } {
  const symbols = regexSymbols(content, [
    { re: /^type\s+(\w+)\s+(?:struct|interface)/gm, kind: 'class' },
    { re: /^func\s+(?:\([^)]+\)\s+)?(\w+)\s*[(<[]/gm, kind: 'function' },
  ]);
  const imports: ParsedImport[] = [];
  // Single import: import "pkg"
  const singleRe = /^import\s+"([^"]+)"/gm;
  // Block import: import ( "pkg" )
  const blockRe = /"([^"]+)"/gm;
  const blockMatch = /^import\s*\(([^)]+)\)/gm;
  let m: RegExpExecArray | null;
  while ((m = singleRe.exec(content)) !== null) {
    imports.push({ source: m[1], symbols: [] });
  }
  let block: RegExpExecArray | null;
  while ((block = blockMatch.exec(content)) !== null) {
    const inner = block[1];
    blockRe.lastIndex = 0;
    let bm: RegExpExecArray | null;
    while ((bm = blockRe.exec(inner)) !== null) {
      imports.push({ source: bm[1], symbols: [] });
    }
  }
  return { symbols, imports };
}

function parseRust(content: string): { symbols: ParsedSymbol[]; imports: ParsedImport[] } {
  const symbols = regexSymbols(content, [
    { re: /^(?:pub(?:\([^)]+\))?\s+)?(?:struct|enum|trait|union)\s+(\w+)/gm, kind: 'class' },
    { re: /^(?:pub(?:\([^)]+\))?\s+)?(?:async\s+)?fn\s+(\w+)/gm, kind: 'function' },
    { re: /^(?:pub(?:\([^)]+\))?\s+)?(?:type|const|static)\s+(\w+)/gm, kind: 'variable' },
  ]);
  const imports: ParsedImport[] = [];
  const useRe = /^use\s+([\w:*{}]+(?:::\{[^}]+\})?)\s*;/gm;
  let m: RegExpExecArray | null;
  while ((m = useRe.exec(content)) !== null) {
    imports.push({ source: m[1], symbols: [] });
  }
  return { symbols, imports };
}

/** Extracts the script block content from a Vue or Svelte SFC. */
function extractSfcScript(content: string): string {
  const m = /<script(?:\s[^>]*)?>([^]*?)<\/script>/i.exec(content);
  return m?.[1] ?? '';
}

// ─── Call References ──────────────────────────────────────────────────────────

const MAX_RECEIVER_LENGTH = 60;

/** Innermost symbol whose range contains `line` (ties → the later/smaller one). */
function enclosingSymbol(symbols: ParsedSymbol[], line: number): ParsedSymbol | null {
  let enclosing: ParsedSymbol | null = null;
  for (const sym of symbols) {
    if (sym.startLine <= line && line <= sym.endLine &&
        (!enclosing || sym.endLine - sym.startLine <= enclosing.endLine - enclosing.startLine)) {
      enclosing = sym;
    }
  }
  return enclosing;
}

/** Re-attributes references to the innermost enclosing symbol of a different symbol
 *  set (e.g. after the LSP replaced the regex symbols of a Python file). */
export function reassignCallers(refs: ParsedReference[], symbols: ParsedSymbol[]): ParsedReference[] {
  return refs.map((ref) => {
    const enclosing = enclosingSymbol(symbols, ref.line);
    return { ...ref, caller: enclosing?.name ?? null, callerLine: enclosing?.startLine ?? null };
  });
}

/** Shared reference collector: maps each node of `nodeTypes` to a call site via
 *  `resolve` (null = skip), attaches the enclosing caller and dedupes. */
function collectReferences(
  rootNode: AstNode,
  symbols: ParsedSymbol[],
  nodeTypes: string[],
  resolve: (node: AstNode) => CallSite | null,
): ParsedReference[] {
  const refs: ParsedReference[] = [];
  const seen = new Set<string>();

  for (const node of rootNode.descendantsOfType(nodeTypes)) {
    const site = resolve(node);
    if (!site) continue;
    const { callee, receiver, isNew } = site;

    const line = node.startPosition.row + 1;
    const enclosing = enclosingSymbol(symbols, line);
    const caller = enclosing?.name ?? null;
    const key = `${callee}\0${receiver}\0${line}\0${caller}\0${isNew}`;
    if (seen.has(key)) continue;
    seen.add(key);
    refs.push({
      callee,
      receiver,
      kind: isNew ? 'new' : 'call',
      line,
      caller,
      callerLine: enclosing?.startLine ?? null,
    });
  }
  return refs;
}

/** TS/JS call site: callees that are not a plain identifier or member expression
 *  (e.g. foo()(), arr[0]()) are skipped. */
function resolveTsCall(node: AstNode): CallSite | null {
  const isNew = node.type === 'new_expression';
  const target = node.childForFieldName(isNew ? 'constructor' : 'function');
  if (!target) return null;
  if (target.type === 'identifier') return { callee: target.text, receiver: null, isNew };
  if (target.type === 'member_expression') {
    const prop = target.childForFieldName('property');
    const obj = target.childForFieldName('object');
    if (!prop || !obj) return null;
    return { callee: prop.text, receiver: obj.text.slice(0, MAX_RECEIVER_LENGTH), isNew };
  }
  return null;
}

/** Extracts raw call/new references. Callees that are not a plain identifier or
 *  member expression (e.g. foo()(), arr[0]()) are skipped. */
export function extractReferences(rootNode: AstNode, symbols: ParsedSymbol[]): ParsedReference[] {
  return collectReferences(rootNode, symbols, ['call_expression', 'new_expression'], resolveTsCall);
}

/** Call references for a regex-parsed language with a tree-sitter grammar spec. */
export function extractLanguageReferences(
  rootNode: AstNode,
  symbols: ParsedSymbol[],
  spec: TsLanguageSpec,
): ParsedReference[] {
  return collectReferences(rootNode, symbols, spec.callTypes, (node) => spec.resolveCall(node));
}

function posBefore(a: { row: number; column: number }, b: { row: number; column: number }): boolean {
  return a.row < b.row || (a.row === b.row && a.column <= b.column);
}

/**
 * Merges tree-sitter definitions into regex symbols (returns a new array, input untouched):
 * a regex symbol whose name matches a definition's `name` child on the same line gets the
 * definition's end line; definitions no regex symbol matched (e.g. Python methods, Rust
 * fns in `impl`) are added — as 'method' when directly inside a member container.
 * Result is ordered by start line.
 */
export function enrichSymbols(
  rootNode: AstNode,
  regexSymbols: ParsedSymbol[],
  spec: TsLanguageSpec,
  content: string,
): ParsedSymbol[] {
  const symbols = regexSymbols.map((s) => ({ ...s }));
  const byKey = new Map<string, ParsedSymbol[]>();
  for (const sym of symbols) {
    const k = `${sym.startLine}\0${sym.name}`;
    const list = byKey.get(k);
    if (list) list.push(sym); else byKey.set(k, [sym]);
  }

  const defTypes = new Set(spec.definitionTypes);
  const containers = new Set(spec.memberContainers);
  const methodTypes = new Set(spec.methodTypes);
  const lines = content.split('\n');
  const added = new Set<string>();
  // Pre-order (document order) walk with a scope stack → innermost enclosing scope in O(n).
  const stack: AstNode[] = [];
  const nodes = rootNode.descendantsOfType([...new Set([...spec.definitionTypes, ...spec.memberContainers])]);
  for (const node of nodes) {
    while (stack.length > 0 && posBefore(stack[stack.length - 1].endPosition, node.startPosition)) stack.pop();
    const scope = stack[stack.length - 1] ?? null;
    stack.push(node);
    if (!defTypes.has(node.type)) continue;

    const name = node.childForFieldName('name');
    if (!name || !name.text) continue;
    // Ruby `class Foo::Bar` → name text `Foo::Bar`; the regex parser captures one segment.
    const nameText = name.text.includes('::') ? name.text.slice(name.text.lastIndexOf('::') + 2) : name.text;
    if (!nameText) continue;
    const startLine = name.startPosition.row + 1;
    const endLine = node.endPosition.row + 1;
    const k = `${startLine}\0${nameText}`;
    // The Ruby regex captures the FIRST segment of `Foo::Bar`; accept that key as the same definition.
    const firstSeg = name.text.includes('::') ? name.text.slice(0, name.text.indexOf('::')) : null;
    const matched = byKey.get(k) ?? (firstSeg ? byKey.get(`${startLine}\0${firstSeg}`) : undefined);
    if (matched) {
      for (const sym of matched) if (endLine > sym.endLine) sym.endLine = endLine;
      continue;
    }
    if (added.has(k)) continue;
    const baseKind = spec.symbolKinds[node.type];
    if (!baseKind) continue;
    const kind: SymbolKind =
      methodTypes.has(node.type) && scope !== null && containers.has(scope.type) ? 'method' : baseKind;
    added.add(k);
    symbols.push({
      name: nameText,
      kind,
      signature: (lines[startLine - 1] ?? '').trim().replace(/\s+/g, ' ').substring(0, 80),
      startLine,
      endLine,
      isExported: true,
      isAsync: spec.isAsync?.(node) ?? false,
      hasTryCatch: false,
    });
  }
  // stable sort: regex order is kept among symbols on the same line
  return symbols.sort((x, y) => x.startLine - y.startLine);
}

/** Reference extraction must never discard a file's symbols/imports: on failure
 *  fall back to no references. */
function safeExtractReferences(rootNode: AstNode, symbols: ParsedSymbol[], filePath: string): ParsedReference[] {
  try {
    return extractReferences(rootNode, symbols);
  } catch (err) {
    process.stderr.write(`[pindex] Reference extraction failed for ${filePath}: ${err}\n`);
    return [];
  }
}

// ─── Main Parse Function ──────────────────────────────────────────────────────

type TsParser = {
  setLanguage(l: unknown): void;
  parse(input: string | ((index: number) => string | null)): { rootNode: AstNode };
};

/** tree-sitter's Node binding throws "Invalid argument" for any single input
 *  string of 32,768+ characters (a hard 2^15 limit in the native addon). Feeding
 *  the source through a chunked read-callback sidesteps the limit and yields a
 *  byte-for-byte identical AST (verified against string parsing for sub-limit
 *  inputs). Chunk size stays well under the limit. */
const TS_MAX_CHUNK = 16384;
function parseSource(parser: TsParser, source: string): { rootNode: AstNode } {
  return parser.parse((index) => (index < source.length ? source.slice(index, index + TS_MAX_CHUNK) : null));
}

type RegexParser = (content: string) => { symbols: ParsedSymbol[]; imports: ParsedImport[] };

/** Regex parsers for symbols/imports; their languages also have a tree-sitter spec
 *  (src/indexer/ts-languages.ts) for ranges + call references. */
const REGEX_PARSERS: Record<string, RegexParser> = {
  java: parseJava,
  python: parsePython,
  php: parsePhp,
  ruby: parseRuby,
  csharp: parseCsharp,
  go: parseGo,
  rust: parseRust,
};

/** Merges tree-sitter definitions into the regex symbols and extracts call references.
 *  Missing grammar or any tree-sitter failure → regex symbols unchanged, no references. */
function enrichWithTreeSitter(
  filePath: string,
  language: string,
  content: string,
  symbols: ParsedSymbol[],
): { symbols: ParsedSymbol[]; references: ParsedReference[] } {
  const spec = getTsLanguageSpec(language);
  const grammar = spec ? loadTsGrammar(language) : null;
  if (!spec || !grammar) return { symbols, references: [] };
  try {
    const Parser = _require('tree-sitter') as { new(): TsParser };
    const parser = new Parser();
    parser.setLanguage(grammar);
    const root = parseSource(parser, content).rootNode as AstNode;
    const merged = enrichSymbols(root, symbols, spec, content);
    // references after merging: callers resolve to the innermost (method) symbol
    return { symbols: merged, references: extractLanguageReferences(root, merged, spec) };
  } catch (err) {
    process.stderr.write(`[pindex] tree-sitter enrichment failed for ${filePath}: ${err}\n`);
    return { symbols, references: [] };
  }
}

/** Parses a source file using tree-sitter and extracts symbols + imports.
 *  Falls back gracefully if tree-sitter fails. */
export function parseFile(filePath: string, content: string): ParsedFile {
  const language = detectLanguage(filePath);
  const rawTokenEstimate = estimateTokens(content);

  // Non-TS languages: regex parsers for symbols/imports. Kotlin has no compatible
  // grammar; the others are enriched by tree-sitter when their grammar loads.
  if (language === 'kotlin') {
    const { symbols, imports } = parseKotlin(content);
    return { language, symbols, imports, references: [], rawTokenEstimate };
  }
  const regexParser = REGEX_PARSERS[language];
  if (regexParser) {
    const regex = regexParser(content);
    const { symbols, references } = enrichWithTreeSitter(filePath, language, content, regex.symbols);
    return { language, symbols, imports: regex.imports, references, rawTokenEstimate };
  }

  try {
    // _require is a createRequire-based CJS loader (see top of file).
    // Using _require keeps vi.mock('tree-sitter') working in Vitest because
    // both createRequire and vi.mock share the same Node module cache.
    const Parser = _require('tree-sitter') as { new(): TsParser };
    const parser = new Parser();

    if (language === 'vue' || language === 'svelte') {
      const scriptContent = extractSfcScript(content);
      if (!scriptContent.trim()) return { language, symbols: [], imports: [], references: [], rawTokenEstimate };
      const tsLangs = _require('tree-sitter-typescript') as { typescript: unknown; tsx: unknown };
      parser.setLanguage(tsLangs.typescript);
      const tree = parseSource(parser, scriptContent);
      const symbols = extractSymbols(tree.rootNode as AstNode, scriptContent);
      const imports = extractImports(tree.rootNode as AstNode);
      const references = safeExtractReferences(tree.rootNode as AstNode, symbols, filePath);
      return { language, symbols, imports, references, rawTokenEstimate };
    }

    let lang: unknown;
    if (
      language === 'typescript' ||
      language === 'tsx' ||
      language === 'javascript' ||
      language === 'jsx'
    ) {
      // The tree-sitter-typescript grammar is a TS-superset parser that also
      // handles plain JavaScript and JSX correctly. Using it for JS files
      // gives real AST-based symbol extraction instead of a silent empty result.
      const tsLangs = _require('tree-sitter-typescript') as { typescript: unknown; tsx: unknown };
      lang = language === 'tsx' || language === 'jsx' ? tsLangs.tsx : tsLangs.typescript;
    } else {
      return { language, symbols: [], imports: [], references: [], rawTokenEstimate };
    }

    parser.setLanguage(lang);
    const tree = parseSource(parser, content);
    const symbols = extractSymbols(tree.rootNode as AstNode, content);
    const imports = extractImports(tree.rootNode as AstNode);
    const references = safeExtractReferences(tree.rootNode as AstNode, symbols, filePath);

    return { language, symbols, imports, references, rawTokenEstimate };
  } catch (err) {
    process.stderr.write(`[pindex] Parse error for ${filePath}: ${err}\n`);
    return { language, symbols: [], imports: [], references: [], rawTokenEstimate };
  }
}

// ─── Document Parsing ─────────────────────────────────────────────────────────

const CHUNK_SIZE = 50; // lines per chunk for non-markdown files

/** Splits markdown content into chunks at heading boundaries. */
function splitMarkdownByHeadings(lines: string[]): DocumentChunk[] {
  const chunks: DocumentChunk[] = [];
  let chunkIndex = 0;
  let chunkStart = 0;
  let currentHeading: string | null = null;
  let chunkLines: string[] = [];

  function flush(endLine: number): void {
    if (chunkLines.length === 0) return;
    chunks.push({
      chunkIndex: chunkIndex++,
      heading: currentHeading,
      startLine: chunkStart + 1, // 1-indexed
      endLine: endLine,
      content: chunkLines.join('\n'),
    });
    chunkLines = [];
  }

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const headingMatch = /^#{1,3}\s+(.+)$/.exec(line);
    if (headingMatch) {
      flush(i); // end previous chunk before heading (flush is a no-op if empty)
      chunkStart = i;
      currentHeading = headingMatch[1].trim();
    }
    chunkLines.push(line);
  }
  flush(lines.length);

  return chunks;
}

/** Splits any text into fixed-size line chunks. */
function splitByLines(lines: string[], chunkSize: number): DocumentChunk[] {
  const chunks: DocumentChunk[] = [];
  for (let i = 0; i < lines.length; i += chunkSize) {
    const slice = lines.slice(i, i + chunkSize);
    chunks.push({
      chunkIndex: chunks.length,
      heading: null,
      startLine: i + 1, // 1-indexed
      endLine: Math.min(i + chunkSize, lines.length),
      content: slice.join('\n'),
    });
  }
  return chunks;
}

/** Parses a document file into text chunks for indexing. */
export function parseDocument(filePath: string, content: string): ParsedDocument {
  const language = detectLanguage(filePath);
  const rawTokenEstimate = estimateTokens(content);
  const lines = content.split('\n');

  let chunks: DocumentChunk[];
  if (language === 'markdown') {
    chunks = splitMarkdownByHeadings(lines);
  } else {
    chunks = splitByLines(lines, CHUNK_SIZE);
  }

  // Filter empty chunks
  chunks = chunks.filter((c) => c.content.trim().length > 0);
  // Re-number after filtering
  chunks.forEach((c, i) => { c.chunkIndex = i; });

  return { language, chunks, rawTokenEstimate };
}

/** Computes an MD5 hash of the file content for change detection. */
export function hashContent(content: string): string {
  return createHash('md5').update(content).digest('hex');
}

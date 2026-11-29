import { createRequire } from 'node:module';
import type { AstNode, SymbolKind } from '../types.js';

// Same CJS loader pattern as parser.ts (shares the module cache with vi.mock()).
const _require = createRequire(import.meta.url);

const MAX_RECEIVER_LENGTH = 60;

/** A call site found in the AST: callee name, raw receiver text, call vs. `new`. */
export interface CallSite {
  callee: string;
  receiver: string | null;
  isNew: boolean;
}

/**
 * tree-sitter support for a language that keeps its regex parser for symbols and
 * imports. The grammar only enriches regex symbols with real end lines and adds
 * call references (call graph).
 */
export interface TsLanguageSpec {
  /** npm module of the grammar (optional dependency). */
  module: string;
  /** Property of the module export holding the language (tree-sitter-php: 'php'). */
  exportKey?: string;
  /** Definition node types whose `name` field matches a regex symbol (→ endLine). */
  definitionTypes: string[];
  /** Kind for a definition node the regex missed (added as a new symbol); null = never add. */
  symbolKinds: Record<string, SymbolKind | null>;
  /** Scopes whose direct definitions of a `methodTypes` node become kind 'method'. */
  memberContainers: string[];
  /** Definition node types that are methods when directly inside a member container. */
  methodTypes: string[];
  /** True when a function definition node is declared async. */
  isAsync?(node: AstNode): boolean;
  /** Call/instantiation node types handed to `resolveCall`. */
  callTypes: string[];
  /** Maps one call node to a call site; null skips it (dynamic or unsupported callee). */
  resolveCall(node: AstNode): CallSite | null;
}

function receiverText(node: AstNode | null): string | null {
  return node ? node.text.slice(0, MAX_RECEIVER_LENGTH) : null;
}

/** `obj.name` → callee name with the object as receiver (fields vary per grammar). */
function member(node: AstNode, objectField: string, nameField: string): CallSite | null {
  const name = node.childForFieldName(nameField);
  const obj = node.childForFieldName(objectField);
  if (!name || !obj) return null;
  return { callee: name.text, receiver: receiverText(obj), isNew: false };
}

function bare(node: AstNode): CallSite {
  return { callee: node.text, receiver: null, isNew: false };
}

const TYPE_LEAVES = new Set(['identifier', 'type_identifier', 'constant', 'name']);
const MAX_TYPE_DEPTH = 8;

/** Base name of a (possibly qualified/generic) type node, from the AST only:
 *  `a.b.Foo<T>` → `Foo`, `A::B` → `B`. No regex on node text (it can hold a whole
 *  anonymous class body). */
function typeName(node: AstNode | null, depth = 0): string | null {
  if (!node || depth > MAX_TYPE_DEPTH) return null;
  if (TYPE_LEAVES.has(node.type)) return node.text;
  switch (node.type) {
    case 'generic_type':   // java: (generic_type base type_arguments)
    case 'generic_name':   // c#: (generic_name identifier type_argument_list)
      return typeName(node.namedChildren[0] ?? null, depth + 1);
    case 'scoped_type_identifier': { // java: a.b.Foo → last segment
      const kids = node.namedChildren;
      return typeName(kids[kids.length - 1] ?? null, depth + 1);
    }
    default: {
      // c# qualified_name / ruby scope_resolution / php qualified_name: `name` field or last child
      const named = node.childForFieldName('name');
      if (named) return typeName(named, depth + 1);
      if (node.type === 'qualified_name') {
        const kids = node.namedChildren;
        return typeName(kids[kids.length - 1] ?? null, depth + 1);
      }
      return null;
    }
  }
}

function newOf(node: AstNode | null): CallSite | null {
  const callee = typeName(node);
  return callee ? { callee, receiver: null, isNew: true } : null;
}

const python: TsLanguageSpec = {
  module: 'tree-sitter-python',
  definitionTypes: ['function_definition', 'class_definition'],
  symbolKinds: { function_definition: 'function', class_definition: 'class' },
  memberContainers: ['class_definition'],
  methodTypes: ['function_definition'],
  isAsync: (node) => node.children.some((c) => c.type === 'async'),
  callTypes: ['call'],
  resolveCall(node) {
    const fn = node.childForFieldName('function');
    if (!fn) return null;
    if (fn.type === 'identifier') return bare(fn);
    if (fn.type === 'attribute') return member(fn, 'object', 'attribute');
    return null;
  },
};

const go: TsLanguageSpec = {
  module: 'tree-sitter-go',
  definitionTypes: ['type_spec', 'function_declaration', 'method_declaration'],
  symbolKinds: { type_spec: 'class', function_declaration: 'function', method_declaration: 'function' },
  memberContainers: [],
  methodTypes: [],
  callTypes: ['call_expression'],
  resolveCall(node) {
    const fn = node.childForFieldName('function');
    if (!fn) return null;
    if (fn.type === 'identifier') return bare(fn);
    if (fn.type === 'selector_expression') return member(fn, 'operand', 'field');
    return null;
  },
};

const java: TsLanguageSpec = {
  module: 'tree-sitter-java',
  definitionTypes: [
    'class_declaration', 'interface_declaration', 'enum_declaration', 'record_declaration',
    'method_declaration', 'constructor_declaration',
  ],
  // constructors share the class name → adding them would make every `new X` ambiguous
  symbolKinds: {
    class_declaration: 'class', interface_declaration: 'class', enum_declaration: 'class',
    record_declaration: 'class', method_declaration: 'method', constructor_declaration: null,
  },
  memberContainers: [],
  methodTypes: [],
  callTypes: ['method_invocation', 'object_creation_expression'],
  resolveCall(node) {
    if (node.type === 'object_creation_expression') return newOf(node.childForFieldName('type'));
    const name = node.childForFieldName('name');
    if (!name) return null;
    return { callee: name.text, receiver: receiverText(node.childForFieldName('object')), isNew: false };
  },
};

const rust: TsLanguageSpec = {
  module: 'tree-sitter-rust',
  definitionTypes: [
    'function_item', 'struct_item', 'enum_item', 'trait_item', 'union_item',
    'type_item', 'const_item', 'static_item',
  ],
  symbolKinds: {
    function_item: 'function', struct_item: 'class', enum_item: 'class', trait_item: 'class',
    union_item: 'class', type_item: 'variable', const_item: 'variable', static_item: 'variable',
  },
  memberContainers: ['impl_item', 'trait_item'],
  methodTypes: ['function_item'],
  isAsync: (node) => node.children.some((c) => c.type === 'function_modifiers' && /\basync\b/.test(c.text)),
  callTypes: ['call_expression'],
  resolveCall(node) {
    let fn = node.childForFieldName('function');
    // `foo::<T>()` → unwrap the turbofish
    if (fn?.type === 'generic_function') fn = fn.childForFieldName('function');
    if (!fn) return null;
    if (fn.type === 'identifier') return bare(fn);
    if (fn.type === 'field_expression') return member(fn, 'value', 'field');
    if (fn.type === 'scoped_identifier') {
      const name = fn.childForFieldName('name');
      if (!name) return null;
      return { callee: name.text, receiver: receiverText(fn.childForFieldName('path')), isNew: false };
    }
    return null;
  },
};

const csharp: TsLanguageSpec = {
  module: 'tree-sitter-c-sharp',
  definitionTypes: [
    'class_declaration', 'interface_declaration', 'struct_declaration', 'enum_declaration',
    'record_declaration', 'method_declaration', 'constructor_declaration',
  ],
  symbolKinds: {
    class_declaration: 'class', interface_declaration: 'class', struct_declaration: 'class',
    enum_declaration: 'class', record_declaration: 'class', method_declaration: 'method',
    constructor_declaration: null,
  },
  memberContainers: [],
  methodTypes: [],
  callTypes: ['invocation_expression', 'object_creation_expression'],
  resolveCall(node) {
    if (node.type === 'object_creation_expression') return newOf(node.childForFieldName('type'));
    const fn = node.childForFieldName('function');
    if (!fn) return null;
    if (fn.type === 'identifier') return bare(fn);
    if (fn.type === 'member_access_expression') {
      const name = fn.childForFieldName('name');
      if (!name || name.type !== 'identifier') return null;
      // `this` is an anonymous keyword node in this grammar → derive the receiver from the text
      const objText = fn.text.slice(0, fn.text.length - name.text.length).replace(/\s*\.\s*$/, '').trim();
      if (!objText) return null;
      return { callee: name.text, receiver: objText.slice(0, MAX_RECEIVER_LENGTH), isNew: false };
    }
    return null;
  },
};

const ruby: TsLanguageSpec = {
  module: 'tree-sitter-ruby',
  definitionTypes: ['method', 'singleton_method', 'class', 'module'],
  symbolKinds: { method: 'method', singleton_method: 'method', class: 'class', module: 'class' },
  memberContainers: [],
  methodTypes: [],
  callTypes: ['call'],
  resolveCall(node) {
    const method = node.childForFieldName('method');
    if (!method) return null;
    const recv = node.childForFieldName('receiver');
    // `Foo.new` is Ruby's instantiation
    if (method.text === 'new' && recv && (recv.type === 'constant' || recv.type === 'scope_resolution')) {
      return newOf(recv);
    }
    return { callee: method.text, receiver: receiverText(recv), isNew: false };
  },
};

/** `\App\foo` / `App\Foo` → last segment. */
function phpName(node: AstNode | null): string | null {
  if (!node || (node.type !== 'name' && node.type !== 'qualified_name')) return null;
  const last = node.text.split('\\').pop()?.trim();
  return last || null;
}

const php: TsLanguageSpec = {
  module: 'tree-sitter-php',
  exportKey: 'php',
  definitionTypes: [
    'class_declaration', 'interface_declaration', 'trait_declaration', 'enum_declaration',
    'function_definition', 'method_declaration',
  ],
  symbolKinds: {
    class_declaration: 'class', interface_declaration: 'class', trait_declaration: 'class',
    enum_declaration: 'class', function_definition: 'function', method_declaration: 'method',
  },
  memberContainers: [],
  methodTypes: [],
  callTypes: ['function_call_expression', 'member_call_expression', 'scoped_call_expression', 'object_creation_expression'],
  resolveCall(node) {
    switch (node.type) {
      case 'function_call_expression': {
        const callee = phpName(node.childForFieldName('function'));
        return callee ? { callee, receiver: null, isNew: false } : null;
      }
      case 'member_call_expression': {
        const name = node.childForFieldName('name');
        if (name?.type !== 'name') return null;
        return { callee: name.text, receiver: receiverText(node.childForFieldName('object')), isNew: false };
      }
      case 'scoped_call_expression': {
        const name = node.childForFieldName('name');
        if (name?.type !== 'name') return null;
        return { callee: name.text, receiver: receiverText(node.childForFieldName('scope')), isNew: false };
      }
      case 'object_creation_expression': {
        // no field names here: the class is the first named child (anonymous classes are skipped)
        const cls = node.namedChildren[0] ?? null;
        return cls && (cls.type === 'name' || cls.type === 'qualified_name') ? newOf(cls) : null;
      }
      default:
        return null;
    }
  },
};

const SPECS: Record<string, TsLanguageSpec> = { python, go, java, rust, csharp, ruby, php };

/** Languages parsed by regex for symbols/imports and enriched by tree-sitter. */
export function hasTsLanguageSpec(language: string): boolean {
  return Object.prototype.hasOwnProperty.call(SPECS, language);
}

export function getTsLanguageSpec(language: string): TsLanguageSpec | null {
  return hasTsLanguageSpec(language) ? SPECS[language] : null;
}

// undefined = not tried yet, null = grammar unavailable
const grammarCache = new Map<string, unknown>();

/** Loads the grammar for `language` (cached). Returns null when it is not a supported
 *  language or the optional grammar package is missing/broken — never throws. */
export function loadTsGrammar(language: string): unknown {
  const spec = getTsLanguageSpec(language);
  if (!spec) return null;
  if (grammarCache.has(language)) return grammarCache.get(language) ?? null;
  let grammar: unknown = null;
  try {
    const mod = _require(spec.module) as Record<string, unknown>;
    grammar = (spec.exportKey ? mod?.[spec.exportKey] : mod) ?? null;
  } catch {
    grammar = null;
  }
  grammarCache.set(language, grammar);
  return grammar;
}

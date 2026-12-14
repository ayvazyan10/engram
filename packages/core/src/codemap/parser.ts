import { readFileSync } from 'node:fs';
import { Language, Parser, type Node } from 'web-tree-sitter';

export const languages = {
  '.ts': 'typescript',
  '.mts': 'typescript',
  '.cts': 'typescript',
  '.tsx': 'tsx',
  '.js': 'javascript',
  '.jsx': 'javascript',
  '.mjs': 'javascript',
  '.cjs': 'javascript',
  '.py': 'python',
} as const;

export type Lang = (typeof languages)[keyof typeof languages];

async function loadParser() {
  await Parser.init({
    wasmBinary: readFileSync(require.resolve('web-tree-sitter/web-tree-sitter.wasm')),
  });
  const parser = new Parser();
  const grammars = new Map<Lang, Language>();
  for (const lang of new Set(Object.values(languages))) {
    const file = require.resolve(`@vscode/tree-sitter-wasm/wasm/tree-sitter-${lang}.wasm`);
    const grammar = await Language.load(readFileSync(file));
    parser.setLanguage(grammar); // Check every grammar's ABI before opening an index transaction.
    grammars.set(lang, grammar);
  }

  return (lang: Lang, source: string) => {
    parser.setLanguage(grammars.get(lang)!);
    const tree = parser.parse(source);
    if (!tree) throw new Error(`Unable to parse ${lang} source`);
    try {
      return extract(tree.rootNode, lang);
    } finally {
      tree.delete();
    }
  };
}

let ready: ReturnType<typeof loadParser> | undefined;

export function getParser() {
  return (ready ??= loadParser());
}

type Binding = { local: string; imported: string };
type Import = { specifier: string; bindings: Binding[] };
type Call = { caller?: number; name: string; receiver: string };
type Definition = {
  name: string;
  kind: string;
  startLine: number;
  endLine: number;
  parent?: number;
  isDefault: boolean;
};

const declarations: Record<string, string> = {
  function_declaration: 'function',
  generator_function_declaration: 'function',
  function_signature: 'function',
  class_declaration: 'class',
  abstract_class_declaration: 'class',
  method_definition: 'method',
  method_signature: 'method',
  abstract_method_signature: 'method',
  interface_declaration: 'interface',
  type_alias_declaration: 'type',
  enum_declaration: 'enum',
  variable_declarator: 'variable',
  public_field_definition: 'variable',
  field_definition: 'variable',
  function_definition: 'function',
  class_definition: 'class',
  assignment: 'variable',
};

const jsNodes = [
  ...Object.keys(declarations),
  'import_statement',
  'export_statement',
  'call_expression',
  'new_expression',
];
const pythonNodes = [
  'function_definition',
  'class_definition',
  'assignment',
  'import_statement',
  'import_from_statement',
  'call',
];

function imports(node: Node, lang: Lang): Import[] {
  if (lang === 'python') {
    const from = node.childForFieldName('module_name')?.text;
    return node.childrenForFieldName('name').map((item) => {
      const name = item.childForFieldName('name')?.text ?? item.text;
      const local = item.childForFieldName('alias')?.text ?? name;
      if (from && /^\.+$/.test(from)) {
        return { specifier: from + name, bindings: [{ local, imported: '*' }] };
      }
      return { specifier: from ?? name, bindings: [{ local, imported: from ? name : '*' }] };
    });
  }

  const source = node.childForFieldName('source');
  if (!source) return [];
  const clause = node.namedChildren.find((child) => child.type === 'import_clause');
  const bindings: Binding[] = [];
  for (const child of clause?.namedChildren ?? []) {
    if (child.type === 'identifier') bindings.push({ local: child.text, imported: 'default' });
    if (child.type === 'namespace_import' && child.lastNamedChild) {
      bindings.push({ local: child.lastNamedChild.text, imported: '*' });
    }
    if (child.type !== 'named_imports') continue;
    for (const item of child.namedChildren) {
      const name = item.childForFieldName('name')?.text;
      if (name)
        bindings.push({ local: item.childForFieldName('alias')?.text ?? name, imported: name });
    }
  }
  return [{ specifier: source.text.slice(1, -1), bindings }];
}

function collectCall(node: Node, caller: number | undefined, calls: Call[], sources: Import[]) {
  const fn = node.childForFieldName('function') ?? node.childForFieldName('constructor');
  if (!fn) return;
  const property = fn.childForFieldName('property') ?? fn.childForFieldName('attribute');
  const object = fn.childForFieldName('object');
  // Only a name can match an import. Don't store arbitrary expressions as receivers.
  const receiver = object?.type === 'identifier' ? object.text : property ? '*' : '';
  if (!property && !['identifier', 'import'].includes(fn.type)) return;
  const name = (property ?? fn).text;
  if (!property && (name === 'require' || name === 'import')) {
    const source = node.childForFieldName('arguments')?.firstNamedChild;
    if (source?.type === 'string') {
      const variable = node.parent?.childForFieldName('name');
      const bindings: Binding[] = [];
      if (variable?.type === 'identifier') bindings.push({ local: variable.text, imported: '*' });
      if (variable?.type === 'object_pattern') {
        for (const item of variable.namedChildren) {
          const imported = item.childForFieldName('key')?.text ?? item.text;
          bindings.push({ imported, local: item.childForFieldName('value')?.text ?? imported });
        }
      }
      sources.push({ specifier: source.text.slice(1, -1), bindings });
    }
  } else {
    calls.push({ caller, name, receiver });
  }
}

function extract(root: Node, lang: Lang) {
  const symbols: Definition[] = [];
  const calls: Call[] = [];
  const sources: Import[] = [];
  const stack: { index: number; end: number; caller?: number }[] = [];

  // Captures are in source order. Spans give us both the containing symbol and
  // the nearest named callable without walking every ancestor for every call.
  for (const node of root.descendantsOfType(lang === 'python' ? pythonNodes : jsNodes)) {
    while (stack.length && stack.at(-1)!.end <= node.startIndex) stack.pop();
    const outer = stack.at(-1);
    if (node.type.endsWith('_statement')) {
      sources.push(...imports(node, lang));
      continue;
    }
    let kind = declarations[node.type];
    if (!kind) {
      collectCall(node, outer?.caller, calls, sources);
      continue;
    }

    const name =
      node.childForFieldName('name') ??
      node.childForFieldName('left') ??
      node.childForFieldName('property');
    if (!name || !name.type.endsWith('identifier')) continue;
    const inClass = outer && symbols[outer.index]!.kind === 'class';
    if (kind === 'variable') {
      const value = node.childForFieldName('value') ?? node.childForFieldName('right');
      if (
        value &&
        ['arrow_function', 'function_expression', 'generator_function', 'lambda'].includes(
          value.type
        )
      ) {
        kind = 'function';
      } else if (value?.type === 'class') {
        kind = 'class';
      } else if (outer && !inClass) {
        continue;
      }
    }
    if (inClass && kind === 'function') kind = 'method';
    const index = symbols.length;
    const parent = node.parent;
    symbols.push({
      name: name.text,
      kind,
      parent: outer?.index,
      startLine: node.startPosition.row + 1,
      endLine: node.endPosition.row + 1,
      isDefault:
        parent?.type === 'export_statement' && parent.children.some((n) => n.type === 'default'),
    });
    const caller = kind === 'function' || kind === 'method' ? index : outer?.caller;
    stack.push({ index, end: node.endIndex, caller });
  }
  return { symbols, calls, sources };
}

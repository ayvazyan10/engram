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
  '.sh': 'bash',
  '.bash': 'bash',
  '.md': 'markdown',
} as const;

export type Lang = (typeof languages)[keyof typeof languages];

async function loadParser() {
  await Parser.init({
    wasmBinary: readFileSync(require.resolve('web-tree-sitter/web-tree-sitter.wasm')),
  });
  const parser = new Parser();
  const grammars = new Map<Lang, Language>();
  for (const lang of new Set(Object.values(languages))) {
    if (lang === 'markdown') continue;
    const file = require.resolve(`@vscode/tree-sitter-wasm/wasm/tree-sitter-${lang}.wasm`);
    const grammar = await Language.load(readFileSync(file));
    parser.setLanguage(grammar); // Check every grammar's ABI before opening an index transaction.
    grammars.set(lang, grammar);
  }

  return (lang: Lang, source: string, file: string) => {
    if (lang === 'markdown') return parseMarkdown(source);
    parser.setLanguage(grammars.get(lang)!);
    const tree = parser.parse(source);
    if (!tree) throw new Error(`Unable to parse ${lang} source`);
    try {
      return extract(tree.rootNode, lang, file, source);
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
type Request = { caller?: number; url: string; method?: string };
type Definition = {
  name: string;
  kind: string;
  startLine: number;
  endLine: number;
  parent?: number;
  isDefault: boolean;
};

function parseMarkdown(source: string) {
  const symbols: Definition[] = [];
  const sources: Import[] = [];
  const stack: { level: number; index: number }[] = [];
  const lines = source.split(/\r?\n/);
  if (lines.at(-1) === '') lines.pop();
  let fence = '';

  for (const [i, line] of lines.entries()) {
    const marker = /^ {0,3}(```+|~~~+)(.*)$/.exec(line);
    if (fence) {
      if (marker?.[1]?.startsWith(fence) && !marker[2]!.trim()) fence = '';
      continue;
    }
    if (marker) {
      fence = marker[1]!;
      continue;
    }

    const heading = /^ {0,3}(#{1,6})(?=\s|$)(.*)$/.exec(line);
    if (heading) {
      const level = heading[1]!.length;
      while (stack.length && stack.at(-1)!.level >= level) {
        symbols[stack.pop()!.index]!.endLine = i;
      }
      const name = line.length > 2000 ? heading[2]!.trim() : heading[2]!
        .replace(/\s+#+\s*$/, '')
        .replace(/!?\[([^\]]*)\](?:\([^)]*\)|\[[^\]]*\])/g, '$1')
        .replace(/`/g, '')
        .replace(/(?<!\w)(\*{1,3}|_{1,3}|~~)(\S.*?)(?<!\s)\1(?!\w)/g, '$2')
        .trim();
      const parent = stack.at(-1)?.index;
      stack.push({ level, index: symbols.length });
      symbols.push({
        name, kind: 'heading', parent, startLine: i + 1, endLine: lines.length, isDefault: false,
      });
    }

    if (line.length > 2000) continue;
    const reference = /^ {0,3}\[[^\]]+\]:\s*(?:<([^>]+)>|(\S+))/.exec(line);
    const links = line.matchAll(/(?<!!)\[[^\]]*\]\(\s*(?:<([^>]+)>|([^\s)]+))(?:\s+"[^"]*")?\s*\)/g);
    for (const match of reference ? [reference] : links) {
      const specifier = (match[1] ?? match[2]!).split(/[?#]/, 1)[0];
      if (specifier && !/^(?:\/|[a-z][\w+.-]*:)/i.test(specifier)) {
        sources.push({ specifier, bindings: [] });
      }
    }
  }
  return { symbols, calls: [], sources, requests: [] };
}

function bashSource(arg: string | undefined) {
  if (!arg) return;
  if (arg.startsWith("'") && arg.endsWith("'")) {
    arg = arg.slice(1, -1);
  } else {
    if (arg.startsWith('"') && arg.endsWith('"')) arg = arg.slice(1, -1);
    for (const dir of ['$(dirname "$0")', '$(dirname "${BASH_SOURCE[0]}")', '${BASH_SOURCE%/*}']) {
      if (arg.startsWith(dir + '/')) {
        arg = arg.slice(dir.length + 1);
        break;
      }
    }
    if (/[$`~*?{}[\]\\'"]/.test(arg)) return;
  }
  return arg.startsWith('/') ? undefined : arg;
}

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
  'jsx_opening_element',
  'jsx_self_closing_element',
];
const pythonNodes = [
  'function_definition',
  'class_definition',
  'assignment',
  'import_statement',
  'import_from_statement',
  'call',
];
const bashNodes = ['function_definition', 'command'];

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
  const tag = node.type.startsWith('jsx_') ? node.childForFieldName('name') : null;
  // Rendering <Panel /> runs the component. A lowercase tag is plain HTML.
  if (tag?.type === 'identifier' && !/^[A-Z]/.test(tag.text)) return;
  const fn = tag ?? node.childForFieldName('function') ?? node.childForFieldName('constructor');
  if (!fn) return;
  const property = fn.childForFieldName('property') ?? fn.childForFieldName('attribute');
  const object = fn.childForFieldName('object');
  // Only a name can match an import. Don't store arbitrary expressions as receivers.
  const receiver = object?.type === 'identifier' || object?.type === 'this' ? object.text : property ? '*' : '';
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

const httpMethods = new Set(['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD', 'OPTIONS']);

function nextSymbols(root: Node, file: string, source: string, symbols: Definition[]) {
  const [router, ...parts] = file.replace(/^src\//, '').split('/');
  const leaf = parts.pop()!;
  const api = router === 'pages' && parts[0] === 'api';
  const route = /^route\.(?:[jt]sx?|mts)$/.test(leaf);
  if (router === 'app') {
    if (!route && !/^page\.[jt]sx?$/.test(leaf)) return;
  } else if (router === 'pages') {
    const name = leaf.slice(0, leaf.lastIndexOf('.'));
    if (!parts.length && (name === '_app' || name === '_document')) return;
    if (name !== 'index') parts.push(name);
  } else return;

  const url = '/' + parts.filter((p) => !p.startsWith('@') && !/^\(.*\)$/.test(p)).join('/');
  if (router === 'pages' || !route) {
    symbols.push({
      name: api ? 'ANY ' + url : url, kind: api ? 'route' : 'page', isDefault: false,
      startLine: 1, endLine: source.split('\n').length - Number(source.endsWith('\n')),
    });
    return;
  }

  for (const node of root.namedChildren) {
    if (node.type !== 'export_statement') continue;
    if (node.children.some((n) => n.type === 'default' || n.type === 'type')) continue;
    const declaration = node.childForFieldName('declaration');
    let items: Node[];
    if (declaration?.type === 'function_declaration') items = [declaration];
    else if (declaration?.type === 'lexical_declaration' || declaration?.type === 'variable_declaration') {
      items = declaration.namedChildren;
    } else {
      // For "export { forward as GET, forward as POST }" use the public names.
      items = node.namedChildren.find((n) => n.type === 'export_clause')?.namedChildren ?? [];
    }
    for (const item of items) {
      if (item.children.some((n) => n.type === 'type')) continue;
      const method = (item.childForFieldName('alias') ?? item.childForFieldName('name'))?.text;
      if (!method || !httpMethods.has(method)) continue;
      symbols.push({
        name: method + ' ' + url, kind: 'route', isDefault: false,
        startLine: node.startPosition.row + 1, endLine: node.endPosition.row + 1,
      });
    }
  }
}

function requestMethod(fn: Node, options?: Node) {
  const property = fn.childForFieldName('property');
  if (!property && fn.type !== 'identifier') return;
  const name = (property ?? fn).text;
  if (property && httpMethods.has(name.toUpperCase())) return name.toUpperCase();
  if (name !== 'fetch') return /^(get|post|put|patch|delete)/i.exec(name)?.[0].toUpperCase();
  if (!options) return 'GET';
  if (options.type !== 'object') return;
  for (const field of options.namedChildren.reverse()) {
    if (field.type === 'spread_element' || field.text === 'method') return;
    if (field.childForFieldName('key')?.text.replace(/['"]/g, '') !== 'method') continue;
    const value = field.childForFieldName('value');
    if (value?.type === 'string' || (value?.type === 'template_string' &&
      !value.namedChildren.some((n) => n.type === 'template_substitution'))) {
      return value.text.slice(1, -1).toUpperCase();
    }
    return;
  }
  return 'GET';
}

// String checks such as url.startsWith('/api/tasks') name a URL without requesting it.
const stringMethods = new Set(['startsWith', 'endsWith', 'includes', 'indexOf', 'match', 'replace', 'test']);

function collectRequest(node: Node, caller: number | undefined, requests: Request[]) {
  const fn = node.childForFieldName('function') ?? node.childForFieldName('constructor');
  if (!fn) return;
  const property = fn.childForFieldName('property');
  if (property && stringMethods.has(property.text)) return;
  const args = node.childForFieldName('arguments');
  if (args?.type !== 'arguments') return;
  const [arg, options] = args.namedChildren.filter((n) => n.type !== 'comment');
  if (!arg || (arg.type !== 'string' && arg.type !== 'template_string')) return;
  if (!arg.text.startsWith('/api/', 1)) return;
  const method = requestMethod(fn, options);
  if (!method) {
    const receiver = fn.childForFieldName('object');
    const owner = receiver?.childForFieldName('property') ?? receiver;
    const name = [owner, property ?? fn]
      .filter((part) => part?.type === 'identifier' || part?.type === 'property_identifier')
      .map((part) => part!.text).join('.');
    if (!/fetch|json|api|request|send|get|post|put|patch|delete|upload|mutat|swr|query|poll|load|call|submit|EventSource/i.test(name)) return;
  }
  // Replace entire expressions before stripping query/hash (which may occur inside them).
  const literal = arg.type === 'string' ? arg.text.slice(1, -1)
    : arg.namedChildren.map(n => n.type === 'template_substitution' ? '${…}' : n.text).join('');
  const url = literal.split(/[?#]/, 1)[0]!;
  requests.push({ caller, url, method });
}

function extract(root: Node, lang: Lang, file: string, source: string) {
  const symbols: Definition[] = [];
  const calls: Call[] = [];
  const requests: Request[] = [];
  const sources: Import[] = [];
  const stack: { index: number; end: number; caller?: number }[] = [];

  // Captures are in source order. Spans give us both the containing symbol and
  // the nearest named callable without walking every ancestor for every call.
  const nodes = lang === 'bash' ? bashNodes : lang === 'python' ? pythonNodes : jsNodes;
  if (nodes === jsNodes) nextSymbols(root, file, source, symbols);
  const hasRequests = nodes === jsNodes && source.includes('/api/');
  for (const node of root.descendantsOfType(nodes)) {
    while (stack.length && stack.at(-1)!.end <= node.startIndex) stack.pop();
    const outer = stack.at(-1);
    if (node.type === 'command') {
      const name = node.childForFieldName('name')?.text;
      if (name === 'source' || name === '.') {
        const specifier = bashSource(node.childForFieldName('argument')?.text);
        if (specifier) sources.push({ specifier, bindings: [] });
      } else if (name) {
        calls.push({ caller: outer?.caller, name, receiver: '' });
      }
      continue;
    }
    if (node.type.endsWith('_statement')) {
      sources.push(...imports(node, lang));
      continue;
    }
    let kind = declarations[node.type];
    if (!kind) {
      if (hasRequests) collectRequest(node, outer?.caller, requests);
      collectCall(node, outer?.caller, calls, sources);
      continue;
    }

    const name =
      node.childForFieldName('name') ??
      node.childForFieldName('left') ??
      node.childForFieldName('property');
    if (!name || (lang !== 'bash' && !name.type.endsWith('identifier'))) continue;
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
  return { symbols, calls, sources, requests };
}

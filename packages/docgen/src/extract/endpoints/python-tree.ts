import { withTreeSync } from '../../parse/tree-sitter.js';

/**
 * A Python syntax tree as plain objects.
 *
 * tree-sitter's own nodes live in WebAssembly memory and are invalid once the
 * tree is freed (see `parse/tree-sitter.ts`). Following a FastAPI dependency
 * goes from file to file and back, so the parts read are copied out here and
 * the tree is freed at once. Only named nodes are kept; punctuation is not.
 */

/** Nesting deeper than this is not code anyone wrote; it is cut and marked `truncated`. */
const MAX_DEPTH = 250;

export class PyNode {
  /** Set after the children are built. */
  parent: PyNode | undefined;

  constructor(
    readonly type: string,
    /** 1-based. */
    readonly line: number,
    private readonly source: string,
    private readonly start: number,
    private readonly end: number,
    readonly kids: readonly PyNode[],
    private readonly fields: ReadonlyMap<string, readonly PyNode[]>,
  ) {}

  /** Source text with whitespace collapsed. */
  get text(): string {
    return this.source.slice(this.start, this.end).replace(/\s+/g, ' ').trim();
  }

  field(name: string): PyNode | undefined {
    return this.fields.get(name)?.[0];
  }

  fieldAll(name: string): readonly PyNode[] {
    return this.fields.get(name) ?? [];
  }
}

/** Parse `source`. The grammar must be loaded (`loadGrammar('python')`). */
export function readPythonTree(source: string): PyNode {
  return withTreeSync('python', source, (root) => {
    const cursor = root.walk();
    try {
      const copy = (depth: number): PyNode => {
        const current = cursor.currentNode;
        const kids: PyNode[] = [];
        const fields = new Map<string, PyNode[]>();
        const type = depth > MAX_DEPTH ? 'truncated' : current.type;
        if (type !== 'truncated' && cursor.gotoFirstChild()) {
          do {
            if (!cursor.nodeIsNamed || cursor.nodeType === 'comment') continue;
            const name = cursor.currentFieldName;
            const kid = copy(depth + 1);
            kids.push(kid);
            if (name !== null) fields.set(name, [...(fields.get(name) ?? []), kid]);
          } while (cursor.gotoNextSibling());
          cursor.gotoParent();
        }
        const node = new PyNode(type, current.startPosition.row + 1, source, current.startIndex, current.endIndex, kids, fields);
        for (const kid of kids) kid.parent = node;
        return node;
      };
      return copy(0);
    } finally {
      cursor.delete();
    }
  });
}

/** The expression `text` holds, or undefined when it is not exactly one expression. */
export function readPythonExpression(text: string): PyNode | undefined {
  const root = readPythonTree(`(${text}\n)`);
  const statement = root.kids.length === 1 ? root.kids[0] : undefined;
  const wrapped = statement?.type === 'expression_statement' ? statement.kids[0] : undefined;
  if (wrapped?.type !== 'parenthesized_expression' || wrapped.kids.length !== 1) return undefined;
  return find(wrapped, (node) => node.type === 'ERROR') === undefined ? wrapped.kids[0] : undefined;
}

/** First node, in document order, that `test` accepts. */
export function find(node: PyNode, test: (node: PyNode) => boolean): PyNode | undefined {
  if (test(node)) return node;
  for (const kid of node.kids) {
    const found = find(kid, test);
    if (found !== undefined) return found;
  }
  return undefined;
}

/** Definitions: their bodies run later, or never, so a walk over what a function does stops here. */
export const DEFINITIONS: ReadonlySet<string> = new Set(['function_definition', 'class_definition', 'lambda']);

/** Every node under `node`, itself included, without entering nested definitions. */
export function* within(node: PyNode): Generator<PyNode> {
  yield node;
  for (const kid of node.kids) if (!DEFINITIONS.has(kid.type)) yield* within(kid);
}

/** The value of a plain string literal (no interpolation), or undefined. */
export function stringLiteral(node: PyNode | undefined): string | undefined {
  if (node?.type !== 'string' || node.kids.some((kid) => kid.type === 'interpolation')) return undefined;
  return node.kids.filter((kid) => kid.type === 'string_content').map((kid) => kid.text).join('');
}

/** Positional and keyword arguments of a call. */
export function callArguments(call: PyNode): { readonly positional: readonly PyNode[]; readonly keywords: ReadonlyMap<string, PyNode> } {
  const positional: PyNode[] = [];
  const keywords = new Map<string, PyNode>();
  const list = call.field('arguments');
  for (const argument of list === undefined ? [] : list.type === 'argument_list' ? list.kids : [list]) {
    if (argument.type === 'keyword_argument') {
      const name = argument.field('name');
      const value = argument.field('value');
      if (name !== undefined && value !== undefined) keywords.set(name.text, value);
    } else positional.push(argument);
  }
  return { positional, keywords };
}

export interface PyParameterNode {
  readonly name: string;
  readonly annotation?: PyNode;
  readonly default?: PyNode;
}

/** Parameters of a function or lambda. `*args` and `**kwargs` are left out: FastAPI injects nothing into them. */
export function parametersOf(fn: PyNode): readonly PyParameterNode[] {
  const out: PyParameterNode[] = [];
  for (const parameter of fn.field('parameters')?.kids ?? []) {
    if (parameter.type === 'identifier') out.push({ name: parameter.text });
    else if (parameter.type === 'typed_parameter') {
      const name = parameter.kids[0];
      const annotation = parameter.field('type');
      if (name?.type === 'identifier') out.push({ name: name.text, ...(annotation === undefined ? {} : { annotation }) });
    } else if (parameter.type === 'default_parameter' || parameter.type === 'typed_default_parameter') {
      const annotation = parameter.field('type');
      const value = parameter.field('value');
      out.push({
        name: parameter.field('name')?.text ?? '',
        ...(annotation === undefined ? {} : { annotation }),
        ...(value === undefined ? {} : { default: value }),
      });
    }
  }
  return out;
}

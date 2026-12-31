import { withTree } from '../parse/tree-sitter.js';
import type { GrammarId, SyntaxNode } from '../parse/tree-sitter.js';
import { redactSecrets } from '../privacy/redact.js';
import { readModuleBindings } from '../util/modules.js';
import type { ModuleBindings } from '../util/modules.js';
import { parseSourceFile, ts } from '../util/ts-ast.js';

/**
 * One source file reduced to its logic: named units (functions, methods,
 * fields, constants, class headers) holding normalised statements.
 *
 * "Normalised" means the token sequence of the syntax tree. Whitespace, line
 * breaks, ordinary comments, optional semicolons, trailing commas and quote
 * style are not in it, so reformatting or moving code leaves it unchanged.
 * Literals, operators, names, decorators and attributes are in it, because each
 * can change what the program does or publishes. Compiler directives and
 * annotations written as comments are kept for the same reason. A Python
 * docstring is prose about the code and is left out like a comment.
 *
 * Everything here is plain data; no syntax node outlives the read.
 */

export type LogicLanguage = 'typescript' | GrammarId;

export interface LogicStatement {
  /** Nesting below the unit's first line. A statement moved into another branch changes depth or order. */
  readonly depth: number;
  /** Normalised source, one line, with anything that looks like a credential removed. */
  readonly text: string;
  readonly startLine: number;
  readonly endLine: number;
  /** Dotted names used, e.g. `['settings', 'refund_days']`. `?` heads a chain on a computed value. */
  readonly refs: readonly (readonly string[])[];
  /** Local names this statement assigns. */
  readonly assigns: readonly string[];
  /** For a statement over several lines (a route table): what each line holds. */
  readonly parts?: readonly LogicPart[];
}

export interface LogicPart {
  readonly line: number;
  readonly text: string;
  readonly refs: readonly (readonly string[])[];
}

export type LogicUnitKind = 'function' | 'class' | 'field' | 'constant' | 'statement';

export interface LogicUnit {
  /** `submit_refund`, `RefundService.refund`, `REFUND_DAYS`, or `@…` for an unnamed statement. Unique in the file. */
  readonly name: string;
  readonly kind: LogicUnitKind;
  /** The class (or object literal) this is a member of. */
  readonly owner?: string;
  readonly startLine: number;
  readonly endLine: number;
  readonly statements: readonly LogicStatement[];
}

export interface FileLogic {
  readonly file: string;
  readonly language: LogicLanguage;
  readonly units: readonly LogicUnit[];
  readonly byName: ReadonlyMap<string, LogicUnit>;
  /** Local name to what it imports. TypeScript uses {@link bindings} instead. */
  readonly imports: ReadonlyMap<string, LogicImport>;
  readonly bindings?: ModuleBindings;
}

export interface LogicImport {
  readonly module: string;
  /** Absent for a whole-module import. */
  readonly name?: string;
}

const EXTENSION_LANGUAGE: Readonly<Record<string, LogicLanguage>> = {
  ts: 'typescript', tsx: 'typescript', mts: 'typescript', cts: 'typescript',
  js: 'typescript', jsx: 'typescript', mjs: 'typescript', cjs: 'typescript',
  py: 'python', java: 'java', kt: 'kotlin', kts: 'kotlin', go: 'go', rb: 'ruby', php: 'php', cs: 'c_sharp',
};

/** The language a file's logic can be read in, or undefined when it cannot. */
export function logicLanguageOf(file: string): LogicLanguage | undefined {
  if (/\.d\.[mc]?ts$/.test(file)) return undefined;
  return EXTENSION_LANGUAGE[/\.([a-z]+)$/i.exec(file)?.[1]?.toLowerCase() ?? ''];
}

// ── a minimal tree both parsers are converted to ─────────────────────────────

interface Node {
  readonly t: string;
  /** Leaf text. */
  readonly x?: string;
  readonly a: number;
  readonly b: number;
  readonly named: boolean;
  /** Field name in the parent. */
  readonly f?: string;
  readonly c: readonly Node[];
}

const STRING_NODES: ReadonlySet<string> = new Set([
  'string', 'string_literal', 'interpreted_string_literal', 'raw_string_literal', 'encapsed_string',
  'verbatim_string_literal', 'interpolated_string_expression', 'heredoc', 'nowdoc', 'heredoc_body', 'multiline_string_literal',
  'character_literal', 'char_literal', 'rune_literal',
]);
const INTERPOLATION = /^(?:interpolation|interpolated_expression|variable_name|dynamic_variable_name|member_access_expression|subscript_expression)$/;
/** Named nodes read as one token: their parts mean nothing alone. */
const ATOMIC: ReadonlySet<string> = new Set(['variable_name', 'instance_variable', 'class_variable', 'global_variable', 'simple_symbol', 'regex', 'regex_literal', 'float', 'integer']);
const COMMENT = /(?:^|_)comment$/;
/** Comments a compiler, runtime or framework acts on. */
const DIRECTIVE = /^\/\/go:|^\/\/\s*\+build|^#\s*frozen_string_literal|^#\s*type:|^\/\/\/\s*<reference|@[A-Z]\w*(?:\\\w+)*\s*\(/;

/** Code nested deeper than this is compared as text: generated files join thousands of strings with `+`. */
const MAX_NESTING = 400;

function fromTreeSitter(root: SyntaxNode): Node {
  const cursor = root.walk();
  try {
    let depth = 0;
    const read = (): Node => {
      const node = cursor.currentNode;
      const type = cursor.nodeType;
      const a = node.startPosition.row + 1;
      const b = node.endPosition.row + 1;
      const f = cursor.currentFieldName ?? undefined;
      const base = { t: type, a, b, named: cursor.nodeIsNamed, ...(f === undefined ? {} : { f }) };
      if (COMMENT.test(type) || ATOMIC.has(type)) return { ...base, x: node.text, c: [] };
      if (depth >= MAX_NESTING) return { ...base, x: node.text.replace(/\s+/g, ' '), c: [] };
      const c: Node[] = [];
      if (cursor.gotoFirstChild()) {
        depth += 1;
        do c.push(read()); while (cursor.gotoNextSibling());
        depth -= 1;
        cursor.gotoParent();
      }
      if (STRING_NODES.has(type)) return { ...base, x: node.text, c: c.filter((child) => INTERPOLATION.test(child.t)) };
      return c.length === 0 ? { ...base, x: node.text, c } : { ...base, c };
    };
    return read();
  } finally {
    cursor.delete();
  }
}

function fromTypeScript(source: ts.SourceFile): Node {
  const line = (position: number): number => source.getLineAndCharacterOfPosition(position).line + 1;
  let depth = 0;
  const convert = (node: ts.Node, f?: string): Node[] => {
    if (depth >= MAX_NESTING) return [{ t: 'Text', x: node.getText(source).replace(/\s+/g, ' '), a: line(node.getStart(source)), b: line(node.getEnd()), named: true, c: [], ...(f === undefined ? {} : { f }) }];
    depth += 1;
    try {
      return convertNode(node, f);
    } finally {
      depth -= 1;
    }
  };
  const convertNode = (node: ts.Node, f?: string): Node[] => {
    // JSDoc nodes sit in the same enumeration as syntax; they are comments.
    if (node.kind >= ts.SyntaxKind.FirstJSDocNode && node.kind <= ts.SyntaxKind.LastJSDocNode) return [];
    if (node.kind === ts.SyntaxKind.EndOfFileToken) return [];
    if (node.kind === ts.SyntaxKind.SyntaxList) return node.getChildren(source).flatMap((child) => convert(child));
    const base = { t: ts.SyntaxKind[node.kind] as string, a: line(node.getStart(source)), b: line(node.getEnd()), named: node.kind >= ts.SyntaxKind.FirstNode || ts.isIdentifier(node), ...(f === undefined ? {} : { f }) };
    if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) return [{ ...base, t: 'StringLiteral', x: JSON.stringify(node.text), c: [] }];
    if (ts.isJsxText(node)) {
      const text = node.text.replace(/\s+/g, ' ').trim();
      return text === '' ? [] : [{ ...base, t: 'StringLiteral', x: JSON.stringify(text), c: [] }];
    }
    const children = node.getChildren(source);
    if (children.length === 0) {
      const text = node.getText(source);
      return text === '' ? [] : [{ ...base, x: text, c: [] }];
    }
    let c = children.flatMap((child) => convert(child));
    if (ts.isArrowFunction(node) && !c.some((child) => child.t === 'OpenParenToken')) {
      const at = c.findIndex((child) => child.t === 'Parameter');
      const paren = (x: string): Node => ({ t: 'Paren', x, a: base.a, b: base.a, named: false, c: [] });
      if (at !== -1) c = [...c.slice(0, at), paren('('), c[at] as Node, paren(')'), ...c.slice(at + 1)];
    }
    return [{ ...base, c }];
  };
  return convert(source)[0] ?? { t: 'SourceFile', a: 1, b: 1, named: true, c: [] };
}

// ── tokens and statements ────────────────────────────────────────────────────

type TokenKind = 'id' | 'kw' | 'str' | 'num' | 'op';
interface Token { readonly k: TokenKind; readonly x: string; readonly a: number; readonly b: number; readonly hidden?: boolean }

/** Nodes whose named children are statements. */
const BODIES: ReadonlySet<string> = new Set([
  'Block', 'ModuleBlock', 'CaseBlock',
  'block', 'statement_block', 'body_statement', 'block_body', 'then', 'do', 'compound_statement', 'colon_block',
  'switch_block', 'switch_body', 'constructor_body', 'class_body', 'declaration_list', 'enum_body', 'match_block',
  'enum_body_declarations', 'interface_body', 'annotation_type_body',
]);
/** Lists of statements that add no nesting of their own. */
const TRANSPARENT: ReadonlySet<string> = new Set(['statement_list', 'statements', 'switch_block_statement_group', 'ERROR']);
const TS_STATEMENT = /^(?:VariableStatement|ExpressionStatement|IfStatement|DoStatement|WhileStatement|For\w*Statement|ContinueStatement|BreakStatement|ReturnStatement|WithStatement|SwitchStatement|LabeledStatement|ThrowStatement|TryStatement|FunctionDeclaration|ClassDeclaration|FirstStatement)$/;
const isStatementNode = (type: string): boolean => type.endsWith('_statement') || TS_STATEMENT.test(type);
const KEYWORD_IDENTIFIERS: ReadonlySet<string> = new Set(['this', 'self', 'super', 'base', 'static']);
const PARENTHESES: ReadonlySet<string> = new Set(['parenthesized_expression', 'ParenthesizedExpression']);
const REDUNDANT_PARENTHESES = /^(?:return_statement|expression_statement|assignment|if_statement|elif_clause|while_statement|raise_statement|ReturnStatement|VariableDeclaration|ArrowFunction|ThrowStatement|PropertyAssignment)$/;

function normaliseString(text: string, language: LogicLanguage): string {
  const folded = text.includes('\n') ? text.replace(/\s*\n\s*/g, '\\n') : text;
  if (language !== 'python' && language !== 'ruby' && language !== 'php') return folded;
  const simple = /^([a-zA-Z]{0,2})'((?!'')[^'"\\#$]*)'$/.exec(folded);
  return simple === null ? folded : `${simple[1] as string}"${simple[2] as string}"`;
}

const NO_SPACE_AFTER = new Set(['(', '[', '.', '!', '@', '::', '->', '?.', '&.', '#[', '${', '...', '**', '~', '\\']);
const NO_SPACE_BEFORE = new Set([')', ']', ',', '.', ';', ':', '::', '->', '?.', '&.', '?', '\\']);

/** Join tokens into one readable line. A pure function of the tokens, so equal logic gives equal text. */
function joinTokens(tokens: readonly Token[]): string {
  let out = '';
  let previous: Token | undefined;
  for (const token of tokens) {
    if (token.hidden === true) continue;
    const glue = previous === undefined || NO_SPACE_AFTER.has(previous.x) || NO_SPACE_BEFORE.has(token.x) ||
      ((token.x === '(' || token.x === '[') && (previous.k === 'id' || previous.x === ')' || previous.x === ']'));
    out += glue ? token.x : ` ${token.x}`;
    previous = token;
  }
  return out;
}

/** Dotted names in a token sequence, read the same way for every language. */
function refsOf(tokens: readonly Token[]): readonly (readonly string[])[] {
  const chains = new Map<string, readonly string[]>();
  const separator = (token: Token | undefined): boolean => token !== undefined && token.k === 'op' && /^(?:\.|\?\.|&\.|::|->|\?->|!!\.|\\)$/.test(token.x);
  const add = (chain: readonly string[]): void => { chains.set(chain.join('.'), chain); };
  for (let index = 0; index < tokens.length; index += 1) {
    const token = tokens[index] as Token;
    if (token.k === 'str') {
      // Handlers named by string: Rails `users#show`, Laravel `UserController@show`.
      const named = /^["']([\w/\\]+)[#@](\w+)["']$/.exec(token.x);
      if (named !== null) {
        const head = (named[1] as string).split(/[/\\]/).at(-1) as string;
        add([/^[A-Z]/.test(head) ? head : `${head.replace(/(?:^|_)([a-z])/g, (_, letter: string) => letter.toUpperCase())}Controller`, named[2] as string]);
      }
      continue;
    }
    if (token.k === 'op' && /^:[a-z_]\w*[?!]?$/.test(token.x)) add(['self', token.x.slice(1)]);
    if (token.k !== 'id' || separator(tokens[index - 1]) && (tokens[index - 2]?.k === 'id')) continue;
    const chain: string[] = separator(tokens[index - 1]) ? ['?', token.x] : [token.x];
    let cursor = index;
    while (separator(tokens[cursor + 1]) && tokens[cursor + 2]?.k === 'id' && tokens[cursor + 2]?.x !== 'class') {
      chain.push((tokens[cursor + 2] as Token).x);
      cursor += 2;
    }
    // PHP callables: `[UserController::class, 'show']`.
    const method = tokens[cursor + 1]?.x === '::' && tokens[cursor + 2]?.x === 'class' ? tokens[cursor + 4] : undefined;
    if (method?.k === 'str' && /^["']\w+["']$/.test(method.x)) add([...chain, method.x.slice(1, -1)]);
    add(chain);
  }
  return [...chains.values()];
}

function partsOf(tokens: readonly Token[]): readonly LogicPart[] {
  const lines = new Map<number, Token[]>();
  for (const token of tokens) {
    const line = lines.get(token.a);
    if (line === undefined) lines.set(token.a, [token]);
    else line.push(token);
  }
  return [...lines].map(([line, held]) => ({ line, text: safeText(joinTokens(held)), refs: refsOf(held) }));
}

/** Names on the left of the statement's own assignment. */
function assignsOf(tokens: readonly Token[]): readonly string[] {
  let depth = 0;
  for (let index = 0; index < tokens.length; index += 1) {
    const token = tokens[index] as Token;
    if (token.k !== 'op') continue;
    if (token.x === '(' || token.x === '[' || token.x === '{') depth += 1;
    else if (token.x === ')' || token.x === ']' || token.x === '}') depth -= 1;
    else if (depth === 0 && /^(?:=|:=|\+=|-=|\*=|\/=|\|\|=|&&=|\?\?=)$/.test(token.x)) {
      const colon = tokens.findIndex((candidate) => candidate.x === ':');
      const left = tokens.slice(0, colon === -1 ? index : Math.min(index, colon));
      const names = left.filter((candidate, at) => candidate.k === 'id' && !KEYWORD_IDENTIFIERS.has(candidate.x) && !/^(?:\.|->|\?\.)$/.test(left[at - 1]?.x ?? '')).map((candidate) => candidate.x);
      // `int total = …` declares its last word; `a, b = …` assigns every one.
      return left.some((candidate) => candidate.x === ',') ? names : names.slice(-1);
    }
  }
  return [];
}

function readStatements(node: Node, language: LogicLanguage, skip: ReadonlySet<Node> = new Set(), prose = false): readonly LogicStatement[] {
  const statements: LogicStatement[] = [];
  let tokens: Token[] = [];

  const flush = (depth: number): void => {
    const visible = tokens.filter((token) => token.hidden !== true);
    if (visible.some((token) => !/^(?:[)\]},;]|end)$/.test(token.x))) {
      let raw: string | undefined = joinTokens(tokens);
      let text = '';
      statements.push({
        depth,
        // Masking is the slowest step here, and most statements of a file are never looked at.
        get text() {
          if (raw !== undefined) { text = safeText(raw); raw = undefined; }
          return text;
        },
        startLine: tokens.reduce((least, token) => Math.min(least, token.a), Infinity),
        endLine: tokens.reduce((most, token) => Math.max(most, token.b), 0),
        refs: refsOf(tokens),
        assigns: assignsOf(visible),
        ...((tokens.at(-1) as Token).a - (tokens[0] as Token).a >= 3 ? { parts: partsOf(tokens) } : {}),
      });
    }
    tokens = [];
  };

  const push = (leaf: Node, hidden: boolean): void => {
    const raw = leaf.x as string;
    if (raw.trim() === '' || raw === ';') return;
    if (/^[)\]}]$/.test(raw) && tokens.at(-1)?.x === ',') tokens.pop();
    const kind: TokenKind = /^[\d.]*\d/.test(raw) ? 'num'
      : /^(?:[$@]{0,2}[\p{L}_][\p{L}\p{N}_$]*[?!]?|\$[\p{L}_$][\p{L}\p{N}_$]*)$/u.test(raw)
        ? (leaf.named && !/Keyword$/.test(leaf.t) || KEYWORD_IDENTIFIERS.has(raw) || leaf.t === 'ThisKeyword' ? 'id' : 'kw')
        : 'op';
    tokens.push({ k: kind, x: kind === 'num' ? raw.replaceAll('_', '') : raw, a: leaf.a, b: leaf.b, ...(hidden ? { hidden } : {}) });
  };

  const emit = (current: Node, depth: number, parent: Node | undefined, hidden: boolean): void => {
    if (skip.has(current)) return;
    if (COMMENT.test(current.t)) {
      const text = (current.x ?? '').trim();
      if (DIRECTIVE.test(text)) tokens.push({ k: 'op', x: text.replace(/\s*\n\s*\*?\s*/g, ' '), a: current.a, b: current.b });
      return;
    }
    if (current.t === 'StringLiteral' || STRING_NODES.has(current.t)) {
      tokens.push({ k: 'str', x: normaliseString(current.x ?? '', language), a: current.a, b: current.b, ...(hidden ? { hidden } : {}) });
      for (const child of current.c) emit(child, depth, current, true);
      return;
    }
    if (current.x !== undefined) {
      push(current, hidden);
      return;
    }
    if (BODIES.has(current.t)) {
      flush(depth);
      body(current, depth + 1);
      return;
    }
    if (TRANSPARENT.has(current.t)) {
      flush(depth);
      for (const child of current.c) statement(child, depth + 1, current);
      return;
    }
    // Ruby's `else`, `ensure` and `rescue` hold their statements directly.
    if (language === 'ruby' && (current.t === 'else' || current.t === 'ensure')) {
      flush(depth);
      tokens.push({ k: 'kw', x: current.t, a: current.a, b: current.a });
      flush(depth);
      for (const child of current.c) if (child.named) statement(child, depth + 1, current);
      return;
    }
    if (parent !== undefined && isStatementNode(current.t) && !(tokens.at(-1)?.x === 'else' && /^(?:IfStatement|if_statement)$/.test(current.t))) {
      flush(depth);
      statement(current, depth + 1, undefined);
      return;
    }
    if (PARENTHESES.has(current.t) && REDUNDANT_PARENTHESES.test(parent?.t ?? '') && (language === 'python' || language === 'typescript') && !(parent?.t === 'if_statement' && language !== 'python')) {
      for (const child of current.c) if (child.x !== '(' && child.x !== ')') emit(child, depth, current, hidden);
      return;
    }
    const tuple = current.t === 'tuple' && current.c.filter((child) => child.named).length === 1;
    for (const child of current.c) {
      if (tuple && child.x === ')') tokens.push({ k: 'op', x: ',)', a: child.a, b: child.b });
      else emit(child, depth, current, hidden);
    }
  };

  const statement = (current: Node, depth: number, parent: Node | undefined): void => {
    if (skip.has(current)) return;
    if (TRANSPARENT.has(current.t)) {
      for (const child of current.c) statement(child, depth, current);
      return;
    }
    if (BODIES.has(current.t)) {
      body(current, depth);
      return;
    }
    if (!prose && language === 'python' && current.t === 'expression_statement' && current.c.length === 1 && STRING_NODES.has((current.c[0] as Node).t)) return;
    if (!current.named && current.x !== undefined && /^[{}():;,]$|^(?:do|then|end)$/.test(current.x)) return;
    emit(current, depth, parent === undefined ? undefined : isStatementNode(current.t) ? undefined : parent, false);
    flush(depth);
  };

  const body = (current: Node, depth: number): void => {
    for (const child of current.c) statement(child, depth, current);
  };

  emit(node, 0, undefined, false);
  flush(0);
  return statements;
}

/**
 * Statement text ends up in committed files, so credentials are removed first.
 * A changed secret value is then not reported as a behaviour change, which is
 * the intended trade: its fingerprint would let a weak one be guessed.
 */
function safeText(text: string): string {
  return /["'`]/.test(text) ? redactSecrets(text).text : text;
}

// ── units ────────────────────────────────────────────────────────────────────

const FUNCTIONS: ReadonlySet<string> = new Set([
  'FunctionDeclaration', 'MethodDeclaration', 'Constructor', 'GetAccessor', 'SetAccessor',
  'function_definition', 'method_declaration', 'constructor_declaration', 'compact_constructor_declaration', 'function_declaration', 'method', 'singleton_method',
  'secondary_constructor',
]);
const CLASSES: ReadonlySet<string> = new Set([
  'ClassDeclaration', 'EnumDeclaration', 'InterfaceDeclaration',
  'class_definition', 'class_declaration', 'interface_declaration', 'enum_declaration', 'record_declaration', 'struct_declaration',
  'object_declaration', 'trait_declaration', 'class', 'companion_object',
]);
const NAMESPACES: ReadonlySet<string> = new Set(['namespace_declaration', 'namespace_definition', 'file_scoped_namespace_declaration', 'ModuleDeclaration', 'preproc_if', 'preproc_region']);
const IMPORTS = /^(?:import|using|package|namespace_use|ImportDeclaration|ImportEquals|ExportDeclaration|php_tag|future_import)/;

const child = (node: Node, ...types: readonly string[]): Node | undefined => node.c.find((candidate) => types.includes(candidate.t));
const fieldOf = (node: Node, name: string): Node | undefined => node.c.find((candidate) => candidate.f === name);

/** Source-like text of a small node, such as a name. */
function plain(node: Node): string {
  return node.x ?? node.c.map(plain).join('');
}

/** The definition inside `@decorator def f` or `export default function f`. */
function unwrap(node: Node): Node {
  return node.t === 'decorated_definition' ? fieldOf(node, 'definition') ?? node : node;
}

function nameOf(node: Node): string | undefined {
  const named = fieldOf(node, 'name');
  if (named !== undefined) return plain(named);
  if (node.t === 'Constructor') return 'constructor';
  if (node.t === 'secondary_constructor') return 'constructor';
  if (node.t === 'companion_object') return 'Companion';
  // TypeScript: the first identifier-like child that is not a modifier or decorator.
  const direct = node.c.find((candidate) => /^(?:Identifier|StringLiteral|PrivateIdentifier|ComputedPropertyName|NumericLiteral|identifier|type_identifier)$/.test(candidate.t));
  return direct === undefined ? undefined : plain(direct).replace(/^"|"$/g, '');
}

/** Names a field, constant or assignment declares. */
function declaredNames(node: Node): readonly string[] {
  const names: string[] = [];
  const visit = (current: Node, level: number): void => {
    if (level > 5 || names.length > 40) return;
    if (current.t === 'BinaryExpression' || current.t === 'assignment' || current.t === 'assignment_expression') {
      const left = fieldOf(current, 'left') ?? current.c[0];
      if (left === undefined || current.t === 'BinaryExpression' && current.c[1]?.t !== 'FirstAssignment' && current.c[1]?.x !== '=') return;
      const text = plain(left).replace(/^(?:module\.)?exports\./, '');
      names.push(...(/^[\w$]+(?:,[\w$]+)+$/.test(text) ? text.split(',') : [text]));
      return;
    }
    if (/^(?:VariableDeclaration|PropertyDeclaration|PropertySignature|EnumMember|PropertyAssignment|variable_declarator|variable_declaration|const_spec|var_spec|field_declaration|property_declaration|property_element|const_element|enum_constant|enum_member_declaration|enum_entry|enum_case|type_alias_statement|TypeAliasDeclaration)$/.test(current.t)) {
      const named = current.c.filter((candidate) => candidate.f === 'name');
      if (named.length > 0) { names.push(...named.map((candidate) => plain(candidate).replace(/^\$/, ''))); return; }
      const direct = current.c.find((candidate) => /^(?:Identifier|StringLiteral|identifier|simple_identifier|name|variable_name|field_identifier)$/.test(candidate.t));
      if (direct !== undefined) { names.push(plain(direct).replace(/^["$]|"$/g, '')); return; }
      const pattern = current.c.find((candidate) => /BindingPattern$/.test(candidate.t));
      if (pattern !== undefined) { for (const element of pattern.c) if (element.t === 'BindingElement') names.push(plain(element.c.at(-1) as Node)); return; }
    }
    for (const next of current.c) if (next.f !== 'value' && !BODIES.has(next.t)) visit(next, level + 1);
  };
  visit(node, 0);
  return names;
}

class UnitCollector {
  readonly units: LogicUnit[] = [];
  private readonly used = new Map<string, number>();

  constructor(private readonly language: LogicLanguage) {}

  add(name: string, kind: LogicUnitKind, node: Node, owner?: string, skip?: ReadonlySet<Node>, lead: readonly Node[] = [], keyword?: string): void {
    const read = [...lead.flatMap((node) => readStatements(node, this.language)), ...readStatements(node, this.language, skip)];
    if (read.length === 0) return;
    // A member of `const ( … )` reads like one declared by itself.
    const statements = keyword === undefined ? read : read.map((statement, index) => (index === 0 ? { ...statement, text: `${keyword} ${statement.text}` } : statement));
    const label = name === '' ? `@${registrationLabel(statements[0]?.text ?? '')}` : name;
    const count = (this.used.get(label) ?? 0) + 1;
    this.used.set(label, count);
    this.units.push({
      name: count === 1 ? label : `${label}~${count}`,
      kind,
      ...(owner === undefined ? {} : { owner }),
      startLine: statements.reduce((least, statement) => Math.min(least, statement.startLine), node.a),
      endLine: node.b,
      statements,
    });
  }

  /** Statements of a module, namespace or guarded top-level block. */
  scope(nodes: readonly Node[], prefix: string): void {
    let lead: Node[] = [];
    for (const node of nodes) {
      if (COMMENT.test(node.t)) { if (DIRECTIVE.test((node.x ?? '').trim())) lead.push(node); continue; }
      if (!node.named || IMPORTS.test(node.t)) continue;
      this.definition(node, prefix, lead);
      lead = [];
    }
  }

  private definition(node: Node, prefix: string, lead: readonly Node[]): void {
    const inner = unwrap(node);
    if (NAMESPACES.has(inner.t) || inner.t === 'module' && this.language === 'ruby') {
      const body = inner.c.find((candidate) => BODIES.has(candidate.t));
      this.scope(body?.c ?? inner.c.filter((candidate) => candidate.f !== 'name'), prefix);
      return;
    }
    if (CLASSES.has(inner.t)) { this.classLike(node, inner, prefix, lead); return; }
    if (inner.t === 'type_declaration') { for (const spec of inner.c) if (spec.t === 'type_spec') this.classLike(spec, spec, prefix, lead); return; }
    if (FUNCTIONS.has(inner.t)) {
      const receiver = this.language === 'go' ? /([A-Za-z_]\w*)(?:\[[^\]]*\])?\)$/.exec(plain(fieldOf(inner, 'receiver') ?? { t: '', a: 0, b: 0, named: false, c: [] }).replaceAll('*', ' '))?.[1] : undefined;
      const owner = receiver ?? (prefix === '' ? undefined : prefix.slice(0, -1));
      const name = nameOf(inner) ?? 'default';
      this.add(`${receiver === undefined ? prefix : `${receiver}.`}${name}`, 'function', node, owner, undefined, lead);
      return;
    }
    // `if TYPE_CHECKING:` / `try: import x` around definitions, `export default {…}`.
    if (/^(?:if_statement|try_statement|IfStatement)$/.test(node.t) && holdsDefinition(node)) {
      this.scope(blocksOf(node).flatMap((block) => block.c), prefix);
      return;
    }
    const specs = node.c.filter((candidate) => /^(?:const|var)_spec$/.test(candidate.t));
    if (specs.length > 1) {
      // Go groups: each constant is its own unit, so changing one does not touch its neighbours.
      for (const spec of specs) for (const name of declaredNames(spec)) this.add(name, 'constant', spec, undefined, undefined, [], spec.t === 'const_spec' ? 'const' : 'var');
      return;
    }
    const names = declaredNames(node);
    if (names.length === 0 && node.t === 'ExportAssignment') this.add('default', 'constant', node, undefined, undefined, lead);
    else if (names.length === 0) this.add('', 'statement', node, undefined, undefined, lead);
    else {
      for (const name of names) this.add(`${prefix}${name}`, 'constant', node, prefix === '' ? undefined : prefix.slice(0, -1), undefined, lead);
      if (names.length === 1) this.objectMembers(node, names[0] as string);
    }
    if (node.t === 'ExportAssignment') this.objectMembers(node, 'default');
  }

  private classLike(outer: Node, inner: Node, prefix: string, lead: readonly Node[]): void {
    const name = `${prefix}${nameOf(inner) ?? 'default'}`;
    const members = membersOf(inner);
    const own = new Set<Node>();
    const pending: (() => void)[] = [];
    let comments: Node[] = [];
    for (const member of members) {
      if (COMMENT.test(member.t)) { if (DIRECTIVE.test((member.x ?? '').trim())) comments.push(member); own.add(member); continue; }
      if (!member.named) continue;
      const definition = unwrap(member);
      const leading = comments;
      comments = [];
      if (FUNCTIONS.has(definition.t)) {
        own.add(member);
        const method = nameOf(definition) ?? 'constructor';
        pending.push(() => this.add(`${name}.${method}`, 'function', member, name, undefined, leading));
      } else if (CLASSES.has(definition.t)) {
        own.add(member);
        pending.push(() => this.classLike(member, definition, `${name}.`, leading));
      } else {
        const names = definition.t === 'call' ? [] : declaredNames(definition);
        // A class-level call (`before_action :auth`) has no name: it stays in the header.
        if (names.length === 0) continue;
        own.add(member);
        for (const field of names) pending.push(() => this.add(`${name}.${field}`, 'field', member, name, undefined, leading));
      }
    }
    this.add(name, 'class', outer, undefined, own, lead);
    for (const add of pending) add();
  }

  /** `export const controller = { create() {…}, list: async () => … }`. */
  private objectMembers(node: Node, name: string): void {
    const literal = objectLiteral(node);
    if (literal === undefined) return;
    for (const property of literal.c) {
      if (!/^(?:PropertyAssignment|MethodDeclaration)$/.test(property.t)) continue;
      const key = nameOf(property);
      if (key !== undefined && /^[\w$]+$/.test(key)) this.add(`${name}.${key}`, property.t === 'MethodDeclaration' ? 'function' : 'field', property, name);
    }
  }
}

function objectLiteral(node: Node): Node | undefined {
  let current: Node | undefined = node;
  for (let level = 0; level < 6 && current !== undefined; level += 1) {
    if (current.t === 'ObjectLiteralExpression') return current;
    current = current.c.filter((candidate) => /^(?:VariableDeclarationList|VariableDeclaration|ObjectLiteralExpression|AsExpression|SatisfiesExpression|ParenthesizedExpression|BinaryExpression|CallExpression)$/.test(candidate.t)).at(-1);
  }
  return undefined;
}

function membersOf(node: Node): readonly Node[] {
  const body = fieldOf(node, 'body') ?? node.c.find((candidate) => BODIES.has(candidate.t));
  if (body !== undefined) return body.c.flatMap((member) => BODIES.has(member.t) ? member.c : [member]);
  // Go: `type T struct { … }`; TypeScript: members sit directly in the class node.
  const struct = node.c.find((candidate) => candidate.t === 'struct_type' || candidate.t === 'interface_type');
  if (struct !== undefined) return child(struct, 'field_declaration_list')?.c ?? struct.c;
  const open = node.c.findIndex((candidate) => candidate.x === '{');
  return open === -1 ? [] : node.c.slice(open + 1);
}

function blocksOf(node: Node): readonly Node[] {
  return node.c.flatMap((candidate) => BODIES.has(candidate.t) ? [candidate] : /_clause$|^IfStatement$/.test(candidate.t) ? blocksOf(candidate) : []);
}

function holdsDefinition(node: Node): boolean {
  return blocksOf(node).some((block) => block.c.some((candidate) => FUNCTIONS.has(unwrap(candidate).t) || CLASSES.has(unwrap(candidate).t)));
}

/** `router.post("/refund"` from a registration statement: stable while its handler changes. */
export function registrationLabel(text: string): string {
  const upToString = /^[^"'`]{0,120}(?:"[^"]*"|'[^']*'|`[^`]*`)/.exec(text)?.[0];
  return (upToString ?? text.slice(0, 80)).slice(0, 160);
}

function pythonImports(root: Node): ReadonlyMap<string, LogicImport> {
  const imports = new Map<string, LogicImport>();
  const visit = (node: Node): void => {
    if (node.t === 'import_from_statement') {
      const module = plain(fieldOf(node, 'module_name') ?? node);
      for (const part of node.c.filter((candidate) => candidate.f === 'name')) {
        const name = plain(fieldOf(part, 'name') ?? part);
        imports.set(plain(fieldOf(part, 'alias') ?? part), { module, name });
      }
      if (child(node, 'wildcard_import') !== undefined) imports.set(`*${imports.size}`, { module, name: '*' });
      return;
    }
    if (node.t === 'import_statement') {
      for (const part of node.c.filter((candidate) => candidate.f === 'name')) {
        const module = plain(fieldOf(part, 'name') ?? part);
        imports.set(plain(fieldOf(part, 'alias') ?? part), { module });
      }
      return;
    }
    for (const next of node.c) visit(next);
  };
  visit(root);
  return imports;
}

/** `const { refund, fee: charge } = require('./pricing')`. */
function destructuredRequires(units: readonly LogicUnit[]): ReadonlyMap<string, LogicImport> {
  const imports = new Map<string, LogicImport>();
  for (const { statements } of units) {
    const match = /^(?:const|let|var) \{ ([^{}]+) \} = (?:await import|require)\("([^"]+)"\)$/.exec(statements[0]?.text ?? '');
    if (match === null) continue;
    for (const part of (match[1] as string).split(',')) {
      const [name, local] = part.split(':').map((side) => side.trim());
      if (name !== undefined && /^[\w$]+$/.test(name)) imports.set(local ?? name, { module: match[2] as string, name });
    }
  }
  return imports;
}

function textImports(text: string, language: LogicLanguage): ReadonlyMap<string, LogicImport> {
  const imports = new Map<string, LogicImport>();
  const add = (module: string, alias?: string): void => { imports.set(alias ?? (module.split(/[./\\]/).at(-1) as string), { module }); };
  if (language === 'java' || language === 'kotlin') for (const match of text.matchAll(/^\s*import\s+(?:static\s+)?([\w.]+)(?:\s+as\s+(\w+))?/gm)) add(match[1] as string, match[2]);
  else if (language === 'php') for (const match of text.matchAll(/^\s*use\s+(?:function\s+|const\s+)?([\w\\]+)(?:\s+as\s+(\w+))?\s*;/gm)) add(match[1] as string, match[2]);
  else if (language === 'go') for (const match of text.matchAll(/^\s*(?:import\s+)?(?:([\w.]+)\s+)?"([\w./-]+)"\s*(?:\/\/.*)?$/gm)) add(match[2] as string, match[1]);
  return imports;
}

/** Read one file's logic. A file with syntax errors still yields what parsed. */
export async function readFileLogic(file: string, text: string): Promise<FileLogic | undefined> {
  const language = logicLanguageOf(file);
  if (language === undefined) return undefined;
  const collector = new UnitCollector(language);
  let imports: ReadonlyMap<string, LogicImport> = new Map();
  let bindings: ModuleBindings | undefined;
  if (language === 'typescript') {
    const source = parseSourceFile(file, text);
    bindings = readModuleBindings(source);
    collector.scope(fromTypeScript(source).c, '');
    imports = destructuredRequires(collector.units);
  } else {
    const root = await withTree(language, text, (node) => fromTreeSitter(node));
    imports = language === 'python' ? pythonImports(root) : textImports(text, language);
    collector.scope(root.c.flatMap((node) => TRANSPARENT.has(node.t) ? node.c : [node]), '');
  }
  return {
    file,
    language,
    units: collector.units,
    byName: new Map(collector.units.map((unit) => [unit.name, unit])),
    imports,
    ...(bindings === undefined ? {} : { bindings }),
  };
}

/**
 * Every statement of a file, imports and type declarations included, without
 * formatting or comments. Undefined for a language this module does not read,
 * or a file its parser could not read in full.
 */
export async function normalisedSource(file: string, text: string): Promise<string | undefined> {
  const language = logicLanguageOf(file);
  if (language === undefined) return undefined;
  const lines = (root: Node): string => root.c.flatMap((node) => readStatements(node, language, undefined, true))
    .map((statement) => `${statement.depth} ${statement.text}`).join('\n');
  if (language === 'typescript') return lines(fromTypeScript(parseSourceFile(file, text)));
  return withTree(language, text, (node) => node.hasError ? undefined : lines(fromTreeSitter(node)));
}

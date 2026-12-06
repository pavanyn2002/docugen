import type { Gap } from '../../../types/core.js';
import type { SyntaxNode } from '../../../parse/tree-sitter.js';
import { columnOf, lineOf, loadGrammar, namedChildren, syntaxErrorGap, withTreeSync } from '../../../parse/tree-sitter.js';
import type { JvmFile } from './model.js';
import { readJava } from './read-java.js';
import { readKotlin } from './read-kotlin.js';

/**
 * Parse one Java or Kotlin file into the plain {@link JvmFile} model.
 *
 * Method bodies are kept only when the file may configure routes or security
 * in code; a controller's handler bodies are never needed and are the bulk of
 * a large repository.
 */

/** Words that mark code-configured routing, security or WebSocket registration. */
const CODE_CONFIGURED =
  /HttpSecurity|ServerHttpSecurity|RouterFunction|coRouter|\brouter\s*\{|\brouting\s*\{|\bRoute\.|registerStompEndpoints|configureMessageBroker|registerWebSocketHandlers|\bwebSocket\s*\(|authorizeHttpRequests|authorizeRequests|authorizeExchange|securityMatcher|\bbeans\s*\{/;

export function isKotlinFile(file: string): boolean {
  return file.endsWith('.kt') || file.endsWith('.kts');
}

export async function loadJvmGrammars(): Promise<void> {
  await loadGrammar('java');
  await loadGrammar('kotlin');
}

/** Requires {@link loadJvmGrammars} to have completed. */
export function parseJvmFile(file: string, contents: string): JvmFile {
  const keepBodies = CODE_CONFIGURED.test(contents);
  if (isKotlinFile(file)) {
    const first = parseKotlin(file, contents, keepBodies);
    if (first.syntaxGap === undefined) return first;
    const respelled = respellCompanions(separateRouteCalls(contents));
    if (respelled === contents) return first;
    const second = parseKotlin(file, respelled, keepBodies);
    return second.syntaxGap === undefined ? second : first;
  }
  return parseJava(file, contents, keepBodies);
}

function parseKotlin(file: string, contents: string, keepBodies: boolean): JvmFile {
  return withTreeSync('kotlin', contents, (root) => {
    const read = readKotlin(root, keepBodies);
    const gap = syntaxErrorGap('endpoints', file, root, 'Endpoints') ?? (file.endsWith('.kt') ? misreadGap(file, root) : undefined);
    return { file, language: 'kotlin' as const, ...read, ...(gap === undefined ? {} : { syntaxGap: gap }) };
  });
}

/**
 * A line starting with `get("…")`, `get {` or `get<T>` (or `set` likewise) is
 * read by the Kotlin grammar as a property getter of the `val` above it, which
 * breaks the whole file (`val users = mutableListOf<User>()` followed by a
 * Ktor `get("/{id}") { }`). A real getter always has a parameter list without
 * a string, so such a line is a call; a `;` at the end of the `val` / `var`
 * line before it (comments and blank lines skipped) says so. Line numbers are
 * unchanged. Used only to retry a file that failed to parse.
 */
function separateRouteCalls(contents: string): string {
  const lines = contents.split('\n');
  let lastCode = -1;
  let inComment = false;
  for (let index = 0; index < lines.length; index += 1) {
    const trimmed = (lines[index] as string).trim();
    if (inComment) {
      if (trimmed.includes('*/')) inComment = false;
      continue;
    }
    if (trimmed === '' || trimmed.startsWith('//')) continue;
    if (trimmed.startsWith('/*')) {
      if (!trimmed.includes('*/')) inComment = true;
      continue;
    }
    if (ROUTE_CALL_LINE.test(trimmed) && lastCode >= 0) {
      const previous = lines[lastCode] as string;
      if (DECLARATION_LINE.test(previous.trim()) && !previous.includes('//')) lines[lastCode] = previous.replace(/(\r?)$/, ';$1');
    }
    lastCode = index;
  }
  return lines.join('\n');
}

/**
 * A one-line `companion object { val X = ... }` in an annotated class makes
 * the Kotlin grammar read the whole class as an expression, without any
 * `ERROR` node. `object Companion` has the same length, so columns and lines
 * are unchanged, and the reader folds it like a companion.
 */
function respellCompanions(contents: string): string {
  return contents.replace(/\bcompanion object(?=\s*\{)/g, 'object Companion');
}

/** Node types a `.kt` file may hold at top level. Anything else is the grammar misreading a declaration. */
const TOP_LEVEL = new Set([
  'package_header', 'import_list', 'import', 'import_header', 'file_annotation', 'class_declaration', 'object_declaration',
  'function_declaration', 'property_declaration', 'type_alias', 'line_comment', 'block_comment', 'shebang_line',
]);

/** A gap for a `.kt` file whose top level holds an expression (illegal in Kotlin), so a declaration was misread. */
function misreadGap(file: string, root: SyntaxNode): Gap | undefined {
  const nodes = namedChildren(root);
  const odd = nodes.find((node, index) => !TOP_LEVEL.has(node.type) && !isDetachedAnnotation(node, nodes[index + 1]));
  if (odd === undefined) return undefined;
  return {
    extractor: 'endpoints',
    kind: 'source-syntax-error',
    message:
      `${file} does not parse completely (a declaration read as an expression at line ${lineOf(odd)}). Endpoints declared in ` +
      'the misread part cannot be read and may be missing.',
    source: { file, line: lineOf(odd), column: columnOf(odd) },
  };
}

/**
 * `@Resource("/a")` on its own line before `class A()`, followed by a comment:
 * the grammar detaches the annotation into an expression before the class or
 * function, and the Kotlin reader gives it back (see `strayAnnotations`), so
 * nothing is lost.
 */
function isDetachedAnnotation(node: SyntaxNode, next: SyntaxNode | undefined): boolean {
  if (node.type !== 'annotated_expression' || !['class_declaration', 'object_declaration', 'function_declaration'].includes(next?.type ?? '')) return false;
  return namedChildren(node).every((part) => part.type === 'annotation' || part.type === 'parenthesized_expression');
}

const ROUTE_CALL_LINE = /^(?:get|set)\s*(?:\(\s*"|\{|<)/;
const DECLARATION_LINE = /^(?:(?:private|internal|public|protected|lateinit|const)\s+)*(?:val|var)\s/;

function parseJava(file: string, contents: string, keepBodies: boolean): JvmFile {
  return withTreeSync('java', contents, (root) => {
    const read = readJava(root, keepBodies);
    const gap = syntaxErrorGap('endpoints', file, root, 'Endpoints');
    return { file, language: 'java' as const, ...read, functions: [], properties: [], ...(gap === undefined ? {} : { syntaxGap: gap }) };
  });
}

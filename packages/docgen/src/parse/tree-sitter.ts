import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Language, Parser } from 'web-tree-sitter';
import type { Node, Tree } from 'web-tree-sitter';
import type { Gap, GapSource } from '../types/core.js';
import { activeRepoFiles } from '../util/repo-files.js';
import { noteDeepFile } from '../util/ts-ast.js';

/**
 * Syntax trees for Java, Kotlin, Go, Ruby, PHP, C# and Python.
 *
 * The grammars are tree-sitter grammars compiled to WebAssembly and vendored
 * in `grammars/` (see `scripts/vendor-grammars.mjs` for why and how). They
 * need no native build, so installing docgen never needs a C++ toolchain.
 *
 * Two rules for callers:
 *
 * 1. **A tree lives in WebAssembly memory and must be freed.** Use
 *    {@link withTree}: it parses, runs your function, and frees the tree even
 *    when the function throws. Nodes are invalid once the tree is freed, so
 *    return plain data (strings, numbers, objects you build), never a `Node`.
 * 2. **tree-sitter recovers from syntax errors.** A file with a stray brace
 *    still yields a tree, with `ERROR` nodes where it could not parse. Read
 *    what parsed, and report the error with {@link syntaxErrorGap} so a
 *    declaration lost inside it is not silently missing.
 */

export type GrammarId = 'java' | 'kotlin' | 'go' | 'ruby' | 'php' | 'c_sharp' | 'python';

export const GRAMMAR_IDS: readonly GrammarId[] = ['java', 'kotlin', 'go', 'ruby', 'php', 'c_sharp', 'python'];

export type { Node as SyntaxNode, Tree as SyntaxTree } from 'web-tree-sitter';

let initialised: Promise<void> | undefined;
const languages = new Map<GrammarId, Promise<Language>>();
const parsers = new Map<GrammarId, Parser>();

/**
 * `grammars/` sits at the package root. Both `src/parse/` (tests) and
 * `dist/parse/` (the published build) are two levels below it.
 */
export function grammarPath(id: GrammarId): string {
  const here = path.dirname(fileURLToPath(import.meta.url));
  return path.resolve(here, '..', '..', 'grammars', `${id}.wasm`);
}

async function language(id: GrammarId): Promise<Language> {
  initialised ??= Parser.init();
  await initialised;
  let pending = languages.get(id);
  if (pending === undefined) {
    pending = fs.promises.readFile(grammarPath(id)).then((bytes) => Language.load(new Uint8Array(bytes)));
    languages.set(id, pending);
  }
  return pending;
}

/** A parser for `id`, created once and reused: parsing is synchronous. */
async function parserFor(id: GrammarId): Promise<Parser> {
  const existing = parsers.get(id);
  if (existing !== undefined) return existing;
  const loaded = await language(id);
  const created = parsers.get(id) ?? new Parser();
  created.setLanguage(loaded);
  parsers.set(id, created);
  return created;
}

/** Load a grammar ahead of time, so {@link withTreeSync} can be used afterwards. */
export async function loadGrammar(id: GrammarId): Promise<void> {
  await parserFor(id);
}

/**
 * Parse `text`, pass the root node to `read`, free the tree, and return what
 * `read` returned. `read` must not return or keep a node.
 */
export async function withTree<T>(id: GrammarId, text: string, read: (root: Node, tree: Tree) => T): Promise<T> {
  const parser = await parserFor(id);
  return run(parser, id, text, read);
}

/** {@link withTree} for a grammar already loaded with {@link loadGrammar}. Throws otherwise. */
export function withTreeSync<T>(id: GrammarId, text: string, read: (root: Node, tree: Tree) => T): T {
  const parser = parsers.get(id);
  if (parser === undefined) throw new Error(`grammar '${id}' is not loaded; await loadGrammar('${id}') first`);
  return run(parser, id, text, read);
}

function run<T>(parser: Parser, id: GrammarId, text: string, read: (root: Node, tree: Tree) => T): T {
  const tree = parser.parse(text);
  if (tree === null) throw new Error(`tree-sitter returned no tree for a ${id} source`);
  try {
    return read(tree.rootNode, tree);
  } catch (error) {
    // Nested deeper than the reader can follow: read as an empty file and reported, so it cannot end the run.
    if (!(error instanceof RangeError) || text === '') throw error;
    noteDeepFile(activeRepoFiles()?.fileOf(text) ?? `a ${id} file`);
  } finally {
    tree.delete();
  }
  return run(parser, id, '', read);
}

// ── node helpers ─────────────────────────────────────────────────────────────

/** 1-based line of the node's first character. */
export function lineOf(node: Node): number {
  return node.startPosition.row + 1;
}

/** 1-based column of the node's first character. */
export function columnOf(node: Node): number {
  return node.startPosition.column + 1;
}

/** Named children, without the nulls web-tree-sitter's typing allows. */
export function namedChildren(node: Node): Node[] {
  return node.namedChildren.filter((child): child is Node => child !== null);
}

/** Every child, named or not, without nulls. */
export function children(node: Node): Node[] {
  return node.children.filter((child): child is Node => child !== null);
}

/** Descendants of the given types, in document order, without nulls. */
export function descendants(node: Node, types: string | readonly string[]): Node[] {
  return node.descendantsOfType(typeof types === 'string' ? types : [...types]).filter((child): child is Node => child !== null);
}

/** The field child, or undefined. */
export function field(node: Node, name: string): Node | undefined {
  return node.childForFieldName(name) ?? undefined;
}

/** The nearest ancestor of one of the given types, or undefined. */
export function ancestor(node: Node, types: string | readonly string[]): Node | undefined {
  const wanted = typeof types === 'string' ? new Set([types]) : new Set(types);
  for (let current = node.parent; current !== null; current = current.parent) {
    if (wanted.has(current.type)) return current;
  }
  return undefined;
}

/** Depth-first walk. Return `false` from `visit` to skip a node's children. */
export function walk(node: Node, visit: (node: Node) => boolean | void): void {
  const cursor = node.walk();
  try {
    let descend = true;
    for (;;) {
      if (descend && visit(cursor.currentNode) !== false && cursor.gotoFirstChild()) continue;
      if (cursor.gotoNextSibling()) {
        descend = true;
        continue;
      }
      let climbed = false;
      while (cursor.gotoParent()) {
        if (cursor.currentNode.id === node.id) return;
        if (cursor.gotoNextSibling()) {
          climbed = true;
          break;
        }
      }
      if (!climbed) return;
      descend = true;
    }
  } finally {
    cursor.delete();
  }
}

export interface SyntaxErrorLocation {
  readonly line: number;
  readonly column: number;
  /** `ERROR` for unparseable text, or `missing <type>` for a token tree-sitter inserted. */
  readonly kind: string;
}

/** Up to `limit` places where the file did not parse, in document order. */
export function syntaxErrors(root: Node, limit = 5): SyntaxErrorLocation[] {
  const found: SyntaxErrorLocation[] = [];
  if (!root.hasError) return found;
  walk(root, (node) => {
    if (found.length >= limit) return false;
    if (node.type === 'ERROR' || node.isMissing) {
      found.push({ line: lineOf(node), column: columnOf(node), kind: node.isMissing ? `missing ${node.type}` : 'ERROR' });
      return false;
    }
    return node.hasError;
  });
  return found;
}

/**
 * A gap for a file that did not fully parse, or undefined when it parsed.
 * Readers call this once per file they read, so a declaration lost inside
 * unparseable code is reported instead of silently missing.
 */
export function syntaxErrorGap(extractor: GapSource, file: string, root: Node, what: string): Gap | undefined {
  const [first] = syntaxErrors(root, 1);
  if (first === undefined) return undefined;
  return {
    extractor,
    kind: 'source-syntax-error',
    message:
      `${file} does not parse completely (${first.kind} at line ${first.line}). ${what} declared in the ` +
      'unparseable part cannot be read and may be missing.',
    source: { file, line: first.line, column: first.column },
  };
}

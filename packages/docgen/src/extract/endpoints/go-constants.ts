import path from 'node:path';
import {
  goStringLiteral,
  maskGoStrings,
  matchingClose,
  readGoImports,
  resolveGoImportDir,
  splitGoArgs,
  stripGoComments,
} from '../go-source.js';

/**
 * Package-level string constants, so a route path written with a name resolves.
 *
 * Go servers rarely spell their API prefix at the call site. PhotoPrism builds
 * its whole REST API under `router.Group(conf.BaseUri(config.ApiUri))`, with
 * `const ApiUri = "/api/v1"` in a package that imports no router at all — so
 * the table is read from every Go file, not only the ones that register routes.
 *
 * Only `const` declarations are read as strings: a `var` can be reassigned at
 * run time. The one exception is a package-level `var X = []string{...}`, the
 * usual way to name the method list handed to Gin's `Match`, which is read only
 * where a method list is expected.
 */

export interface GoConstantFile {
  readonly file: string;
  /** Directory of the file, '' for the repo root. A Go package is a directory. */
  readonly dir: string;
  readonly imports: ReadonlyMap<string, string>;
  /** Top-level `const Name = <expression>`, the expression as written. */
  readonly constants: ReadonlyMap<string, string>;
  /** Top-level `var Name = []string{a, b}`, each element as written. */
  readonly stringSlices: ReadonlyMap<string, readonly string[]>;
}

/** What a scope needs to resolve a name: its package directory and its imports. */
export interface GoConstantScope {
  readonly dir: string;
  readonly imports: ReadonlyMap<string, string>;
}

export interface GoStringValue {
  readonly value: string;
  /**
   * Calls docgen read as returning their only argument unchanged, such as
   * `conf.BaseUri`. Empty when the value is made only of literals and constants.
   */
  readonly helpers: readonly string[];
}

/** `http.MethodGet` and friends, which live in the standard library and are never scanned. */
const NET_HTTP_METHODS: ReadonlyMap<string, string> = new Map([
  ['MethodGet', 'GET'],
  ['MethodHead', 'HEAD'],
  ['MethodPost', 'POST'],
  ['MethodPut', 'PUT'],
  ['MethodPatch', 'PATCH'],
  ['MethodDelete', 'DELETE'],
  ['MethodConnect', 'CONNECT'],
  ['MethodOptions', 'OPTIONS'],
  ['MethodTrace', 'TRACE'],
]);

/** Conversions return their argument; they are not a helper worth a gap. */
const CONVERSIONS: ReadonlySet<string> = new Set(['string']);
const MAX_DEPTH = 16;
const CONFLICT = '\u0000conflict';

/** Read the top-level string constants and string-slice variables of one Go file. */
export function readGoConstants(file: string, rawContents: string): GoConstantFile {
  const stripped = stripGoComments(rawContents);
  const masked = maskGoStrings(stripped);
  const constants = new Map<string, string>();
  const stringSlices = new Map<string, readonly string[]>();
  const dir = path.posix.dirname(file);

  // A spec line inside a `const ( ... )` block, or the rest of a `const X = ...`
  // line. An expression continued on the next line (ending in `+`) is skipped.
  const spec = /^[ \t]*([A-Za-z_]\w*)(?:[ \t]+[\w.*[\]]+)?[ \t]*=[ \t]*(\S.*?)[ \t]*$/;
  const add = (line: string): void => {
    const match = spec.exec(line);
    if (match === null || /\+$/.test(match[2] as string)) return;
    constants.set(match[1] as string, match[2] as string);
  };
  for (const match of masked.matchAll(/^const[ \t]*\(/gm)) {
    const open = match.index + match[0].length - 1;
    const close = matchingClose(masked, open);
    if (close === -1) continue;
    for (const line of stripped.slice(open + 1, close).split('\n')) add(line);
  }
  for (const match of masked.matchAll(/^const[ \t]+(?=[A-Za-z_])[^\n]*/gm)) {
    add(stripped.slice(match.index + 'const'.length, match.index + match[0].length));
  }

  for (const match of masked.matchAll(/^var[ \t]+([A-Za-z_]\w*)(?:[ \t]+\[\][ \t]*string)?[ \t]*=[ \t]*\[\][ \t]*string[ \t]*\{/gm)) {
    const open = match.index + match[0].length - 1;
    const close = matchingClose(masked, open);
    if (close === -1) continue;
    const elements = splitGoArgs(masked, open + 1, close).map((span) => stripped.slice(span.start, span.end).trim());
    stringSlices.set(match[1] as string, elements);
  }

  return { file, dir: dir === '.' ? '' : dir, imports: readGoImports(stripped), constants, stringSlices };
}

/** Every string constant in the repository, resolvable from any file. */
export class GoConstantTable {
  private readonly constants = new Map<string, { expression: string; scope: GoConstantFile }>();
  private readonly slices = new Map<string, { elements: readonly string[]; scope: GoConstantFile }>();
  private readonly dirs: readonly string[];

  constructor(files: readonly GoConstantFile[]) {
    const dirs = new Set<string>();
    const ambiguousSlices = new Set<string>();
    for (const file of files) {
      dirs.add(file.dir);
      for (const [name, expression] of file.constants) {
        const key = `${file.dir}\u0000${name}`;
        const existing = this.constants.get(key);
        // The same name in two files of one package is a build-tag variant
        // (`config_linux.go`, `config_windows.go`); unless they agree, neither is used.
        if (existing !== undefined && existing.expression !== expression) {
          this.constants.set(key, { expression: CONFLICT, scope: file });
        } else if (existing === undefined) this.constants.set(key, { expression, scope: file });
      }
      for (const [name, elements] of file.stringSlices) {
        const key = `${file.dir}\u0000${name}`;
        if (ambiguousSlices.has(key)) continue;
        if (this.slices.has(key)) {
          this.slices.delete(key);
          ambiguousSlices.add(key);
        } else this.slices.set(key, { elements, scope: file });
      }
    }
    this.dirs = [...dirs];
  }

  /**
   * The value of a string expression: literals, constants (bare or
   * `pkg.Name`), `+` concatenations of those and, with `helpers`, a call with
   * exactly one argument that itself resolves — read as returning it.
   */
  evaluate(expression: string, scope: GoConstantScope, options: { helpers: boolean }): GoStringValue | undefined {
    return this.evaluateIn(expression, scope, options.helpers, new Set(), 0);
  }

  /** The elements of a `[]string{...}` literal or a package variable holding one. */
  evaluateStringSlice(expression: string, scope: GoConstantScope): readonly string[] | undefined {
    const trimmed = expression.trim();
    let elements: readonly string[];
    let elementScope: GoConstantScope = scope;
    const literal = /^\[\]\s*string\s*\{([\s\S]*)\}$/.exec(trimmed);
    if (literal !== null) {
      const inner = literal[1] as string;
      const masked = maskGoStrings(inner);
      elements = splitGoArgs(masked, 0, masked.length).map((span) => inner.slice(span.start, span.end).trim());
    } else {
      const named = this.lookup(trimmed, scope, this.slices);
      if (named === undefined) return undefined;
      elements = named.elements;
      elementScope = named.scope;
    }
    const values: string[] = [];
    for (const element of elements) {
      const value = this.evaluateIn(element, elementScope, false, new Set(), 0);
      if (value === undefined) return undefined;
      values.push(value.value);
    }
    return values;
  }

  private lookup<T>(name: string, scope: GoConstantScope, table: ReadonlyMap<string, T>): T | undefined {
    const bare = /^([A-Za-z_]\w*)$/.exec(name);
    if (bare !== null) return table.get(`${scope.dir}\u0000${bare[1] as string}`);
    const qualified = /^([A-Za-z_]\w*)\.([A-Za-z_]\w*)$/.exec(name);
    if (qualified === null) return undefined;
    const importPath = scope.imports.get(qualified[1] as string);
    const dir = importPath === undefined ? undefined : resolveGoImportDir(importPath, this.dirs);
    return dir === undefined ? undefined : table.get(`${dir}\u0000${qualified[2] as string}`);
  }

  private evaluateIn(
    expression: string,
    scope: GoConstantScope,
    helpers: boolean,
    seen: ReadonlySet<string>,
    depth: number,
  ): GoStringValue | undefined {
    if (depth > MAX_DEPTH) return undefined;
    let text = expression.trim();
    let masked = maskGoStrings(text);
    // `("/a" + b)`: parentheses that wrap the whole expression change nothing.
    while (masked.startsWith('(') && matchingClose(masked, 0) === masked.length - 1) {
      text = text.slice(1, -1).trim();
      masked = maskGoStrings(text);
    }

    const parts = splitTopLevel(masked, '+');
    if (parts.length > 1) {
      let value = '';
      const used: string[] = [];
      for (const part of parts) {
        const resolved = this.evaluateIn(text.slice(part.start, part.end), scope, helpers, seen, depth + 1);
        if (resolved === undefined) return undefined;
        value += resolved.value;
        used.push(...resolved.helpers);
      }
      return { value, helpers: used };
    }

    const literal = goStringLiteral(text);
    if (literal !== undefined) return { value: literal, helpers: [] };

    const qualified = /^([A-Za-z_]\w*)\.([A-Za-z_]\w*)$/.exec(text);
    if (qualified !== null && scope.imports.get(qualified[1] as string) === 'net/http') {
      const method = NET_HTTP_METHODS.get(qualified[2] as string);
      return method === undefined ? undefined : { value: method, helpers: [] };
    }
    if (/^[A-Za-z_]\w*(?:\.[A-Za-z_]\w*)?$/.test(text)) {
      const constant = this.lookup(text, scope, this.constants);
      if (constant === undefined || constant.expression === CONFLICT) return undefined;
      const key = `${constant.scope.dir}\u0000${text.split('.').pop() ?? ''}`;
      if (seen.has(key)) return undefined;
      const resolved = this.evaluateIn(constant.expression, constant.scope, false, new Set([...seen, key]), depth + 1);
      return resolved === undefined ? undefined : { value: resolved.value, helpers: [] };
    }

    // `conf.BaseUri(config.ApiUri)`: a call whose only argument is a known
    // string. What the function does to it is not visible here, so it is read
    // as returning it unchanged and the caller is told so.
    const call = /^([A-Za-z_]\w*(?:\.[A-Za-z_]\w*)*)\s*\(/.exec(masked);
    if (call === null) return undefined;
    const open = call[0].length - 1;
    if (matchingClose(masked, open) !== masked.length - 1) return undefined;
    const args = splitGoArgs(masked, open + 1, masked.length - 1);
    const name = call[1] as string;
    const isConversion = CONVERSIONS.has(name);
    if (args.length !== 1 || (!helpers && !isConversion)) return undefined;
    const arg = args[0] as { start: number; end: number };
    const inner = this.evaluateIn(text.slice(arg.start, arg.end), scope, helpers, seen, depth + 1);
    if (inner === undefined) return undefined;
    return { value: inner.value, helpers: isConversion ? inner.helpers : [name, ...inner.helpers] };
  }
}

/** Split masked text at a top-level operator character. */
function splitTopLevel(masked: string, operator: string): readonly { start: number; end: number }[] {
  const spans: { start: number; end: number }[] = [];
  let depth = 0;
  let from = 0;
  for (let i = 0; i < masked.length; i += 1) {
    const char = masked[i];
    if (char === '(' || char === '{' || char === '[') depth += 1;
    else if (char === ')' || char === '}' || char === ']') depth -= 1;
    else if (char === operator && depth === 0) {
      spans.push({ start: from, end: i });
      from = i + 1;
    }
  }
  spans.push({ start: from, end: masked.length });
  return spans;
}

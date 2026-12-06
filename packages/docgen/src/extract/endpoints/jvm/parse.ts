import { loadGrammar, syntaxErrorGap, withTreeSync } from '../../../parse/tree-sitter.js';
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
    const separated = separateRouteCalls(contents);
    if (separated === contents) return first;
    const second = parseKotlin(file, separated, keepBodies);
    return second.syntaxGap === undefined ? second : first;
  }
  return parseJava(file, contents, keepBodies);
}

function parseKotlin(file: string, contents: string, keepBodies: boolean): JvmFile {
  return withTreeSync('kotlin', contents, (root) => {
    const read = readKotlin(root, keepBodies);
    const gap = syntaxErrorGap('endpoints', file, root, 'Endpoints');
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

const ROUTE_CALL_LINE = /^(?:get|set)\s*(?:\(\s*"|\{|<)/;
const DECLARATION_LINE = /^(?:(?:private|internal|public|protected|lateinit|const)\s+)*(?:val|var)\s/;

function parseJava(file: string, contents: string, keepBodies: boolean): JvmFile {
  return withTreeSync('java', contents, (root) => {
    const read = readJava(root, keepBodies);
    const gap = syntaxErrorGap('endpoints', file, root, 'Endpoints');
    return { file, language: 'java' as const, ...read, functions: [], properties: [], ...(gap === undefined ? {} : { syntaxGap: gap }) };
  });
}

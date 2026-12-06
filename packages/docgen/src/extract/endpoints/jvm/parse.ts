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
    return withTreeSync('kotlin', contents, (root) => {
      const read = readKotlin(root, keepBodies);
      const gap = syntaxErrorGap('endpoints', file, root, 'Endpoints');
      return { file, language: 'kotlin' as const, ...read, ...(gap === undefined ? {} : { syntaxGap: gap }) };
    });
  }
  return withTreeSync('java', contents, (root) => {
    const read = readJava(root, keepBodies);
    const gap = syntaxErrorGap('endpoints', file, root, 'Endpoints');
    return { file, language: 'java' as const, ...read, functions: [], properties: [], ...(gap === undefined ? {} : { syntaxGap: gap }) };
  });
}

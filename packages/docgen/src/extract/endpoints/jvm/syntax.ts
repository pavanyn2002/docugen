import type { SyntaxNode } from '../../../parse/tree-sitter.js';
import { children } from '../../../parse/tree-sitter.js';

/** Helpers shared by the Java and Kotlin tree readers. */

/** Longest source text kept on a call or expression shown "as written". */
const MAX_TEXT = 160;

/** Collapse whitespace and cap the length, so a label stays one readable line. */
export function compactText(text: string, cap = MAX_TEXT): string {
  const flat = text.replace(/\s+/g, ' ').trim();
  return flat.length > cap ? `${flat.slice(0, cap - 1)}…` : flat;
}

/** The keywords among a modifiers node's children (`public`, `static`, `override`, ...). */
export function modifierWords(modifiers: SyntaxNode | undefined): string[] {
  if (modifiers === undefined) return [];
  const words: string[] = [];
  for (const child of children(modifiers)) {
    if (child.type.endsWith('annotation')) continue;
    if (!child.isNamed) words.push(child.type);
    else if (child.childCount > 0) {
      // Kotlin wraps each keyword: `property_modifier > const`.
      for (const inner of children(child)) if (!inner.isNamed) words.push(inner.type);
    }
  }
  return words;
}

/** Decode a Java / Kotlin escape sequence such as `\"`, `\\`, `\$`, `A`. */
export function decodeEscape(text: string): string {
  if (text.length < 2) return text;
  const body = text.slice(1);
  switch (body[0]) {
    case 'n':
      return '\n';
    case 't':
      return '\t';
    case 'r':
      return '\r';
    case 'b':
      return '\b';
    case 'f':
      return '\f';
    case 's':
      return ' ';
    case 'u': {
      const code = Number.parseInt(body.replace(/^u+/, '').slice(0, 4), 16);
      return Number.isNaN(code) ? text : String.fromCharCode(code);
    }
    default:
      if (/^[0-7]+$/.test(body)) return String.fromCharCode(Number.parseInt(body, 8));
      if (body === '\\' || body === '"' || body === "'" || body === '$') return body;
      // Not a valid escape (`"\d+"` in a mapping is a compile error in Java, but
      // tree-sitter accepts it): keep it as written rather than invent a value.
      return text;
  }
}

/** Simple name of a type as written: `java.util.List<String>` → `List`. */
export function simpleTypeName(written: string): string {
  const base = written.replace(/<.*$/s, '').replace(/[?\s]/g, '').replace(/\[\]$/, '');
  return base.split('.').pop() ?? base;
}

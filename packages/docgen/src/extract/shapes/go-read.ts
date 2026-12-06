import type { SyntaxNode } from '../../parse/tree-sitter.js';
import { children, field, lineOf, namedChildren, syntaxErrors, withTreeSync } from '../../parse/tree-sitter.js';
import type { GoImport } from '../endpoints/go-syntax.js';

/**
 * Go type declarations as the shape reader needs them: structs with their
 * field tags, other named types and aliases, and the types that implement
 * their own JSON encoding. The endpoint reader's model keeps struct fields
 * without tags and parses only router files, so DTO packages are read here,
 * on demand, from their own syntax tree. Plain data only.
 */

export interface GoShapeField {
  /** Absent for an embedded field. */
  readonly name?: string;
  /** Type as written, whitespace collapsed, `*` included for a pointer. */
  readonly type: string;
  /** The raw tag text without its quotes: `json:"id,omitempty" binding:"required"`. */
  readonly tag?: string;
}

export interface GoShapeStruct {
  readonly name: string;
  readonly file: string;
  readonly line: number;
  readonly fields: readonly GoShapeField[];
}

export interface GoShapeFile {
  readonly file: string;
  readonly packageName?: string;
  readonly imports: readonly GoImport[];
  readonly structs: readonly GoShapeStruct[];
  /** `type Users []User`, `type Alias = Login`: name → the type it is defined as. */
  readonly named: ReadonlyMap<string, string>;
  /** Receiver base types of `MarshalJSON` / `UnmarshalJSON` methods. */
  readonly marshalers: ReadonlySet<string>;
  readonly unmarshalers: ReadonlySet<string>;
  readonly syntaxError: boolean;
}

const compact = (text: string): string => text.replace(/\s+/g, ' ').replace(/\s*([*.[\](),])\s*/g, '$1').trim();

/** Requires the `go` grammar to be loaded. */
export function readGoShapeFile(file: string, contents: string): GoShapeFile {
  return withTreeSync('go', contents, (root) => {
    let packageName: string | undefined;
    const imports: GoImport[] = [];
    const structs: GoShapeStruct[] = [];
    const named = new Map<string, string>();
    const marshalers = new Set<string>();
    const unmarshalers = new Set<string>();
    for (const node of namedChildren(root)) {
      if (node.type === 'package_clause') {
        packageName = namedChildren(node)[0]?.text;
      } else if (node.type === 'import_declaration') {
        for (const spec of node.descendantsOfType('import_spec')) {
          if (spec === null) continue;
          const importPath = field(spec, 'path')?.text.replace(/^["`]|["`]$/g, '');
          const name = field(spec, 'name')?.text;
          if (importPath !== undefined) imports.push({ ...(name === undefined ? {} : { name }), path: importPath });
        }
      } else if (node.type === 'type_declaration') {
        for (const spec of namedChildren(node)) {
          const name = field(spec, 'name')?.text;
          const type = field(spec, 'type');
          if (name === undefined || type === undefined) continue;
          if (spec.type === 'type_spec' && type.type === 'struct_type') structs.push({ name, file, line: lineOf(spec), fields: structFields(type) });
          else named.set(name, compact(type.text));
        }
      } else if (node.type === 'method_declaration') {
        const method = field(node, 'name')?.text;
        if (method !== 'MarshalJSON' && method !== 'UnmarshalJSON' && method !== 'MarshalText' && method !== 'UnmarshalText') continue;
        const receiver = field(node, 'receiver');
        const type = receiver === undefined ? undefined : namedChildren(receiver)[0];
        const base = type === undefined ? undefined : field(type, 'type')?.text.replace(/^\*/, '').replace(/\[[\s\S]*$/, '').trim();
        if (base === undefined) continue;
        (method.startsWith('Marshal') ? marshalers : unmarshalers).add(base);
      }
    }
    return {
      file,
      ...(packageName === undefined ? {} : { packageName }),
      imports,
      structs,
      named,
      marshalers,
      unmarshalers,
      syntaxError: syntaxErrors(root, 1).length > 0,
    };
  });
}

function structFields(struct: SyntaxNode): GoShapeField[] {
  const list = namedChildren(struct).find((child) => child.type === 'field_declaration_list');
  const out: GoShapeField[] = [];
  for (const declaration of list === undefined ? [] : namedChildren(list)) {
    if (declaration.type !== 'field_declaration') continue;
    const typeNode = field(declaration, 'type');
    if (typeNode === undefined) continue;
    const pointer = children(declaration).some((child) => child.type === '*');
    const type = `${pointer ? '*' : ''}${compact(typeNode.text)}`;
    const tagNode = field(declaration, 'tag');
    const tag = tagNode === undefined ? undefined : tagText(tagNode);
    const names = namedChildren(declaration).filter((child) => child.type === 'field_identifier');
    if (names.length === 0) out.push({ type, ...(tag === undefined ? {} : { tag }) });
    for (const name of names) out.push({ name: name.text, type, ...(tag === undefined ? {} : { tag }) });
  }
  return out;
}

function tagText(node: SyntaxNode): string {
  if (node.type === 'raw_string_literal') return node.text.slice(1, -1);
  // An interpreted string: "json:\"id\"".
  return node.text.slice(1, -1).replace(/\\(.)/g, '$1');
}

/** `reflect.StructTag.Get`: the value of `key` in a conventional tag, or undefined. */
export function tagValue(tag: string | undefined, key: string): string | undefined {
  if (tag === undefined) return undefined;
  const pattern = /([^\s:"]+):"((?:[^"\\]|\\.)*)"/g;
  for (const match of tag.matchAll(pattern)) if (match[1] === key) return (match[2] as string).replace(/\\(.)/g, '$1');
  return undefined;
}

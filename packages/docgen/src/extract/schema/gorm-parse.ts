import type { Gap } from '../../types/core.js';
import type { SyntaxNode } from '../../parse/tree-sitter.js';
import { descendants, field, lineOf, namedChildren, syntaxErrorGap, withTreeSync } from '../../parse/tree-sitter.js';
import { baseTypeName, stringValue, typeText } from '../endpoints/go-syntax.js';
import { importAliases } from '../endpoints/go-packages.js';
import type { GoImport } from '../endpoints/go-syntax.js';

/**
 * One Go file, read from its syntax tree (tree-sitter's Go grammar), reduced to
 * what GORM makes of it: structs with their fields and `gorm:"..."` tags,
 * `TableName()` methods, and the models passed to `AutoMigrate(...)`.
 *
 * The tree is freed before this returns; everything kept is plain data, so the
 * repository-wide resolution in gorm.ts can see every file at once.
 */

/** Test, vendored and fixture Go: never the application being documented. */
export const GO_SCHEMA_IGNORE: readonly string[] = Object.freeze(['**/*_test.go', '**/vendor/**', '**/testdata/**']);

/** A struct field exactly as declared, before GORM's conventions are applied. */
export interface GormRawField {
  readonly name: string;
  readonly type: string;
  /** The value of the `gorm:"..."` tag, when the field has one. */
  readonly gormTag?: string;
}

export interface GormStruct {
  readonly file: string;
  readonly name: string;
  readonly line: number;
  /** Embedded types as written, e.g. `gorm.Model`, `Base`, `base.Timestamps`. */
  readonly embedded: readonly string[];
  readonly fields: readonly GormRawField[];
}

export interface GormFileParse {
  readonly file: string;
  readonly structs: readonly GormStruct[];
  /** Struct name -> the literal a `TableName()` method returns; undefined when it is computed. */
  readonly tableNames: ReadonlyMap<string, string | undefined>;
  /** Structs named in `AutoMigrate(...)`, with their package qualifier when written. */
  readonly migrated: readonly { readonly qualifier?: string; readonly name: string }[];
  readonly imports: ReadonlyMap<string, string>;
  readonly usesGorm: boolean;
  /**
   * What the file declares but could not be read: an `AutoMigrate` argument
   * that is not a struct literal or `new(T)`, and code lost to a syntax error.
   */
  readonly gaps?: readonly Gap[];
}

const GORM_TAG = /gorm:"((?:[^"\\]|\\.)*)"/;

/**
 * GORM's column/table snake-casing: `PasswordHash` -> `password_hash`,
 * `AuthorID` -> `author_id`, `HTTPStatus` -> `http_status`.
 */
export function goSnakeCase(name: string): string {
  return name
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1_$2')
    .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
    .toLowerCase();
}

/**
 * Read one Go file's structs and the GORM facts stated about them.
 * Synchronous: the Go grammar must be loaded (`loadGrammar('go')`) first.
 */
export function parseGormStructs(file: string, contents: string): GormFileParse {
  return withTreeSync('go', contents, (root) => readGormFile(file, root));
}

function readGormFile(file: string, root: SyntaxNode): GormFileParse {
  const goImports: GoImport[] = [];
  for (const spec of descendants(root, 'import_spec')) {
    const pathNode = field(spec, 'path');
    if (pathNode === undefined) continue;
    const nameNode = field(spec, 'name');
    goImports.push({ path: stringValue(pathNode) ?? '', ...(nameNode === undefined ? {} : { name: nameNode.text }) });
  }
  const imports = importAliases(goImports);
  const usesGorm = goImports.some(
    (item) => item.path === 'gorm.io/gorm' || item.path.startsWith('github.com/jinzhu/gorm'),
  );

  // Every struct type, including those declared in a `type ( ... )` group or
  // inside a function: the reader that came before also saw local types.
  const structs: GormStruct[] = [];
  for (const spec of descendants(root, 'type_spec')) {
    const name = field(spec, 'name')?.text;
    const type = field(spec, 'type');
    if (name === undefined || type?.type !== 'struct_type') continue;
    structs.push({ file, name, line: lineOf(spec), ...structMembers(type) });
  }

  const tableNames = new Map<string, string | undefined>();
  for (const method of descendants(root, 'method_declaration')) {
    if (field(method, 'name')?.text !== 'TableName') continue;
    const receiver = namedChildren(field(method, 'receiver') ?? method).find((item) => item.type === 'parameter_declaration');
    const receiverType = receiver === undefined ? undefined : field(receiver, 'type');
    if (receiverType === undefined) continue;
    tableNames.set(baseTypeName(typeText(receiverType)), returnedLiteral(field(method, 'body')));
  }

  const migrated: { qualifier?: string; name: string }[] = [];
  const gaps: Gap[] = [];
  for (const call of descendants(root, 'call_expression')) {
    const callee = field(call, 'function');
    const calleeName = callee?.type === 'selector_expression' ? field(callee, 'field')?.text : callee?.text;
    if (calleeName !== 'AutoMigrate') continue;
    for (const arg of namedChildren(field(call, 'arguments') ?? call)) {
      if (arg.type === 'comment') continue;
      const model = migratedModel(arg);
      if (model !== undefined) {
        migrated.push(model);
        continue;
      }
      gaps.push({
        extractor: 'schema',
        kind: 'gorm-automigrate-argument-unresolved',
        message:
          `AutoMigrate is given '${compact(arg.text)}', which is not a struct literal or new(T), so the model it ` +
          'migrates is not known. Unless another AutoMigrate call names its models, tables are recognised by their tags.',
        source: { file, line: lineOf(arg) },
      });
    }
  }

  if (usesGorm || migrated.length > 0 || tableNames.size > 0) {
    const syntax = syntaxErrorGap('schema', file, root, 'GORM models');
    if (syntax !== undefined) gaps.push(syntax);
  }

  return { file, structs, tableNames, migrated, imports, usesGorm, ...(gaps.length === 0 ? {} : { gaps }) };
}

function structMembers(struct: SyntaxNode): Pick<GormStruct, 'embedded' | 'fields'> {
  const embedded: string[] = [];
  const fields: GormRawField[] = [];
  const list = namedChildren(struct).find((item) => item.type === 'field_declaration_list');
  for (const declaration of namedChildren(list ?? struct)) {
    if (declaration.type !== 'field_declaration') continue;
    const typeNode = field(declaration, 'type');
    if (typeNode === undefined) continue;
    const tagNode = field(declaration, 'tag');
    const tag = tagNode === undefined ? undefined : stringValue(tagNode);
    const gormTag = tag === undefined ? undefined : GORM_TAG.exec(tag)?.[1];
    const names = declaration.childrenForFieldName('name').filter((item): item is SyntaxNode => item !== null);
    if (names.length === 0) {
      // An embedded field: `gorm.Model`, `*Base`. The pointer does not change
      // which columns it contributes.
      embedded.push(baseTypeName(typeText(typeNode)));
      continue;
    }
    const type = typeText(typeNode);
    for (const name of names) fields.push({ name: name.text, type, ...(gormTag === undefined ? {} : { gormTag }) });
  }
  return { embedded, fields };
}

/** The string literal a method body returns, when its whole body is `return "x"`. */
function returnedLiteral(body: SyntaxNode | undefined): string | undefined {
  if (body === undefined) return undefined;
  const statements = namedChildren(namedChildren(body).find((item) => item.type === 'statement_list') ?? body).filter(
    (item) => item.type !== 'comment',
  );
  const only = statements.length === 1 ? statements[0] : undefined;
  if (only?.type !== 'return_statement') return undefined;
  const values = namedChildren(namedChildren(only)[0] ?? only);
  const value = values.length === 1 ? values[0] : undefined;
  if (value === undefined) return undefined;
  const literal = stringValue(value);
  return literal === undefined || literal === '' ? undefined : literal;
}

/** `&User{}`, `User{}`, `new(User)`, and their `pkg.` qualified forms. */
function migratedModel(arg: SyntaxNode): { qualifier?: string; name: string } | undefined {
  let node: SyntaxNode | undefined = arg;
  if (node.type === 'unary_expression' && children0(node) === '&') node = field(node, 'operand');
  if (node?.type === 'composite_literal') return typeName(field(node, 'type'));
  if (node?.type === 'call_expression' && field(node, 'function')?.text === 'new') {
    return typeName(namedChildren(field(node, 'arguments') ?? node)[0]);
  }
  return undefined;
}

function children0(node: SyntaxNode): string | undefined {
  return node.child(0)?.text;
}

function typeName(node: SyntaxNode | undefined): { qualifier?: string; name: string } | undefined {
  if (node === undefined) return undefined;
  if (node.type === 'type_identifier' || node.type === 'identifier') return { name: node.text };
  if (node.type === 'qualified_type') {
    const qualifier = field(node, 'package')?.text;
    const name = field(node, 'name')?.text;
    return qualifier === undefined || name === undefined ? undefined : { qualifier, name };
  }
  if (node.type === 'selector_expression') {
    const qualifier = field(node, 'operand')?.text;
    const name = field(node, 'field')?.text;
    return qualifier === undefined || name === undefined || !/^\w+$/.test(qualifier) ? undefined : { qualifier, name };
  }
  return undefined;
}

function compact(text: string): string {
  const flat = text.replace(/\s+/g, ' ').trim();
  return flat.length > 80 ? `${flat.slice(0, 77)}...` : flat;
}

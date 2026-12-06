import type { Gap } from '../../types/core.js';
import type { ShapeRef } from '../../types/entries.js';
import { compareStrings } from '../../util/sort.js';
import { parseSourceFile, ts } from '../../util/ts-ast.js';
import { MAX_DEPTH, sourceOf, unwrapExpression } from './ts-context.js';
import type { Read, ShapeContext } from './ts-context.js';
import type { Found, TsModule, TsProject } from './ts-modules.js';
import { readClass, readInterface, readTypeNode } from './ts-types.js';
import { readSchemaValue } from './ts-validators.js';

/**
 * Fills `fields` for the request and response shapes JavaScript and
 * TypeScript endpoint readers name: NestJS DTO classes, interfaces and type
 * aliases, zod and Joi schemas, Fastify JSON schemas, tRPC `.input(...)`.
 * Shapes referred to from fields are read too and catalogued, so a change
 * inside a nested shape can be compared. Uses the TypeScript parser only;
 * nothing is type-checked, built or run.
 */
export class TsShapeResolver implements ShapeContext {
  private readonly reads = new Map<string, Promise<Read | undefined>>();
  private readonly inProgress = new Set<string>();
  private readonly catalogue = new Map<string, ShapeRef>();
  private readonly gapKeys = new Set<string>();
  readonly gaps: Gap[] = [];

  constructor(private readonly project: TsProject) {}

  /** Shapes read only because a field refers to them, sorted. */
  nestedShapes(): readonly ShapeRef[] {
    return [...this.catalogue.entries()].sort(([a], [b]) => compareStrings(a, b)).map(([, shape]) => shape);
  }

  find(module: TsModule, name: string): Promise<Found | undefined> {
    return this.project.find(module.file, name);
  }

  async namespace(module: TsModule, name: string): Promise<TsModule | undefined> {
    const target = this.project.namespaceTarget(module, name);
    return target === undefined ? undefined : this.project.module(target);
  }

  readValue(module: TsModule, expression: ts.Expression, depth: number): Promise<Read | undefined> {
    return readSchemaValue(this, module, expression, depth);
  }

  readFound(found: Found, depth: number): Promise<Read | undefined> {
    const key = `${found.module.file}#${found.name}`;
    // Checked first: awaiting a read that is waiting on this one would never settle.
    if (this.inProgress.has(key)) return Promise.resolve(undefined);
    const known = this.reads.get(key);
    if (known !== undefined) return known;
    this.inProgress.add(key);
    const read = this.readDeclaration(found, depth).finally(() => this.inProgress.delete(key));
    this.reads.set(key, read);
    return read;
  }

  private async readDeclaration(found: Found, depth: number): Promise<Read | undefined> {
    const { module, node } = found;
    let read: Read | undefined;
    if (ts.isClassDeclaration(node)) read = await readClass(this, module, node, depth);
    else if (ts.isInterfaceDeclaration(node)) read = await readInterface(this, module, node, depth);
    else if (ts.isTypeAliasDeclaration(node)) read = await readTypeNode(this, module, node.type, depth);
    else if (ts.isVariableDeclaration(node)) {
      if (node.initializer !== undefined) read = await readSchemaValue(this, module, node.initializer, depth);
      else if (node.type !== undefined) read = await readTypeNode(this, module, node.type, depth);
    }
    return read === undefined ? undefined : { ...read, source: sourceOf(module, ts.isVariableDeclaration(node) ? node.name : node) };
  }

  async nested(module: TsModule, name: string, depth: number): Promise<string | undefined> {
    if (depth > MAX_DEPTH) return undefined;
    const found = await this.find(module, name);
    if (found === undefined) return undefined;
    // A shape that refers back to one being read (a tree node, a parent link).
    if (this.inProgress.has(`${found.module.file}#${found.name}`)) return found.name;
    const read = await this.readFound(found, depth);
    if (read === undefined) return undefined;
    const shape: ShapeRef = {
      name: found.name,
      kind: read.kind,
      ...(read.source === undefined ? {} : { source: read.source }),
      fields: read.fields,
      fieldsComplete: read.complete,
    };
    this.catalogue.set(`${shape.kind}\u0000${shape.name}\u0000${shape.source?.file ?? ''}`, shape);
    return found.name;
  }

  /** `ref` with its fields when the declaration it names, as seen from `file`, is a readable object shape. */
  async resolve(file: string, ref: ShapeRef): Promise<ShapeRef> {
    if (ref.fields !== undefined) return ref;
    const module = await this.project.module(file);
    if (module === undefined) return ref;
    const name = ref.name.trim();
    let read: Read | undefined;
    if (/^[A-Za-z_$][\w$]*$/.test(name)) {
      const found = await this.find(module, name);
      if (found === undefined) return ref;
      read = await this.readFound(found, 0);
      if (read === undefined) this.unreadable(found, ref);
    } else if (/^[A-Za-z_$][\w$]*(\.[A-Za-z_$][\w$]*)+$/.test(name)) {
      read = await this.readTemporary(module, `(${name});`, (statement) =>
        ts.isExpressionStatement(statement) ? readSchemaValue(this, module, unwrapExpression(statement.expression), 0) : Promise.resolve(undefined));
    } else {
      // A type written inline at the use: `Partial<CreateDto>`, `{ name: string }`.
      read = await this.readTemporary(module, `type __Shape = ${name};`, (statement) =>
        ts.isTypeAliasDeclaration(statement) ? readTypeNode(this, { ...module, source: statement.getSourceFile() }, statement.type, 0) : Promise.resolve(undefined));
      // Positions inside the temporary text mean nothing in the real file.
      if (read !== undefined) read = { fields: read.fields, complete: read.complete, kind: read.kind, ...(ref.source === undefined ? {} : { source: ref.source }) };
    }
    if (read === undefined) return ref;
    return { ...ref, kind: read.kind, ...(read.source === undefined ? {} : { source: read.source }), fields: read.fields, fieldsComplete: read.complete };
  }

  private async readTemporary(
    module: TsModule,
    text: string,
    read: (statement: ts.Statement) => Promise<Read | undefined>,
  ): Promise<Read | undefined> {
    const statement = parseSourceFile(module.file.replace(/\.[^./]+$/, '.ts'), text).statements[0];
    return statement === undefined ? undefined : read(statement);
  }

  /**
   * A declaration was found for a shape name but is not an object shape docgen
   * can read (a union, a mapped type, a schema built by a function). Reported
   * once per declaration, so the missing fields are not a silent miss.
   */
  private unreadable(found: Found, ref: ShapeRef): void {
    const node = found.node;
    const looksLikeShape = ts.isClassDeclaration(node) || ts.isInterfaceDeclaration(node) || ts.isTypeAliasDeclaration(node) ||
      (ts.isVariableDeclaration(node) && node.initializer !== undefined && /^\s*(z|zod|Joi)\s*\./.test(node.initializer.getText()));
    if (!looksLikeShape) return;
    const source = sourceOf(found.module, ts.isVariableDeclaration(node) ? node.name : node);
    const key = `${source.file}:${source.line ?? 0}`;
    if (this.gapKeys.has(key)) return;
    this.gapKeys.add(key);
    this.gaps.push({
      extractor: 'endpoints',
      kind: 'shape-fields-unread',
      message:
        `${ref.name} is used as a request or response shape, but its declaration is not an object type docgen can read ` +
        '(a union, a mapped or conditional type, or a schema built by a function call); its fields are not listed.',
      source,
    });
  }
}

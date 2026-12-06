import fg from '../../util/glob.js';
import path from 'node:path';
import type { Gap } from '../../types/core.js';
import type { EndpointEntry, HttpMethod } from '../../types/entries.js';
import { toPosix } from '../../util/paths.js';
import { compareStrings } from '../../util/sort.js';
import { parseSourceFile, positionOf, ts, walk } from '../../util/ts-ast.js';
import { JS_TEST_SOURCE_GLOBS, PYTHON_TEST_GLOBS } from '../test-sources.js';
import { lineOf, stripPythonComments } from './python.js';
import { readRepoText } from '../../util/repo-files.js';

/**
 * GraphQL operations: the fields of the Query, Mutation and Subscription
 * root types, documented as operations (method QUERY / MUTATION /
 * SUBSCRIPTION, path = the field name) with their arguments and guards.
 *
 * Read from what a repository declares, never by running it:
 * - schema files (`.graphql`, `.gql`, `.graphqls`, which is gqlgen's) and SDL in
 *   `gql` / `graphql` template literals and `typeDefs` strings;
 * - code-first TypeScript resolvers (`@nestjs/graphql`, `type-graphql`);
 * - Python: Strawberry (`@strawberry.type`, strawberry-django) and Graphene.
 *
 * Guards are schema directives on a field or its root type (`@auth`,
 * `@hasRole(role: ADMIN)`), `@UseGuards` / `@Authorized` on resolvers,
 * Strawberry `permission_classes`, and decorators on Graphene resolvers.
 */

const KIND_BY_ROOT: Readonly<Record<string, HttpMethod>> = { query: 'QUERY', mutation: 'MUTATION', subscription: 'SUBSCRIPTION' };
/** Directives that describe a field rather than restrict who may call it. */
const NON_GUARD_DIRECTIVES = new Set(['deprecated', 'specifiedBy', 'cacheControl', 'external', 'requires', 'provides', 'key', 'shareable', 'override', 'inaccessible', 'tag', 'goField', 'goModel', 'goTag']);

export interface GraphqlResult {
  readonly entries: readonly EndpointEntry[];
  readonly gaps: readonly Gap[];
  readonly found: boolean;
}

interface Operation {
  readonly method: HttpMethod;
  readonly name: string;
  readonly args: readonly string[];
  readonly guards: readonly string[];
  readonly file: string;
  readonly line: number;
  readonly certainty: 'high' | 'low';
  readonly extraction: 'ast' | 'regex';
  readonly origin: 'schema' | 'code';
}

export async function extractGraphqlOperations(args: { root: string; exclude: readonly string[] }): Promise<GraphqlResult> {
  const operations: Operation[] = [];
  const gaps: Gap[] = [];

  const schemaFiles = (await fg(['**/*.{graphql,gql,graphqls}'], { cwd: args.root, ignore: [...args.exclude], onlyFiles: true }))
    .map(toPosix).sort(compareStrings);
  for (const file of schemaFiles) {
    const text = await read(args.root, file);
    if (text !== undefined) operations.push(...readSdl(text, file, 1));
  }

  const jsFiles = (await fg(['**/*.{ts,tsx,js,jsx,mjs,cjs,mts,cts}'], {
    cwd: args.root, ignore: [...args.exclude, ...JS_TEST_SOURCE_GLOBS, '**/*.d.ts'], onlyFiles: true,
  })).map(toPosix).sort(compareStrings);
  for (const file of jsFiles) {
    const text = await read(args.root, file);
    if (text === undefined) continue;
    const hasSdl = /\b(?:type|extend\s+type)\s+(?:Query|Mutation|Subscription)\b/.test(text);
    const codeFirst = /@nestjs\/graphql|type-graphql/.test(text) && /@Resolver\b/.test(text);
    if (!hasSdl && !codeFirst) continue;
    const source = parseSourceFile(file, text);
    if (hasSdl) operations.push(...readEmbeddedSdl(source, file));
    if (codeFirst) operations.push(...readTsResolvers(source, file));
  }

  const pyFiles = (await fg(['**/*.py'], { cwd: args.root, ignore: [...args.exclude, ...PYTHON_TEST_GLOBS], onlyFiles: true }))
    .map(toPosix).sort(compareStrings);
  const python = new Map<string, string>();
  for (const file of pyFiles) {
    const text = await read(args.root, file);
    if (text !== undefined && /\b(?:strawberry|graphene)\b/.test(text)) python.set(file, stripPythonComments(text));
  }
  if (python.size > 0) {
    const result = readPythonSchemas(python);
    operations.push(...result.operations);
    gaps.push(...result.gaps);
  }

  if (operations.length === 0) return { entries: [], gaps, found: gaps.length > 0 };

  // A code-first schema is often also printed to a committed schema file
  // (Nest's autoSchemaFile). The resolver is the source and carries the
  // guards; the printed copy adds nothing.
  const fromCode = new Set(operations.filter((op) => op.origin === 'code').map((op) => `${op.method} ${op.name}`));
  const seen = new Set<string>();
  const entries: EndpointEntry[] = [];
  for (const op of operations) {
    const key = `${op.method} ${op.name}`;
    if (op.origin === 'schema' && fromCode.has(key)) continue;
    const identity = `${key}\u0000${op.file}`;
    if (seen.has(identity)) continue;
    seen.add(identity);
    entries.push({
      id: `endpoint:${op.method}:${op.name}`,
      source: { file: op.file, line: op.line },
      extractionMethod: op.extraction,
      certainty: op.certainty,
      method: op.method,
      path: op.name,
      params: op.args,
      handler: { file: op.file, line: op.line },
      middleware: op.guards,
    });
  }
  return { entries, gaps, found: true };
}

async function read(root: string, file: string): Promise<string | undefined> {
  try {
    return await readRepoText(path.join(root, file));
  } catch {
    return undefined;
  }
}

// ── SDL ──────────────────────────────────────────────────────────────────────

/** Blank comments and string/description contents, keeping offsets and line breaks. */
function blankSdl(text: string): string {
  let out = '';
  let index = 0;
  while (index < text.length) {
    const char = text[index] as string;
    if (char === '#') {
      const end = text.indexOf('\n', index);
      const stop = end === -1 ? text.length : end;
      out += ' '.repeat(stop - index);
      index = stop;
      continue;
    }
    if (text.startsWith('"""', index)) {
      const close = text.indexOf('"""', index + 3);
      const stop = close === -1 ? text.length : close + 3;
      out += text.slice(index, stop).replace(/[^\n]/g, ' ');
      index = stop;
      continue;
    }
    if (char === '"') {
      let end = index + 1;
      while (end < text.length && text[end] !== '"' && text[end] !== '\n') end += text[end] === '\\' ? 2 : 1;
      // Keep the quotes so a directive argument such as `requires: "admin"` reads back.
      out += text.slice(index, Math.min(end + 1, text.length));
      index = Math.min(end + 1, text.length);
      continue;
    }
    out += char;
    index += 1;
  }
  return out;
}

function closing(text: string, open: number, openChar: string, closeChar: string): number {
  let depth = 0;
  for (let i = open; i < text.length; i += 1) {
    if (text[i] === openChar) depth += 1;
    else if (text[i] === closeChar) {
      depth -= 1;
      if (depth === 0) return i;
    }
  }
  return -1;
}

function directiveLabels(text: string): string[] {
  const out: string[] = [];
  const pattern = /@(\w+)/g;
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(text)) !== null) {
    const name = match[1] as string;
    let label = `@${name}`;
    const after = match.index + match[0].length;
    const open = /^\s*\(/.exec(text.slice(after));
    if (open !== null) {
      const start = after + open[0].length - 1;
      const end = closing(text, start, '(', ')');
      if (end > 0) {
        label += text.slice(start, end + 1).replace(/\s+/g, ' ');
        pattern.lastIndex = end + 1;
      }
    }
    if (!NON_GUARD_DIRECTIVES.has(name)) out.push(label.length > 80 ? `${label.slice(0, 79)}…` : label);
  }
  return out;
}

/** Operations declared in SDL text. `firstLine` is the line `text` starts on in `file`. */
export function readSdl(raw: string, file: string, firstLine: number): Operation[] {
  const text = blankSdl(raw);
  const roots: Record<string, HttpMethod> = { Query: 'QUERY', Mutation: 'MUTATION', Subscription: 'SUBSCRIPTION' };
  const schemaBlock = /\bschema\s*(?:@[^{]*)?\{([^}]*)\}/.exec(text);
  if (schemaBlock !== null) {
    for (const entry of (schemaBlock[1] as string).matchAll(/\b(query|mutation|subscription)\s*:\s*(\w+)/g)) {
      roots[entry[2] as string] = KIND_BY_ROOT[entry[1] as string] as HttpMethod;
    }
  }
  const operations: Operation[] = [];
  const typePattern = /\b(?:extend\s+)?type\s+(\w+)\b([^{]*)\{/g;
  let match: RegExpExecArray | null;
  while ((match = typePattern.exec(text)) !== null) {
    const method = roots[match[1] as string];
    const open = match.index + match[0].length - 1;
    const close = closing(text, open, '{', '}');
    if (close < 0) break;
    typePattern.lastIndex = close + 1;
    if (method === undefined) continue;
    const typeGuards = directiveLabels(match[2] as string);
    const body = text.slice(open + 1, close);
    let index = 0;
    while (index < body.length) {
      // A field may carry a "description" string before its name.
      const field = /^(?:[\s,]|"(?:\\.|[^"\\])*")*([A-Za-z_]\w*)/.exec(body.slice(index));
      if (field === null) break;
      const nameStart = index + field[0].length - (field[1] as string).length;
      let cursor = index + field[0].length;
      const fieldArgs: string[] = [];
      const parenthesis = /^\s*\(/.exec(body.slice(cursor));
      if (parenthesis !== null) {
        const start = cursor + parenthesis[0].length - 1;
        const end = closing(body, start, '(', ')');
        if (end < 0) break;
        for (const argument of body.slice(start + 1, end).matchAll(/(?:^|[\s,(])([A-Za-z_]\w*)\s*:/g)) fieldArgs.push(argument[1] as string);
        cursor = end + 1;
      }
      const typeMatch = /^\s*:\s*[[\]\w!\s]*?[\w\]!](?=\s*(?:@|[A-Za-z_]\w*\s*[(:]|$|,))/.exec(body.slice(cursor));
      if (typeMatch === null) break;
      cursor += typeMatch[0].length;
      // Directives up to the next field: `@auth(requires: ADMIN) @deprecated`.
      let directives = '';
      for (;;) {
        const directive = /^\s*@\w+/.exec(body.slice(cursor));
        if (directive === null) break;
        let end = cursor + directive[0].length;
        const args = /^\s*\(/.exec(body.slice(end));
        if (args !== null) {
          const start = end + args[0].length - 1;
          const stop = closing(body, start, '(', ')');
          if (stop > 0) end = stop + 1;
        }
        directives += body.slice(cursor, end);
        cursor = end;
      }
      operations.push({
        method,
        name: field[1] as string,
        args: fieldArgs,
        guards: [...typeGuards, ...directiveLabels(directives)],
        file,
        line: firstLine - 1 + lineOf(text, open + 1 + nameStart),
        certainty: 'high',
        extraction: 'ast',
        origin: 'schema',
      });
      index = cursor;
    }
  }
  return operations;
}

/** SDL inside `gql`/`graphql` template literals and `typeDefs` strings. */
function readEmbeddedSdl(source: ts.SourceFile, file: string): Operation[] {
  const out: Operation[] = [];
  walk(source, (node) => {
    let template: ts.TemplateLiteral | undefined;
    if (ts.isTaggedTemplateExpression(node)) {
      const tag = ts.isIdentifier(node.tag) ? node.tag.text : ts.isPropertyAccessExpression(node.tag) ? node.tag.name.text : '';
      if (tag === 'gql' || tag === 'graphql') template = node.template;
    } else if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && /typeDefs?/i.test(node.name.text) &&
      node.initializer !== undefined && (ts.isNoSubstitutionTemplateLiteral(node.initializer) || ts.isTemplateExpression(node.initializer))) {
      template = node.initializer;
    }
    if (template === undefined) return;
    const text = ts.isNoSubstitutionTemplateLiteral(template)
      ? template.text
      : [template.head.text, ...template.templateSpans.map((span) => ` ${span.literal.text}`)].join('');
    const start = positionOf(source, template, file).line;
    out.push(...readSdl(text, file, start));
  });
  return out;
}

// ── code-first TypeScript ────────────────────────────────────────────────────

function decoratorsOf(node: ts.Node): readonly ts.Decorator[] {
  return ts.canHaveDecorators(node) ? ts.getDecorators(node) ?? [] : [];
}

function decoratorCall(node: ts.Node, name: string): ts.CallExpression | undefined {
  for (const decorator of decoratorsOf(node)) {
    const call = decorator.expression;
    if (ts.isCallExpression(call) && ts.isIdentifier(call.expression) && call.expression.text === name) return call;
  }
  return undefined;
}

function argumentNames(call: ts.CallExpression | undefined): string[] {
  return (call?.arguments ?? []).flatMap((argument) =>
    ts.isIdentifier(argument) ? [argument.text] : ts.isPropertyAccessExpression(argument) ? [argument.getText().replace(/\s+/g, '')] : []);
}

function readTsResolvers(source: ts.SourceFile, file: string): Operation[] {
  const out: Operation[] = [];
  walk(source, (node) => {
    if (!ts.isClassDeclaration(node) || decoratorCall(node, 'Resolver') === undefined) return;
    const classGuards = [
      ...argumentNames(decoratorCall(node, 'UseGuards')),
      ...argumentNames(decoratorCall(node, 'UseMiddleware')),
      ...(decoratorCall(node, 'Authorized') === undefined ? [] : [`Authorized(${(decoratorCall(node, 'Authorized') as ts.CallExpression).arguments.map((a) => a.getText()).join(', ')})`]),
    ];
    for (const member of node.members) {
      if (!ts.isMethodDeclaration(member) || !ts.isIdentifier(member.name)) continue;
      for (const [decoratorName, method] of [['Query', 'QUERY'], ['Mutation', 'MUTATION'], ['Subscription', 'SUBSCRIPTION']] as const) {
        const call = decoratorCall(member, decoratorName);
        if (call === undefined) continue;
        let name = member.name.text;
        for (const argument of call.arguments) {
          if (!ts.isObjectLiteralExpression(argument)) continue;
          for (const property of argument.properties) {
            if (ts.isPropertyAssignment(property) && ts.isIdentifier(property.name) && property.name.text === 'name' && ts.isStringLiteralLike(property.initializer)) {
              name = property.initializer.text;
            }
          }
        }
        const authorized = decoratorCall(member, 'Authorized');
        const guards = [
          ...classGuards,
          ...argumentNames(decoratorCall(member, 'UseGuards')),
          ...argumentNames(decoratorCall(member, 'UseMiddleware')),
          ...(authorized === undefined ? [] : [`Authorized(${authorized.arguments.map((a) => a.getText()).join(', ')})`]),
        ];
        const params = member.parameters.flatMap((parameter) => {
          const argDecorator = decoratorCall(parameter, 'Args') ?? decoratorCall(parameter, 'Arg');
          const first = argDecorator?.arguments[0];
          if (first !== undefined && ts.isStringLiteralLike(first)) return [first.text];
          return argDecorator !== undefined && ts.isIdentifier(parameter.name) ? [parameter.name.text] : [];
        });
        out.push({
          method, name, args: params, guards: [...new Set(guards)], file,
          line: positionOf(source, member, file).line, certainty: 'high', extraction: 'ast', origin: 'code',
        });
      }
    }
  });
  return out;
}

// ── Python: Strawberry and Graphene ──────────────────────────────────────────

interface PyGraphClass {
  readonly name: string;
  readonly file: string;
  readonly line: number;
  readonly bases: readonly string[];
  readonly body: string;
  readonly bodyOffset: number;
  readonly source: string;
}

const CLASS_HEADER = /^class[ \t]+(\w+)[ \t]*(?:\(([\s\S]*?)\))?[ \t]*:/gm;

function snakeToCamel(name: string): string {
  return name.replace(/_+([a-z0-9])/g, (_, letter: string) => letter.toUpperCase());
}

function bracketIdentifiers(text: string | undefined): string[] {
  if (text === undefined) return [];
  return [...text.matchAll(/([A-Za-z_][\w.]*)\s*(?:\(|,|\]|\)|$)/g)].map((match) => (match[1] as string).split('.').pop() as string);
}

function readPythonSchemas(files: ReadonlyMap<string, string>): { operations: Operation[]; gaps: Gap[] } {
  // By name, then by file: two `Query` classes in two modules (a Strawberry
  // schema and an old Graphene one) are different classes.
  const classes = new Map<string, PyGraphClass[]>();
  const lookup = (name: string, fromFile: string): PyGraphClass | undefined => {
    const candidates = classes.get(name) ?? [];
    return candidates.find((cls) => cls.file === fromFile) ?? candidates[0];
  };
  const roots: { kind: HttpMethod; className: string; file: string; line: number; library: 'strawberry' | 'graphene' }[] = [];
  for (const [file, source] of files) {
    CLASS_HEADER.lastIndex = 0;
    let match: RegExpExecArray | null;
    while ((match = CLASS_HEADER.exec(source)) !== null) {
      const bodyStart = match.index + match[0].length;
      const next = /\n(?=\S)/.exec(source.slice(bodyStart));
      const body = source.slice(bodyStart, next === null ? source.length : bodyStart + next.index);
      const name = match[1] as string;
      classes.set(name, [...(classes.get(name) ?? []), {
        name, file, line: lineOf(source, match.index), body, bodyOffset: bodyStart, source,
        bases: (match[2] ?? '').split(',').map((base) => base.trim()).filter(Boolean),
      }]);
    }
    for (const schema of source.matchAll(/\b(strawberry(?:\.federation)?|graphene)\.Schema\s*\(([\s\S]*?)\)\s*(?:\n|$)/g)) {
      const library = (schema[1] as string).startsWith('strawberry') ? 'strawberry' : 'graphene';
      for (const kind of ['query', 'mutation', 'subscription']) {
        const root = new RegExp(`\\b${kind}\\s*=\\s*([A-Za-z_]\\w*)`).exec(schema[2] as string);
        if (root !== null) roots.push({ kind: KIND_BY_ROOT[kind] as HttpMethod, className: root[1] as string, file, line: lineOf(source, schema.index ?? 0), library });
      }
    }
  }

  const operations: Operation[] = [];
  const gaps: Gap[] = [];
  for (const root of roots) {
    const visited = new Set<PyGraphClass>();
    const visit = (className: string, fromFile: string): void => {
      const cls = lookup(className, fromFile);
      if (cls === undefined || visited.has(cls)) return;
      visited.add(cls);
      operations.push(...(root.library === 'strawberry' ? strawberryFields(cls, root.kind) : grapheneFields(cls, root.kind)));
      for (const base of cls.bases) {
        if (base.startsWith('*')) {
          gaps.push({
            extractor: 'endpoints',
            kind: 'graphql-root-base-unresolved',
            message: `${cls.name} takes base classes from a runtime expression (${base}); operations those bases add, such as plugin schemas, are not documented.`,
            source: { file: cls.file, line: cls.line },
          });
          continue;
        }
        visit(base.split('.').pop() as string, cls.file);
      }
    };
    if (lookup(root.className, root.file) === undefined) {
      gaps.push({
        extractor: 'endpoints',
        kind: 'graphql-root-unresolved',
        message: `The ${root.library} schema's ${root.kind.toLowerCase()} type ${root.className} was not found in the repository, so its operations are not documented.`,
        source: { file: root.file, line: root.line },
      });
      continue;
    }
    visit(root.className, root.file);
  }
  return { operations, gaps };
}

function strawberryFields(cls: PyGraphClass, method: HttpMethod): Operation[] {
  const out: Operation[] = [];
  const at = (offset: number): number => lineOf(cls.source, cls.bodyOffset + offset);
  // `name: Type = strawberry_django.field(permission_classes=[...])` or a bare annotation.
  for (const field of cls.body.matchAll(/^[ \t]+([A-Za-z_]\w*)[ \t]*:[^=\n]+(?:=[ \t]*([^\n]+))?$/gm)) {
    const name = field[1] as string;
    const value = field[2] ?? '';
    if (name.startsWith('_')) continue;
    if (value !== '' && !/\b(?:strawberry(?:_django)?\.(?:field|mutation|subscription)|mutations\.\w+|field)\s*\(/.test(value)) continue;
    const permissions = /permission_classes\s*=\s*\[([^\]]*)\]/.exec(value)?.[1];
    out.push({ method, name: snakeToCamel(name), args: [], guards: bracketIdentifiers(permissions), file: cls.file, line: at(field.index ?? 0), certainty: 'low', extraction: 'regex', origin: 'code' });
  }
  // `@strawberry.field(permission_classes=[IsAuthenticated])\n def name(self, info, id: int)`.
  for (const resolver of cls.body.matchAll(/^([ \t]+)@(strawberry(?:_django)?\.(?:field|mutation|subscription)|strawberry\.\w+)\b([^\n]*)\n((?:\1@[^\n]*\n)*)\1(?:async[ \t]+)?def[ \t]+(\w+)[ \t]*\(([^)]*)\)/gm)) {
    const decoratorArgs = `${resolver[3] ?? ''}${resolver[4] ?? ''}`;
    const permissions = /permission_classes\s*=\s*\[([^\]]*)\]/.exec(decoratorArgs)?.[1];
    const params = (resolver[6] as string).split(',').map((part) => part.trim().split(/[:=\s]/)[0] as string)
      .filter((param) => param !== '' && param !== 'self' && param !== 'info' && !param.startsWith('*'));
    out.push({
      method, name: snakeToCamel(resolver[5] as string), args: params.map(snakeToCamel), guards: bracketIdentifiers(permissions),
      file: cls.file, line: at(resolver.index ?? 0), certainty: 'low', extraction: 'regex', origin: 'code',
    });
  }
  return out;
}

function grapheneFields(cls: PyGraphClass, method: HttpMethod): Operation[] {
  const out: Operation[] = [];
  const at = (offset: number): number => lineOf(cls.source, cls.bodyOffset + offset);
  for (const field of cls.body.matchAll(/^[ \t]+([a-z_]\w*)[ \t]*=[ \t]*((?:graphene\.)?(?:Field|List|String|Int|Float|Boolean|ID|NonNull|JSONString|DateTime)\b|\w+\.Field|relay\.\w+|DjangoFilterConnectionField|DjangoListField)\s*\(([^\n]*)/gm)) {
    const name = field[1] as string;
    // Guards on the resolver: `@login_required\n def resolve_<name>`.
    const resolver = new RegExp(`((?:^[ \\t]+@[^\\n]+\\n)+)[ \\t]+def[ \\t]+resolve_${name}\\b`, 'm').exec(cls.body);
    const guards = resolver === null ? [] : [...(resolver[1] as string).matchAll(/@([\w.]+(?:\([^)]*\))?)/g)].map((d) => (d[1] as string).replace(/^\w+\./, ''));
    const args = [...(field[3] as string).matchAll(/\b([a-z_]\w*)\s*=\s*graphene\./g)].map((arg) => snakeToCamel(arg[1] as string));
    out.push({ method, name: snakeToCamel(name), args, guards, file: cls.file, line: at(field.index ?? 0), certainty: 'low', extraction: 'regex', origin: 'code' });
  }
  return out;
}

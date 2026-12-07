import fg from '../../util/glob.js';
import fs from 'node:fs/promises';
import path from 'node:path';
import type { ShapeField, ShapeRef } from '../../types/entries.js';
import { toPosix } from '../../util/paths.js';
import { compareStrings } from '../../util/sort.js';
import { parseProto } from './parser.js';
import type { ProtoEnum, ProtoField, ProtoFile, ProtoMessage, ProtoService } from './types.js';

/**
 * Every `.proto` file of a repository, parsed, with a symbol table for type
 * resolution and the rule for which files are the repository's own.
 *
 * **Own and foreign files.** A `.proto` file describes the repository's API
 * unless it is a copy of someone else's definitions kept for the compiler:
 *   - anything under a vendored directory (`vendor/`, `third_party/`,
 *     `node_modules/`, `external/`, ...);
 *   - Google's common include files (`google/api/annotations.proto`,
 *     `google/protobuf/*.proto`, `google/rpc/...`): a file whose package starts
 *     with `google.` inside a directory named `google`, *when the repository
 *     also has protos of its own elsewhere*. A repository made only of such
 *     files (googleapis) is describing those APIs, so they count as its own.
 * Foreign files are still parsed, so message types from them resolve; their
 * services are listed only when the repository implements them.
 */

const VENDORED_SEGMENT = /^(?:vendor|vendored|third_party|third-party|thirdparty|node_modules|bower_components|external|extern|\.buf)$/i;

const SCALARS = new Set([
  'double', 'float', 'int32', 'int64', 'uint32', 'uint64', 'sint32', 'sint64',
  'fixed32', 'fixed64', 'sfixed32', 'sfixed64', 'bool', 'string', 'bytes',
]);

/** Well-known types that are enums, not messages. */
const WELL_KNOWN_ENUMS = new Set(['google.protobuf.NullValue', 'google.protobuf.Syntax', 'google.protobuf.Field.Kind', 'google.protobuf.Field.Cardinality']);

export interface ProtoModel {
  readonly files: readonly ProtoFile[];
  /** Files that are copies of others' definitions (see above). */
  readonly foreign: ReadonlySet<string>;
  readonly messages: ReadonlyMap<string, ProtoMessage>;
  readonly enums: ReadonlyMap<string, ProtoEnum>;
  /** Every service of every file, own and foreign. */
  readonly services: readonly ProtoService[];
}

export async function loadProtoModel(root: string, exclude: readonly string[]): Promise<ProtoModel> {
  const paths = (await fg(['**/*.proto'], { cwd: root, ignore: [...exclude], onlyFiles: true, dot: false }))
    .map(toPosix)
    .sort(compareStrings);
  const files: ProtoFile[] = [];
  for (const relative of paths) {
    let text: string;
    try {
      text = await fs.readFile(path.join(root, relative), 'utf8');
    } catch {
      continue;
    }
    files.push(parseProto(relative, text));
  }
  return buildProtoModel(files);
}

export function buildProtoModel(files: readonly ProtoFile[]): ProtoModel {
  const vendored = (file: string): boolean => file.split('/').slice(0, -1).some((segment) => VENDORED_SEGMENT.test(segment));
  const googleInclude = (file: ProtoFile): boolean =>
    file.packageName.startsWith('google.') && file.file.split('/').slice(0, -1).includes('google');
  const hasOwnElsewhere = files.some((file) => !vendored(file.file) && !googleInclude(file));
  const foreign = new Set(
    files.filter((file) => vendored(file.file) || (hasOwnElsewhere && googleInclude(file))).map((file) => file.file),
  );

  const messages = new Map<string, ProtoMessage>();
  const enums = new Map<string, ProtoEnum>();
  // An own declaration wins over a vendored copy of the same name; otherwise the first file in path order.
  const ordered = [...files].sort((a, b) =>
    Number(foreign.has(a.file)) - Number(foreign.has(b.file)) || compareStrings(a.file, b.file));
  for (const file of ordered) {
    for (const message of file.messages) if (!messages.has(message.fullName)) messages.set(message.fullName, message);
    for (const item of file.enums) if (!enums.has(item.fullName)) enums.set(item.fullName, item);
  }
  return { files, foreign, messages, enums, services: files.flatMap((file) => file.services) };
}

type Resolved =
  | { readonly kind: 'message'; readonly message: ProtoMessage }
  | { readonly kind: 'enum'; readonly fullName: string }
  | { readonly kind: 'scalar' }
  | { readonly kind: 'unresolved'; readonly name: string };

/**
 * Resolve a type name as protoc does: a leading dot is fully qualified;
 * otherwise the name is looked up in the innermost scope first, then each
 * enclosing scope out to the root (`a.b.C` in scope `x.y` tries `x.y.a.b.C`,
 * `x.a.b.C`, `a.b.C`).
 */
export function resolveType(model: ProtoModel, typeName: string, scope: string): Resolved {
  if (SCALARS.has(typeName)) return { kind: 'scalar' };
  const lookup = (fullName: string): Resolved | undefined => {
    const message = model.messages.get(fullName);
    if (message !== undefined) return { kind: 'message', message };
    if (model.enums.has(fullName)) return { kind: 'enum', fullName };
    return undefined;
  };
  if (typeName.startsWith('.')) return lookup(typeName.slice(1)) ?? { kind: 'unresolved', name: typeName.slice(1) };
  const parts = scope === '' ? [] : scope.split('.');
  for (let length = parts.length; length >= 0; length -= 1) {
    const prefix = parts.slice(0, length).join('.');
    const found = lookup(prefix === '' ? typeName : `${prefix}.${typeName}`);
    if (found !== undefined) return found;
  }
  return { kind: 'unresolved', name: typeName };
}

/**
 * The structural shape of an rpc's request or response message. A message
 * declared in the repository gets its fields; one that is not (a well-known
 * type such as `google.protobuf.Empty` whose file is not in the repository,
 * or an import from elsewhere) is described by name only.
 */
export function messageShape(model: ProtoModel, typeName: string, scope: string): ShapeRef {
  const resolved = resolveType(model, typeName, scope);
  if (resolved.kind !== 'message') {
    return { name: resolved.kind === 'unresolved' ? resolved.name : typeName.replace(/^\./, ''), kind: 'protobuf' };
  }
  const message = resolved.message;
  return {
    name: message.fullName,
    kind: 'protobuf',
    source: { file: message.file, line: message.line },
    fields: message.fields.map((field) => shapeField(model, field, message.fullName)),
    // Extension ranges let other files add fields; a syntax error in the body may have lost some.
    fieldsComplete: !message.extensible && !message.incomplete,
  };
}

function shapeField(model: ProtoModel, field: ProtoField, scope: string): ShapeField {
  const target = field.map?.value ?? field.type;
  const resolved = resolveType(model, target, scope);
  const shape = resolved.kind === 'message'
    ? resolved.message.fullName
    : resolved.kind === 'unresolved' && resolved.name.startsWith('google.protobuf.') && !WELL_KNOWN_ENUMS.has(resolved.name)
      ? resolved.name
      : undefined;
  return {
    name: field.name,
    type: field.type,
    // proto2 `optional`, proto3 explicit `optional`, and oneof members may be absent.
    ...(field.label === 'optional' || field.oneof !== undefined ? { optional: true } : {}),
    ...(field.label === 'repeated' || field.map !== undefined ? { list: true } : {}),
    ...(shape === undefined ? {} : { shape }),
  };
}

import YAML from 'yaml';
import type { SourceRef } from '../../types/core.js';

/**
 * YAML documents with line numbers, for the gateway readers.
 *
 * A Kubernetes file holds many documents separated by `---`; a CloudFormation
 * template uses short-form intrinsic tags (`!Ref`, `!GetAtt`, `!Sub`) that a
 * plain YAML parser rejects. Both are read here. Values are plain data; the
 * document is kept only to look up the line of a path.
 */

export type YamlPath = readonly (string | number)[];

export interface YamlDoc {
  readonly value: unknown;
  /** 1-based line of the node at `path`, or of the closest ancestor that exists. */
  line(path: YamlPath): number | undefined;
}

export interface YamlRead {
  readonly docs: readonly YamlDoc[];
  /** First parse error, with its line, when the file is not valid YAML. */
  readonly error?: { readonly message: string; readonly line?: number };
}

/** CloudFormation short-form tags, read as their long form (`!Ref X` → `{ Ref: X }`). */
const CFN_FUNCTIONS = [
  'Base64', 'Cidr', 'FindInMap', 'GetAtt', 'GetAZs', 'ImportValue', 'Join', 'Select', 'Split', 'Sub',
  'Transform', 'And', 'Equals', 'If', 'Not', 'Or', 'Condition', 'ToJsonString', 'Length',
] as const;

function cfnTags(): YAML.Tags {
  const tags: YAML.ScalarTag[] = [];
  const collections: YAML.CollectionTag[] = [];
  const longName = (name: string): string => (name === 'Ref' || name === 'Condition' ? name : `Fn::${name}`);
  for (const name of ['Ref', ...CFN_FUNCTIONS]) {
    const key = longName(name);
    tags.push({
      tag: `!${name}`,
      resolve: (value: string) => ({ [key]: name === 'GetAtt' ? value.split('.') : value }),
    } as unknown as YAML.ScalarTag);
    collections.push({
      tag: `!${name}`,
      collection: 'seq',
      resolve: (value: YAML.YAMLSeq) => ({ [key]: value.toJSON() }),
    } as unknown as YAML.CollectionTag);
    collections.push({
      tag: `!${name}`,
      collection: 'map',
      resolve: (value: YAML.YAMLMap) => ({ [key]: value.toJSON() }),
    } as unknown as YAML.CollectionTag);
  }
  return [...tags, ...collections];
}

const CUSTOM_TAGS = cfnTags();

/** Parse every document of a YAML file. Never throws. */
export function readYaml(text: string): YamlRead {
  const lineCounter = new YAML.LineCounter();
  let documents: YAML.Document.Parsed[];
  try {
    documents = YAML.parseAllDocuments(text.replace(/\r\n/g, '\n'), {
      lineCounter,
      customTags: CUSTOM_TAGS,
      uniqueKeys: false,
      prettyErrors: false,
    }) as YAML.Document.Parsed[];
  } catch (cause) {
    return { docs: [], error: { message: cause instanceof Error ? cause.message : String(cause) } };
  }
  if (!Array.isArray(documents)) documents = [documents as unknown as YAML.Document.Parsed];
  const docs: YamlDoc[] = [];
  for (const document of documents) {
    const firstError = document.errors[0];
    if (firstError !== undefined) {
      const offset = firstError.pos?.[0];
      return {
        docs,
        error: {
          message: firstError.message.split('\n')[0] ?? firstError.message,
          ...(offset === undefined ? {} : { line: lineCounter.linePos(offset).line }),
        },
      };
    }
    let value: unknown;
    try {
      value = document.toJS({ maxAliasCount: 1000 });
    } catch (cause) {
      return { docs, error: { message: cause instanceof Error ? cause.message : String(cause) } };
    }
    if (value === null || value === undefined) continue;
    docs.push({
      value,
      line: (path) => {
        for (let length = path.length; length >= 0; length -= 1) {
          const node = document.getIn(path.slice(0, length), true) as YAML.Node | undefined;
          const range = (node as { range?: [number, number, number] } | undefined)?.range;
          if (range !== undefined && range !== null) {
            // A map's key line reads better than its value's first line.
            const keyLine = keyLineOf(document, path.slice(0, length), lineCounter);
            return keyLine ?? lineCounter.linePos(range[0]).line;
          }
        }
        return undefined;
      },
    });
  }
  return { docs };
}

/** The line of the key that holds `path`'s value, when the parent is a map. */
function keyLineOf(document: YAML.Document.Parsed, path: YamlPath, counter: YAML.LineCounter): number | undefined {
  if (path.length === 0) return undefined;
  const parent = path.length === 1 ? document.contents : document.getIn(path.slice(0, -1), true);
  const last = path[path.length - 1];
  if (!YAML.isMap(parent)) return undefined;
  for (const pair of parent.items) {
    if (YAML.isScalar(pair.key) && String(pair.key.value) === String(last) && pair.key.range) {
      return counter.linePos(pair.key.range[0]).line;
    }
  }
  return undefined;
}

/** A SourceRef for `path` in a document. */
export function refAt(file: string, doc: YamlDoc, path: YamlPath): SourceRef {
  const line = doc.line(path);
  return line === undefined ? { file } : { file, line };
}

// ── plain-data accessors ─────────────────────────────────────────────────────

export type Json = unknown;

export function isRecord(value: Json): value is Record<string, Json> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

export function record(value: Json): Record<string, Json> {
  return isRecord(value) ? value : {};
}

export function list(value: Json): readonly Json[] {
  return Array.isArray(value) ? value : [];
}

export function str(value: Json): string | undefined {
  if (typeof value === 'string') return value;
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  return undefined;
}

/** A list of strings from a YAML list or a comma-separated string. */
export function strings(value: Json): readonly string[] {
  if (Array.isArray(value)) return value.map(str).filter((item): item is string => item !== undefined && item !== '');
  const single = str(value);
  return single === undefined ? [] : single.split(',').map((item) => item.trim()).filter(Boolean);
}

export function bool(value: Json): boolean | undefined {
  if (typeof value === 'boolean') return value;
  if (value === 'true' || value === 'True' || value === 'on') return true;
  if (value === 'false' || value === 'False' || value === 'off') return false;
  return undefined;
}

/** Kubernetes object `kind`, `metadata.name`, `metadata.namespace`, `metadata.annotations`. */
export function k8s(value: Json): {
  readonly apiVersion: string;
  readonly kind: string;
  readonly name: string;
  readonly namespace: string;
  readonly annotations: Readonly<Record<string, string>>;
  readonly labels: Readonly<Record<string, string>>;
  readonly spec: Record<string, Json>;
} {
  const object = record(value);
  const metadata = record(object['metadata']);
  const toStrings = (input: Json): Record<string, string> =>
    Object.fromEntries(Object.entries(record(input)).map(([key, item]) => [key, str(item) ?? '']));
  return {
    apiVersion: str(object['apiVersion']) ?? '',
    kind: str(object['kind']) ?? '',
    name: str(metadata['name']) ?? '',
    namespace: str(metadata['namespace']) ?? '',
    annotations: toStrings(metadata['annotations']),
    labels: toStrings(metadata['labels']),
    spec: record(object['spec']),
  };
}

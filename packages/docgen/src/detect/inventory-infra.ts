import YAML from 'yaml';
import { compareStrings } from '../util/sort.js';

/**
 * Readers for the files that say where and how a system runs: Dockerfiles,
 * Compose files, CI definitions, Kubernetes manifests and Terraform.
 *
 * Each is pure — text in, rows out — and none of them resolves anything. A
 * base image given as a build argument is reported as unresolved rather than
 * guessed from the argument's default.
 */

export interface DockerStage {
  /** Image reference exactly as written, e.g. `node:20-alpine`. */
  readonly image: string;
  readonly alias?: string;
  readonly line: number;
  /** True when the image is another stage of the same file, or a build argument. */
  readonly unresolved?: boolean;
}

interface DockerInstruction {
  /** The instruction with its continuation lines joined. */
  readonly text: string;
  /** 1-based line the instruction starts on. */
  readonly line: number;
}

/**
 * Split a Dockerfile into instructions.
 *
 * `FROM` names a base image only at the start of an instruction. A line that
 * merely begins with the word — the continuation of a `RUN`, or a line inside a
 * heredoc — is shell text, and reading it as an image put `FROM accounts` from
 * a SQL statement into the list of base images.
 */
function dockerInstructions(contents: string): readonly DockerInstruction[] {
  const lines = contents.replace(/\r\n/g, '\n').split('\n');
  const instructions: DockerInstruction[] = [];

  // `# escape=\`` must come before anything but other parser directives.
  let escape = '\\';
  for (const line of lines) {
    const directive = /^\s*#\s*([A-Za-z]+)\s*=\s*(\S+)\s*$/.exec(line);
    if (directive === null) break;
    if ((directive[1] as string).toLowerCase() === 'escape' && (directive[2] === '`' || directive[2] === '\\')) {
      escape = directive[2];
    }
  }
  const continues = (line: string): boolean => line.trimEnd().endsWith(escape);

  let index = 0;
  while (index < lines.length) {
    const first = lines[index] as string;
    if (first.trim() === '' || first.trimStart().startsWith('#')) {
      index += 1;
      continue;
    }

    const start = index;
    let text = '';
    for (;;) {
      const line = lines[index] as string;
      index += 1;
      // A comment line inside a continued instruction is dropped, not joined.
      if (index - 1 > start && line.trimStart().startsWith('#')) {
        if (index >= lines.length) break;
        continue;
      }
      const more = continues(line);
      text += `${more ? line.trimEnd().slice(0, -1) : line} `;
      if (!more || index >= lines.length) break;
    }
    instructions.push({ text: text.trim(), line: start + 1 });

    // Heredocs: `RUN <<EOF`, `COPY <<-"EOF" /dest`. Their bodies are data.
    for (const heredoc of text.matchAll(/<<-?\s*(["']?)([A-Za-z_][A-Za-z0-9_]*)\1/g)) {
      const delimiter = heredoc[2] as string;
      while (index < lines.length && (lines[index] as string).trim() !== delimiter) index += 1;
      index += 1;
    }
  }
  return instructions;
}

export function parseDockerfile(contents: string): readonly DockerStage[] {
  const stages: DockerStage[] = [];
  const aliases = new Set<string>();
  for (const instruction of dockerInstructions(contents)) {
    const index = instruction.line - 1;
    const match = /^FROM\s+(?:--\S+\s+)*(\S+)(?:\s+AS\s+(\S+))?/i.exec(instruction.text);
    if (match?.[1] === undefined) continue;
    const image = match[1];
    // `FROM builder` continues an earlier stage; it names no image.
    if (aliases.has(image.toLowerCase())) {
      if (match[2] !== undefined) aliases.add(match[2].toLowerCase());
      continue;
    }
    stages.push({
      image,
      ...(match[2] === undefined ? {} : { alias: match[2] }),
      line: index + 1,
      ...(image.includes('$') ? { unresolved: true } : {}),
    });
    if (match[2] !== undefined) aliases.add(match[2].toLowerCase());
  }
  return stages;
}

export interface ComposeService {
  readonly name: string;
  readonly image?: string;
  /** True when the service is built from a local Dockerfile rather than pulled. */
  readonly built: boolean;
  readonly line?: number;
}

export interface ComposeRead {
  readonly services: readonly ComposeService[];
  readonly problem?: string;
}

export function parseCompose(contents: string): ComposeRead {
  const text = contents.replace(/\r\n/g, '\n');
  const lineCounter = new YAML.LineCounter();
  let parsed: unknown;
  let document: YAML.Document.Parsed;
  try {
    document = YAML.parseDocument(text, { lineCounter });
    if (document.errors.length > 0) return { services: [], problem: 'It is not valid YAML.' };
    parsed = document.toJS();
  } catch {
    return { services: [], problem: 'It is not valid YAML.' };
  }
  if (parsed === null || typeof parsed !== 'object') return { services: [] };
  const services = (parsed as Record<string, unknown>)['services'];
  if (services === null || typeof services !== 'object') return { services: [] };

  // The line of each key directly under the top-level `services:` map, taken
  // from the parsed document. Searching the text for `db:` found the first
  // mention instead — often a `depends_on` entry of another service.
  const keyLines = new Map<string, number>();
  const servicesNode = document.get('services', true);
  if (YAML.isMap(servicesNode)) {
    for (const pair of servicesNode.items) {
      const key = pair.key;
      if (!YAML.isScalar(key) || key.range === undefined || key.range === null) continue;
      keyLines.set(String(key.value), lineCounter.linePos(key.range[0]).line);
    }
  }

  return {
    services: Object.entries(services as Record<string, unknown>)
      .map(([name, value]): ComposeService => {
        const body = value !== null && typeof value === 'object' ? (value as Record<string, unknown>) : {};
        const image = typeof body['image'] === 'string' ? body['image'] : undefined;
        const line = keyLines.get(name);
        return {
          name,
          ...(image === undefined ? {} : { image }),
          built: body['build'] !== undefined,
          ...(line === undefined ? {} : { line }),
        };
      })
      .sort((a, b) => compareStrings(a.name, b.name)),
  };
}

/**
 * Data stores and brokers recognisable from a container image name.
 *
 * Matched on the repository's last path segment, so `bitnami/postgresql`,
 * `postgres:16` and `docker.io/library/postgres` all read as PostgreSQL while
 * `postgres-exporter` does not.
 */
const IMAGE_KINDS: readonly (readonly [RegExp, string, 'Database' | 'Cache' | 'Message broker' | 'Search' | 'Object storage' | 'Emulator'])[] = [
  [/^(?:postgres|postgresql|postgis|timescaledb|pgvector)$/, 'PostgreSQL', 'Database'],
  [/^(?:mysql|mysql-server)$/, 'MySQL', 'Database'],
  [/^mariadb$/, 'MariaDB', 'Database'],
  [/^(?:mongo|mongodb|mongodb-community-server)$/, 'MongoDB', 'Database'],
  [/^(?:mssql|mssql-server|azure-sql-edge)$/, 'SQL Server', 'Database'],
  [/^(?:cockroach|cockroachdb)$/, 'CockroachDB', 'Database'],
  [/^cassandra$/, 'Cassandra', 'Database'],
  [/^(?:clickhouse|clickhouse-server)$/, 'ClickHouse', 'Database'],
  [/^(?:neo4j)$/, 'Neo4j', 'Database'],
  [/^(?:dynamodb-local)$/, 'DynamoDB Local', 'Emulator'],
  [/^(?:redis|redis-stack|redis-stack-server|valkey|keydb|dragonfly)$/, 'Redis', 'Cache'],
  [/^memcached$/, 'Memcached', 'Cache'],
  [/^(?:rabbitmq)$/, 'RabbitMQ', 'Message broker'],
  [/^(?:kafka|cp-kafka|redpanda)$/, 'Kafka', 'Message broker'],
  [/^(?:nats|nats-streaming)$/, 'NATS', 'Message broker'],
  [/^(?:elasticmq|elasticmq-native)$/, 'ElasticMQ (SQS)', 'Emulator'],
  [/^(?:elasticsearch)$/, 'Elasticsearch', 'Search'],
  [/^(?:opensearch)$/, 'OpenSearch', 'Search'],
  [/^(?:meilisearch|getmeili)$/, 'Meilisearch', 'Search'],
  [/^(?:typesense)$/, 'Typesense', 'Search'],
  [/^(?:minio)$/, 'MinIO', 'Object storage'],
  [/^(?:localstack)$/, 'LocalStack (AWS)', 'Emulator'],
  [/^(?:azurite)$/, 'Azurite (Azure Storage)', 'Emulator'],
];

export function classifyImage(image: string): { readonly name: string; readonly kind: string } | undefined {
  const repository = image.split('@')[0]?.replace(/:[^/:]*$/, '') ?? image;
  const last = (repository.split('/').pop() ?? repository).toLowerCase();
  for (const [pattern, name, kind] of IMAGE_KINDS) {
    if (pattern.test(last)) return { name, kind };
  }
  return undefined;
}

/** The `name:` of a CI workflow, when it states one. */
export function workflowName(contents: string): string | undefined {
  const match = /^name\s*:\s*(.+?)\s*$/m.exec(contents.replace(/\r\n/g, '\n'));
  if (match?.[1] === undefined) return undefined;
  const value = match[1].replace(/\s+#.*$/, '').replace(/^["']|["']$/g, '').trim();
  return value === '' ? undefined : value;
}

/** Distinct Kubernetes `kind:` values in a manifest, or none when it is not one. */
export function kubernetesKinds(contents: string): readonly string[] {
  const text = contents.replace(/\r\n/g, '\n');
  if (!/^apiVersion\s*:/m.test(text)) return [];
  const kinds = new Set<string>();
  for (const match of text.matchAll(/^kind\s*:\s*["']?([A-Za-z][A-Za-z0-9]*)["']?\s*$/gm)) {
    if (match[1] !== undefined) kinds.add(match[1]);
  }
  return [...kinds].sort(compareStrings);
}

export interface TerraformProvider {
  readonly name: string;
  /** Registry source such as `hashicorp/aws`, when declared. */
  readonly source?: string;
  readonly version?: string;
  readonly line: number;
}

export function terraformProviders(contents: string): readonly TerraformProvider[] {
  const text = contents.replace(/\r\n/g, '\n');
  const providers = new Map<string, TerraformProvider>();
  const lineAt = (index: number): number => text.slice(0, index).split('\n').length;

  const required = /required_providers\s*\{/g;
  let block: RegExpExecArray | null;
  while ((block = required.exec(text)) !== null) {
    const body = balanced(text, block.index + block[0].length - 1);
    if (body === undefined) continue;
    const offset = block.index + block[0].length;
    for (const entry of body.matchAll(/([A-Za-z0-9_-]+)\s*=\s*\{([^}]*)\}/g)) {
      const name = entry[1] as string;
      const source = /source\s*=\s*"([^"]+)"/.exec(entry[2] as string)?.[1];
      const version = /version\s*=\s*"([^"]+)"/.exec(entry[2] as string)?.[1];
      providers.set(name, {
        name,
        ...(source === undefined ? {} : { source }),
        ...(version === undefined ? {} : { version }),
        line: lineAt(offset + (entry.index ?? 0)),
      });
    }
  }

  for (const match of text.matchAll(/^[ \t]*provider\s+"([A-Za-z0-9_-]+)"\s*\{/gm)) {
    const name = match[1] as string;
    // A `required_providers` entry is the fuller declaration; keep it.
    if (!providers.has(name)) providers.set(name, { name, line: lineAt(match.index ?? 0) });
  }
  return [...providers.values()].sort((a, b) => compareStrings(a.name, b.name));
}

/** Text between the brace at `open` and its match. */
function balanced(text: string, open: number): string | undefined {
  let depth = 0;
  for (let index = open; index < text.length; index += 1) {
    const char = text[index];
    if (char === '{') depth += 1;
    else if (char === '}') {
      depth -= 1;
      if (depth === 0) return text.slice(open + 1, index);
    }
  }
  return undefined;
}

/** Helm chart name and version from `Chart.yaml`. */
export function helmChart(contents: string): { readonly name?: string; readonly version?: string } {
  const text = contents.replace(/\r\n/g, '\n');
  const name = /^name\s*:\s*["']?([^"'\n#]+?)["']?\s*$/m.exec(text)?.[1];
  const version = /^version\s*:\s*["']?([^"'\n#]+?)["']?\s*$/m.exec(text)?.[1];
  return { ...(name === undefined ? {} : { name }), ...(version === undefined ? {} : { version }) };
}

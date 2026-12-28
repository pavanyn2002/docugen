import type {
  ConfigResult,
  DepsResult,
  ModuleEntry,
  RoutesResult,
  SchemaRelationship,
  SchemaRelationshipEnd,
  SchemaResult,
} from '../types/entries.js';
import { relationshipsOf } from '../extract/schema/relationships.js';
import { DIAGRAM_HEADER, label } from './mermaid-text.js';
import { safeNodeId } from './mermaid-validate.js';

export { renderModules } from './module-graph.js';

/**
 * Mermaid diagrams, emitted as `.mmd` text so they diff in pull requests and
 * render natively in GitHub and Notion (SPEC 6.2).
 *
 * Every diagram is bounded. A graph past its node budget is aggregated rather
 * than emitted whole: a 400-node hairball is not a diagram, it is a picture of
 * one, and it tells a reader less than the table it came from.
 */

/** Mermaid node ids must be identifier-safe, reserved-word-safe, and stable. */
const nodeId = safeNodeId;

const HEADER = DIAGRAM_HEADER;

// ── sitemap ──────────────────────────────────────────────────────────────────

/** The route tree, as a QA engineer would navigate it. */
export function renderSitemap(routes: RoutesResult | undefined, maxNodes: number): string {
  const screens = (routes?.entries ?? []).filter(
    (entry) => entry.kind === 'page' || entry.kind === 'redirect',
  );

  if (screens.length === 0) {
    return `${HEADER}\ngraph TD\n  empty[${label('No routes were extracted')}]\n`;
  }

  const lines = [HEADER, 'graph TD'];
  const emitted = new Set<string>();
  // Edges repeat whenever screens share an ancestor path, so they are
  // deduplicated among themselves. Node declarations are not: deduplicating
  // whole lines is how structural syntax gets silently dropped.
  const edges = new Set<string>();
  const truncated = screens.length > maxNodes;
  const shown = truncated ? screens.slice(0, maxNodes) : screens;

  lines.push(`  root[${label('/')}]`);
  emitted.add('/');
  const ids = new Map<string, string>([['/', 'root']]);
  const usedIds = new Set<string>(['root', 'more']);
  const idFor = (routePath: string): string => {
    const existing = ids.get(routePath);
    if (existing !== undefined) return existing;
    const base = nodeId('r', routePath);
    let id = base;
    let suffix = 2;
    while (usedIds.has(id)) id = `${base}_${suffix++}`;
    usedIds.add(id);
    ids.set(routePath, id);
    return id;
  };

  for (const screen of shown) {
    const segments = screen.path.split('/').filter((part) => part.length > 0);
    let parentPath = '/';

    for (let depth = 0; depth < segments.length; depth += 1) {
      const currentPath = `/${segments.slice(0, depth + 1).join('/')}`;
      if (!emitted.has(currentPath)) {
        emitted.add(currentPath);
        lines.push(`  ${idFor(currentPath)}[${label(segments[depth] as string)}]`);
      }
      const from = idFor(parentPath);
      const to = idFor(currentPath);
      if (from !== to) edges.add(`  ${from} --> ${to}`);
      parentPath = currentPath;
    }
  }

  if (truncated) {
    lines.push(`  more[${label(`… ${screens.length - maxNodes} more screens — see routes.md`)}]`);
    edges.add('  root --> more');
  }

  lines.push(...[...edges].sort());
  return `${lines.join('\n')}\n`;
}

// ── ERD ──────────────────────────────────────────────────────────────────────

/** Mermaid erDiagram from the extracted schema. */
export function renderErd(schema: SchemaResult | undefined, maxNodes: number): string {
  const tables = schema?.entries ?? [];
  if (tables.length === 0) {
    return `${HEADER}\nerDiagram\n  NO_SCHEMA_EXTRACTED {\n    string note\n  }\n`;
  }

  const shown = tables.slice(0, maxNodes);
  const names = new Set(shown.map((table) => table.name));
  // Structural lines are never deduplicated: `}` closes every block and
  // collapsing repeats would leave all but the first table unterminated.
  const lines = [HEADER, 'erDiagram'];
  const relationLines = new Set<string>();

  for (const table of shown) {
    lines.push(`  ${nodeId('t', table.name)} {`);
    // Field count is bounded too: a 60-column table renders as an unreadable box.
    for (const field of table.fields.slice(0, 20)) {
      const type = field.type.replace(/[^A-Za-z0-9_]/g, '_') || 'unknown';
      const key = field.isPrimaryKey === true ? ' PK' : field.isUnique === true ? ' UK' : '';
      lines.push(`    ${type} ${field.name.replace(/[^A-Za-z0-9_]/g, '_')}${key}`);
    }
    // The attribute name must not start with a digit: Mermaid's ER grammar
    // expects an ATTRIBUTE_WORD there and rejects the whole diagram otherwise,
    // so a wide table would silently render as a parse error on GitHub.
    if (table.fields.length > 20) {
      lines.push(`    more fields_not_shown_${table.fields.length - 20}`);
    }
    lines.push('  }');
  }

  // Only draw a line when both ends are on the diagram.
  const drawn = (end: SchemaRelationshipEnd): boolean =>
    end.resolved && names.has(end.table) && shown.some((table) => table.name === end.table && table.workspace === end.workspace);
  const relationships = relationshipsOf(schema as SchemaResult).filter(({ from, to }) => drawn(from) && drawn(to));
  const keysOf = new Set(relationships.filter(({ from }) => from.columns.length > 0).map(({ from, to }) => JSON.stringify([from.workspace, from.table, to.table])));
  let throughJoinTables = 0;
  for (const relationship of relationships) {
    const { from, to, through } = relationship;
    // The association table and its two keys already draw this one.
    if (through !== undefined && [from, to].every((end) => keysOf.has(JSON.stringify([end.workspace, through, end.table])))) {
      throughJoinTables += 1;
      continue;
    }
    relationLines.add(`  ${nodeId('t', from.table)} ${erCardinality(relationship)} ${nodeId('t', to.table)} : ${label(erLabel(relationship))}`);
  }
  if (relationLines.size > 0) {
    lines.push('  %% o| marks a key that is nullable, or whose nullability was not read; || a key that is NOT NULL.');
  }
  if (throughJoinTables > 0) {
    lines.push(`  %% ${throughJoinTables} many-to-many relation(s) are drawn as the two keys of their association table.`);
  }

  // Only relations are deduplicated, and only among themselves.
  lines.push(...[...relationLines].sort());

  if (tables.length > maxNodes) {
    lines.push(`  %% ${tables.length - maxNodes} further tables omitted — see schema.md`);
  }
  return `${lines.join('\n')}\n`;
}

/**
 * Mermaid's cardinality tokens. Only the parent end can be mandatory, and only
 * when the key was read as NOT NULL; the child end always allows none, because
 * no key obliges a parent to have children. A dotted line is a relation that
 * could belong to more than one key.
 */
function erCardinality({ cardinality, nullable, ambiguous }: SchemaRelationship): string {
  const from = cardinality === 'one-to-one' ? '|o' : '}o';
  const to = cardinality === undefined || cardinality === 'many-to-many' ? 'o{' : nullable === false ? '||' : 'o|';
  return `${from}${ambiguous === undefined ? '--' : '..'}${to}`;
}

/** `author / books`: the property on the key's own table first. */
function propertyNames(table: string, declarations: SchemaRelationship['declarations']): string {
  const own = declarations.filter((item) => item.table === table);
  const others = declarations.filter((item) => item.table !== table);
  return [...new Set([...own, ...others].map(({ field }) => field))].join(' / ');
}

/** The key's columns; for a relation with no key read, the properties that declare it. */
function erLabel({ from, declarations, cardinality, ambiguous }: SchemaRelationship): string {
  const name = from.columns.length > 0 ? from.columns.join(', ') : propertyNames(from.table, declarations);
  if (ambiguous !== undefined) return `${name} - ambiguous`;
  return cardinality === undefined ? `${name} - cardinality not read` : name;
}

// ── integrations ─────────────────────────────────────────────────────────────

/** External package names that identify a third-party service. */
const SERVICE_BY_PACKAGE: Readonly<Record<string, string>> = Object.freeze({
  stripe: 'Stripe',
  '@stripe/stripe-js': 'Stripe',
  twilio: 'Twilio',
  '@sendgrid/mail': 'SendGrid',
  nodemailer: 'SMTP mail',
  '@aws-sdk/client-s3': 'AWS S3',
  '@aws-sdk/client-ses': 'AWS SES',
  'aws-sdk': 'AWS',
  firebase: 'Firebase',
  'firebase-admin': 'Firebase',
  '@supabase/supabase-js': 'Supabase',
  '@sentry/node': 'Sentry',
  '@sentry/nextjs': 'Sentry',
  algoliasearch: 'Algolia',
  '@elastic/elasticsearch': 'Elasticsearch',
  openai: 'OpenAI',
  '@anthropic-ai/sdk': 'Anthropic',
  '@langchain/mongodb': 'LangChain',
  razorpay: 'Razorpay',
  amqplib: 'RabbitMQ',
  ioredis: 'Redis',
  redis: 'Redis',
  mongoose: 'MongoDB',
  pg: 'PostgreSQL',
  '@prisma/client': 'PostgreSQL (Prisma)',
  axios: 'HTTP (axios)',
  'node-fetch': 'HTTP (fetch)',
});

/** Env var prefixes that name a service even when no SDK is imported. */
const SERVICE_BY_ENV_PREFIX: readonly (readonly [RegExp, string])[] = Object.freeze([
  [/^STRIPE_/, 'Stripe'],
  [/^TWILIO_/, 'Twilio'],
  [/^SENDGRID_/, 'SendGrid'],
  [/^AWS_/, 'AWS'],
  [/^FIREBASE_/, 'Firebase'],
  [/^SUPABASE_/, 'Supabase'],
  [/^SENTRY_/, 'Sentry'],
  [/^RAZORPAY_/, 'Razorpay'],
  [/^SMTP_/, 'SMTP mail'],
  [/^GOOGLE_MAPS?_/, 'Google Maps'],
  [/^ZOHO_/, 'Zoho'],
  [/^OPENAI_/, 'OpenAI'],
  [/^ANTHROPIC_/, 'Anthropic'],
]);

/**
 * External services this system talks to.
 *
 * Derived from two independent signals — an imported SDK, and an environment
 * variable named after a provider. Each edge records which signal produced it,
 * so a reader can tell a proven dependency from a strong hint.
 */
export function renderIntegrations(args: {
  deps: DepsResult | undefined;
  config: ConfigResult | undefined;
  projectName: string;
}): string {
  const services = new Map<string, Set<string>>();

  const add = (service: string, evidence: string): void => {
    const bucket = services.get(service) ?? new Set<string>();
    bucket.add(evidence);
    services.set(service, bucket);
  };

  const externals = new Set<string>();
  for (const entry of args.deps?.entries ?? []) {
    for (const external of entry.externals) externals.add(external);
  }
  for (const packageName of [...externals].sort()) {
    const service = SERVICE_BY_PACKAGE[packageName];
    if (service !== undefined) add(service, `imports ${packageName}`);
  }

  for (const entry of args.config?.entries ?? []) {
    for (const [pattern, service] of SERVICE_BY_ENV_PREFIX) {
      if (pattern.test(entry.name)) add(service, `env ${entry.name}`);
    }
  }

  if (services.size === 0) {
    return `${HEADER}\ngraph LR\n  empty[${label('No external services were identified')}]\n`;
  }

  const app = nodeId('svc', args.projectName);
  const lines = [HEADER, 'graph LR', `  ${app}[${label(args.projectName)}]`];

  for (const service of [...services.keys()].sort()) {
    const evidence = [...(services.get(service) ?? [])].sort();
    lines.push(`  ${nodeId('ext', service)}[${label(service)}]`);
    lines.push(`  ${app} --> |${label(evidence[0] as string)}| ${nodeId('ext', service)}`);
  }

  return `${lines.join('\n')}\n`;
}

/** Modules and their imports, for callers that need the raw shape. */
export type { ModuleEntry };

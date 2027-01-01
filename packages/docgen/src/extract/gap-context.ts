import path from 'node:path';
import { maskCredentials } from '../detect/inventory-manifests.js';
import { redactSecrets } from '../privacy/redact.js';
import type { ExtractResult, Gap } from '../types/core.js';
import type { EndpointEntry } from '../types/entries.js';
import { readRepoText } from '../util/repo-files.js';
import { compareStrings } from '../util/sort.js';

/**
 * Adds to a gap what can be read off its kind and its location: the framework,
 * the source line, and the entries declared there. A reader that knows more
 * says so itself, and what it said is kept.
 */
const FRAMEWORKS: Readonly<Record<string, string>> = {
  aspnet: 'aspnet-core', efcore: 'efcore', hangfire: 'hangfire', quartz: 'quartz',
  spring: 'spring', jpa: 'jpa', jaxrs: 'jax-rs', micronaut: 'micronaut', ktor: 'ktor',
  symfony: 'symfony', doctrine: 'doctrine', laravel: 'laravel', rails: 'rails',
  flask: 'flask', fastapi: 'fastapi', drf: 'django-rest-framework', django: 'django', urlconf: 'django', channels: 'django-channels',
  sqlalchemy: 'sqlalchemy', celery: 'celery', rq: 'rq', apscheduler: 'apscheduler',
  nest: 'nestjs', trpc: 'trpc', fastify: 'fastify', mikro: 'mikro-orm', drizzle: 'drizzle', knex: 'knex', kysely: 'kysely', next: 'nextjs',
  go: 'go', gorm: 'gorm', ent: 'ent', grpc: 'grpc', graphql: 'graphql',
};

const MAX_EXPRESSION = 200;

export async function withGapContext<T extends ExtractResult>(root: string, result: T): Promise<T> {
  // A line of configuration can hold a value that must not be repeated anywhere.
  if (result.gaps.length === 0 || result.extractor === 'config') return result;
  const declared = new Map<string, string[]>();
  if (result.extractor === 'endpoints') {
    for (const entry of result.entries as readonly EndpointEntry[]) {
      const at = `${entry.source.file}:${entry.source.line ?? 0}`;
      declared.set(at, [...(declared.get(at) ?? []), `${entry.method} ${entry.path}`]);
    }
  }
  const lines = new Map<string, readonly string[] | undefined>();
  const lineAt = async (file: string, line: number): Promise<string | undefined> => {
    if (!lines.has(file)) lines.set(file, await readRepoText(path.join(root, file)).then((text) => text.split(/\r?\n/), () => undefined));
    const text = lines.get(file)?.[line - 1]?.replace(/\s+/g, ' ').trim();
    if (text === undefined || text === '') return undefined;
    const safe = maskCredentials(redactSecrets(text).text);
    return safe.length > MAX_EXPRESSION ? `${safe.slice(0, MAX_EXPRESSION - 1)}…` : safe;
  };
  const gaps: Gap[] = [];
  for (const gap of result.gaps) {
    const framework = gap.framework ?? FRAMEWORKS[gap.kind.split('-')[0] as string];
    const { file, line } = gap.source ?? {};
    const expression = gap.expression ?? (file === undefined || line === undefined ? undefined : await lineAt(file, line));
    const affects = gap.affects ?? (line === undefined ? undefined : declared.get(`${file ?? ''}:${line}`));
    gaps.push({
      ...gap,
      ...(framework === undefined ? {} : { framework }),
      ...(expression === undefined ? {} : { expression }),
      ...(affects === undefined ? {} : { affects: [...new Set(affects)].sort(compareStrings) }),
      // Entries that were still written although part of them could not be read.
      ...(gap.certainty !== undefined || affects === undefined ? {} : { certainty: 'low' as const }),
    });
  }
  return { ...result, gaps };
}

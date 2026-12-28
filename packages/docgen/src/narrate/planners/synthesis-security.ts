import { openAccess } from '../../analysis/access.js';
import type { EndpointEntry } from '../../types/entries.js';
import { toPosix } from '../../util/paths.js';
import { compareStrings } from '../../util/sort.js';
import type { EvidenceRequest, PlanContext, UnitSpec } from '../types.js';
import { findFiles, isTestFile, unitSlug } from './shared.js';
import {
  capEvidence,
  factBlock,
  findEntrypoints,
  isCodeFile,
  joinFacts,
  maxFilesPerUnit,
  whole,
} from './synthesis-shared.js';

/**
 * Security and access: how callers are identified and what is guarded.
 *
 * The one thing a model must not decide here is which endpoints are protected.
 * That is a fact the static lane already holds, so it is printed as a table and
 * the model is told to take it from there.
 */

const MAX_TABLE_ROWS = 80;
const MAX_GUARD_FILES = 10;

export async function planSecurityUnit(context: PlanContext): Promise<UnitSpec | undefined> {
  const endpoints = context.bundle.endpoints?.entries ?? [];
  const routes = context.bundle.routes?.entries ?? [];
  if (endpoints.length === 0 && routes.length === 0) return undefined;

  const guardNames = [
    ...new Set([
      ...endpoints.flatMap((entry) => entry.middleware),
      ...routes.flatMap((route) => route.guards.map((guard) => guard.name)),
    ]),
  ].sort(compareStrings);

  const evidence: EvidenceRequest[] = [];
  // Where a guard is declared against a screen, the declaration is evidence in itself.
  for (const route of routes) {
    for (const guard of route.guards) {
      evidence.push({
        file: toPosix(guard.source.file),
        ...(guard.source.line === undefined ? {} : { lines: [guard.source.line] }),
      });
    }
  }
  const fromGraph = guardDefinitions(context, guardNames);
  evidence.push(...fromGraph.filter((request) => !isTestFile(request.file)));
  if (fromGraph.length === 0) {
    const conventional = await findFiles(
      context,
      ['**/auth.*', '**/auth[-_.]*.*', '**/authentication*.*', '**/authori[sz]*.*', '**/*guard*.*', '**/middleware/**', '**/middlewares/**', '**/security/**', '**/policies/**'],
      { limit: 60, deep: 8 },
    );
    evidence.push(...whole(conventional.filter(isCodeFile).slice(0, MAX_GUARD_FILES)));
  }
  const configFiles = await findFiles(
    context,
    [
      '**/security*.{java,kt,py,ts,js,php,rb,cs}',
      '**/Security*.{java,kt,cs}',
      'config/initializers/devise.rb',
      'config/auth.php',
      '**/settings.py',
    ],
    { limit: 4, deep: 8 },
  );
  evidence.push(...whole(configFiles));
  evidence.push(...whole(await findEntrypoints(context, 2)));

  const secrets = (context.bundle.config?.entries ?? [])
    .filter((entry) => entry.isSecretLike)
    .map((entry) => entry.name);

  return {
    id: 'security',
    slug: unitSlug('security'),
    page: 'security',
    title: 'Security and access',
    order: 0,
    task:
      'Describe how this codebase identifies callers and restricts what they may do, from the ' +
      'guard, middleware and configuration code shown. Which endpoints declare a guard is already ' +
      'established in the facts below: use that table and do not infer protection from a route name.',
    sections: [
      {
        id: 'authentication',
        heading: 'Authentication',
        about:
          'How a caller proves identity: where credentials, tokens or sessions are read and checked, ' +
          'and what happens when the check fails. Only what the excerpts show.',
      },
      {
        id: 'authorisation',
        heading: 'Authorisation',
        about:
          'How roles, permissions or ownership are enforced once a caller is identified. If no such ' +
          'check is visible, say nothing here and raise an unknown asking whether one exists.',
      },
      {
        id: 'protected-and-public',
        heading: 'Protected and public endpoints',
        about:
          'Which groups of endpoints declare a guard and which do not, taken from the facts table and ' +
          'cited to the route declarations shown. Do not call an endpoint protected unless the table ' +
          'lists a guard for it. Whether an unguarded endpoint is meant to be public is a question.',
      },
      {
        id: 'secrets-and-config',
        heading: 'Secrets and configuration',
        about:
          'How secrets reach the application: the environment variable names read in the excerpts and ' +
          'where. Names only; never a value.',
      },
      {
        id: 'other-controls',
        heading: 'Other controls',
        about:
          'Rate limiting, CORS, CSRF protection, security headers or input-validation middleware that ' +
          'is actually registered in the excerpts. Omit any that are not visible.',
      },
    ],
    facts: joinFacts([
      guardTable(context, endpoints),
      factBlock(
        'Guard and middleware names declared on routes',
        guardNames.map((name) => `- \`${name}\``),
      ),
      factBlock(
        'Environment variables flagged as secret-shaped (names only)',
        [...new Set(secrets)].sort(compareStrings).map((name) => `- \`${name}\``),
      ),
    ]),
    evidence: capEvidence(evidence, maxFilesPerUnit(context)),
  };
}

/**
 * Definitions of the named guards, located through symbol nodes.
 *
 * Only available when the graph was built with symbols. The unit's identity
 * does not depend on this: without symbols the planner falls back to
 * conventional paths and plans the same sections.
 */
function guardDefinitions(context: PlanContext, guardNames: readonly string[]): readonly EvidenceRequest[] {
  const wanted = new Set(guardNames.flatMap(identifiersOf));
  if (wanted.size === 0) return [];

  const requests: EvidenceRequest[] = [];
  const files = new Set<string>();
  const symbols = context.graph.nodes
    .filter((node) => node.kind === 'symbol' && node.provenance.origin === 'extracted' && wanted.has(node.label))
    .sort((a, b) => compareStrings(a.id, b.id));
  for (const node of symbols) {
    const ref = node.provenance.evidence[0];
    if (ref === undefined) continue;
    const file = toPosix(ref.file);
    if (!files.has(file) && files.size >= MAX_GUARD_FILES) continue;
    files.add(file);
    requests.push({ file, ...(ref.line === undefined ? {} : { lines: [ref.line] }) });
  }
  return requests;
}

/**
 * The identifiers a guard expression names.
 *
 * `users.AuthMiddleware(false)` is declared as `AuthMiddleware`;
 * `token_auth.login_required` as `login_required`.
 */
function identifiersOf(guard: string): readonly string[] {
  const head = guard.split('(')[0] ?? guard;
  const last = head.split('.').pop()?.trim() ?? '';
  return /^[A-Za-z_$][\w$]*$/.test(last) ? [last] : [];
}

function guardTable(context: PlanContext, endpoints: readonly EndpointEntry[]): string {
  if (endpoints.length === 0) return '';

  const groupOf = new Map<string, string>();
  for (const surface of context.surfaces) {
    if (surface.kind !== 'endpoint-group') continue;
    for (const id of surface.endpoints) groupOf.set(id, surface.title);
  }
  const rows = [...endpoints]
    .map((entry) => ({ entry, group: groupOf.get(entry.id) ?? '(ungrouped)' }))
    .sort(
      (a, b) =>
        compareStrings(a.group, b.group) ||
        compareStrings(a.entry.path, b.entry.path) ||
        compareStrings(a.entry.method, b.entry.method) ||
        compareStrings(a.entry.id, b.entry.id),
    );

  const unguarded = rows.filter((row) => row.entry.middleware.length === 0);
  const shown = rows.slice(0, MAX_TABLE_ROWS);
  const lines = [
    '**Guards declared per endpoint (read from the route declarations by static analysis)**',
    '',
    '| Group | Endpoint | Declared guards |',
    '| --- | --- | --- |',
    ...shown.map(
      (row) =>
        `| ${row.group} | \`${row.entry.method} ${row.entry.path}\` | ${
          row.entry.middleware.length === 0 ? openAccess(row.entry) ?? 'none declared' : row.entry.middleware.map((name) => `\`${name}\``).join(', ')
        } |`,
    ),
  ];
  if (rows.length > shown.length) lines.push('', `_… and ${rows.length - shown.length} more endpoint(s) not shown._`);
  lines.push(
    '',
    `A guard is declared on ${rows.length - unguarded.length} of ${rows.length} endpoint(s); ` +
      `${unguarded.length} ${unguarded.some((row) => openAccess(row.entry) !== undefined) ? 'have none established (the table says where that is unresolved or optional)' : 'declare none'}. A guard applied globally, outside the route declaration, ` +
      'would not appear in this table.',
  );

  if (unguarded.length > 0) {
    const listed = unguarded.slice(0, MAX_TABLE_ROWS);
    lines.push(
      '',
      unguarded.some((row) => openAccess(row.entry) !== undefined) ? '**Endpoints with no guard established on the route**' : '**Endpoints with no guard declared on the route**',
      '',
      ...listed.map((row) => {
        const open = openAccess(row.entry);
        return `- \`${row.entry.method} ${row.entry.path}\`${open === undefined ? '' : `: ${open}`}`;
      }),
    );
    if (unguarded.length > listed.length) lines.push(`- … and ${unguarded.length - listed.length} more`);
  }
  return `${lines.join('\n')}\n`;
}

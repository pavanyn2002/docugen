import type { EndpointDependency, EndpointEntry } from '../../types/entries.js';
import { cell, code as rawCode, section, sourceLink, table } from '../markdown.js';

/**
 * Who may call an endpoint, for the API page. Only readers that classify
 * dependencies set `EndpointEntry.access` (FastAPI); for the others these
 * functions print exactly what the page printed before.
 */

/** Code in a table cell: a `|` in it would end the cell. */
const code = (value: string): string => cell(rawCode(value));

const names = (items: readonly { readonly name: string }[]): string => [...new Set(items.map((item) => item.name))].map(code).join(', ');

/** The guards in a Middleware cell. Nothing found is `—`; something that could not be read never is. */
export function guardLabels(entry: EndpointEntry, guards: readonly string[]): readonly string[] {
  const unresolved = new Set((entry.access?.dependencies ?? []).filter((item) => item.kind === 'unresolved').map((item) => item.name));
  return guards.map((name) => `${code(name)}${unresolved.has(name) ? ' _(purpose unresolved)_' : ''}`);
}

/** What a cell says when no guard is listed for the endpoint, or undefined when there is nothing to add. */
export function accessNote(entry: EndpointEntry): string | undefined {
  const access = entry.access;
  if (access === undefined || access.status === 'none-found' || access.status === 'guarded') return undefined;
  if (access.status === 'optional') return `_optional authentication_ (${names(access.dependencies.filter((item) => item.optional === true))})`;
  const behind = access.dependencies.filter((item) => item.kind === 'unresolved' || item.via === 'class');
  // Marked guards already carry the reason.
  if (behind.length > 0 && behind.every((item) => entry.middleware.includes(item.name))) return '_authentication unresolved_';
  return `_authentication unresolved_${behind.length === 0 ? '' : ` (${names(behind)})`}`;
}

/** The dependencies behind the guards: what the code of each one shows, and where. */
export function renderAccess(entries: readonly EndpointEntry[], outDir: string): string {
  const read = entries.filter((entry) => entry.access !== undefined);
  if (read.length === 0) return '';
  const rows = new Map<string, { readonly item: EndpointDependency; endpoints: number }>();
  for (const entry of read) {
    for (const item of entry.access?.dependencies ?? []) {
      const key = JSON.stringify([item.name, item.via === 'class', item.kind, item.scopes ?? [], item.definition ?? item.source]);
      const row = rows.get(key) ?? { item, endpoints: 0 };
      row.endpoints += 1;
      rows.set(key, row);
    }
  }
  const count = (status: string): number => read.filter((entry) => entry.access?.status === status).length;
  const unresolved = count('unresolved');
  const optional = count('optional');
  const lines = [
    'What the code of each dependency shows. A dependency counts as a guard only when it is seen to turn callers away;',
    'its name is not evidence. `—` in the Middleware column means that no guard was found, not that the endpoint is public:',
    'a check inside the handler, an ASGI middleware or a proxy would not be seen here.',
    '',
    `Guard established: ${count('guarded')} of ${read.length} endpoints` +
      `${optional > 0 ? `; authentication read but not required: ${optional}` : ''}` +
      `${unresolved > 0 ? `; **authentication status unresolved: ${unresolved}**` : ''}; no guard found in the code: ${count('none-found')}.`,
    '',
  ];
  if (rows.size > 0) {
    type Row = { readonly item: EndpointDependency; readonly endpoints: number };
    lines.push(table(
      [
        { header: 'Dependency', render: ({ item }: Row) => code(item.name) },
        { header: 'Established as', render: ({ item }: Row) => established(item) },
        { header: 'Endpoints', render: ({ endpoints }: Row) => String(endpoints) },
        { header: 'Evidence', render: ({ item }: Row) => evidence(item, outDir) },
        { header: 'Defined in', render: ({ item }: Row) => (item.definition === undefined ? '—' : sourceLink(item.definition, outDir)) },
      ],
      [...rows].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)).map(([, row]) => row),
    ));
  }
  return section('Authentication and authorization', lines.join('\n'));
}

function established(item: EndpointDependency): string {
  const scopes = item.scopes === undefined ? '' : `; scopes ${item.scopes.map(code).join(', ')}`;
  const kind = item.kind === 'ordinary' ? 'not an access check'
    : item.kind === 'unresolved' ? '**unresolved**'
    : item.kind === 'authorization' ? `authorization (${(item.checks ?? []).join(', ')})`
    : item.optional === true ? 'optional authentication (anonymous callers pass)' : 'authentication';
  return `${kind}${scopes}${item.via === 'class' ? '; declared on the handler\'s class, injection not established' : ''}`;
}

function evidence(item: EndpointDependency, outDir: string): string {
  if (item.reason !== undefined) return cell(item.reason);
  const shown = (item.evidence ?? []).slice(0, 3).map((fact) => `${cell(fact.text)} (${sourceLink(fact.source, outDir)})`);
  return shown.length === 0 ? '—' : shown.join('; ');
}

import type { EndpointEntry } from '../types/entries.js';

/**
 * What to say about an endpoint for which no guard is listed, when a reader
 * found that something bears on access: `undefined` when nothing did. Used by
 * every place that would otherwise print "no guard", so that an endpoint whose
 * dependencies could not be read is never described as having none.
 */
export function openAccess(entry: Pick<EndpointEntry, 'access'>): string | undefined {
  const access = entry.access;
  if (access?.status === 'optional') {
    return `authentication is read but not required (${access.dependencies.filter((item) => item.optional === true).map((item) => item.name).join(', ')})`;
  }
  if (access?.status !== 'unresolved') return undefined;
  const behind = access.dependencies.filter((item) => item.kind === 'unresolved' || item.via === 'class').map((item) => item.name);
  return `authentication status unresolved${behind.length === 0 ? '' : ` (${[...new Set(behind)].join(', ')} could not be established)`}`;
}

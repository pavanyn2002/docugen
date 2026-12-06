import path from 'node:path';
import type { Gap } from '../../../types/core.js';
import type { EndpointEntry } from '../../../types/entries.js';
import { compareStrings } from '../../../util/sort.js';
import type { Coverage } from './security-match.js';
import { combineOr, matcherCovers } from './security-match.js';
import type { Matcher, Rule, SecurityChain } from './spring-security.js';

/**
 * Apply Spring Security chains to endpoints, the way Spring does: the first
 * chain whose `securityMatcher` matches the request handles it, and inside it
 * the first rule whose matcher matches decides. The decision becomes a
 * middleware label, `spring-security: hasRole('ADMIN')`.
 *
 * Where the answer depends on more than the endpoint's template (a rule names
 * one id of `/orders/{id}`, or one method of an `ALL` mapping), the partial
 * rule is listed with what it covers and evaluation continues. A rule docgen
 * could not evaluate is named in a caveat on every decision after it. An
 * endpoint no rule matches gets no label: with `authorizeRequests` Spring lets
 * such a request through, and with `authorizeHttpRequests` /
 * `authorizeExchange` the outcome depends on the Spring Security version, so a
 * gap says so.
 */

export interface ModuleScope {
  /** The build module (directory of the nearest build file) a source file belongs to. */
  moduleOf(file: string): string;
  /** True when code in module `from` runs with module `to` on its classpath (itself included). */
  reaches(from: string, to: string): boolean;
}

export interface ApplyResult {
  readonly entries: readonly EndpointEntry[];
  readonly gaps: readonly Gap[];
}

const MAX_EXAMPLES = 5;

export function applySecurity(entries: readonly EndpointEntry[], chains: readonly SecurityChain[], modules: ModuleScope): ApplyResult {
  if (chains.length === 0) return { entries, gaps: [] };
  const ordered = chains
    .map((chain, index) => ({ chain, index, module: modules.moduleOf(chain.file) }))
    .sort(
      (a, b) =>
        (a.chain.order ?? Number.POSITIVE_INFINITY) - (b.chain.order ?? Number.POSITIVE_INFINITY) ||
        Number(a.chain.securityMatchers === undefined) - Number(b.chain.securityMatchers === undefined) ||
        compareStrings(a.chain.file, b.chain.file) ||
        a.index - b.index,
    );
  const unmatched = new Map<SecurityChain, string[]>();

  const out = entries.map((entry) => {
    if (entry.method === 'EVENT' || entry.protocol === 'graphql' || entry.protocol === 'trpc') return entry;
    const module = modules.moduleOf(entry.source.file);
    const labels: string[] = [];
    for (const { chain, module: chainModule } of ordered) {
      if (!modules.reaches(module, chainModule)) continue;
      const scope = chainCoverage(chain, entry);
      if (scope === 'none') continue;
      const suffix = [
        ...(scope === 'all' ? [] : [`for ${describeMatchers(chain.securityMatchers)}`]),
        ...(chain.condition === undefined ? [] : [`when ${chain.condition}`]),
      ];
      const decision = decide(chain.rules, entry);
      const tail = suffix.length === 0 ? '' : ` [${suffix.join('; ')}]`;
      labels.push(...decision.labels.map((label) => `${label}${tail}`));
      if (decision.unmatched && chain.rules.some((rule) => rule.style !== 'authorizeRequests')) {
        unmatched.set(chain, [...(unmatched.get(chain) ?? []), `${entry.method} ${entry.path}`]);
      }
      if (scope === 'all' && chain.condition === undefined) break;
    }
    return labels.length === 0 ? entry : { ...entry, middleware: [...entry.middleware, ...labels] };
  });

  const gaps: Gap[] = [];
  for (const [chain, examples] of unmatched) {
    gaps.push({
      extractor: 'endpoints',
      kind: 'spring-security-no-matching-rule',
      message:
        `${examples.length} endpoint(s) match no authorization rule of the security chain '${chain.name}' ` +
        `(${examples.slice(0, MAX_EXAMPLES).join(', ')}${examples.length > MAX_EXAMPLES ? ', ...' : ''}). ` +
        'Spring Security 6 denies such requests; 5.x let them through. The version in use is not read, so they carry no label from this chain.',
      source: { file: chain.file, line: chain.line },
    });
  }
  return { entries: out, gaps };
}

function chainCoverage(chain: SecurityChain, entry: EndpointEntry): Coverage {
  if (chain.securityMatchers === undefined) return 'all';
  if (chain.securityMatchers === 'unreadable') return 'some';
  return anyMatcher(chain.securityMatchers, entry);
}

function anyMatcher(matchers: readonly Matcher[], entry: EndpointEntry): Coverage {
  let coverage: Coverage = 'none';
  for (const matcher of matchers) {
    coverage = combineOr(coverage, matcherCovers(matcher, entry.method, entry.path));
    if (coverage === 'all') break;
  }
  return coverage;
}

interface Decision {
  readonly labels: readonly string[];
  /** True when the chain has rules and none decided the endpoint. */
  readonly unmatched: boolean;
}

function decide(rules: readonly Rule[], entry: EndpointEntry): Decision {
  if (rules.length === 0) return { labels: [], unmatched: false };
  const labels: string[] = [];
  const caveats: string[] = [];
  for (const rule of rules) {
    if (rule.matchers === 'unreadable') {
      caveats.push(`${path.posix.basename(rule.file)}:${rule.line}`);
      continue;
    }
    const coverage = rule.matchers === 'any' ? 'all' : anyMatcher(rule.matchers, entry);
    if (coverage === 'none') continue;
    if (coverage === 'some') {
      labels.push(`spring-security: ${rule.access} (only ${describeMatchers(rule.matchers as readonly Matcher[])})`);
      continue;
    }
    const caveat = caveats.length === 0 ? '' : ` (unless the rule at ${caveats.join(', ')} matches first)`;
    labels.push(`spring-security: ${rule.access}${caveat}`);
    return { labels, unmatched: false };
  }
  return { labels, unmatched: true };
}

function describeMatchers(matchers: readonly Matcher[] | 'unreadable' | undefined): string {
  if (matchers === undefined) return 'every request';
  if (matchers === 'unreadable') return 'requests its unreadable securityMatcher selects';
  return matchers
    .map((matcher) => `${matcher.method === undefined ? '' : `${matcher.method} `}${matcher.patterns.join(', ')}`)
    .join('; ');
}

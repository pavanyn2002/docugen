import YAML from 'yaml';
import type { Gap } from '../../types/core.js';
import type { HttpMethod } from '../../types/entries.js';
import { resolveParameters } from './symfony-config.js';
import type { ConfigReader } from './symfony-config.js';

/**
 * `config/packages/security.yaml`: which firewall a path falls under, and the
 * first `access_control` rule that matches it.
 *
 * Both are first-match-wins lists of PCRE patterns tested against the path
 * (`preg_match('{'.$path.'}', $pathInfo)`, so a pattern is unanchored unless it
 * starts with `^`). A firewall with `security: false` disables security for
 * its paths, and access_control is only enforced inside a firewall. A rule or
 * firewall that also depends on the host, IP, port, request attributes or a
 * custom request matcher may or may not match a given request; it is shown
 * with that condition and the search continues, so the label never claims
 * more than the configuration proves.
 */

interface Firewall {
  readonly name: string;
  /** Undefined: matches every path. */
  readonly pattern?: RegExp;
  /** Set when the firewall's match depends on more than the path, or its pattern did not compile. */
  readonly condition?: string;
  readonly methods: readonly string[];
  readonly disabled: boolean;
}

interface AccessRule {
  readonly pattern?: RegExp;
  readonly label: string;
  readonly methods: readonly string[];
  readonly condition?: string;
  readonly line: number;
}

export interface SecurityConfig {
  readonly file: string;
  readonly firewalls: readonly Firewall[];
  readonly rules: readonly AccessRule[];
}

const CONDITION_KEYS = ['host', 'ip', 'ips', 'port', 'attributes', 'route', 'request_matcher'];

export function readSecurityConfig(
  file: string,
  text: string,
  reader: Pick<ConfigReader, 'parameter'>,
): { config?: SecurityConfig; gaps: readonly Gap[] } {
  const gaps: Gap[] = [];
  const lineCounter = new YAML.LineCounter();
  let document: YAML.Document.Parsed;
  try {
    document = YAML.parseDocument(text.replace(/\r\n/g, '\n'), { lineCounter });
  } catch {
    document = YAML.parseDocument('');
  }
  if (document.errors.length > 0) {
    gaps.push({
      extractor: 'endpoints',
      kind: 'symfony-security-config-not-read',
      message: `${file} is not valid YAML, so firewalls and access_control rules are not applied to the routes.`,
      source: { file },
    });
    return { gaps };
  }
  const security = document.get('security', true);
  if (!YAML.isMap(security)) return { gaps };

  const pattern = (written: unknown, line: number, what: string): { regex?: RegExp; failed: boolean } => {
    if (written === undefined || written === null) return { failed: false };
    const resolved = typeof written === 'string' ? resolveParameters(written, reader) : undefined;
    try {
      if (resolved === undefined) throw new Error('unresolved');
      return { regex: new RegExp(resolved), failed: false };
    } catch {
      gaps.push({
        extractor: 'endpoints',
        kind: 'symfony-access-control-unresolved',
        message: `The ${what} pattern ${String(written)} could not be read as a regular expression, so where it applies is not known.`,
        source: { file, line },
      });
      return { failed: true };
    }
  };
  const lineOf = (node: unknown): number => {
    const range = (node as { range?: [number, number, number] } | null)?.range;
    return range === undefined || range === null ? 1 : lineCounter.linePos(range[0]).line;
  };

  const firewalls: Firewall[] = [];
  const firewallsNode = security.get('firewalls', true);
  if (YAML.isMap(firewallsNode)) {
    for (const pair of firewallsNode.items) {
      if (!YAML.isScalar(pair.key) || !YAML.isMap(pair.value)) continue;
      const body = pair.value.toJSON() as Record<string, unknown>;
      const line = lineOf(pair.key);
      const compiled = pattern(body['pattern'], line, `firewall ${String(pair.key.value)}`);
      const conditions = CONDITION_KEYS.filter((key) => body[key] !== undefined).map((key) => `${key}: ${describe(body[key])}`);
      if (compiled.failed) conditions.push('an unreadable pattern');
      firewalls.push({
        name: String(pair.key.value),
        ...(compiled.regex === undefined ? {} : { pattern: compiled.regex }),
        ...(conditions.length === 0 ? {} : { condition: conditions.join(', ') }),
        methods: methodList(body['methods']),
        disabled: body['security'] === false,
      });
    }
  }

  const rules: AccessRule[] = [];
  const rulesNode = security.get('access_control', true);
  if (YAML.isSeq(rulesNode)) {
    for (const item of rulesNode.items) {
      if (!YAML.isMap(item)) continue;
      const body = item.toJSON() as Record<string, unknown>;
      const line = lineOf(item);
      const compiled = pattern(body['path'], line, 'access_control');
      const conditions = CONDITION_KEYS.filter((key) => body[key] !== undefined).map((key) => `${key}: ${describe(body[key])}`);
      if (compiled.failed) conditions.push('an unreadable path');
      const roles = [body['roles'], body['role']].flatMap((value) => (Array.isArray(value) ? value : value === undefined || value === null ? [] : [value])).map(String);
      const allowIf = typeof body['allow_if'] === 'string' ? body['allow_if'] : undefined;
      const parts = [...(roles.length === 0 ? [] : [roles.join(', ')]), ...(allowIf === undefined ? [] : [`allow_if ${allowIf}`])];
      rules.push({
        ...(compiled.regex === undefined ? {} : { pattern: compiled.regex }),
        label: `symfony-security: ${parts.length === 0 ? 'no role required' : parts.join(', ')}`,
        methods: methodList(body['methods']),
        ...(conditions.length === 0 ? {} : { condition: conditions.join(', ') }),
        line,
      });
    }
  }
  return { config: { file, firewalls, rules }, gaps };
}

function describe(value: unknown): string {
  return Array.isArray(value) ? value.map(String).join(', ') : typeof value === 'object' && value !== null ? JSON.stringify(value) : String(value);
}

function methodList(value: unknown): readonly string[] {
  if (typeof value === 'string') return value.split(/[|,]/).map((method) => method.trim().toUpperCase()).filter((method) => method.length > 0);
  if (Array.isArray(value)) return value.map((method) => String(method).toUpperCase());
  return [];
}

/** The security labels for one concrete path and method. */
export function securityLabels(config: SecurityConfig, method: HttpMethod, path: string): readonly string[] {
  const labels: string[] = [];
  const uncertain: string[] = [];
  let firewall: Firewall | undefined;
  for (const candidate of config.firewalls) {
    if (candidate.pattern !== undefined && !candidate.pattern.test(path)) continue;
    const methodDependent = candidate.methods.length > 0 && (method === 'ALL' || !candidate.methods.includes(method));
    if (candidate.methods.length > 0 && method !== 'ALL' && !candidate.methods.includes(method)) continue;
    if (candidate.condition !== undefined || methodDependent) {
      uncertain.push(candidate.name);
      continue;
    }
    firewall = candidate;
    break;
  }
  const unless = uncertain.length === 0 ? '' : `, unless firewall ${uncertain.join(' or ')} matches first`;
  if (firewall?.disabled === true) return [`firewall: ${firewall.name} (security disabled${unless})`];
  if (firewall === undefined && uncertain.length === 0 && config.firewalls.length > 0) {
    return ['firewall: none (access_control not enforced)'];
  }

  for (const rule of config.rules) {
    if (rule.pattern !== undefined && !rule.pattern.test(path)) continue;
    if (rule.methods.length > 0 && method !== 'ALL' && !rule.methods.includes(method)) continue;
    const qualifiers = [
      ...(rule.methods.length > 0 && method === 'ALL' ? [`for ${rule.methods.join(', ')}`] : []),
      ...(rule.condition === undefined ? [] : [`if ${rule.condition}`]),
    ];
    if (qualifiers.length > 0) {
      labels.push(`${rule.label} (${qualifiers.join('; ')})`);
      continue;
    }
    labels.push(rule.label);
    break;
  }
  return labels;
}

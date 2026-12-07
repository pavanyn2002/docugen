import type { PathMatch } from './types.js';
import { templateRegex } from './paths.js';

/**
 * Traefik router rules: `Host(\`a\`) && (PathPrefix(\`/api\`) || Path(\`/x\`))`.
 *
 * The rule is parsed into an expression tree and expanded into alternatives,
 * each one path match with its methods and hosts. Matchers that narrow a route
 * by something other than host, path or method (`Headers`, `Query`,
 * `ClientIP`), and any negated path or method, make the rule unreadable: the
 * route would then apply to only some requests, which docgen cannot place.
 */

export interface RuleAlternative {
  readonly match: PathMatch;
  readonly methods?: readonly string[];
  readonly hosts?: readonly string[];
}

export type RuleRead = { readonly alternatives: readonly RuleAlternative[] } | { readonly error: string };

type Node =
  | { readonly type: 'call'; readonly name: string; readonly args: readonly string[] }
  | { readonly type: 'not'; readonly operand: Node }
  | { readonly type: 'and' | 'or'; readonly left: Node; readonly right: Node };

interface Literal {
  readonly negated: boolean;
  readonly name: string;
  readonly args: readonly string[];
}

function tokenize(rule: string): readonly string[] {
  const tokens: string[] = [];
  let index = 0;
  while (index < rule.length) {
    const char = rule[index] as string;
    if (/\s/.test(char)) {
      index += 1;
    } else if (rule.startsWith('&&', index) || rule.startsWith('||', index)) {
      tokens.push(rule.slice(index, index + 2));
      index += 2;
    } else if ('(),!'.includes(char)) {
      tokens.push(char);
      index += 1;
    } else if (char === '`' || char === '"' || char === "'") {
      const close = rule.indexOf(char, index + 1);
      if (close < 0) throw new Error('an unterminated string');
      tokens.push(`\u0000${rule.slice(index + 1, close)}`);
      index = close + 1;
    } else {
      let word = '';
      while (index < rule.length && /[A-Za-z0-9_]/.test(rule[index] as string)) word += rule[index++];
      if (word === '') throw new Error(`an unexpected character \`${char}\``);
      tokens.push(word);
    }
  }
  return tokens;
}

function parse(tokens: readonly string[]): Node {
  let position = 0;
  const expect = (token: string): void => {
    if (tokens[position] !== token) throw new Error(`\`${token}\` expected`);
    position += 1;
  };
  const primary = (): Node => {
    const token = tokens[position];
    if (token === '!') {
      position += 1;
      return { type: 'not', operand: primary() };
    }
    if (token === '(') {
      position += 1;
      const inner = or();
      expect(')');
      return inner;
    }
    if (token === undefined || !/^[A-Za-z]/.test(token)) throw new Error('a matcher expected');
    position += 1;
    expect('(');
    const args: string[] = [];
    while (tokens[position] !== ')') {
      const arg = tokens[position];
      if (arg === undefined || !arg.startsWith('\u0000')) throw new Error(`a string argument to ${token} expected`);
      args.push(arg.slice(1));
      position += 1;
      if (tokens[position] === ',') position += 1;
    }
    expect(')');
    return { type: 'call', name: token, args };
  };
  const and = (): Node => {
    let left = primary();
    while (tokens[position] === '&&') {
      position += 1;
      left = { type: 'and', left, right: primary() };
    }
    return left;
  };
  const or = (): Node => {
    let left = and();
    while (tokens[position] === '||') {
      position += 1;
      left = { type: 'or', left, right: and() };
    }
    return left;
  };
  const tree = or();
  if (position !== tokens.length) throw new Error('unexpected text after the rule');
  return tree;
}

/** Disjunctive normal form: a list of conjunctions of literals. */
function dnf(node: Node): readonly (readonly Literal[])[] {
  switch (node.type) {
    case 'call':
      return [[{ negated: false, name: node.name, args: node.args }]];
    case 'not':
      if (node.operand.type !== 'call') throw new Error('a negated group');
      return [[{ negated: true, name: node.operand.name, args: node.operand.args }]];
    case 'or':
      return [...dnf(node.left), ...dnf(node.right)];
    case 'and': {
      const out: Literal[][] = [];
      for (const left of dnf(node.left)) for (const right of dnf(node.right)) out.push([...left, ...right]);
      return out;
    }
  }
}

const IGNORED = new Set(['entrypoint', 'entrypoints']);

export function parseTraefikRule(rule: string): RuleRead {
  let conjunctions: readonly (readonly Literal[])[];
  try {
    conjunctions = dnf(parse(tokenize(rule)));
  } catch (cause) {
    return { error: `the rule has ${cause instanceof Error ? cause.message : String(cause)}` };
  }
  const alternatives: RuleAlternative[] = [];
  for (const conjunction of conjunctions) {
    let paths: PathMatch[] | undefined;
    let methods: string[] | undefined;
    const hosts: string[] = [];
    for (const literal of conjunction) {
      const name = literal.name.toLowerCase();
      if (IGNORED.has(name)) continue;
      if (name === 'host' || name === 'hostregexp' || name === 'hostsni') {
        if (literal.negated) return { error: `the rule negates ${literal.name}` };
        hosts.push(...literal.args);
        continue;
      }
      if (name === 'method') {
        if (literal.negated) return { error: 'the rule negates Method' };
        const upper = literal.args.map((method) => method.toUpperCase());
        methods = methods === undefined ? upper : methods.filter((method) => upper.includes(method));
        continue;
      }
      if (name === 'path' || name === 'pathprefix' || name === 'pathregexp') {
        if (literal.negated) return { error: `the rule negates ${literal.name}` };
        if (paths !== undefined) return { error: 'the rule combines two path matchers with &&' };
        paths = literal.args.map((arg) => pathMatch(name, arg));
        continue;
      }
      return { error: `the rule uses ${literal.name}, which narrows the route by something other than host, path or method` };
    }
    for (const match of paths ?? [{ type: 'all' } as const]) {
      alternatives.push({ match, ...(methods === undefined ? {} : { methods }), ...(hosts.length > 0 ? { hosts } : {}) });
    }
  }
  return { alternatives };
}

function pathMatch(matcher: string, arg: string): PathMatch {
  if (matcher === 'pathregexp') return { type: 'regex', value: arg };
  // Traefik v2 allows `{name:regex}` placeholders in Path and PathPrefix.
  if (arg.includes('{')) {
    const regex = templateRegex(arg);
    return { type: 'regex', value: matcher === 'path' ? regex : regex.replace(/\$$/, '') };
  }
  return matcher === 'path' ? { type: 'exact', value: arg } : { type: 'prefix', value: arg };
}

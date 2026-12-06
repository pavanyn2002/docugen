import YAML from 'yaml';
import type { Gap } from '../../types/core.js';
import { descendants, field, lineOf, withTreeSync } from '../../parse/tree-sitter.js';
import { evaluate, importsOf, namespaceOf, normalisePath, PATH_MARKER, stringListOf, stringOf, variableCallChain } from '../php-tree.js';
import type { PhpEvalContext, PhpValue } from '../php-tree.js';

/**
 * Symfony route configuration: `config/routes.yaml`, `config/routes/*.yaml`
 * (and their XML and PHP equivalents). Each top-level entry is either a route
 * (`path:` + `controller:`) or an import (`resource:`), most often of the
 * controllers' `#[Route]` attributes (`type: attribute`, formerly
 * `annotation`) under a `prefix:`.
 *
 * Only the production configuration is read: `when@dev` / `when@test` blocks
 * and `config/routes/<env>/` directories are skipped, `when@prod` is read.
 */

/** A path per locale; the key '' holds a path that is not localised. */
export type LocalizedPath = ReadonlyMap<string, string>;

export interface RouteContext {
  /** Prefixes from the innermost import outwards. */
  readonly prefixes: readonly LocalizedPath[];
  readonly trailingSlashOnRoot: boolean;
  /** name_prefix of the enclosing imports, outermost first: route names are this plus their own. */
  readonly namePrefix: string;
  readonly requirements: ReadonlyMap<string, string>;
  readonly defaults: ReadonlyMap<string, string>;
}

export interface ConfigRoute {
  readonly kind: 'route';
  readonly name: string;
  readonly paths: LocalizedPath;
  readonly methods: readonly string[];
  /** `App\Controller\X::method`, `App\Controller\X` (invokable) or a service id, as written. */
  readonly controller?: string;
  readonly context: RouteContext;
  readonly conditional: boolean;
  readonly file: string;
  readonly line: number;
}

export interface AttributeImport {
  readonly kind: 'attributes';
  /** Repo-relative directory or file, or `routing.controllers` for every controller service. */
  readonly target: string;
  readonly context: RouteContext;
  readonly file: string;
  readonly line: number;
}

export type ConfigEntry = ConfigRoute | AttributeImport;

export interface ConfigReader {
  /** Reads a repo-relative file. */
  read(file: string): string | undefined;
  /** Repo-relative files matching a glob. */
  glob(pattern: string): readonly string[];
  /** Container parameter value, for `%name%`. */
  parameter(name: string): string | undefined;
}

const MAX_DEPTH = 8;

const EMPTY_CONTEXT: RouteContext = { prefixes: [], trailingSlashOnRoot: true, namePrefix: '', requirements: new Map(), defaults: new Map() };

export function readRouteConfig(
  files: readonly string[],
  reader: ConfigReader,
): { entries: readonly ConfigEntry[]; gaps: readonly Gap[]; read: readonly string[] } {
  const entries: ConfigEntry[] = [];
  const gaps: Gap[] = [];
  const seen = new Set<string>();

  const gap = (file: string, line: number | undefined, kind: string, message: string): void => {
    gaps.push({ extractor: 'endpoints', kind, message, source: { file, ...(line === undefined ? {} : { line }) } });
  };

  const load = (file: string, context: RouteContext, depth: number): void => {
    // Maps serialise as {} in JSON, so they are written as entry lists: the same file imported under two prefixes loads twice.
    const key = `${file}\u0000${depth === 0 ? '' : JSON.stringify(context, (_key, value: unknown) => (value instanceof Map ? [...value] : value))}`;
    if (seen.has(key) || depth > MAX_DEPTH) return;
    seen.add(key);
    const text = reader.read(file);
    if (text === undefined) {
      gap(file, undefined, 'symfony-route-import-not-read', `The route file ${file} could not be read, so its routes are not documented.`);
      return;
    }
    const importer = (resource: string, type: string | undefined, nested: RouteContext, line: number): void =>
      resolveImport(file, resource, type, nested, line, depth);
    if (/\.ya?ml$/.test(file)) readYaml(file, text, context, importer, entries, gap, reader);
    else if (file.endsWith('.xml')) readXml(file, text, context, importer, entries, gap, reader);
    else if (file.endsWith('.php')) readPhp(file, text, context, importer, entries, gap, reader);
  };

  const resolveImport = (from: string, resource: string, type: string | undefined, context: RouteContext, line: number, depth: number): void => {
    const directory = from.includes('/') ? from.slice(0, from.lastIndexOf('/')) : '';
    if (resource === 'routing.controllers') {
      entries.push({ kind: 'attributes', target: 'routing.controllers', context, file: from, line });
      return;
    }
    if (type === 'service' || type === 'api_platform' || resource.startsWith('@') || (/^[a-z_]+(\.[a-z_]+)+$/i.test(resource) && !/\.(?:ya?ml|xml|php)$/i.test(resource))) {
      gap(
        from,
        line,
        'symfony-route-import-not-read',
        `The route import of ${resource}${type === undefined ? '' : ` (type: ${type})`} is loaded from a bundle or service at runtime, ` +
          'so the routes it adds are not documented.',
      );
      return;
    }
    const target = normalisePath(resource.startsWith(PATH_MARKER) ? resource.slice(1) : `${directory}/${resource}`);
    if (type === 'attribute' || type === 'annotation' || (type === undefined && (resource.endsWith('/') || /\.php$/.test(resource)) && !/config\//.test(target))) {
      entries.push({ kind: 'attributes', target, context, file: from, line });
      return;
    }
    if (type === 'glob' || resource.includes('*')) {
      for (const match of reader.glob(target)) load(match, context, depth + 1);
      return;
    }
    if (type === 'directory' || resource.endsWith('/')) {
      for (const match of reader.glob(`${target}/*.{yaml,yml,xml,php}`)) load(match, context, depth + 1);
      return;
    }
    if (type === undefined || type === 'yaml' || type === 'xml' || type === 'php') {
      load(target, context, depth + 1);
      return;
    }
    gap(from, line, 'symfony-route-import-not-read', `The route import of ${resource} (type: ${type}) is not a kind this reader knows, so its routes are not documented.`);
  };

  for (const file of files) load(file, EMPTY_CONTEXT, 0);
  return { entries, gaps, read: [...new Set([...seen].map((key) => key.split('\u0000')[0] as string))] };
}

type Importer = (resource: string, type: string | undefined, context: RouteContext, line: number) => void;
type GapFn = (file: string, line: number | undefined, kind: string, message: string) => void;

/** `%param%` resolved through the container parameters; undefined when any is unknown. */
export function resolveParameters(value: string, reader: Pick<ConfigReader, 'parameter'>): string | undefined {
  let failed = false;
  const resolved = value.replace(/%%|%([^%\s]+)%/g, (whole, name: string | undefined) => {
    if (name === undefined) return '%';
    const found = reader.parameter(name);
    if (found === undefined) failed = true;
    return found ?? whole;
  });
  return failed ? undefined : resolved;
}

function localized(value: unknown): LocalizedPath | undefined {
  if (typeof value === 'string') return new Map([['', value]]);
  if (value !== null && typeof value === 'object' && !Array.isArray(value)) {
    const entries = Object.entries(value as Record<string, unknown>);
    if (entries.length > 0 && entries.every(([, path]) => typeof path === 'string')) return new Map(entries as [string, string][]);
  }
  return undefined;
}

function stringMap(value: unknown): Map<string, string> {
  const map = new Map<string, string>();
  if (value !== null && typeof value === 'object' && !Array.isArray(value)) {
    for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
      if (typeof item === 'string' || typeof item === 'number' || typeof item === 'boolean') map.set(key, String(item));
    }
  }
  return map;
}

function methodsOf(value: unknown): readonly string[] {
  if (typeof value === 'string') return value.split('|').map((method) => method.trim().toUpperCase()).filter((method) => method.length > 0);
  if (Array.isArray(value)) return value.filter((method): method is string => typeof method === 'string').map((method) => method.toUpperCase());
  return [];
}

function nestedContext(context: RouteContext, prefix: LocalizedPath | undefined, body: Record<string, unknown>): RouteContext {
  return {
    prefixes: prefix === undefined ? context.prefixes : [prefix, ...context.prefixes],
    trailingSlashOnRoot: body['trailing_slash_on_root'] === false ? false : context.trailingSlashOnRoot,
    namePrefix: context.namePrefix + (typeof body['name_prefix'] === 'string' ? body['name_prefix'] : ''),
    requirements: new Map([...context.requirements, ...stringMap(body['requirements'])]),
    defaults: new Map([...context.defaults, ...stringMap(body['defaults'])]),
  };
}

function readYaml(
  file: string,
  text: string,
  context: RouteContext,
  importer: Importer,
  entries: ConfigEntry[],
  gap: GapFn,
  reader: ConfigReader,
): void {
  const lineCounter = new YAML.LineCounter();
  let document: YAML.Document.Parsed;
  try {
    document = YAML.parseDocument(text.replace(/\r\n/g, '\n'), { lineCounter });
  } catch {
    gap(file, undefined, 'symfony-route-config-unreadable', `${file} is not valid YAML, so its routes are not documented.`);
    return;
  }
  if (document.errors.length > 0) {
    gap(file, undefined, 'symfony-route-config-unreadable', `${file} is not valid YAML, so its routes are not documented.`);
    return;
  }
  const readMap = (map: unknown): void => {
    if (!YAML.isMap(map)) return;
    for (const pair of map.items) {
      if (!YAML.isScalar(pair.key)) continue;
      const name = String(pair.key.value);
      const line = pair.key.range === undefined || pair.key.range === null ? undefined : lineCounter.linePos(pair.key.range[0]).line;
      if (name.startsWith('when@')) {
        if (name === 'when@prod') readMap(pair.value);
        continue;
      }
      const body = YAML.isMap(pair.value) ? (pair.value.toJSON() as Record<string, unknown>) : undefined;
      if (body === undefined) continue;
      yamlEntry(file, name, body, line ?? 1, context, importer, entries, gap, reader);
    }
  };
  readMap(document.contents);
}

function yamlEntry(
  file: string,
  name: string,
  body: Record<string, unknown>,
  line: number,
  context: RouteContext,
  importer: Importer,
  entries: ConfigEntry[],
  gap: GapFn,
  reader: ConfigReader,
): void {
  const prefixValue = body['prefix'];
  const prefix = prefixValue === undefined ? undefined : localized(prefixValue);
  if (body['resource'] !== undefined) {
    const resourceValue = body['resource'];
    const resource =
      typeof resourceValue === 'string'
        ? resourceValue
        : resourceValue !== null && typeof resourceValue === 'object' && typeof (resourceValue as Record<string, unknown>)['path'] === 'string'
          ? ((resourceValue as Record<string, unknown>)['path'] as string)
          : undefined;
    if (resource === undefined || (prefixValue !== undefined && prefix === undefined)) {
      gap(file, line, 'symfony-route-import-not-read', `The route import ${name} names its resource or prefix in a form this reader does not know, so its routes are not documented.`);
      return;
    }
    const type = typeof body['type'] === 'string' ? (body['type'] as string) : undefined;
    importer(resolveParameters(resource, reader) ?? resource, type, nestedContext(context, prefix, body), line);
    return;
  }

  const paths = localized(body['path']);
  if (paths === undefined) {
    gap(file, line, 'symfony-route-path-unresolved', `The route ${name} has no readable path, so it is not documented.`);
    return;
  }
  const defaults = stringMap(body['defaults']);
  const controller = typeof body['controller'] === 'string' ? (body['controller'] as string) : defaults.get('_controller');
  entries.push({
    kind: 'route',
    name,
    paths,
    methods: methodsOf(body['methods']),
    ...(controller === undefined ? {} : { controller }),
    context: nestedContext(context, undefined, body),
    conditional: body['condition'] !== undefined || body['host'] !== undefined,
    file,
    line,
  });
}

function readXml(
  file: string,
  text: string,
  context: RouteContext,
  importer: Importer,
  entries: ConfigEntry[],
  gap: GapFn,
  reader: ConfigReader,
): void {
  const tag = /<!--[\s\S]*?-->|<(\/?)([\w:-]+)((?:\s+[\w:-]+\s*=\s*(?:"[^"]*"|'[^']*'))*)\s*(\/?)>|([^<]+)/g;
  const attributes = (written: string): Record<string, string> => {
    const result: Record<string, string> = {};
    for (const match of written.matchAll(/([\w:-]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g)) {
      result[match[1] as string] = decodeXml(match[2] ?? match[3] ?? '');
    }
    return result;
  };
  interface Open {
    readonly name: string;
    readonly attributes: Record<string, string>;
    readonly line: number;
    readonly children: { name: string; attributes: Record<string, string>; text: string }[];
    text: string;
  }
  const stack: Open[] = [];
  /** One entry per open `<when env="...">`: true when its environment is not prod. */
  const whens: boolean[] = [];
  let match: RegExpExecArray | null;
  const lineAt = (offset: number): number => text.slice(0, offset).split('\n').length;

  const close = (element: Open): void => {
    const parent = stack[stack.length - 1];
    if (parent !== undefined && element.name !== 'route' && element.name !== 'import') {
      parent.children.push({ name: element.name, attributes: element.attributes, text: element.text.trim() });
      return;
    }
    const attrs = element.attributes;
    const keyed = (child: string): Map<string, string> =>
      new Map(element.children.filter((item) => item.name === child && item.attributes['key'] !== undefined).map((item) => [item.attributes['key'] as string, item.text]));
    const localizedChildren = (child: string, attribute: string | undefined): LocalizedPath | undefined => {
      const items = element.children.filter((item) => item.name === child && item.attributes['locale'] !== undefined);
      if (items.length > 0) return new Map(items.map((item) => [item.attributes['locale'] as string, item.text]));
      return attribute === undefined ? undefined : new Map([['', attribute]]);
    };
    const body = { requirements: Object.fromEntries(keyed('requirement')), defaults: Object.fromEntries(keyed('default')), trailing_slash_on_root: attrs['trailing-slash-on-root'] === 'false' ? false : undefined, name_prefix: attrs['name-prefix'] };
    if (element.name === 'import') {
      const resource = attrs['resource'];
      if (resource === undefined) return;
      importer(resolveParameters(resource, reader) ?? resource, attrs['type'], nestedContext(context, localizedChildren('prefix', attrs['prefix']), body), element.line);
      return;
    }
    const paths = localizedChildren('path', attrs['path']);
    if (paths === undefined) {
      gap(file, element.line, 'symfony-route-path-unresolved', `The route ${attrs['id'] ?? ''} has no readable path, so it is not documented.`);
      return;
    }
    const controller = attrs['controller'] ?? keyed('default').get('_controller');
    entries.push({
      kind: 'route',
      name: attrs['id'] ?? '',
      paths,
      methods: methodsOf(attrs['methods']),
      ...(controller === undefined ? {} : { controller }),
      context: nestedContext(context, undefined, body),
      conditional: element.children.some((item) => item.name === 'condition') || attrs['host'] !== undefined,
      file,
      line: element.line,
    });
  };

  while ((match = tag.exec(text)) !== null) {
    if (match[0].startsWith('<!--')) continue;
    if (match[5] !== undefined) {
      const top = stack[stack.length - 1];
      if (top !== undefined && !whens.includes(true)) top.text += match[5];
      continue;
    }
    const [, closing, name, attrText, selfClosing] = match as unknown as [string, string, string, string, string];
    if (name === 'when') {
      if (closing === '/') whens.pop();
      else if (selfClosing !== '/') whens.push(attributes(attrText)['env'] !== 'prod');
      continue;
    }
    if (whens.includes(true)) continue;
    if (closing === '/') {
      const element = stack.pop();
      if (element !== undefined) close(element);
      continue;
    }
    const element: Open = { name, attributes: attributes(attrText), line: lineAt(match.index), children: [], text: '' };
    if (name === 'routes') continue;
    if (selfClosing === '/') close(element);
    else stack.push(element);
  }
}

function decodeXml(text: string): string {
  return text.replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');
}

/** `return function (RoutingConfigurator $routes) { $routes->add('x', '/x')->controller(...); $routes->import(...)->prefix(...); };` */
function readPhp(
  file: string,
  text: string,
  context: RouteContext,
  importer: Importer,
  entries: ConfigEntry[],
  gap: GapFn,
  reader: ConfigReader,
): void {
  withTreeSync('php', text, (root) => {
    const evalContext: PhpEvalContext = { file, appDir: '', namespace: namespaceOf(root), imports: importsOf(root), env: new Map() };
    const value = (node: Parameters<typeof evaluate>[0]): PhpValue => evaluate(node, evalContext);
    for (const call of descendants(root, 'member_call_expression')) {
      if (call.parent?.type === 'member_call_expression' && field(call.parent, 'object')?.id === call.id) continue;
      const chain = variableCallChain(call);
      const first = chain?.links[0];
      if (chain === undefined || first === undefined || chain.variable === 'this') continue;
      const line = lineOf(call);
      const modifiers = new Map(chain.links.slice(1).map((link) => [link.name, link.args.map((arg) => value(arg.value))]));
      if (first.name === 'when' || first.name === 'env') continue;
      if (first.name === 'collection') {
        gap(file, line, 'symfony-route-import-not-read', 'A route collection configured in PHP is not read, so its routes are not documented.');
        continue;
      }
      if (first.name !== 'add' && first.name !== 'import') continue;
      const args = first.args.map((arg) => value(arg.value));
      const prefixValue = modifiers.get('prefix')?.[0];
      const prefix = prefixValue === undefined ? undefined : phpLocalized(prefixValue);
      const body = {
        requirements: phpMap(modifiers.get('requirements')?.[0]),
        defaults: phpMap(modifiers.get('defaults')?.[0]),
        name_prefix: modifiers.get('namePrefix')?.[0] === undefined ? undefined : stringOf(modifiers.get('namePrefix')?.[0] as PhpValue),
      };
      if (first.name === 'import') {
        const resource = args[0] === undefined ? undefined : stringOf(args[0]);
        const type = args[1] === undefined ? undefined : stringOf(args[1]);
        if (resource === undefined || (prefixValue !== undefined && prefix === undefined)) {
          gap(file, line, 'symfony-route-import-not-read', 'A route import names its resource or prefix with a value that is not a literal, so its routes are not documented.');
          continue;
        }
        importer(resolveParameters(resource, reader) ?? resource, type, nestedContext(context, prefix, body), line);
        continue;
      }
      const name = args[0] === undefined ? undefined : stringOf(args[0]);
      const paths = args[1] === undefined ? undefined : phpLocalized(args[1]);
      if (name === undefined || paths === undefined) {
        gap(file, line, 'symfony-route-path-unresolved', 'A route added in PHP configuration has a name or path that is not a literal, so it is not documented.');
        continue;
      }
      const controllerValue = modifiers.get('controller')?.[0];
      const controller = controllerValue === undefined ? undefined : phpController(controllerValue);
      entries.push({
        kind: 'route',
        name,
        paths,
        methods: (modifiers.get('methods')?.[0] === undefined ? [] : (stringListOf(modifiers.get('methods')?.[0] as PhpValue) ?? [])).map((method) => method.toUpperCase()),
        ...(controller === undefined ? {} : { controller }),
        context: nestedContext(context, undefined, body),
        conditional: modifiers.has('condition') || modifiers.has('host'),
        file,
        line,
      });
    }
  });
}

function phpLocalized(value: PhpValue): LocalizedPath | undefined {
  const single = stringOf(value);
  if (single !== undefined) return new Map([['', single]]);
  if (value.kind !== 'array') return undefined;
  const map = new Map<string, string>();
  for (const item of value.items) {
    const key = item.key === undefined ? undefined : stringOf(item.key);
    const path = stringOf(item.value);
    if (key === undefined || path === undefined) return undefined;
    map.set(key, path);
  }
  return map;
}

function phpMap(value: PhpValue | undefined): Record<string, string> {
  const result: Record<string, string> = {};
  if (value?.kind !== 'array') return result;
  for (const item of value.items) {
    const key = item.key === undefined ? undefined : stringOf(item.key);
    const text = stringOf(item.value);
    if (key !== undefined && text !== undefined) result[key] = text;
  }
  return result;
}

function phpController(value: PhpValue): string | undefined {
  if (value.kind === 'class') return value.name;
  if (value.kind === 'array') {
    const [owner, method] = value.items;
    const className = owner?.value.kind === 'class' ? owner.value.name : owner === undefined ? undefined : stringOf(owner.value);
    const name = method === undefined ? undefined : stringOf(method.value);
    return className === undefined || name === undefined ? undefined : `${className}::${name}`;
  }
  return stringOf(value);
}

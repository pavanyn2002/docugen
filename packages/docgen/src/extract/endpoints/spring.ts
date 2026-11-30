import fg from 'fast-glob';
import fs from 'node:fs/promises';
import path from 'node:path';
import type { Gap } from '../../types/core.js';
import type { EndpointEntry, HttpMethod, ShapeRef } from '../../types/entries.js';
import { toPosix } from '../../util/paths.js';
import { compareStrings } from '../../util/sort.js';
import {
  annotationArguments,
  annotationsAfter,
  annotationsBefore,
  arrayElements,
  enclosingType,
  readJavaSource,
  stringLiteral,
} from '../java-source.js';
import type { JavaAnnotation, JavaSource, JavaTypeDecl } from '../java-source.js';
import { joinPath } from './paths.js';
import { JVM_TEST_GLOBS } from '../test-sources.js';
import {
  createSharedConstants,
  describeSpringTypes,
  evaluateSpringPath,
  pathExpressions,
  propertyPlaceholders,
  readSpringConstants,
  withoutPlaceholders,
} from './spring-constants.js';
import type { SpringBaseLookup, SpringBaseType, SpringConstants } from './spring-constants.js';

/**
 * Spring MVC endpoints, from Java and Kotlin controllers.
 *
 * A Spring route is two annotations composed: a prefix on the controller class
 * and a mapping on the method. Reading the method alone documents every
 * endpoint at the wrong URL, so the class prefix is always resolved first and
 * an endpoint whose prefix cannot be established is reported, not published.
 *
 * There is no Java parser here (see java-source.ts), so every entry is `regex`
 * / low certainty. Three things that look like endpoints are deliberately not:
 * a `@FeignClient` interface is an outbound client; a mapping on a type that is
 * not itself a controller is inherited by something this reader cannot follow;
 * and functional or JAX-RS routes use a different vocabulary entirely. The last
 * two are reported as gaps so their absence is explained.
 */

export interface SpringResult {
  readonly found: boolean;
  readonly entries: readonly EndpointEntry[];
  readonly gaps: readonly Gap[];
}

export interface SpringFileAnalysis {
  readonly entries: readonly EndpointEntry[];
  readonly gaps: readonly Gap[];
}

const EMPTY: SpringResult = { found: false, entries: [], gaps: [] };

/** Shortcut annotations fix the verb; `@RequestMapping` reads it from `method =`. */
const MAPPING_VERBS: ReadonlyMap<string, HttpMethod | undefined> = new Map([
  ['GetMapping', 'GET'],
  ['PostMapping', 'POST'],
  ['PutMapping', 'PUT'],
  ['PatchMapping', 'PATCH'],
  ['DeleteMapping', 'DELETE'],
  ['RequestMapping', undefined],
]);

const CONTROLLER_ANNOTATIONS: ReadonlySet<string> = new Set(['RestController', 'Controller']);
/** Declarative HTTP clients reuse the mapping annotations to describe calls they make. */
const CLIENT_ANNOTATIONS: ReadonlySet<string> = new Set(['FeignClient', 'HttpExchange']);
const SECURITY_ANNOTATIONS: ReadonlySet<string> = new Set([
  'PreAuthorize',
  'PostAuthorize',
  'Secured',
  'RolesAllowed',
  'PermitAll',
  'DenyAll',
]);
const REQUEST_METHOD = /\b(GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS)\b/g;

/** Longest method signature worth scanning; a real one is far shorter. */
const MAX_SIGNATURE_LENGTH = 4000;

export function analyseSpringFile(
  file: string,
  contents: string,
  sharedConstants: SpringConstants = new Map(),
  lookupBase?: SpringBaseLookup,
): SpringFileAnalysis {
  const source = readJavaSource(file, contents);
  const constants = new Map([...sharedConstants, ...readSpringConstants(source)]);
  // A base controller in this file is known without help; one elsewhere is
  // whatever the caller found when it read the rest of the repository.
  const localTypes = describeSpringTypes(source, constants);
  const resolveBase: SpringBaseLookup = (name) => localTypes.get(name) ?? lookupBase?.(name);
  const entries: EndpointEntry[] = [];
  const gaps: Gap[] = [];

  const classLevel = new Set(source.types.flatMap((type) => type.annotations));
  const prefixes = new Map<JavaTypeDecl, readonly string[] | undefined>();
  const reportedOutside = new Set<JavaTypeDecl>();

  for (const annotation of source.annotations) {
    if (!MAPPING_VERBS.has(annotation.name) || classLevel.has(annotation)) continue;

    const owner = enclosingType(source, annotation.start);
    if (owner === undefined) continue;
    if (owner.annotations.some((candidate) => CLIENT_ANNOTATIONS.has(candidate.name))) continue;

    if (!owner.annotations.some((candidate) => CONTROLLER_ANNOTATIONS.has(candidate.name))) {
      if (!reportedOutside.has(owner)) {
        reportedOutside.add(owner);
        gaps.push({
          extractor: 'endpoints',
          kind: 'spring-mapping-outside-controller',
          message:
            `'${owner.name}' declares request mappings but is not annotated @Controller or ` +
            '@RestController. They are served only through a controller that implements or extends ' +
            'it (or through a composed annotation), which docgen does not follow, so they are not documented.',
          source: { file, line: owner.line },
        });
      }
      continue;
    }

    if (!prefixes.has(owner)) {
      const resolved = classPrefixes(file, owner, constants, gaps, resolveBase);
      prefixes.set(owner, resolved);
      gaps.push(
        ...placeholderGaps(resolved ?? [], `The class-level prefix of '${owner.name}'`, {
          file,
          line: owner.line,
        }),
      );
    }
    const ownerPrefixes = prefixes.get(owner);
    // The prefix is unknown, so every URL under it would be wrong. Already reported.
    if (ownerPrefixes === undefined) continue;

    entries.push(...readMapping({ file, source, annotation, owner, ownerPrefixes, constants, gaps }));
  }

  gaps.push(...unsupportedRouteStyles(file, source));

  return {
    entries: entries.sort(
      (a, b) =>
        (a.source.line ?? 0) - (b.source.line ?? 0) ||
        compareStrings(a.path, b.path) ||
        compareStrings(a.method, b.method),
    ),
    gaps,
  };
}

/**
 * The controller's `@RequestMapping` paths: its own, else the nearest one it
 * inherits from a superclass, else `['']`.
 */
function classPrefixes(
  file: string,
  owner: JavaTypeDecl,
  constants: SpringConstants,
  gaps: Gap[],
  resolveBase: SpringBaseLookup,
): readonly string[] | undefined {
  const mapping = owner.annotations.find((candidate) => candidate.name === 'RequestMapping');
  if (mapping === undefined) return inheritedPrefixes(file, owner, gaps, resolveBase);

  const expressions = pathExpressions(mapping);
  const resolved: string[] = [];
  for (const expression of expressions) {
    const value = evaluateSpringPath(expression, constants);
    if (value === undefined) {
      gaps.push({
        extractor: 'endpoints',
        kind: 'spring-path-unresolved',
        message:
          `The @RequestMapping prefix of '${owner.name}' is '${compact(expression)}', which is not a ` +
          'string literal or a constant docgen could resolve. Every endpoint in this controller is ' +
          'left out rather than documented under the wrong URL.',
        source: { file, line: mapping.line },
      });
      return undefined;
    }
    resolved.push(value);
  }
  return resolved;
}

/** Walk up the superclass chain to the first type-level mapping. */
function inheritedPrefixes(
  file: string,
  owner: JavaTypeDecl,
  gaps: Gap[],
  resolveBase: SpringBaseLookup,
): readonly string[] | undefined {
  const seen = new Set<string>([owner.name]);
  let name = owner.superclass;
  while (name !== undefined && !seen.has(name)) {
    seen.add(name);
    const base: SpringBaseType | undefined = resolveBase(name);
    if (base === undefined) {
      gaps.push({
        extractor: 'endpoints',
        kind: 'spring-base-controller-unresolved',
        message:
          `'${owner.name}' extends '${name}', which is not declared in this repository. If that class ` +
          'carries a type-level @RequestMapping, these endpoints are served under a prefix that is not shown.',
        source: { file, line: owner.line },
      });
      return [''];
    }
    if (base.prefixes === null) {
      gaps.push({
        extractor: 'endpoints',
        kind: 'spring-path-unresolved',
        message:
          `'${owner.name}' inherits its @RequestMapping prefix from '${name}', where it is not a string ` +
          'literal or a constant docgen could resolve. Every endpoint in this controller is left out ' +
          'rather than documented under the wrong URL.',
        source: { file, line: owner.line },
      });
      return undefined;
    }
    if (base.prefixes !== undefined) return base.prefixes;
    name = base.superclass;
  }
  return [''];
}

/**
 * A path holding `${property}` is only known once the application is
 * configured. It is kept as written and flagged, never substituted.
 */
function placeholderGaps(
  paths: readonly string[],
  subject: string,
  source: { file: string; line: number },
): readonly Gap[] {
  const placeholders = paths.flatMap((routePath) => propertyPlaceholders(routePath));
  if (placeholders.length === 0) return [];
  const described = [
    ...new Set(
      placeholders.map((placeholder) =>
        placeholder.fallback === undefined
          ? placeholder.text
          : `${placeholder.text} (default '${placeholder.fallback}')`,
      ),
    ),
  ];
  return [
    {
      extractor: 'endpoints',
      kind: 'spring-path-from-property',
      message:
        `${subject} uses the configuration propert${described.length === 1 ? 'y' : 'ies'} ` +
        `${described.join(', ')}. The real path is set per environment, so it is shown as written and ` +
        'marked unresolved.',
      source,
    },
  ];
}

function readMapping(input: {
  file: string;
  source: JavaSource;
  annotation: JavaAnnotation;
  owner: JavaTypeDecl;
  ownerPrefixes: readonly string[];
  constants: SpringConstants;
  gaps: Gap[];
}): readonly EndpointEntry[] {
  const { file, source, annotation, owner, ownerPrefixes, constants, gaps } = input;

  // Every annotation stacked on the same method, in source order.
  const run = [
    ...annotationsBefore(source, annotation.start),
    annotation,
    ...annotationsAfter(source, annotation.end),
  ];
  const runEnd = (run[run.length - 1] as JavaAnnotation).end;
  const signature = readSignature(source, runEnd);
  const handlerName = /([A-Za-z_][A-Za-z0-9_]*)\s*\(/.exec(signature);
  const handlerLine =
    handlerName === null ? undefined : source.lineAt(runEnd + handlerName.index);

  const fixedVerb = MAPPING_VERBS.get(annotation.name);
  const methods: readonly HttpMethod[] =
    fixedVerb === undefined ? requestMethods(annotation) : [fixedVerb];

  const middleware = [...owner.annotations, ...run]
    .filter((candidate) => SECURITY_ANNOTATIONS.has(candidate.name))
    .map(describeGuard);
  const requestShape = requestBodyShape(signature, source.isKotlin);

  const entries: EndpointEntry[] = [];
  for (const expression of pathExpressions(annotation)) {
    const routePath = evaluateSpringPath(expression, constants);
    if (routePath === undefined) {
      gaps.push({
        extractor: 'endpoints',
        kind: 'spring-path-unresolved',
        message:
          `@${annotation.name}(${compact(expression)}) in '${owner.name}' does not use a string ` +
          'literal or a constant docgen could resolve, so this endpoint is not documented.',
        source: { file, line: annotation.line },
      });
      continue;
    }

    gaps.push(
      ...placeholderGaps([routePath], `@${annotation.name} in '${owner.name}'`, { file, line: annotation.line }),
    );

    for (const prefix of ownerPrefixes) {
      const fullPath = joinPath(prefix, routePath);
      const fromProperty = propertyPlaceholders(fullPath).length > 0;
      for (const method of methods) {
        entries.push({
          id: `endpoint:${method}:${fullPath}`,
          source: { file, line: annotation.line },
          extractionMethod: 'regex',
          certainty: 'low',
          method,
          path: fullPath,
          params: springParams(withoutPlaceholders(fullPath)),
          ...(fromProperty ? { finalPathResolved: false } : {}),
          ...(handlerLine === undefined ? {} : { handler: { file, line: handlerLine } }),
          middleware,
          ...(requestShape === undefined ? {} : { requestShape }),
        });
      }
    }
  }
  return entries;
}

/** The declaration text after a method's annotations, up to its body. */
function readSignature(source: JavaSource, from: number): string {
  let depth = 0;
  const limit = Math.min(source.flat.length, from + MAX_SIGNATURE_LENGTH);
  for (let i = from; i < limit; i += 1) {
    const char = source.flat[i];
    if (char === '(') depth += 1;
    else if (char === ')') depth -= 1;
    else if (depth === 0 && (char === '{' || char === ';')) return source.flat.slice(from, i);
    // A Kotlin expression body: `fun get(id: Long) = service.get(id)`.
    else if (depth === 0 && char === '=' && source.isKotlin) return source.flat.slice(from, i);
  }
  return source.flat.slice(from, limit);
}

/**
 * `method = RequestMethod.GET` or an array of them. A `@RequestMapping` that
 * names no method answers every verb, which is what `ALL` means here — that is
 * Spring's documented behaviour, not a guess.
 */
function requestMethods(annotation: JavaAnnotation): readonly HttpMethod[] {
  const expression = annotationArguments(annotation.args).get('method');
  if (expression === undefined) return ['ALL'];
  const verbs = [...new Set([...expression.matchAll(REQUEST_METHOD)].map((match) => match[1] as HttpMethod))];
  return verbs.length === 0 ? ['ALL'] : verbs.sort(compareStrings);
}

/** `PreAuthorize("hasRole('ADMIN')")` → `PreAuthorize(hasRole('ADMIN'))`. */
function describeGuard(annotation: JavaAnnotation): string {
  if (annotation.args === undefined || annotation.args.trim() === '') return annotation.name;
  const args = annotationArguments(annotation.args);
  const value = args.get('value') ?? compact(annotation.args);
  const parts = arrayElements(value).map((element) => stringLiteral(element) ?? compact(element));
  return `${annotation.name}(${parts.join(', ')})`;
}

const JAVA_REQUEST_BODY =
  /@RequestBody\b(?:\s*\(\s*\))?\s*(?:@[\w.]+(?:\s*\(\s*\))?\s*|final\s+)*([\w.<>[\]?, ]+?)\s+[A-Za-z_]\w*\s*(?=[,)])/;
const KOTLIN_REQUEST_BODY =
  /@RequestBody\b(?:\s*\(\s*\))?\s*(?:@[\w.]+(?:\s*\(\s*\))?\s*)*[A-Za-z_]\w*\s*:\s*([\w.<>?, ]+?)\s*(?=[,)=]|$)/;

/** The declared type of the `@RequestBody` parameter, exactly as written. */
function requestBodyShape(signature: string, isKotlin: boolean): ShapeRef | undefined {
  const type = (isKotlin ? KOTLIN_REQUEST_BODY : JAVA_REQUEST_BODY).exec(signature)?.[1]?.trim();
  if (type === undefined || type === '') return undefined;
  // An unbalanced generic means the pattern stopped inside `Map<String, X>`.
  if ((type.match(/</g) ?? []).length !== (type.match(/>/g) ?? []).length) return undefined;
  return { name: type.replace(/\s+/g, ' '), kind: isKotlin ? 'kotlin' : 'java' };
}

/** `{id}`, `{id:\\d+}` and `{*rest}` — anywhere in a segment, as Spring allows. */
export function springParams(routePath: string): readonly string[] {
  return [...routePath.matchAll(/\{\*?([A-Za-z_][A-Za-z0-9_]*)(?::(?:[^{}]|\{[^{}]*\})*)?\}/g)].map(
    (match) => match[1] as string,
  );
}

function unsupportedRouteStyles(file: string, source: JavaSource): readonly Gap[] {
  const gaps: Gap[] = [];

  const functional = /\bRouterFunctions?\b|\bcoRouter\s*\{/.exec(source.masked);
  if (functional !== null && /\broute\s*\(|\b(?:coRouter|router)\s*\{/.test(source.masked)) {
    gaps.push({
      extractor: 'endpoints',
      kind: 'spring-functional-routes-not-extracted',
      message:
        'This file declares routes functionally (RouterFunction / router DSL). Only annotated ' +
        'controllers are read, so the endpoints registered here are not documented.',
      source: { file, line: source.lineAt(functional.index) },
    });
  }

  const jaxrs = source.annotations.find((annotation) => annotation.name === 'Path');
  if (jaxrs !== undefined && /\b(?:jakarta|javax)\.ws\.rs\b/.test(source.masked)) {
    gaps.push({
      extractor: 'endpoints',
      kind: 'jaxrs-not-extracted',
      message:
        'This file declares JAX-RS resources (@Path). Only Spring MVC mapping annotations are ' +
        'read, so the endpoints declared here are not documented.',
      source: { file, line: jaxrs.line },
    });
  }

  return gaps;
}

/**
 * Access rules declared in a Spring Security configuration
 * (`http.authorizeHttpRequests(...)`, a `SecurityFilterChain` bean, or a
 * `WebSecurityConfigurerAdapter`) apply by URL pattern, outside the
 * controllers. They are not interpreted, so an endpoint can show no guard
 * while being protected here, or a method annotation while being opened here.
 * Saying so is the honest alternative to an empty guard column.
 */
function securityConfigGap(file: string, source: JavaSource): Gap | undefined {
  // The first use, not the import that names the type.
  const match = [...source.masked.matchAll(/\b(?:SecurityFilterChain|HttpSecurity|ServerHttpSecurity|WebSecurityConfigurerAdapter)\b/g)]
    .find((candidate) => !/^\s*import\b/.test(source.masked.slice(source.masked.lastIndexOf('\n', candidate.index) + 1, candidate.index)));
  if (match === undefined) return undefined;
  return {
    extractor: 'endpoints',
    kind: 'spring-security-config-not-read',
    message:
      'Spring Security access rules are configured here (HttpSecurity / SecurityFilterChain). They ' +
      'are not interpreted: guards shown for endpoints come only from method and class annotations ' +
      '(@PreAuthorize, @Secured), so an endpoint may be protected or opened here without it showing.',
    source: { file, line: source.lineAt(match.index) },
  };
}

function compact(text: string): string {
  return text.replace(/\s+/g, ' ').trim();
}

export async function extractSpringEndpoints(args: {
  root: string;
  exclude: readonly string[];
}): Promise<SpringResult> {
  const files = (
    await fg(['**/*.java', '**/*.kt'], {
      cwd: args.root,
      ignore: [...args.exclude, ...JVM_TEST_GLOBS],
      onlyFiles: true,
    })
  )
    .map(toPosix)
    .sort(compareStrings);
  if (files.length === 0) return EMPTY;

  const candidates = new Map<string, string>();
  const sharedConstants = createSharedConstants();
  /** Files that may declare a type of a given simple name, in path order. */
  const declaredIn = new Map<string, string[]>();
  /** Spring Security configuration, which decides access outside the controllers. */
  const securityGaps: Gap[] = [];

  for (const relative of files) {
    let contents: string;
    try {
      contents = await fs.readFile(path.join(args.root, relative), 'utf8');
    } catch {
      continue;
    }
    if (/Mapping\b|RouterFunction|coRouter|\.ws\.rs\b/.test(contents)) candidates.set(relative, contents);
    if (/HttpSecurity|SecurityFilterChain|WebSecurityConfigurerAdapter/.test(contents)) {
      const gap = securityConfigGap(relative, readJavaSource(relative, contents));
      if (gap !== undefined) securityGaps.push(gap);
    }

    for (const match of contents.matchAll(TYPE_NAME)) {
      const name = match[1] as string;
      const bucket = declaredIn.get(name) ?? [];
      if (!bucket.includes(relative)) bucket.push(relative);
      declaredIn.set(name, bucket);
    }

    // `Routes.ORDERS` is routinely declared in one file and used in another.
    if (!/\bString\b|\bconst\s+val\b/.test(contents)) continue;
    sharedConstants.add(readJavaSource(relative, contents));
  }
  const shared = sharedConstants.result();
  if (candidates.size === 0) return EMPTY;

  const bases = await readBaseTypes({ root: args.root, candidates, declaredIn, shared });

  const entries: EndpointEntry[] = [];
  const gaps: Gap[] = [];
  for (const [relative, contents] of candidates) {
    const analysis = analyseSpringFile(relative, contents, shared, (name) => bases.get(name));
    entries.push(...analysis.entries);
    gaps.push(...analysis.gaps);
  }

  if (entries.length === 0 && gaps.length === 0) return EMPTY;
  if (entries.length > 0) gaps.push(...(await contextPathGaps(args)), ...securityGaps);

  return { found: true, entries, gaps };
}

const TYPE_NAME = /\b(?:class|interface|object)\s+([A-Za-z_][A-Za-z0-9_]*)/g;
const SUPERCLASS_NAME = /\bextends\s+([A-Za-z_][\w.]*)|:\s*([A-Za-z_][\w.]*)\s*(?:<[^>]*>)?\s*\(/g;

/**
 * Describe every class a controller extends, directly or through other classes.
 *
 * Only the superclass chains that are actually named are read, so a large
 * repository is not lexed in full to answer a question most files never ask.
 */
async function readBaseTypes(input: {
  root: string;
  candidates: ReadonlyMap<string, string>;
  declaredIn: ReadonlyMap<string, readonly string[]>;
  shared: SpringConstants;
}): Promise<ReadonlyMap<string, SpringBaseType>> {
  const bases = new Map<string, SpringBaseType>();
  const pending: string[] = [];
  for (const contents of input.candidates.values()) {
    for (const match of contents.matchAll(SUPERCLASS_NAME)) {
      pending.push(((match[1] ?? match[2]) as string).split('.').pop() as string);
    }
  }

  const tried = new Set<string>();
  while (pending.length > 0) {
    const name = pending.pop() as string;
    if (tried.has(name)) continue;
    tried.add(name);

    for (const relative of input.declaredIn.get(name) ?? []) {
      let contents = input.candidates.get(relative);
      if (contents === undefined) {
        try {
          contents = await fs.readFile(path.join(input.root, relative), 'utf8');
        } catch {
          continue;
        }
      }
      const source = readJavaSource(relative, contents);
      const described = describeSpringTypes(
        source,
        new Map([...input.shared, ...readSpringConstants(source)]),
      ).get(name);
      // The name appeared in this file only in a comment or a string.
      if (described === undefined) continue;
      bases.set(name, described);
      if (described.superclass !== undefined) pending.push(described.superclass);
      break;
    }
  }
  return bases;
}

/**
 * `server.servlet.context-path` prefixes every URL the application serves, but
 * it is per-profile configuration, so it is reported rather than applied: the
 * paths documented are the ones the code declares.
 */
async function contextPathGaps(args: { root: string; exclude: readonly string[] }): Promise<readonly Gap[]> {
  const files = (
    await fg(['**/application*.properties', '**/application*.yml', '**/application*.yaml'], {
      cwd: args.root,
      ignore: [...args.exclude, '**/target/**', '**/build/**'],
      onlyFiles: true,
    })
  )
    .map(toPosix)
    .sort(compareStrings);

  const gaps: Gap[] = [];
  for (const relative of files) {
    let contents: string;
    try {
      contents = await fs.readFile(path.join(args.root, relative), 'utf8');
    } catch {
      continue;
    }
    const lines = contents.split(/\r?\n/);
    const index = lines.findIndex((line) => /^\s*(?:server\.servlet\.)?context-path\s*[:=]\s*\S/.test(line));
    if (index === -1) continue;
    const value = /[:=]\s*["']?([^\s"'#]+)/.exec(lines[index] as string)?.[1] ?? '';
    gaps.push({
      extractor: 'endpoints',
      kind: 'spring-context-path-not-applied',
      message:
        `A servlet context path ('${value}') is configured here. It prefixes every endpoint at ` +
        'runtime but is deployment configuration, so the documented paths do not include it.',
      source: { file: relative, line: index + 1 },
    });
  }
  return gaps;
}

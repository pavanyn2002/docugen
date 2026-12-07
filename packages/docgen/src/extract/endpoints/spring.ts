import fg from '../../util/glob.js';
import fs from 'node:fs/promises';
import path from 'node:path';
import type { Gap } from '../../types/core.js';
import type { EndpointEntry, ShapeRef } from '../../types/entries.js';
import { toPosix } from '../../util/paths.js';
import { compareStrings } from '../../util/sort.js';
import { JVM_TEST_GLOBS } from '../test-sources.js';
import { analyseJvm } from './jvm/analyse.js';
import type { JvmFile } from './jvm/model.js';
import { buildModuleScope, SINGLE_MODULE } from './jvm/modules.js';
import type { BuildFile } from './jvm/modules.js';
import { loadJvmGrammars, parseJvmFile } from './jvm/parse.js';
import { fillJvmShapes } from '../shapes/jvm.js';

export { springParams } from './jvm/common.js';

/**
 * Java and Kotlin endpoints, read from syntax trees: Spring MVC and WebFlux
 * controllers, Spring functional routers, JAX-RS (Jersey, RESTEasy, Quarkus),
 * Micronaut, Ktor, Spring WebSocket / STOMP and Jakarta WebSocket, with Spring
 * Security rules applied to every endpoint they cover.
 *
 * Files are parsed once each, and only when they can matter: a file that
 * declares routes, security or WebSocket configuration; a file that declares
 * string constants (a path is often a constant from another file); and,
 * following the type hierarchy outward, a file declaring a supertype of a
 * type already read (a prefix or a mapping may be inherited from it).
 */

export interface SpringResult {
  readonly found: boolean;
  readonly entries: readonly EndpointEntry[];
  readonly gaps: readonly Gap[];
  /** The JVM frameworks that produced entries or gaps. Absent when nothing was found. */
  readonly frameworks?: readonly string[];
  /** Shapes only referred to from fields of the entries' shapes (shapes/jvm.ts). */
  readonly shapes?: readonly ShapeRef[];
}

export interface SpringFileAnalysis {
  readonly entries: readonly EndpointEntry[];
  readonly gaps: readonly Gap[];
}

const EMPTY: SpringResult = { found: false, entries: [], gaps: [] };

/** A file that may declare endpoints, security or WebSocket configuration. */
const RELEVANT =
  /Mapping\b|@(?:Rest)?Controller\b|@Path\b|@ApplicationPath|@(?:Get|Post|Put|Delete|Patch|Head|Options)\b|RouterFunction|coRouter|\brouter\s*\{|\brouting\s*\{|\bRoute\.|HttpSecurity|SecurityFilterChain|WebSecurityConfigurerAdapter|@ServerEndpoint|registerStompEndpoints|registerWebSocketHandlers|configureMessageBroker|EnableWebSocketMessageBroker|@Resource\s*\(/;
/** A file that declares a constant a path or matcher may name. */
const CONSTANTS =
  /\bstatic\s+final\s+String|\bfinal\s+static\s+String|\bconst\s+val\b|^\s*(?:public\s+)?String(?:\s*\[\])?\s+[A-Z_][A-Z0-9_]*\s*=|\bval\s+[A-Z_][A-Z0-9_]*\s*=\s*(?:arrayOf|listOf)/m;
const TYPE_NAME = /\b(?:class|interface|object|enum|record)\s+([A-Za-z_][A-Za-z0-9_]*)/g;

/** Analyse one in-memory file as if it were the whole repository. */
export async function analyseSpringFile(file: string, contents: string): Promise<SpringFileAnalysis> {
  await loadJvmGrammars();
  const analysis = analyseJvm([parseJvmFile(file, contents)], SINGLE_MODULE);
  return { entries: analysis.entries, gaps: analysis.gaps };
}

export async function extractSpringEndpoints(args: { root: string; exclude: readonly string[] }): Promise<SpringResult> {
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

  const contents = new Map<string, string>();
  const declaredIn = new Map<string, string[]>();
  const wanted: string[] = [];
  let relevant = false;
  for (const relative of files) {
    let text: string;
    try {
      text = await fs.readFile(path.join(args.root, relative), 'utf8');
    } catch {
      continue;
    }
    contents.set(relative, text);
    const isRelevant = RELEVANT.test(text);
    relevant ||= isRelevant;
    if (isRelevant || CONSTANTS.test(text)) wanted.push(relative);
    for (const match of text.matchAll(TYPE_NAME)) {
      const name = match[1] as string;
      const bucket = declaredIn.get(name) ?? [];
      if (!bucket.includes(relative)) bucket.push(relative);
      declaredIn.set(name, bucket);
    }
  }
  if (!relevant) return EMPTY;

  await loadJvmGrammars();
  const parsed = new Map<string, JvmFile>();
  const gaps: Gap[] = [];
  const parse = (relative: string): void => {
    if (parsed.has(relative)) return;
    const text = contents.get(relative);
    if (text === undefined) return;
    try {
      parsed.set(relative, parseJvmFile(relative, text));
    } catch (error) {
      gaps.push({
        extractor: 'endpoints',
        kind: 'source-parse-failed',
        message: `${relative} could not be parsed (${error instanceof Error ? error.message : String(error)}). Endpoints declared in it are not documented.`,
        source: { file: relative, line: 1 },
      });
    }
  };
  for (const relative of wanted) parse(relative);

  // Follow the type hierarchy outward: a prefix or mapping may be inherited.
  const tried = new Set<string>();
  for (let changed = true; changed; ) {
    changed = false;
    for (const file of [...parsed.values()]) {
      for (const type of file.types) {
        for (const name of type.supertypes) {
          if (tried.has(name)) continue;
          tried.add(name);
          for (const relative of declaredIn.get(name) ?? []) {
            if (parsed.has(relative)) continue;
            parse(relative);
            changed = true;
          }
        }
      }
    }
  }

  const modules = buildModuleScope(await readBuildFiles(args));
  const analysis = analyseJvm([...parsed.values()], modules);
  if (analysis.entries.length === 0 && analysis.gaps.length === 0 && gaps.length === 0) return EMPTY;
  const extra = analysis.entries.length > 0 ? await contextPathGaps(args) : [];
  // Request / response shapes get their fields from the declarations they name (shapes/jvm.ts).
  const shaped = fillJvmShapes(analysis.entries, { contents, declaredIn, scopeOf: (file) => parsed.get(file) });
  return {
    found: true,
    entries: shaped.entries,
    gaps: [...gaps, ...analysis.gaps, ...extra],
    frameworks: analysis.frameworks,
    ...(shaped.shapes.length === 0 ? {} : { shapes: shaped.shapes }),
  };
}

async function readBuildFiles(args: { root: string; exclude: readonly string[] }): Promise<BuildFile[]> {
  const files = (
    await fg(['**/pom.xml', '**/build.gradle', '**/build.gradle.kts'], {
      cwd: args.root,
      ignore: [...args.exclude, '**/target/**', '**/build/**', '**/node_modules/**'],
      onlyFiles: true,
    })
  )
    .map(toPosix)
    .sort(compareStrings);
  const out: BuildFile[] = [];
  for (const relative of files) {
    try {
      out.push({ path: relative, contents: await fs.readFile(path.join(args.root, relative), 'utf8') });
    } catch {
      continue;
    }
  }
  return out;
}

/** Configuration keys that prefix every endpoint at runtime. */
const ROOT_PATH_KEYS = /^\s*((?:server\.servlet\.)?context-path|spring\.webflux\.base-path|quarkus\.(?:http\.root-path|resteasy(?:-reactive)?\.path|rest\.path)|micronaut\.server\.context-path)\s*[:=]\s*\S/;

/**
 * `server.servlet.context-path` (and its WebFlux, Quarkus and Micronaut
 * equivalents) prefixes every URL the application serves, but it is
 * per-profile configuration, so it is reported rather than applied: the paths
 * documented are the ones the code declares.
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
    let text: string;
    try {
      text = await fs.readFile(path.join(args.root, relative), 'utf8');
    } catch {
      continue;
    }
    const lines = text.split(/\r?\n/);
    const index = lines.findIndex((line) => ROOT_PATH_KEYS.test(line));
    if (index === -1) continue;
    const value = /[:=]\s*["']?([^\s"'#]+)/.exec(lines[index] as string)?.[1] ?? '';
    gaps.push({
      extractor: 'endpoints',
      kind: 'spring-context-path-not-applied',
      message:
        `A root path ('${value}') is configured here. It prefixes every endpoint at ` +
        'runtime but is deployment configuration, so the documented paths do not include it.',
      source: { file: relative, line: index + 1 },
    });
  }
  return gaps;
}

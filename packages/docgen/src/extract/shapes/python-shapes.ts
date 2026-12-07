import fg from '../../util/glob.js';
import type { Gap } from '../../types/core.js';
import type { EndpointEntry, ShapeRef } from '../../types/entries.js';
import { loadGrammar } from '../../parse/tree-sitter.js';
import { PyProject } from './python-module.js';
import type { PyClass, PyFunction, PyModule } from './python-module.js';
import { PyShapeReader } from './python-models.js';
import type { PyRead } from './python-models.js';
import { pyString, pyTypeFacts } from './python-types.js';

/**
 * Request and response shapes of Python endpoints.
 *
 * FastAPI: the request body is the one handler parameter annotated with a
 * pydantic model of the repository (or marked `Body(...)`); the response is
 * `response_model=` on the route decorator, else the return annotation when it
 * is a model. Django REST framework: a router-registered ViewSet's
 * `serializer_class` (also inherited, unless `get_serializer_class` decides at
 * runtime) is the response of every route and the request of POST, PUT and
 * PATCH; an `@action` uses its own `serializer_class=` or is left unnamed.
 * The Python endpoint readers are text-based; this reads the same files with
 * the Python syntax tree.
 */

const FASTAPI_VERBS = /\.(get|post|put|patch|delete|head|options|api_route)$/;
/** Parameter markers that make a model-typed parameter something other than the body. */
const NOT_BODY = /^(Depends|Security|Query|Path|Header|Cookie|Form|File)\s*\(/;
const BODY_METHODS = new Set(['POST', 'PUT', 'PATCH']);

const framework = (entry: EndpointEntry): string | undefined => entry.application?.split(':')[1];

export async function resolvePythonShapes(args: {
  readonly root: string;
  readonly exclude: readonly string[];
  readonly entries: readonly EndpointEntry[];
}): Promise<{ entries: readonly EndpointEntry[]; shapes: readonly ShapeRef[]; gaps: readonly Gap[] }> {
  const candidates = args.entries.filter((entry) =>
    entry.source.file.endsWith('.py') && (framework(entry) === 'fastapi' || (framework(entry) === 'django' && entry.handler !== undefined)));
  if (candidates.length === 0) return { entries: args.entries, shapes: [], gaps: [] };
  await loadGrammar('python');
  const files = await fg('**/*.py', { cwd: args.root, ignore: [...args.exclude, '**/node_modules/**', '**/.venv/**', '**/venv/**'], onlyFiles: true });
  const project = new PyProject(args.root, new Set(files));
  const reader = new PyShapeReader(project);

  const replaced = new Map<EndpointEntry, EndpointEntry>();
  // One at a time: the reader's cycle guard follows the reading in progress.
  for (const entry of candidates) {
    const shapes = framework(entry) === 'fastapi'
      ? await fastApiShapes(project, reader, entry)
      : await drfShapes(project, reader, entry);
    if (shapes.request === undefined && shapes.response === undefined) continue;
    replaced.set(entry, {
      ...entry,
      ...(shapes.request === undefined ? {} : { requestShape: shapes.request }),
      ...(shapes.response === undefined ? {} : { responseShape: shapes.response }),
    });
  }
  return { entries: args.entries.map((entry) => replaced.get(entry) ?? entry), shapes: reader.nestedShapes(), gaps: [] };
}

interface Named {
  readonly request?: ShapeRef;
  readonly response?: ShapeRef;
}

const withRead = (name: string, kind: string, read: PyRead | undefined): ShapeRef =>
  read === undefined ? { name, kind } : { name: read.name, kind: read.kind, source: read.source, fields: read.fields, fieldsComplete: read.complete };

async function fastApiShapes(project: PyProject, reader: PyShapeReader, entry: EndpointEntry): Promise<Named> {
  const module = await project.module(entry.source.file);
  const line = entry.source.line;
  if (module === undefined || line === undefined) return {};
  const handler = module.functions.find((fn) => fn.lines.includes(line));
  const decorator = handler?.decorators[handler.lines.indexOf(line)];
  if (handler === undefined || decorator === undefined || !FASTAPI_VERBS.test(decorator.callee)) return {};

  const request = entry.requestShape ?? await fastApiBody(module, reader, handler);
  let response = entry.responseShape;
  if (response === undefined) {
    const declared = decorator.kwargs.get('response_model');
    if (declared !== undefined && declared !== 'None') response = await pythonShape(module, reader, declared);
    else if (declared === undefined && handler.returns !== undefined) {
      const facts = pyTypeFacts(handler.returns);
      if (facts.named !== undefined && await reader.isModel(module, facts.named)) response = await pythonShape(module, reader, handler.returns);
    }
  }
  return { ...(request === undefined ? {} : { request }), ...(response === undefined ? {} : { response }) };
}

/** The single body parameter: annotated with a repository model and not a dependency or query/path marker. */
async function fastApiBody(module: PyModule, reader: PyShapeReader, handler: PyFunction): Promise<ShapeRef | undefined> {
  const bodies: string[] = [];
  for (const parameter of handler.parameters) {
    if (parameter.annotation === undefined || parameter.name === 'self') continue;
    const marker = parameter.default !== undefined && NOT_BODY.test(parameter.default) ? true
      : /^Annotated\[.*,\s*(Depends|Security|Query|Path|Header|Cookie|Form|File)\s*\(/s.test(parameter.annotation);
    if (marker) continue;
    const explicitBody = (parameter.default !== undefined && /^Body\s*\(/.test(parameter.default)) || /^Annotated\[.*,\s*Body\s*\(/s.test(parameter.annotation);
    const facts = pyTypeFacts(parameter.annotation);
    if (explicitBody || (facts.named !== undefined && await reader.isModel(module, facts.named))) bodies.push(parameter.annotation);
  }
  // Several body parameters are embedded under their names: not one model's shape.
  if (bodies.length !== 1) return undefined;
  return pythonShape(module, reader, bodies[0] as string);
}

/** A shape for an annotation: the model's fields when it names one model directly (not a list of them). */
async function pythonShape(module: PyModule, reader: PyShapeReader, annotation: string): Promise<ShapeRef> {
  const name = annotation.replace(/^(['"])(.*)\1$/s, '$2').trim();
  const facts = pyTypeFacts(name);
  if (facts.named === undefined || facts.list || facts.named !== name) return { name, kind: 'pydantic' };
  return withRead(name, 'pydantic', await reader.readModel(module, name));
}

async function drfShapes(project: PyProject, reader: PyShapeReader, entry: EndpointEntry): Promise<Named> {
  const handler = entry.handler;
  if (handler?.line === undefined || !handler.file.endsWith('.py')) return {};
  const module = await project.module(handler.file);
  const cls = module === undefined ? undefined : [...module.classes.values()].find((item) => item.line === handler.line);
  if (module === undefined || cls === undefined) return {};
  const serializer = await viewSerializer(project, module, cls, lastSegment(entry.path));
  if (serializer === undefined) return {};
  const shape = withRead(serializer.name, 'drf-serializer', await reader.readSerializer(serializer.module, serializer.name));
  return {
    ...(BODY_METHODS.has(entry.method) && entry.requestShape === undefined ? { request: shape } : {}),
    ...(entry.method !== 'DELETE' && entry.responseShape === undefined ? { response: shape } : {}),
  };
}

const lastSegment = (path: string): string => path.replace(/\/+$/, '').split('/').pop() ?? '';

/**
 * The serializer a ViewSet route uses: an `@action`'s own `serializer_class=`
 * when the route is that action's (none otherwise), else `serializer_class`
 * on the class or the nearest base in the repository. Undefined when
 * `get_serializer_class` chooses at runtime.
 */
async function viewSerializer(project: PyProject, module: PyModule, cls: PyClass, segment: string): Promise<{ module: PyModule; name: string } | undefined> {
  const action = cls.actions.find((item) => (pyString(item.kwargs.get('url_path')) ?? item.kwargs.get('__name__')) === segment);
  if (action !== undefined) {
    const own = action.kwargs.get('serializer_class');
    return own === undefined ? undefined : { module, name: own };
  }
  let current: { module: PyModule; cls: PyClass } | undefined = { module, cls };
  for (let depth = 0; current !== undefined && depth < 8; depth += 1) {
    if (current.cls.methods.includes('get_serializer_class')) return undefined;
    const assigned = current.cls.assignments.find((item) => item.name === 'serializer_class')?.value;
    if (assigned !== undefined) return /^[\w.]+$/.test(assigned) ? { module: current.module, name: assigned } : undefined;
    let next: { module: PyModule; cls: PyClass } | undefined;
    for (const base of current.cls.bases) {
      next = await project.findClass(current.module, base.replace(/\[.*$/s, ''));
      if (next !== undefined) break;
    }
    current = next;
  }
  return undefined;
}

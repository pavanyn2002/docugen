import type { SourceRef } from '../../types/core.js';
import type { HttpMethod, ShapeRef } from '../../types/entries.js';
import type { Authorization } from './aspnet-auth.js';
import { guardLabels } from './aspnet-mapped.js';
import type { Model } from './aspnet-model.js';
import { nearest } from './aspnet-model.js';
import { minimalRequestShape, responseShape, shapeOfResultExpression } from './aspnet-shapes.js';
import type { CsAttribute, CsCall, CsExpr, CsFunction, CsParam, CsStmt } from './aspnet-syntax.js';
import { isTrue, named } from './aspnet-values.js';

/**
 * What a minimal-API handler says about its endpoint: guards written as
 * attributes on it, whether it is hidden from the API description, and the
 * request and response shapes its signature makes unambiguous.
 *
 * A handler is a lambda (`[Authorize] async (Todo todo, TodoDb db) => …`) or
 * a method group (`Handlers.Get`, `GetAllItems`). A method group is followed
 * only when exactly one method in the repository can be meant.
 */

export interface HandlerInfo {
  readonly guards: readonly string[];
  readonly specExcluded: boolean;
  readonly handler?: SourceRef;
  readonly requestShape?: ShapeRef;
  readonly responseShape?: ShapeRef;
}

const NONE: HandlerInfo = Object.freeze({ guards: [], specExcluded: false });

/** The handler argument of a `MapGet(pattern, handler)`-style call. */
export function handlerArgument(call: CsCall): CsExpr | undefined {
  const byName = named(call.args, 'handler') ?? named(call.args, 'requestDelegate');
  if (byName !== undefined) return byName;
  return call.args.length >= 2 ? call.args[call.args.length - 1]?.value : undefined;
}

/** Hidden from the generated API description by an attribute. */
export function excludedByAttributes(attributes: readonly CsAttribute[]): boolean {
  return attributes.some(
    (attribute) =>
      attribute.name === 'ExcludeFromDescription' ||
      (attribute.name === 'ApiExplorerSettings' && isTrue(named(attribute.args, 'IgnoreApi'))),
  );
}

export function readHandler(
  call: CsCall,
  method: HttpMethod,
  routeParams: readonly string[],
  file: string,
  context: { readonly model: Model; readonly auth: Authorization; readonly services: ReadonlySet<string> },
): HandlerInfo {
  const handler = handlerArgument(call);
  if (handler === undefined) return NONE;
  const { model, auth, services } = context;
  if (handler.k === 'lambda') {
    const response = (handler.returnType === undefined ? undefined : responseShape(handler.returnType, [])) ?? lambdaResult(handler.body);
    const request = minimalRequestShape(handler.params, method, routeParams, services);
    return {
      guards: guardLabels(handler.attributes, file, model, auth),
      specExcluded: excludedByAttributes(handler.attributes),
      handler: { file, line: handler.line },
      ...(request === undefined ? {} : { requestShape: request }),
      ...(response === undefined ? {} : { responseShape: response }),
    };
  }
  if (handler.k !== 'name') return NONE;
  const target = methodGroup(model, handler.path, file);
  if (target === undefined) return NONE;
  const request = minimalRequestShape(target.params, method, routeParams, services);
  const response = responseShape(target.returnType, target.attributes);
  return {
    guards: guardLabels(target.attributes, target.file, model, auth),
    specExcluded: excludedByAttributes(target.attributes),
    handler: { file: target.file, line: target.line },
    ...(request === undefined ? {} : { requestShape: request }),
    ...(response === undefined ? {} : { responseShape: response }),
  };
}

/** `Handlers.Get` → the one method `Get` of a type `Handlers`; `Get` → the one in the calling file. */
function methodGroup(model: Model, path: readonly string[], file: string): CsFunction | undefined {
  const name = path[path.length - 1] as string;
  const owner = path.length >= 2 ? path[path.length - 2] : undefined;
  const candidates = model
    .functionsNamed(name)
    .filter((fn) => (fn.kind === 'method' || fn.kind === 'local') && (owner === undefined ? fn.file === file : fn.ownerType === owner));
  const chosen = candidates.length > 1 ? nearest(candidates, file, model.projectOf) : candidates;
  return chosen.length === 1 ? chosen[0] : undefined;
}

/** The payload a lambda returns through a typed result, when every return names the same type. */
function lambdaResult(body: Extract<CsExpr, { k: 'lambda' }>['body']): ShapeRef | undefined {
  if (body.kind === 'expr') return shapeOfResultExpression(body.expr);
  const returned = returns(body.statements);
  const shapes = returned.map((value) => shapeOfResultExpression(value));
  const names = new Set(shapes.map((shape) => shape?.name));
  return names.size === 1 && shapes[0] !== undefined ? shapes[0] : undefined;
}

function returns(statements: readonly CsStmt[]): CsExpr[] {
  return statements.flatMap((statement): CsExpr[] => {
    if (statement.k === 'return') return statement.value === undefined ? [] : [statement.value];
    if (statement.k === 'block' || statement.k === 'loop') return returns(statement.body);
    if (statement.k === 'if') return statement.branches.flatMap((branch) => returns(branch));
    return [];
  });
}

/**
 * A `Map(pattern, handler)` registers an endpoint for every method only when
 * the handler is a request handler. On an application builder the same name
 * branches the middleware pipeline and takes `branch => { … }`, an implicitly
 * typed single-parameter lambda, so only a lambda with no parameters or with
 * typed parameters counts.
 */
export function isEndpointHandler(expression: CsExpr | undefined): boolean {
  if (expression?.k !== 'lambda') return false;
  return expression.params.length === 0 || expression.params.every((param: CsParam) => param.type !== '');
}

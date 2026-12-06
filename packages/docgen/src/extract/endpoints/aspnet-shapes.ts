import type { HttpMethod, ShapeRef } from '../../types/entries.js';
import { genericParts, simpleType } from './aspnet-syntax.js';
import type { CsAttribute, CsExpr, CsParam } from './aspnet-syntax.js';
import { named, positional } from './aspnet-values.js';

/**
 * Request and response shape names for ASP.NET Core actions and minimal-API
 * handlers. Only the type name is recorded, and only when the code makes it
 * unambiguous; a later pass reads the declared fields.
 */

/** Parameter attributes that say a value does not come from the request body. */
const NON_BODY_SOURCES: ReadonlySet<string> = new Set([
  'FromQuery', 'FromRoute', 'FromHeader', 'FromForm', 'FromServices', 'FromKeyedServices', 'AsParameters',
]);
const SIMPLE_TYPES: ReadonlySet<string> = new Set([
  'int', 'long', 'short', 'byte', 'uint', 'ulong', 'bool', 'string', 'char', 'decimal', 'double', 'float',
  'Guid', 'DateTime', 'DateTimeOffset', 'DateOnly', 'TimeOnly', 'TimeSpan', 'CancellationToken', 'object',
  'IFormFile', 'IFormFileCollection', 'IFormCollection', 'HttpContext', 'HttpRequest', 'HttpResponse',
  'ClaimsPrincipal', 'Stream', 'PipeReader', 'Uri', 'Int32', 'Int64', 'String', 'Boolean', 'dynamic',
]);
/**
 * A minimal-API parameter of a complex type comes from the body unless it is a
 * registered service, which only the running container knows. These names are
 * services by universal convention; the repository's own registrations are
 * added by the caller.
 */
const SERVICE_NAME = /(?:Context|Db|Service|Services|Repository|Manager|Client|Logger|Factory|Provider|Store|Handler|Sender|Mediator|Bus|Publisher|Cache|Validator|Options|Settings|Configuration|Environment)$/;
const BODY_METHODS: ReadonlySet<HttpMethod> = new Set(['POST', 'PUT', 'PATCH']);

const csharp = (name: string): ShapeRef => ({ name, kind: 'csharp' });

function attributeNames(param: CsParam): readonly string[] {
  return param.attributes.map((attribute) => attribute.name);
}

function isComplex(type: string): boolean {
  const simple = simpleType(type);
  return type !== '' && !SIMPLE_TYPES.has(simple) && !/^I[A-Z]/.test(simple) && !type.endsWith('[]') && !SIMPLE_TYPES.has(simple.replace(/\?$/, ''));
}

/**
 * A controller action's body: the `[FromBody]` parameter, or — under
 * `[ApiController]`, which infers it — the only complex-typed parameter. Two
 * candidates mean the inference is not ours to make.
 */
export function controllerRequestShape(params: readonly CsParam[], apiController: boolean): ShapeRef | undefined {
  const candidates: string[] = [];
  for (const param of params) {
    const attributes = attributeNames(param);
    if (attributes.includes('FromBody')) return csharp(param.type);
    if (attributes.some((name) => NON_BODY_SOURCES.has(name)) || !isComplex(param.type)) continue;
    candidates.push(param.type);
  }
  return apiController && candidates.length === 1 ? csharp(candidates[0] as string) : undefined;
}

/**
 * A minimal-API handler's body: the `[FromBody]` parameter, or for a method
 * that takes a body the one complex parameter that is not a route value and
 * not a service.
 */
export function minimalRequestShape(
  params: readonly CsParam[],
  method: HttpMethod,
  routeParams: readonly string[],
  services: ReadonlySet<string>,
): ShapeRef | undefined {
  const candidates: string[] = [];
  for (const param of params) {
    const attributes = attributeNames(param);
    if (attributes.includes('FromBody')) return csharp(param.type);
    if (attributes.some((name) => NON_BODY_SOURCES.has(name)) || !isComplex(param.type)) continue;
    if (routeParams.includes(param.name)) continue;
    const simple = simpleType(param.type).replace(/\?$/, '');
    if (services.has(simple) || SERVICE_NAME.test(simple)) continue;
    candidates.push(param.type);
  }
  return BODY_METHODS.has(method) && candidates.length === 1 ? csharp(candidates[0] as string) : undefined;
}

/** Results that carry no payload type of their own. */
const UNTYPED_RESULT = /^(?:I?ActionResult|IResult|IConvertToActionResult|Results|HttpResponseMessage|void|Task|ValueTask|object|dynamic)$/;
/** Typed results (Microsoft.AspNetCore.Http.HttpResults) that carry no payload. */
const NO_PAYLOAD: ReadonlySet<string> = new Set([
  'NoContent', 'NotFound', 'BadRequest', 'Conflict', 'UnprocessableEntity', 'ValidationProblem', 'StatusCodeHttpResult',
  'EmptyHttpResult', 'Ok', 'Created', 'Accepted', 'CreatedAtRoute', 'AcceptedAtRoute', 'InternalServerError',
]);
/** Typed results for a success status. */
const SUCCESS_RESULTS: ReadonlySet<string> = new Set([
  'Ok', 'Created', 'CreatedAtRoute', 'Accepted', 'AcceptedAtRoute', 'JsonHttpResult',
]);

/**
 * The payload type a declared return type promises: `ActionResult<T>`,
 * `Task<T>`, `Results<Ok<T>, NotFound>` (when one success result carries a
 * type), or `T` itself. `IActionResult`, `IResult` and other untyped results
 * say nothing, so nothing is returned.
 */
export function shapeOfReturnType(returnType: string): string | undefined {
  let type = returnType.replace(/\?$/, '');
  for (;;) {
    const { name, args } = genericParts(type);
    if ((name === 'Task' || name === 'ValueTask') && args.length === 1) {
      type = (args[0] as string).replace(/\?$/, '');
      continue;
    }
    if (name === 'ActionResult' && args.length === 1) return args[0];
    if (name === 'Results') {
      const typed = new Set(args.flatMap((arg) => {
        const inner = genericParts(arg);
        return SUCCESS_RESULTS.has(inner.name) && inner.args.length === 1 ? [inner.args[0] as string] : [];
      }));
      return typed.size === 1 ? [...typed][0] : undefined;
    }
    if (SUCCESS_RESULTS.has(name)) return args.length === 1 ? args[0] : undefined;
    if (args.length === 0 && (UNTYPED_RESULT.test(name) || /Result$/.test(name) || NO_PAYLOAD.has(name))) return undefined;
    if (UNTYPED_RESULT.test(name) || /HttpResult$/.test(name)) return undefined;
    return type === '' ? undefined : type;
  }
}

/** The success status of a `[ProducesResponseType]`, 200 when it names none. */
function statusOf(expression: CsExpr | undefined): number | undefined {
  if (expression === undefined) return 200;
  if (expression.k === 'int') return expression.value;
  if (expression.k === 'name') {
    const status = /^Status(\d{3})/.exec(expression.path[expression.path.length - 1] as string)?.[1];
    return status === undefined ? undefined : Number(status);
  }
  return undefined;
}

/**
 * The one success payload type declared by `[ProducesResponseType(typeof(T), 200)]`,
 * `[ProducesResponseType<T>(200)]`, `[ProducesResponseType(200, Type = typeof(T))]`
 * or `[Produces(typeof(T))]`; undefined when none or several are declared.
 */
export function shapeOfProducesAttributes(attributes: readonly CsAttribute[]): string | undefined {
  const types = new Set<string>();
  for (const attribute of attributes) {
    if (attribute.name === 'Produces') {
      const type = named(attribute.args, 'Type') ?? attribute.args.find((arg) => arg.value.k === 'typeof')?.value;
      if (type?.k === 'typeof') types.add(type.type);
      continue;
    }
    if (attribute.name !== 'ProducesResponseType') continue;
    const first = positional(attribute.args, 0);
    let type: string | undefined;
    let status: number | undefined;
    if (attribute.generic.length === 1) {
      type = attribute.generic[0];
      status = statusOf(first);
    } else if (first?.k === 'typeof') {
      type = first.type;
      status = statusOf(positional(attribute.args, 1));
    } else {
      const typed = named(attribute.args, 'Type');
      type = typed?.k === 'typeof' ? typed.type : undefined;
      status = statusOf(first);
    }
    if (type !== undefined && status !== undefined && status >= 200 && status < 300) types.add(type);
  }
  return types.size === 1 ? [...types][0] : undefined;
}

/** A response shape from a return type, falling back to declared `[ProducesResponseType]`s. */
export function responseShape(returnType: string, attributes: readonly CsAttribute[]): ShapeRef | undefined {
  const name = shapeOfReturnType(returnType) ?? shapeOfProducesAttributes(attributes);
  return name === undefined ? undefined : csharp(name);
}

/**
 * The type a minimal-API lambda returns through `TypedResults.Ok(new T(...))`
 * or `Results.Created(uri, new T(...))`: only a `new` expression names the type.
 */
export function shapeOfResultExpression(expression: CsExpr): ShapeRef | undefined {
  if (expression.k !== 'call' || expression.receiver?.k !== 'name') return undefined;
  const owner = expression.receiver.path.join('.');
  if (owner !== 'TypedResults' && owner !== 'Results') return undefined;
  if (!SUCCESS_RESULTS.has(expression.name)) return undefined;
  if (expression.generic.length === 1) return csharp(expression.generic[0] as string);
  const value = expression.args.filter((arg) => arg.name === undefined).pop()?.value;
  return value?.k === 'new' && value.type !== '' ? csharp(value.type) : undefined;
}

import type { Authorization } from './aspnet-auth.js';
import { withAnonymousOverride } from './aspnet-auth.js';
import type { Model } from './aspnet-model.js';
import { chainMethods, classChain, guardLabels, mappedGap } from './aspnet-mapped.js';
import type { MappedEndpoint, MappedResult } from './aspnet-mapped.js';
import { shapeOfReturnType } from './aspnet-shapes.js';
import type { CsFunction, CsType } from './aspnet-syntax.js';
import { evaluateString, positional } from './aspnet-values.js';

/**
 * SignalR hubs: `app.MapHub<ChatHub>("/hubs/chat")`.
 *
 * The mapping is a `WS` endpoint (the connection), and each public method of
 * the hub class is an `EVENT` a client can invoke on it, at
 * `/hubs/chat#MethodName` (`[HubMethodName("x")]` renames it). Lifecycle
 * overrides (`OnConnectedAsync`, `OnDisconnectedAsync`) and `Dispose` are not
 * invocable. `[Authorize]` on the hub guards the connection and every method;
 * on a method, that method.
 */

const LIFECYCLE: ReadonlySet<string> = new Set(['OnConnectedAsync', 'OnDisconnectedAsync', 'Dispose', 'DisposeAsync']);

const isFrameworkHub = (base: { simple: string; args: readonly string[] }): boolean => base.simple === 'Hub' && base.args.length <= 1;

/** Whether a class is a SignalR hub, through in-repo base classes. */
export function isHub(model: Model, type: CsType): boolean {
  return classChain(model, type, isFrameworkHub).reached;
}

export function hubEndpoints(
  model: Model,
  hubName: string,
  hubPath: string,
  site: { readonly file: string; readonly line: number },
  auth: Authorization,
): MappedResult {
  const resolved = model.resolveType(hubName, site.file);
  if (resolved.kind !== 'found') {
    return {
      endpoints: [{ method: 'WS', path: hubPath, protocol: 'signalr', file: site.file, line: site.line, middleware: [] }],
      gaps: [
        mappedGap(
          'aspnet-hub-not-extracted',
          resolved.kind === 'missing'
            ? `The SignalR hub '${hubName}' mapped here is not declared in this repository, so its methods are not documented.`
            : `The SignalR hub '${hubName}' mapped here is declared ${resolved.count} times in this repository, so which one is served is not established and its methods are not documented.`,
          site.file,
          site.line,
        ),
      ],
    };
  }
  const hub = resolved.type;
  const { chain, reached, unresolved } = classChain(model, hub, isFrameworkHub);
  const classAttributes = chain.flatMap((parts) => parts.flatMap((part) => part.attributes));
  const classGuards = guardLabels(classAttributes, hub.file, model, auth);
  const gaps = unresolved === undefined || reached
    ? []
    : [
        mappedGap(
          'aspnet-hub-base-unresolved',
          `The SignalR hub '${hub.name}' derives from '${unresolved}', which is not declared in this repository; methods it inherits from there are not documented.`,
          hub.file,
          hub.line,
        ),
      ];

  const endpoints: MappedEndpoint[] = [
    {
      method: 'WS',
      path: hubPath,
      protocol: 'signalr',
      file: site.file,
      line: site.line,
      handler: { file: hub.file, line: hub.line },
      middleware: withAnonymousOverride(classGuards),
    },
  ];
  const invocable = (fn: CsFunction): boolean =>
    fn.modifiers.includes('public') &&
    !fn.modifiers.includes('static') &&
    !fn.isGeneric &&
    !(fn.modifiers.includes('override') && LIFECYCLE.has(fn.name)) &&
    !LIFECYCLE.has(fn.name);
  for (const { fn } of chainMethods(chain, invocable)) {
    const renamed = fn.attributes.find((attribute) => attribute.name === 'HubMethodName');
    const event = renamed === undefined ? fn.name : (evaluateString(positional(renamed.args), model.constants) ?? fn.name);
    const response = shapeOfReturnType(fn.returnType);
    endpoints.push({
      method: 'EVENT',
      path: hubPath,
      event,
      protocol: 'signalr',
      file: fn.file,
      line: fn.line,
      handler: { file: fn.file, line: fn.line },
      middleware: withAnonymousOverride([...classGuards, ...guardLabels(fn.attributes, fn.file, model, auth)]),
      ...(response === undefined ? {} : { responseShape: { name: response, kind: 'csharp' } }),
    });
  }
  return { endpoints, gaps, type: hub };
}

import type { Gap, SourceRef } from '../../types/core.js';
import type { GatewaySource } from './discover.js';
import type { GatewayFileRead, GatewayGuard, GatewayReadResult, GatewayRoute, GatewayRouter } from './types.js';
import { gatewayGap } from './types.js';
import { AWS, apiKeyGuard, authorizerGuard, awsRoute, codeDir } from './aws-shared.js';
import type { AuthorizerType } from './aws-shared.js';
import { readApiGatewayOpenApi } from './aws-openapi.js';
import { bool, list, record, refAt, str } from './yaml.js';
import type { Json, YamlDoc } from './yaml.js';

/**
 * AWS API Gateway in SAM and CloudFormation templates.
 *
 * SAM: an `AWS::Serverless::Api` / `HttpApi` sets `Auth.DefaultAuthorizer`
 * and its `Authorizers`; each function event (`Events.*` of type `Api` or
 * `HttpApi`) is a route that may override it with `Auth.Authorizer` (`NONE`
 * is a deliberate opening). An event without `RestApiId` / `ApiId` belongs to
 * the implicit API, configured under `Globals`.
 *
 * CloudFormation: `AWS::ApiGateway::Method` with `AuthorizationType` /
 * `AuthorizerId` on a resource whose path is assembled from the
 * `AWS::ApiGateway::Resource` tree, and `AWS::ApiGatewayV2::Route`.
 *
 * Routes forward to a function's code directory (`CodeUri`), the strongest
 * link to an application docgen can have.
 */

type Resources = Readonly<Record<string, Record<string, Json>>>;

export function readAwsTemplates(sources: readonly GatewaySource[]): GatewayReadResult {
  const routers: GatewayRouter[] = [];
  const gaps: Gap[] = [];
  const files: GatewayFileRead[] = [];
  for (const source of sources) {
    for (const [index, doc] of (source.yaml?.docs ?? []).entries()) {
      const root = record(doc.value);
      const resources = record(root['Resources']) as Resources;
      const types = Object.values(resources).map((resource) => str(record(resource)['Type']) ?? '');
      if (!types.some((type) => /^AWS::(?:Serverless::(?:Api|HttpApi|Function)|ApiGateway(?:V2)?::)/.test(type))) continue;
      const read = readTemplate(source.file, doc, root, resources);
      if (read.routes.length === 0 && read.gaps.length === 0) continue;
      files.push({ file: source.file, kind: AWS });
      gaps.push(...read.gaps);
      routers.push({ kind: AWS, id: `${source.file}#${index}`, file: source.file, selection: 'priority', routes: read.routes, globalGuards: read.global });
    }
  }
  return { routers, gaps, files };
}

interface ApiAuth {
  readonly defaultAuthorizer?: string;
  readonly authorizers: Record<string, Json>;
  readonly apiKeyRequired: boolean;
  readonly source: SourceRef;
}

function readTemplate(file: string, doc: YamlDoc, root: Record<string, Json>, resources: Resources): { routes: readonly GatewayRoute[]; global: readonly GatewayGuard[]; gaps: readonly Gap[] } {
  const routes: GatewayRoute[] = [];
  const gaps: Gap[] = [];
  const global: GatewayGuard[] = [];
  const globals = record(root['Globals']);
  const apiAuth = (auth: Json, source: SourceRef): ApiAuth => {
    const body = record(auth);
    const defaultAuthorizer = str(body['DefaultAuthorizer']);
    return {
      ...(defaultAuthorizer === undefined ? {} : { defaultAuthorizer }),
      authorizers: record(body['Authorizers']),
      apiKeyRequired: bool(body['ApiKeyRequired']) === true,
      source,
    };
  };
  const apis = new Map<string, ApiAuth>();
  apis.set('ServerlessRestApi', apiAuth(record(globals['Api'])['Auth'], refAt(file, doc, ['Globals', 'Api', 'Auth'])));
  apis.set('ServerlessHttpApi', apiAuth(record(globals['HttpApi'])['Auth'], refAt(file, doc, ['Globals', 'HttpApi', 'Auth'])));

  for (const [id, resource] of Object.entries(resources)) {
    const type = str(resource['Type']);
    const properties = record(resource['Properties']);
    if (type === 'AWS::Serverless::Api' || type === 'AWS::Serverless::HttpApi') {
      const inherited = apis.get(type === 'AWS::Serverless::Api' ? 'ServerlessRestApi' : 'ServerlessHttpApi');
      const own = apiAuth(properties['Auth'], refAt(file, doc, ['Resources', id, 'Properties', 'Auth']));
      const effective = properties['Auth'] === undefined && inherited !== undefined ? inherited : own;
      apis.set(id, effective);
      const definition = properties['DefinitionBody'];
      if (definition !== undefined) {
        const read = readApiGatewayOpenApi(file, doc, record(definition), ['Resources', id, 'Properties', 'DefinitionBody']);
        // SAM writes the API's DefaultAuthorizer into every operation of the body that declares no security of its own.
        const fallback = effective.defaultAuthorizer === undefined
          ? undefined
          : authorizerGuard(samAuthorizerType(effective.defaultAuthorizer, effective.authorizers), effective.defaultAuthorizer === 'AWS_IAM' ? undefined : effective.defaultAuthorizer, effective.source);
        routes.push(...read.routes.map((route) => (fallback === undefined || route.guards.length > 0 ? route : { ...route, guards: [fallback] })));
        gaps.push(...read.gaps);
      } else if (properties['DefinitionUri'] !== undefined) {
        gaps.push(gatewayGap('gateway-recognised-not-read', `SAM API \`${id}\` takes its definition from \`DefinitionUri\`; routes in that document are read only when it is an API Gateway OpenAPI file in the repository.`, refAt(file, doc, ['Resources', id, 'Properties', 'DefinitionUri'])));
      }
    }
  }

  const defaultCode = str(record(globals['Function'])['CodeUri']);
  for (const [id, resource] of Object.entries(resources)) {
    const type = str(resource['Type']);
    if (type !== 'AWS::Serverless::Function') continue;
    const properties = record(resource['Properties']);
    const code = str(properties['CodeUri']) ?? defaultCode;
    const upstreams = [id, ...(code === undefined || !isLocalCode(code) ? [] : [codeDir(file, code)])];
    for (const [eventName, eventValue] of Object.entries(record(properties['Events']))) {
      const event = record(eventValue);
      const eventType = str(event['Type']);
      if (eventType !== 'Api' && eventType !== 'HttpApi') continue;
      const props = record(event['Properties']);
      const at = refAt(file, doc, ['Resources', id, 'Properties', 'Events', eventName]);
      const apiRef = refId(props[eventType === 'Api' ? 'RestApiId' : 'ApiId']) ?? (eventType === 'Api' ? 'ServerlessRestApi' : 'ServerlessHttpApi');
      const api = apis.get(apiRef);
      const eventAuth = record(props['Auth']);
      const authorizer = str(eventAuth['Authorizer']) ?? api?.defaultAuthorizer;
      const guards: GatewayGuard[] = [];
      if (authorizer !== undefined) {
        const source = str(eventAuth['Authorizer']) !== undefined ? refAt(file, doc, ['Resources', id, 'Properties', 'Events', eventName, 'Properties', 'Auth', 'Authorizer']) : (api?.source ?? at);
        guards.push(authorizerGuard(samAuthorizerType(authorizer, api?.authorizers ?? {}), authorizer === 'AWS_IAM' || authorizer === 'NONE' ? undefined : authorizer, source));
      }
      const keyRequired = bool(eventAuth['ApiKeyRequired']) ?? api?.apiKeyRequired ?? false;
      if (keyRequired) guards.push(apiKeyGuard(at));
      const resourcePath = str(props['Path']);
      const method = str(props['Method']) ?? 'ANY';
      if (resourcePath === undefined) {
        // An HttpApi event with no path is the `$default` route: every request.
        routes.push({ ...awsRoute({ label: `SAM event ${id}.${eventName}`, source: at, resource: '/{proxy+}', method: 'ANY', upstreams, guards }), match: { type: 'all' }, priority: 0 });
        continue;
      }
      const route = awsRoute({ label: `SAM event ${id}.${eventName}`, source: at, resource: resourcePath, method, upstreams, guards });
      // SAM merges an event into a DefinitionBody operation of the same path and method, with the event's auth.
      routes.push({ ...route, priority: route.priority + 0.25 });
    }
  }

  // Default authorizers apply to everything their API serves.
  for (const [id, api] of apis) {
    if (api.defaultAuthorizer === undefined) continue;
    // The implicit APIs exist only when some function event uses them.
    if (id.startsWith('Serverless') && routes.length === 0) continue;
    global.push(authorizerGuard(samAuthorizerType(api.defaultAuthorizer, api.authorizers), api.defaultAuthorizer === 'AWS_IAM' ? undefined : api.defaultAuthorizer, api.source));
  }

  const cfn = readCloudFormation(file, doc, resources);
  routes.push(...cfn.routes);
  gaps.push(...cfn.gaps);
  // Each API has its own default. Only one shared by every API in the template applies to the whole template.
  const defaults = dedupeGuards(global);
  return { routes, global: defaults.length === 1 ? defaults : [], gaps };
}

/** A `CodeUri` that names a directory in the repository, not an S3 object or a built archive. */
function isLocalCode(code: string): boolean {
  return !code.includes('://') && !/\.(?:zip|jar|war)$/i.test(code);
}

function dedupeGuards(guards: readonly GatewayGuard[]): readonly GatewayGuard[] {
  const seen = new Set<string>();
  return guards.filter((guard) => (seen.has(guard.name) ? false : (seen.add(guard.name), true)));
}

/** A `!Ref X` / `{ Ref: X }` / `!GetAtt X.Arn` target's logical id. */
function refId(value: Json): string | undefined {
  const body = record(value);
  if (str(body['Ref']) !== undefined) return str(body['Ref']);
  const getAtt = body['Fn::GetAtt'];
  if (Array.isArray(getAtt)) return str(getAtt[0]);
  if (typeof getAtt === 'string') return getAtt.split('.')[0];
  return str(value);
}

function samAuthorizerType(name: string, authorizers: Record<string, Json>): AuthorizerType {
  if (name === 'AWS_IAM') return 'iam';
  if (name === 'NONE') return 'none';
  const def = record(authorizers[name]);
  if (def['UserPoolArn'] !== undefined) return 'cognito';
  if (def['FunctionArn'] !== undefined) return 'lambda';
  if (def['JwtConfiguration'] !== undefined) return 'jwt';
  return 'unknown';
}

/** Raw CloudFormation: REST API methods on the resource tree, and HTTP API routes. */
function readCloudFormation(file: string, doc: YamlDoc, resources: Resources): { routes: readonly GatewayRoute[]; gaps: readonly Gap[] } {
  const routes: GatewayRoute[] = [];
  const gaps: Gap[] = [];
  const resourcePath = (value: Json, depth = 0): string | undefined => {
    const body = record(value);
    const getAtt = body['Fn::GetAtt'];
    if (Array.isArray(getAtt) && getAtt[1] === 'RootResourceId') return '';
    const id = refId(value);
    const resource = id === undefined ? undefined : resources[id];
    if (resource === undefined || str(resource['Type']) !== 'AWS::ApiGateway::Resource' || depth > 30) return undefined;
    const properties = record(resource['Properties']);
    const parent = resourcePath(properties['ParentId'], depth + 1);
    const part = str(properties['PathPart']);
    return parent === undefined || part === undefined ? undefined : `${parent}/${part}`;
  };
  const authorizerOf = (value: Json): { readonly type: string; readonly name?: string } => {
    const id = refId(value);
    const properties = record(record(id === undefined ? undefined : resources[id])['Properties']);
    const name = str(properties['Name']) ?? id;
    return { type: (str(properties['Type']) ?? str(properties['AuthorizerType']) ?? '').toUpperCase(), ...(name === undefined ? {} : { name }) };
  };
  const integrationTarget = (uri: Json): readonly string[] => {
    const text = str(uri) ?? str(record(uri)['Fn::Sub']) ?? (Array.isArray(record(uri)['Fn::Sub']) ? str((record(uri)['Fn::Sub'] as Json[])[0]) : undefined);
    if (text !== undefined) {
      const host = /^https?:\/\/([^/:$]+)/.exec(text)?.[1];
      if (host !== undefined) return [host];
      const fn = /\$\{([A-Za-z0-9]+)\.Arn\}/.exec(text)?.[1];
      if (fn !== undefined) return functionUpstreams(fn);
    }
    const fn = refId(uri);
    return fn !== undefined && resources[fn] !== undefined ? functionUpstreams(fn) : [];
  };
  const functionUpstreams = (id: string): readonly string[] => {
    const properties = record(resources[id]?.['Properties']);
    const code = str(properties['CodeUri']) ?? str(properties['Code']);
    return [id, ...(code === undefined ? [] : [codeDir(file, code)])];
  };

  for (const [id, resource] of Object.entries(resources)) {
    const type = str(resource['Type']);
    const properties = record(resource['Properties']);
    const at = refAt(file, doc, ['Resources', id]);
    if (type === 'AWS::ApiGateway::Method') {
      const path = resourcePath(properties['ResourceId']);
      if (path === undefined) {
        gaps.push(gatewayGap('gateway-route-unread', `API Gateway method \`${id}\` is on a resource whose path docgen could not assemble from the template.`, at));
        continue;
      }
      const guards = methodGuards(str(properties['AuthorizationType']), authorizerOf(properties['AuthorizerId']), refAt(file, doc, ['Resources', id, 'Properties', 'AuthorizationType']));
      if (bool(properties['ApiKeyRequired']) === true) guards.push(apiKeyGuard(at));
      const upstreams = integrationTarget(record(properties['Integration'])['Uri']);
      routes.push(awsRoute({ label: `API Gateway method ${id}`, source: at, resource: path === '' ? '/' : path, method: str(properties['HttpMethod']) ?? 'ANY', upstreams, guards }));
    }
    if (type === 'AWS::ApiGatewayV2::Route') {
      const key = str(properties['RouteKey']) ?? '';
      const guards = methodGuards(str(properties['AuthorizationType']), authorizerOf(properties['AuthorizerId']), refAt(file, doc, ['Resources', id, 'Properties', 'AuthorizationType']));
      if (bool(properties['ApiKeyRequired']) === true) guards.push(apiKeyGuard(at));
      const integrationId = integrationOf(properties['Target']);
      const upstreams = integrationId === undefined ? [] : integrationTarget(record(resources[integrationId]?.['Properties'])['IntegrationUri']);
      if (key === '$default') {
        routes.push({ ...awsRoute({ label: `API Gateway route ${id}`, source: at, resource: '/{proxy+}', method: 'ANY', upstreams, guards }), match: { type: 'all' }, priority: 0 });
        continue;
      }
      const [method, routePath] = key.split(/\s+/, 2);
      if (method === undefined || routePath === undefined) {
        gaps.push(gatewayGap('gateway-route-unread', `API Gateway route \`${id}\` has a route key docgen does not read: \`${key}\`.`, at));
        continue;
      }
      routes.push(awsRoute({ label: `API Gateway route ${id}`, source: at, resource: routePath, method, upstreams, guards }));
    }
  }
  return { routes, gaps };
}

/** The integration a V2 route's `Target` names: `integrations/X`, `!Sub integrations/${X}`, `!Join ['/', [integrations, !Ref X]]`. */
function integrationOf(target: Json): string | undefined {
  const text = str(target) ?? str(record(target)['Fn::Sub']);
  if (text !== undefined) return /integrations\/\$?\{?([A-Za-z0-9]+)\}?$/.exec(text)?.[1];
  const join = list(record(target)['Fn::Join']);
  const last = list(join[1]).at(-1);
  return last === undefined ? undefined : refId(last);
}

function methodGuards(authorizationType: string | undefined, authorizer: { readonly type: string; readonly name?: string }, source: SourceRef): GatewayGuard[] {
  switch ((authorizationType ?? '').toUpperCase()) {
    case 'NONE':
      return [authorizerGuard('none', undefined, source)];
    case 'AWS_IAM':
      return [authorizerGuard('iam', undefined, source)];
    case 'COGNITO_USER_POOLS':
      return [authorizerGuard('cognito', authorizer.name, source)];
    case 'JWT':
      return [authorizerGuard('jwt', authorizer.name, source)];
    case 'CUSTOM':
      return [authorizerGuard(authorizer.type === 'JWT' ? 'jwt' : authorizer.type === 'COGNITO_USER_POOLS' ? 'cognito' : 'lambda', authorizer.name, source)];
    default:
      return [];
  }
}

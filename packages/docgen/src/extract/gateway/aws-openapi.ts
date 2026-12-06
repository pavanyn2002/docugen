import type { Gap, SourceRef } from '../../types/core.js';
import type { GatewaySource } from './discover.js';
import type { GatewayFileRead, GatewayGuard, GatewayReadResult, GatewayRoute, GatewayRouter } from './types.js';
import { AWS, apiKeyGuard, authorizerGuard, awsRoute } from './aws-shared.js';
import type { AuthorizerType } from './aws-shared.js';
import { record, refAt, str } from './yaml.js';
import type { Json, YamlDoc, YamlPath } from './yaml.js';

/**
 * API Gateway OpenAPI documents: `x-amazon-apigateway-*` extensions with the
 * standard `security` requirements, global and per operation. An operation's
 * `security: []` deliberately removes authentication and is recorded as
 * `public`.
 */

const METHODS = ['get', 'put', 'post', 'delete', 'options', 'head', 'patch', 'x-amazon-apigateway-any-method'];

export function readAwsOpenApiFiles(sources: readonly GatewaySource[]): GatewayReadResult {
  const routers: GatewayRouter[] = [];
  const gaps: Gap[] = [];
  const files: GatewayFileRead[] = [];
  for (const source of sources) {
    if (!source.text.includes('x-amazon-apigateway')) continue;
    for (const [index, doc] of (source.yaml?.docs ?? []).entries()) {
      const root = record(doc.value);
      if (root['paths'] === undefined || (root['openapi'] === undefined && root['swagger'] === undefined)) continue;
      const read = readApiGatewayOpenApi(source.file, doc, root, []);
      files.push({ file: source.file, kind: AWS });
      gaps.push(...read.gaps);
      routers.push({ kind: AWS, id: `${source.file}#openapi${index}`, file: source.file, selection: 'priority', routes: read.routes, globalGuards: read.global });
    }
  }
  return { routers, gaps, files };
}

/** Read one API Gateway OpenAPI document (a file, or a SAM `DefinitionBody`). */
export function readApiGatewayOpenApi(
  file: string,
  doc: YamlDoc,
  root: Record<string, Json>,
  base: YamlPath,
): { routes: readonly GatewayRoute[]; global: readonly GatewayGuard[]; gaps: readonly Gap[] } {
  const schemes = { ...record(root['securityDefinitions']), ...record(record(root['components'])['securitySchemes']) };
  const guardsFor = (requirements: Json, source: SourceRef): GatewayGuard[] | undefined => {
    if (!Array.isArray(requirements)) return undefined;
    if (requirements.length === 0) return [authorizerGuard('none', undefined, source)];
    // Alternatives: any one requirement object suffices. One alternative is the common case.
    const alternatives = requirements.map((requirement) => Object.keys(record(requirement)).map((name) => schemeGuard(name, record(schemes[name]), source)));
    if (alternatives.length === 1) return alternatives[0] as GatewayGuard[];
    return [{ name: `one of: ${alternatives.map((guards) => guards.map((guard) => guard.name).join(' + ')).join(' | ')}`, kind: AWS, source }];
  };
  const global = guardsFor(root['security'], refAt(file, doc, [...base, 'security'])) ?? [];
  const routes: GatewayRoute[] = [];
  for (const [resource, pathValue] of Object.entries(record(root['paths']))) {
    for (const [method, operationValue] of Object.entries(record(pathValue))) {
      if (!METHODS.includes(method.toLowerCase())) continue;
      const operation = record(operationValue);
      const at = refAt(file, doc, [...base, 'paths', resource, method]);
      const own = guardsFor(operation['security'], refAt(file, doc, [...base, 'paths', resource, method, 'security']));
      const integration = record(operation['x-amazon-apigateway-integration']);
      const host = /^https?:\/\/([^/:$]+)/.exec(str(integration['uri']) ?? '')?.[1];
      routes.push(awsRoute({
        label: `API Gateway operation ${method.toUpperCase()} ${resource}`,
        source: at,
        resource,
        method: method.toLowerCase() === 'x-amazon-apigateway-any-method' ? 'ANY' : method,
        upstreams: host === undefined ? [] : [host],
        guards: own ?? global,
      }));
    }
  }
  return { routes, global, gaps: [] };
}

function schemeGuard(name: string, scheme: Record<string, Json>, source: SourceRef): GatewayGuard {
  const authType = (str(scheme['x-amazon-apigateway-authtype']) ?? '').toLowerCase();
  const authorizerType = (str(record(scheme['x-amazon-apigateway-authorizer'])['type']) ?? '').toLowerCase();
  let type: AuthorizerType = 'unknown';
  if (authType === 'cognito_user_pools' || authorizerType === 'cognito_user_pools') type = 'cognito';
  else if (authType === 'awssigv4' || authType === 'aws_iam') type = 'iam';
  else if (authorizerType === 'jwt') type = 'jwt';
  else if (authType === 'custom' || authorizerType === 'token' || authorizerType === 'request') type = 'lambda';
  else if (str(scheme['type']) === 'apiKey' && /^x-api-key$/i.test(str(scheme['name']) ?? '')) return apiKeyGuard(source);
  return authorizerGuard(type, type === 'iam' ? undefined : name, source);
}

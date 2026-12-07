import path from 'node:path';
import type { Gap, SourceRef } from '../../types/core.js';
import type { GatewaySource } from './discover.js';
import type { GatewayFileRead, GatewayGuard, GatewayReadResult, GatewayRoute, GatewayRouter } from './types.js';
import { gatewayGap } from './types.js';
import { AWS, apiKeyGuard, authorizerGuard, awsRoute, codeDir } from './aws-shared.js';
import type { AuthorizerType } from './aws-shared.js';
import { bool, list, record, refAt, str } from './yaml.js';
import type { Json } from './yaml.js';

/**
 * Serverless Framework `serverless.yml`: `functions.*.events[]` of type `http`
 * (REST API) and `httpApi`, with `authorizer` and `private: true` (an API key).
 * A function's handler names its code file, so its route forwards to that
 * file's directory.
 */

export function readServerless(sources: readonly GatewaySource[]): GatewayReadResult {
  const routers: GatewayRouter[] = [];
  const gaps: Gap[] = [];
  const files: GatewayFileRead[] = [];
  for (const source of sources) {
    if (!/(?:^|\/)serverless\.ya?ml$/.test(source.file)) continue;
    if (source.yaml?.error !== undefined) {
      gaps.push(gatewayGap('gateway-config-unreadable', `serverless.yml is not valid YAML: ${source.yaml.error.message}.`, { file: source.file, ...(source.yaml.error.line === undefined ? {} : { line: source.yaml.error.line }) }));
      continue;
    }
    const doc = source.yaml?.docs[0];
    if (doc === undefined) continue;
    const root = record(doc.value);
    const provider = record(root['provider']);
    if (str(provider['name']) !== undefined && str(provider['name']) !== 'aws') continue;
    const httpApiAuthorizers = record(record(provider['httpApi'])['authorizers']);
    const routes: GatewayRoute[] = [];
    for (const [name, fnValue] of Object.entries(record(root['functions']))) {
      const fn = record(fnValue);
      const handler = str(fn['handler']);
      const upstreams = [...new Set([name, codeDir(source.file, ''), ...(handler === undefined ? [] : [codeDir(source.file, path.posix.dirname(handler))])])];
      for (const [index, eventValue] of list(fn['events']).entries()) {
        const event = record(eventValue);
        const at = refAt(source.file, doc, ['functions', name, 'events', index]);
        if (event['http'] !== undefined) {
          const read = httpEvent(event['http'], at);
          if (read !== undefined) routes.push(awsRoute({ label: `Serverless function ${name} http event`, source: at, upstreams, ...read }));
        } else if (event['httpApi'] !== undefined) {
          const read = httpApiEvent(event['httpApi'], httpApiAuthorizers, at);
          if (read === undefined) continue;
          if (read.resource === '*') {
            routes.push({ ...awsRoute({ label: `Serverless function ${name} httpApi event`, source: at, upstreams, resource: '/{proxy+}', method: 'ANY', guards: read.guards }), match: { type: 'all' }, priority: 0 });
          } else {
            routes.push(awsRoute({ label: `Serverless function ${name} httpApi event`, source: at, upstreams, ...read }));
          }
        }
      }
    }
    if (routes.length === 0) continue;
    files.push({ file: source.file, kind: AWS });
    routers.push({ kind: AWS, id: `${source.file}#serverless`, file: source.file, selection: 'priority', routes, globalGuards: [] });
  }
  return { routers, gaps, files };
}

function httpEvent(value: Json, at: SourceRef): { resource: string; method: string; guards: GatewayGuard[] } | undefined {
  const shorthand = str(value);
  if (shorthand !== undefined) {
    const [method, resource] = shorthand.trim().split(/\s+/, 2);
    return method === undefined || resource === undefined ? undefined : { method, resource, guards: [] };
  }
  const event = record(value);
  const resource = str(event['path']);
  if (resource === undefined) return undefined;
  const guards = authorizerGuards(event['authorizer'], {}, at);
  if (bool(event['private']) === true) guards.push(apiKeyGuard(at));
  return { resource, method: str(event['method']) ?? 'ANY', guards };
}

function httpApiEvent(value: Json, authorizers: Record<string, Json>, at: SourceRef): { resource: string; method: string; guards: GatewayGuard[] } | undefined {
  const shorthand = str(value);
  if (shorthand !== undefined) {
    if (shorthand.trim() === '*') return { resource: '*', method: 'ANY', guards: [] };
    const [method, resource] = shorthand.trim().split(/\s+/, 2);
    return method === undefined || resource === undefined ? undefined : { method, resource, guards: [] };
  }
  const event = record(value);
  const method = str(event['method']) ?? '*';
  const resource = str(event['path']) ?? '*';
  return { resource, method: method === '*' ? 'ANY' : method, guards: authorizerGuards(event['authorizer'], authorizers, at, 'unknown') };
}

/**
 * An `authorizer:` value. For an `http` event a bare name is a function in
 * the service (a Lambda authorizer); for `httpApi` it names an entry of
 * `provider.httpApi.authorizers`, whose type says what it is.
 */
function authorizerGuards(value: Json, authorizers: Record<string, Json>, at: SourceRef, bareName: AuthorizerType = 'lambda'): GatewayGuard[] {
  if (value === undefined || value === null) return [];
  const asString = str(value);
  if (asString !== undefined) {
    if (asString.toLowerCase() === 'aws_iam') return [authorizerGuard('iam', undefined, at)];
    const declared = authorizers[asString];
    return [authorizerGuard(declared === undefined ? bareName : typeOf(record(declared)), asString, at)];
  }
  const body = record(value);
  const name = str(body['name']) ?? str(body['id']);
  const declared = name === undefined ? {} : record(authorizers[name]);
  const type = typeOf({ ...declared, ...body }, name !== undefined && authorizers[name] === undefined ? bareName : 'unknown');
  return [authorizerGuard(type, type === 'iam' ? undefined : name, at)];
}

function typeOf(body: Record<string, Json>, fallback: AuthorizerType = 'unknown'): AuthorizerType {
  const type = (str(body['type']) ?? '').toLowerCase();
  const arn = str(body['arn']) ?? '';
  if (type === 'aws_iam') return 'iam';
  if (type === 'cognito_user_pools' || arn.includes('cognito-idp')) return 'cognito';
  if (type === 'jwt' || body['issuerUrl'] !== undefined) return 'jwt';
  if (type === 'token' || type === 'request' || body['functionName'] !== undefined || body['functionArn'] !== undefined || arn.includes(':lambda:')) return 'lambda';
  return fallback;
}

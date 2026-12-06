import path from 'node:path';
import type { SourceRef } from '../../types/core.js';
import type { GatewayGuard, GatewayRoute } from './types.js';
import { PUBLIC_GUARD } from './types.js';
import { joinPaths, templateRegex } from './paths.js';

/**
 * Pieces shared by the AWS API Gateway readers (SAM, CloudFormation, the
 * Serverless Framework and API Gateway OpenAPI documents).
 */

export const AWS = 'aws-apigateway' as const;

/** How an authorizer authenticates, for its label. */
export type AuthorizerType = 'cognito' | 'lambda' | 'jwt' | 'iam' | 'none' | 'unknown';

/** `cognito authorizer CognitoAuth`, `lambda authorizer TokenAuth`, `iam`, `public`. */
export function authorizerGuard(type: AuthorizerType, name: string | undefined, source: SourceRef): GatewayGuard {
  if (type === 'none') return { name: PUBLIC_GUARD, kind: AWS, source };
  if (type === 'iam') return { name: 'iam', kind: AWS, source };
  const label = type === 'unknown' ? 'authorizer' : `${type} authorizer`;
  return { name: name === undefined ? label : `${label} ${name}`, kind: AWS, source };
}

export function apiKeyGuard(source: SourceRef): GatewayGuard {
  return { name: 'api key', kind: AWS, source };
}

/**
 * API Gateway picks the most specific resource: literal segments before
 * `{param}` segments, and a greedy `{proxy+}` last.
 */
export function resourcePriority(resource: string): number {
  const segments = resource.split('/').filter(Boolean);
  const greedy = segments.some((segment) => /^\{[^}]+\+\}$/.test(segment));
  const literal = segments.filter((segment) => !segment.startsWith('{')).length;
  return (greedy ? 0 : 100_000) + literal * 100 + segments.length;
}

/** A route for one API Gateway resource and method. */
export function awsRoute(args: {
  readonly label: string;
  readonly source: SourceRef;
  readonly resource: string;
  readonly method: string;
  readonly upstreams: readonly string[];
  readonly guards: readonly GatewayGuard[];
}): GatewayRoute {
  const resource = args.resource.startsWith('/') ? args.resource : `/${args.resource}`;
  const method = args.method.toUpperCase();
  const any = method === 'ANY' || method === '*' || method === 'X-AMAZON-APIGATEWAY-ANY-METHOD';
  return {
    label: args.label,
    source: args.source,
    upstreams: args.upstreams,
    forwards: true,
    match: { type: 'regex', value: templateRegex(resource) },
    ...(any ? {} : { methods: [method] }),
    rewrites: [],
    guards: args.guards,
    priority: resourcePriority(resource),
  };
}

/** `dir:<repo-relative>` for a code directory named relative to a template file. */
export function codeDir(templateFile: string, relative: string): string {
  const joined = path.posix.normalize(joinPaths(path.posix.dirname(templateFile), relative)).replace(/^\/+/, '').replace(/\/+$/, '');
  return `dir:${joined === '.' ? '' : joined}`;
}

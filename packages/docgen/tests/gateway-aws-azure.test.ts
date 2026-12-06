import { describe, expect, it } from 'vitest';
import { classify } from '../src/extract/gateway/discover.js';
import type { GatewaySource } from '../src/extract/gateway/discover.js';
import { readAwsTemplates } from '../src/extract/gateway/aws.js';
import { readAwsOpenApiFiles } from '../src/extract/gateway/aws-openapi.js';
import { readServerless } from '../src/extract/gateway/aws-serverless.js';
import { readAzureApim, readPolicy } from '../src/extract/gateway/azure-apim.js';
import { readYaml } from '../src/extract/gateway/yaml.js';
import type { GatewayRoute } from '../src/extract/gateway/types.js';

function sources(files: Record<string, string>): GatewaySource[] {
  return Object.entries(files).map(([file, text]) => classify(file, text)).filter((source): source is GatewaySource => source !== undefined);
}

const names = (route: GatewayRoute | undefined): readonly string[] => route?.guards.map((guard) => guard.name) ?? [];

describe('CloudFormation YAML', () => {
  it('reads short-form intrinsic tags as their long form', () => {
    const read = readYaml('A: !Ref Thing\nB: !GetAtt Fn.Arn\nC: !Sub\n  - "x-${y}"\n  - { y: 1 }\nD: !Join ["/", [a, !Ref B]]\n');
    expect(read.error).toBeUndefined();
    expect(read.docs[0]?.value).toEqual({
      A: { Ref: 'Thing' },
      B: { 'Fn::GetAtt': ['Fn', 'Arn'] },
      C: { 'Fn::Sub': ['x-${y}', { y: 1 }] },
      D: { 'Fn::Join': ['/', ['a', { Ref: 'B' }]] },
    });
  });
});

describe('AWS SAM', () => {
  const read = readAwsTemplates(sources({
    'backend/template.yaml': `AWSTemplateFormatVersion: '2010-09-09'
Transform: AWS::Serverless-2016-10-31
Globals:
  Function:
    CodeUri: src/
Resources:
  ShopApi:
    Type: AWS::Serverless::Api
    Properties:
      StageName: prod
      Auth:
        DefaultAuthorizer: CognitoAuth
        Authorizers:
          CognitoAuth:
            UserPoolArn: !GetAtt UserPool.Arn
          TokenAuth:
            FunctionArn: !GetAtt AuthFn.Arn
  UsersFunction:
    Type: AWS::Serverless::Function
    Properties:
      Handler: app.handler
      Events:
        List:
          Type: Api
          Properties:
            RestApiId: !Ref ShopApi
            Path: /users
            Method: get
        Health:
          Type: Api
          Properties:
            RestApiId: !Ref ShopApi
            Path: /health
            Method: get
            Auth:
              Authorizer: NONE
        Admin:
          Type: Api
          Properties:
            RestApiId: !Ref ShopApi
            Path: /admin/{proxy+}
            Method: any
            Auth:
              Authorizer: TokenAuth
              ApiKeyRequired: true
`,
  }));
  const routes = read.routers[0]?.routes ?? [];
  const event = (name: string): GatewayRoute | undefined => routes.find((route) => route.label === `SAM event UsersFunction.${name}`);

  it('applies the API default authorizer, an event override, NONE as public, and API keys', () => {
    expect(names(event('List'))).toEqual(['cognito authorizer CognitoAuth']);
    expect(names(event('Health'))).toEqual(['public']);
    expect(names(event('Admin'))).toEqual(['lambda authorizer TokenAuth', 'api key']);
    expect(read.routers[0]?.globalGuards.map((guard) => guard.name)).toEqual(['cognito authorizer CognitoAuth']);
  });

  it('matches resource templates with methods, and forwards to the code directory', () => {
    expect(event('List')).toMatchObject({ match: { type: 'regex', value: '^/users$' }, methods: ['GET'], upstreams: ['UsersFunction', 'dir:backend/src'] });
    expect(event('Admin')).toMatchObject({ match: { type: 'regex', value: '^/admin/.+$' } });
    expect(event('Admin')?.methods).toBeUndefined();
  });
});

describe('AWS SAM, cases found in the SAM translator inputs', () => {
  const read = readAwsTemplates(sources({
    'template.yaml': `Transform: AWS::Serverless-2016-10-31
Resources:
  PoolApi:
    Type: AWS::Serverless::Api
    Properties:
      StageName: prod
      Auth: { DefaultAuthorizer: Pool, Authorizers: { Pool: { UserPoolArn: arn } } }
      DefinitionBody:
        swagger: "2.0"
        paths:
          /body-only: { get: {} }
          /merged: { get: {} }
  IamApi:
    Type: AWS::Serverless::Api
    Properties:
      StageName: prod
      Auth: { DefaultAuthorizer: AWS_IAM }
  Fn:
    Type: AWS::Serverless::Function
    Properties:
      CodeUri: s3://bucket/code.zip
      Handler: index.handler
      Events:
        Merged:
          Type: Api
          Properties: { RestApiId: !Ref PoolApi, Path: /merged, Method: get, Auth: { Authorizer: NONE } }
        Signed:
          Type: Api
          Properties: { RestApiId: !Ref IamApi, Path: /signed, Method: get }
`,
  }));
  const routes = read.routers[0]?.routes ?? [];

  it('gives DefinitionBody operations without security the default authorizer, and lets a merged event win', () => {
    expect(names(routes.find((route) => route.label.endsWith('GET /body-only')))).toEqual(['cognito authorizer Pool']);
    const body = routes.find((route) => route.label.endsWith('GET /merged'));
    const event = routes.find((route) => route.label === 'SAM event Fn.Merged');
    expect(names(event)).toEqual(['public']);
    expect(event!.priority).toBeGreaterThan(body!.priority);
  });

  it('applies no template-wide default when the APIs disagree, and never treats an S3 CodeUri as a directory', () => {
    expect(names(routes.find((route) => route.label === 'SAM event Fn.Signed'))).toEqual(['iam']);
    expect(read.routers[0]?.globalGuards).toEqual([]);
    expect(routes.find((route) => route.label === 'SAM event Fn.Signed')?.upstreams).toEqual(['Fn']);
  });
});

describe('CloudFormation API Gateway', () => {
  it('assembles REST resource paths and reads method authorization; reads HTTP API routes', () => {
    const read = readAwsTemplates(sources({
      'infra/api.yaml': `Resources:
  Api:
    Type: AWS::ApiGateway::RestApi
  Users:
    Type: AWS::ApiGateway::Resource
    Properties: { RestApiId: !Ref Api, ParentId: !GetAtt Api.RootResourceId, PathPart: users }
  UserId:
    Type: AWS::ApiGateway::Resource
    Properties: { RestApiId: !Ref Api, ParentId: !Ref Users, PathPart: "{id}" }
  Authorizer:
    Type: AWS::ApiGateway::Authorizer
    Properties: { Name: PoolAuth, Type: COGNITO_USER_POOLS, RestApiId: !Ref Api }
  GetUser:
    Type: AWS::ApiGateway::Method
    Properties:
      RestApiId: !Ref Api
      ResourceId: !Ref UserId
      HttpMethod: GET
      AuthorizationType: COGNITO_USER_POOLS
      AuthorizerId: !Ref Authorizer
      Integration: { Type: HTTP_PROXY, Uri: "http://users.internal:8080/users/{id}" }
  HttpApi:
    Type: AWS::ApiGatewayV2::Api
  JwtAuth:
    Type: AWS::ApiGatewayV2::Authorizer
    Properties: { Name: Jwt, AuthorizerType: JWT, ApiId: !Ref HttpApi }
  OrdersRoute:
    Type: AWS::ApiGatewayV2::Route
    Properties:
      ApiId: !Ref HttpApi
      RouteKey: "POST /orders"
      AuthorizationType: JWT
      AuthorizerId: !Ref JwtAuth
      Target: !Join ["/", [integrations, !Ref OrdersIntegration]]
  OrdersIntegration:
    Type: AWS::ApiGatewayV2::Integration
    Properties: { ApiId: !Ref HttpApi, IntegrationUri: "https://orders.internal/orders" }
`,
    }));
    const [getUser, orders] = read.routers[0]?.routes ?? [];
    expect(names(getUser)).toEqual(['cognito authorizer PoolAuth']);
    expect(getUser).toMatchObject({ match: { type: 'regex', value: '^/users/[^/]+$' }, methods: ['GET'], upstreams: ['users.internal'] });
    expect(names(orders)).toEqual(['jwt authorizer Jwt']);
    expect(orders).toMatchObject({ methods: ['POST'], upstreams: ['orders.internal'] });
  });
});

describe('Serverless Framework', () => {
  it('reads http and httpApi events with authorizers and private endpoints', () => {
    const read = readServerless(sources({
      'services/users/serverless.yml': `service: users
provider:
  name: aws
  httpApi:
    authorizers:
      jwtAuth: { type: jwt, issuerUrl: https://issuer, audience: [x] }
functions:
  list:
    handler: src/handlers/users.list
    events:
      - http:
          path: users
          method: get
          authorizer: aws_iam
      - http:
          path: users/{id}
          method: get
          private: true
          authorizer:
            name: pool
            arn: arn:aws:cognito-idp:us-east-1:1:userpool/x
      - httpApi:
          path: /me
          method: GET
          authorizer: { name: jwtAuth }
      - httpApi: '*'
`,
    }));
    const routes = read.routers[0]?.routes ?? [];
    expect(routes.map(names)).toEqual([['iam'], ['cognito authorizer pool', 'api key'], ['jwt authorizer jwtAuth'], []]);
    expect(routes[0]).toMatchObject({ match: { type: 'regex', value: '^/users$' }, upstreams: ['list', 'dir:services/users', 'dir:services/users/src/handlers'] });
    expect(routes[3]?.match).toEqual({ type: 'all' });
  });
});

describe('API Gateway OpenAPI', () => {
  it('reads security schemes with x-amazon-apigateway extensions, global and per operation', () => {
    const read = readAwsOpenApiFiles(sources({
      'api/openapi.yaml': `openapi: 3.0.1
security:
  - Cognito: []
paths:
  /pets:
    get:
      x-amazon-apigateway-integration: { type: http_proxy, uri: "http://petstore.internal/pets" }
  /pets/{petId}:
    get:
      security: []
    delete:
      security:
        - Sigv4: []
components:
  securitySchemes:
    Cognito:
      type: apiKey
      name: Authorization
      in: header
      x-amazon-apigateway-authtype: cognito_user_pools
    Sigv4:
      type: apiKey
      name: Authorization
      in: header
      x-amazon-apigateway-authtype: awsSigv4
`,
    }));
    const routes = read.routers[0]?.routes ?? [];
    expect(routes.map((route) => [route.label, names(route)])).toEqual([
      ['API Gateway operation GET /pets', ['cognito authorizer Cognito']],
      ['API Gateway operation GET /pets/{petId}', ['public']],
      ['API Gateway operation DELETE /pets/{petId}', ['iam']],
    ]);
    expect(routes[0]?.upstreams).toEqual(['petstore.internal']);
  });
});

describe('Azure API Management', () => {
  it('reads top-level inbound guards and where <base /> inherits', () => {
    const policy = readPolicy(`<policies>
  <inbound>
    <validate-jwt header-name="Authorization" />
    <base />
    <choose><when condition="x"><check-header name="X-Skip" /></when></choose>
    <ip-filter action="allow"><address>10.0.0.1</address></ip-filter>
    <authentication-managed-identity resource="api://backend" />
  </inbound>
</policies>`, 'p.xml');
    expect(policy.guards.map((guard) => guard.name)).toEqual(['validate-jwt', 'ip-filter allow']);
    expect(policy.base).toBe(1);
  });

  it('reads APIOps API policies with the service policy, and reports what it cannot place', async () => {
    const files: Record<string, string> = {
      'apim/policy.xml': '<policies><inbound><check-header name="X-Corp" failed-check-httpcode="401" /></inbound></policies>',
      'apim/apis/orders/policy.xml': '<policies><inbound><base /><validate-jwt header-name="Authorization" /></inbound></policies>',
      'apim/apis/orders/apiInformation.json': JSON.stringify({ properties: { path: 'orders', serviceUrl: 'https://orders.internal/api' } }),
      'apim/apis/orders/operations/get/policy.xml': '<policies><inbound><base /></inbound></policies>',
      'misc/policy.xml': '<policies><inbound /></policies>',
    };
    const read = await readAzureApim(sources(files), { read: async (file) => files[file] });
    const route = read.routers[0]?.routes[0];
    expect(names(route)).toEqual(['check-header X-Corp', 'validate-jwt']);
    expect(route).toMatchObject({
      match: { type: 'segment-prefix', value: '/orders' },
      rewrites: [{ type: 'prefix', from: '/orders', to: '/api' }],
      upstreams: ['orders', 'orders.internal'],
    });
    expect(read.gaps.map((gap) => gap.source?.file).sort()).toEqual(['apim/apis/orders/operations/get/policy.xml', 'misc/policy.xml']);
  });
});

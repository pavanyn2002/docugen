import { describe, expect, it } from 'vitest';
import { parseProto } from '../src/extract/proto/parser.js';
import { buildProtoModel, messageShape } from '../src/extract/proto/model.js';
import { tokenize } from '../src/extract/proto/lexer.js';

describe('proto tokenizer', () => {
  it('drops comments, decodes strings and keeps lines', () => {
    const tokens = tokenize('// header\nsyntax = "pro\\x74o3"; /* a\nb */ package a.b;\n');
    expect(tokens.map((token) => `${token.kind}:${token.text}@${token.line}`)).toEqual([
      'ident:syntax@2', 'symbol:=@2', 'string:proto3@2', 'symbol:;@2',
      'ident:package@3', 'ident:a@3', 'symbol:.@3', 'ident:b@3', 'symbol:;@3',
    ]);
  });

  it('reports an unterminated string as an error token', () => {
    expect(tokenize('option x = "abc\n;').some((token) => token.kind === 'error')).toBe(true);
  });
});

const GREETER = `
syntax = "proto3";
// The greeting service.
package helloworld.v1;
import "google/api/annotations.proto";
import public "other.proto";
option go_package = "example.com/hello/gen/helloworld;helloworld";
option java_package = "io.example.hello";

service Greeter {
  option deprecated = false;
  rpc SayHello (HelloRequest) returns (HelloReply) {
    option (google.api.http) = {
      get: "/v1/greeter/{name=people/*}"
      additional_bindings { post: "/v1/greeter:say" body: "*" }
      additional_bindings { custom { kind: "HEAD" path: "/v1/ping" } }
    };
  }
  rpc LotsOfReplies(HelloRequest) returns (stream HelloReply);
  rpc LotsOfGreetings(stream HelloRequest) returns (HelloReply) {}
  rpc BidiHello(stream HelloRequest) returns (stream HelloReply) { option (google.api.http).post = "/v1/bidi"; }
}

message HelloRequest {
  string name = 1;
  optional int32 times = 2 [deprecated = true];
  repeated string tags = 3;
  map<string, Detail> details = 4;
  oneof target { string email = 5; Detail detail = 6; }
  google.protobuf.Timestamp at = 7;
  Mood mood = 8;
  message Detail { string text = 1; }
  enum Mood { HAPPY = 0; SAD = 1; }
  reserved 9, 10 to 12;
  reserved "old";
}
message HelloReply { .helloworld.v1.HelloRequest.Detail detail = 1; }
`;

describe('proto parser', () => {
  it('reads the package, options, services, streaming and HTTP bindings', () => {
    const file = parseProto('proto/helloworld.proto', GREETER);
    expect(file.errors).toEqual([]);
    expect(file.syntax).toBe('proto3');
    expect(file.packageName).toBe('helloworld.v1');
    expect(file.imports).toEqual(['google/api/annotations.proto', 'other.proto']);
    expect(file.options.map((option) => option.name)).toEqual(['go_package', 'java_package']);
    const [service] = file.services;
    expect(service?.fullName).toBe('helloworld.v1.Greeter');
    expect(service?.rpcs.map((rpc) => `${rpc.name} ${rpc.requestStream} ${rpc.responseStream}`)).toEqual([
      'SayHello false false', 'LotsOfReplies false true', 'LotsOfGreetings true false', 'BidiHello true true',
    ]);
    expect(service?.rpcs[0]?.http.map((binding) => `${binding.method} ${binding.path}${binding.body === undefined ? '' : ` body=${binding.body}`}`)).toEqual([
      'GET /v1/greeter/{name=people/*}', 'POST /v1/greeter:say body=*', 'HEAD /v1/ping',
    ]);
    expect(service?.rpcs[3]?.http.map((binding) => `${binding.method} ${binding.path}`)).toEqual(['POST /v1/bidi']);
  });

  it('reads additional_bindings written as a text-format list', () => {
    const file = parseProto('a.proto', [
      'syntax = "proto3"; package a;',
      'service S {',
      '  rpc Update(R) returns (R) {',
      '    option (google.api.http) = {',
      '      put: "/v2/items/{item.id}" body: "item"',
      '      additional_bindings: [ { patch: "/v2/items/{item.id}" body: "item" }, { patch: "/v2a/items/{item.id}" body: "*" } ]',
      '    };',
      '  }',
      '}',
      'message R {}',
    ].join('\n'));
    expect(file.errors).toEqual([]);
    const rpc = file.services[0]?.rpcs[0];
    expect(rpc?.http.map((binding) => `${binding.method} ${binding.path}`)).toEqual(['PUT /v2/items/{item.id}', 'PATCH /v2/items/{item.id}', 'PATCH /v2a/items/{item.id}']);
    expect(rpc?.httpUnreadable).toBeUndefined();
  });

  it('reads nested messages, enums, oneofs, maps and labels', () => {
    const file = parseProto('a.proto', GREETER);
    expect(file.messages.map((message) => message.fullName)).toEqual([
      'helloworld.v1.HelloRequest', 'helloworld.v1.HelloRequest.Detail', 'helloworld.v1.HelloReply',
    ]);
    expect(file.enums.map((item) => item.fullName)).toEqual(['helloworld.v1.HelloRequest.Mood']);
    const request = file.messages[0];
    expect(request?.fields.map((field) => [field.name, field.type, field.label ?? '', field.oneof ?? ''])).toEqual([
      ['name', 'string', '', ''],
      ['times', 'int32', 'optional', ''],
      ['tags', 'string', 'repeated', ''],
      ['details', 'map<string, Detail>', '', ''],
      ['email', 'string', '', 'target'],
      ['detail', 'Detail', '', 'target'],
      ['at', 'google.protobuf.Timestamp', '', ''],
      ['mood', 'Mood', '', ''],
    ]);
  });

  it('reads proto2 groups, required fields, extensions and keyword-named fields', () => {
    const file = parseProto('b.proto', `
      syntax = "proto2";
      package legacy;
      message Search {
        required string query = 1;
        optional group Result = 2 { optional string url = 3; }
        optional string message = 4;
        optional string option = 5;
        extensions 100 to max;
      }
      extend Search { optional int32 boost = 100; }
    `);
    expect(file.errors).toEqual([]);
    expect(file.messages.map((message) => message.fullName)).toEqual(['legacy.Search', 'legacy.Search.Result']);
    expect(file.messages[0]?.fields.map((field) => `${field.label} ${field.type} ${field.name}`)).toEqual([
      'required string query', 'optional Result result', 'optional string message', 'optional string option',
    ]);
    expect(file.messages[0]?.extensible).toBe(true);
  });

  it('records a syntax error with its line and keeps reading the rest of the file', () => {
    const file = parseProto('broken.proto', [
      'syntax = "proto3";',
      'package p;',
      'message A {',
      '  string name = ;',
      '  int32 id = 2;',
      '}',
      'service S {',
      '  rpc Broken(A) returns A;',
      '  rpc Fine(A) returns (A);',
      '}',
    ].join('\n'));
    expect(file.errors.map((error) => error.line)).toEqual([4, 8]);
    expect(file.messages[0]?.fields.map((field) => field.name)).toEqual(['id']);
    expect(file.messages[0]?.incomplete).toBe(true);
    expect(file.services[0]?.rpcs.map((rpc) => rpc.name)).toEqual(['Fine']);
  });

  it('treats `stream` as a type name when nothing follows it', () => {
    const file = parseProto('s.proto', 'syntax="proto3"; message stream {} service S { rpc A(stream) returns (stream stream); }');
    expect(file.errors).toEqual([]);
    expect(file.services[0]?.rpcs[0]).toMatchObject({ requestType: 'stream', requestStream: false, responseType: 'stream', responseStream: true });
  });
});

describe('proto model', () => {
  it('resolves types through scopes and builds shapes with fields', () => {
    const model = buildProtoModel([parseProto('proto/helloworld.proto', GREETER)]);
    const shape = messageShape(model, 'HelloRequest', 'helloworld.v1');
    expect(shape).toMatchObject({ name: 'helloworld.v1.HelloRequest', kind: 'protobuf', fieldsComplete: true, source: { file: 'proto/helloworld.proto' } });
    expect(shape.fields).toEqual([
      { name: 'name', type: 'string' },
      { name: 'times', type: 'int32', optional: true },
      { name: 'tags', type: 'string', list: true },
      { name: 'details', type: 'map<string, Detail>', list: true, shape: 'helloworld.v1.HelloRequest.Detail' },
      { name: 'email', type: 'string', optional: true },
      { name: 'detail', type: 'Detail', optional: true, shape: 'helloworld.v1.HelloRequest.Detail' },
      { name: 'at', type: 'google.protobuf.Timestamp', shape: 'google.protobuf.Timestamp' },
      { name: 'mood', type: 'Mood' },
    ]);
    expect(messageShape(model, 'HelloReply', 'helloworld.v1').fields?.[0]?.shape).toBe('helloworld.v1.HelloRequest.Detail');
  });

  it('describes a message from an import that is not in the repository by name only', () => {
    const model = buildProtoModel([parseProto('a.proto', 'syntax="proto3"; package a; import "google/protobuf/empty.proto"; service S { rpc Ping(google.protobuf.Empty) returns (.google.protobuf.Empty); }')]);
    expect(messageShape(model, 'google.protobuf.Empty', 'a')).toEqual({ name: 'google.protobuf.Empty', kind: 'protobuf' });
    expect(messageShape(model, '.google.protobuf.Empty', 'a')).toEqual({ name: 'google.protobuf.Empty', kind: 'protobuf' });
  });

  it('marks vendored and Google include files as foreign only when the repository has protos of its own', () => {
    const own = parseProto('api/v1/svc.proto', 'syntax="proto3"; package svc.v1; service S {}');
    const google = parseProto('third_party/googleapis/google/api/http.proto', 'syntax="proto3"; package google.api;');
    const include = parseProto('proto/google/longrunning/operations.proto', 'syntax="proto3"; package google.longrunning; service Operations {}');
    expect([...buildProtoModel([own, google, include]).foreign].sort()).toEqual([
      'proto/google/longrunning/operations.proto', 'third_party/googleapis/google/api/http.proto',
    ]);
    // googleapis itself: only google/ files, so they are its own.
    expect([...buildProtoModel([include]).foreign]).toEqual([]);
  });
});

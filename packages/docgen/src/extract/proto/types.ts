/**
 * Plain-data model of a parsed `.proto` file. Names are as protoc resolves
 * them: `fullName` is the package-qualified name without a leading dot
 * (`helloworld.HelloRequest`, `pkg.Outer.Inner`).
 */

/** An option value: a scalar, an identifier (`true`, an enum value), or a text-format aggregate. */
export type ProtoValue =
  | { readonly kind: 'string'; readonly value: string }
  | { readonly kind: 'number'; readonly value: string }
  | { readonly kind: 'ident'; readonly value: string }
  | { readonly kind: 'list'; readonly items: readonly ProtoValue[] }
  | { readonly kind: 'aggregate'; readonly fields: readonly ProtoAggregateField[] };

export interface ProtoAggregateField {
  readonly name: string;
  readonly value: ProtoValue;
  readonly line: number;
}

export interface ProtoOption {
  /** `go_package`, `(google.api.http)`, `(google.api.http).get`. */
  readonly name: string;
  readonly value: ProtoValue;
  readonly line: number;
}

export interface ProtoField {
  /** The field name as declared (snake_case by convention); what goes in JSON as lowerCamel. */
  readonly name: string;
  /** Type as written: `string`, `.pkg.Msg`, `Inner`, `map<string, Msg>`. */
  readonly type: string;
  readonly label?: 'repeated' | 'optional' | 'required';
  /** Set for `map<K, V>` fields. */
  readonly map?: { readonly key: string; readonly value: string };
  /** Name of the enclosing `oneof`, when the field is a member of one. */
  readonly oneof?: string;
  readonly line: number;
}

export interface ProtoMessage {
  readonly name: string;
  readonly fullName: string;
  readonly file: string;
  readonly line: number;
  readonly fields: readonly ProtoField[];
  /** Declares `extensions` ranges, so fields can be added from other files. */
  readonly extensible: boolean;
  /** A syntax error inside the body: the listed fields may be a subset. */
  readonly incomplete: boolean;
}

export interface ProtoEnum {
  readonly name: string;
  readonly fullName: string;
  readonly file: string;
  readonly line: number;
}

/** One `google.api.http` binding of an rpc (the main one or an `additional_bindings` entry). */
export interface HttpBinding {
  /** Upper-case HTTP method: GET, POST, PUT, PATCH, DELETE, or a `custom` kind. */
  readonly method: string;
  /** Path template as written: `/v1/{name=shelves/*}/books:publish`. */
  readonly path: string;
  readonly body?: string;
  readonly line: number;
}

export interface ProtoRpc {
  readonly name: string;
  readonly line: number;
  readonly column: number;
  readonly requestType: string;
  readonly requestStream: boolean;
  readonly responseType: string;
  readonly responseStream: boolean;
  readonly http: readonly HttpBinding[];
  /** A `google.api.http` option was present but could not be read. */
  readonly httpUnreadable?: string;
}

export interface ProtoService {
  readonly name: string;
  readonly fullName: string;
  readonly file: string;
  readonly line: number;
  readonly column: number;
  readonly rpcs: readonly ProtoRpc[];
}

export interface ProtoSyntaxError {
  readonly line: number;
  readonly column: number;
  readonly message: string;
}

export interface ProtoFile {
  readonly file: string;
  readonly syntax: 'proto2' | 'proto3' | 'editions';
  /** '' when the file declares no package. */
  readonly packageName: string;
  readonly imports: readonly string[];
  /** File-level options: `go_package`, `java_package`, `csharp_namespace`, ... */
  readonly options: readonly ProtoOption[];
  readonly messages: readonly ProtoMessage[];
  readonly enums: readonly ProtoEnum[];
  readonly services: readonly ProtoService[];
  readonly errors: readonly ProtoSyntaxError[];
}

/** The string value of a file option, when it is a string. */
export function fileOption(file: ProtoFile, name: string): string | undefined {
  const option = file.options.find((item) => item.name === name);
  return option?.value.kind === 'string' ? option.value.value : undefined;
}

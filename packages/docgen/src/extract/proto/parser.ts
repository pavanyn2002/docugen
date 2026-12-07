import { tokenize } from './lexer.js';
import type { Token } from './lexer.js';
import type {
  HttpBinding,
  ProtoAggregateField,
  ProtoEnum,
  ProtoField,
  ProtoFile,
  ProtoMessage,
  ProtoOption,
  ProtoRpc,
  ProtoService,
  ProtoSyntaxError,
  ProtoValue,
} from './types.js';

/**
 * Recursive-descent parser for `.proto` files (proto2, proto3, editions).
 *
 * It reads what documentation needs: the package, file options, messages
 * (with nested messages, enums, oneofs, maps, groups and field labels),
 * enums by name, and services with their rpcs, streaming flags and
 * `google.api.http` annotations. Enum values, reserved ranges and extension
 * bodies are skipped by balanced brackets.
 *
 * A syntax error does not end the file: it is recorded with its line, the
 * parser skips to the end of the statement or block it was in, and carries on,
 * so the declarations around it are still read and the loss is reported.
 */

class ParseError extends Error {
  constructor(message: string, readonly token: Token | undefined) {
    super(message);
  }
}

const LABELS = new Set(['repeated', 'optional', 'required']);
const HTTP_VERBS = new Set(['get', 'put', 'post', 'delete', 'patch']);

class Cursor {
  index = 0;
  constructor(readonly tokens: readonly Token[]) {}

  peek(offset = 0): Token | undefined {
    return this.tokens[this.index + offset];
  }

  get atEnd(): boolean {
    return this.index >= this.tokens.length;
  }

  next(): Token {
    const token = this.tokens[this.index];
    if (token === undefined) throw new ParseError('unexpected end of file', this.tokens[this.tokens.length - 1]);
    if (token.kind === 'error') throw new ParseError(token.text, token);
    this.index += 1;
    return token;
  }

  isSymbol(symbol: string, offset = 0): boolean {
    const token = this.peek(offset);
    return token?.kind === 'symbol' && token.text === symbol;
  }

  isWord(word: string, offset = 0): boolean {
    const token = this.peek(offset);
    return token?.kind === 'ident' && token.text === word;
  }

  symbol(symbol: string): Token {
    const token = this.next();
    if (token.kind !== 'symbol' || token.text !== symbol) {
      throw new ParseError(`expected '${symbol}' but found ${describe(token)}`, token);
    }
    return token;
  }

  ident(): Token {
    const token = this.next();
    if (token.kind !== 'ident') throw new ParseError(`expected a name but found ${describe(token)}`, token);
    return token;
  }

  /** `a.b.c`, optionally with a leading dot. */
  fullIdent(): string {
    let text = '';
    if (this.isSymbol('.')) {
      this.next();
      text = '.';
    }
    text += this.ident().text;
    while (this.isSymbol('.')) {
      this.next();
      text += `.${this.ident().text}`;
    }
    return text;
  }

  /** Concatenated adjacent string literals. */
  string(): string {
    const first = this.next();
    if (first.kind !== 'string') throw new ParseError(`expected a string but found ${describe(first)}`, first);
    let value = first.text;
    while (this.peek()?.kind === 'string') value += this.next().text;
    return value;
  }
}

function describe(token: Token): string {
  if (token.kind === 'string') return 'a string';
  if (token.kind === 'error') return token.text;
  return `'${token.text}'`;
}

interface Scope {
  readonly prefix: string;
  readonly file: string;
  readonly messages: ProtoMessage[];
  readonly enums: ProtoEnum[];
  readonly errors: ProtoSyntaxError[];
}

/** Parse one `.proto` file. Never throws. */
export function parseProto(file: string, text: string): ProtoFile {
  const cursor = new Cursor(tokenize(text));
  const errors: ProtoSyntaxError[] = [];
  const messages: ProtoMessage[] = [];
  const enums: ProtoEnum[] = [];
  const services: ProtoService[] = [];
  const imports: string[] = [];
  const options: ProtoOption[] = [];
  let syntax: ProtoFile['syntax'] = 'proto2';
  let packageName = '';

  while (!cursor.atEnd) {
    const start = cursor.index;
    try {
      const token = cursor.peek() as Token;
      if (token.kind === 'symbol' && token.text === ';') {
        cursor.next();
      } else if (cursor.isWord('syntax') || cursor.isWord('edition')) {
        const keyword = cursor.next().text;
        cursor.symbol('=');
        const value = cursor.string();
        cursor.symbol(';');
        syntax = keyword === 'edition' ? 'editions' : value === 'proto3' ? 'proto3' : 'proto2';
      } else if (cursor.isWord('package')) {
        cursor.next();
        packageName = cursor.fullIdent().replace(/^\./, '');
        cursor.symbol(';');
      } else if (cursor.isWord('import')) {
        cursor.next();
        if (cursor.isWord('weak') || cursor.isWord('public')) cursor.next();
        imports.push(cursor.string());
        cursor.symbol(';');
      } else if (cursor.isWord('option')) {
        options.push(parseOption(cursor));
      } else if (cursor.isWord('message') || cursor.isWord('enum') || cursor.isWord('service') || cursor.isWord('extend')) {
        // The package is in scope for everything after it; protoc requires it first.
        const scope: Scope = { prefix: packageName, file, messages, enums, errors };
        if (cursor.isWord('message')) parseMessage(cursor, scope);
        else if (cursor.isWord('enum')) parseEnum(cursor, scope);
        else if (cursor.isWord('extend')) skipExtend(cursor);
        else services.push(parseService(cursor, scope));
      } else {
        throw new ParseError(`unexpected ${describe(cursor.next())} at the top level`, token);
      }
    } catch (error) {
      if (!(error instanceof ParseError)) throw error;
      record(errors, error);
      recover(cursor, start);
    }
  }

  return { file, syntax, packageName, imports, options, messages, enums, services, errors };
}

function record(errors: ProtoSyntaxError[], error: ParseError): void {
  errors.push({ line: error.token?.line ?? 1, column: error.token?.column ?? 1, message: error.message });
}

/**
 * Skip to the end of the statement that failed: past the next `;` or the
 * block opened after `start`, stopping before a `}` that closes an enclosing
 * block. Always advances at least one token, so parsing cannot loop.
 */
function recover(cursor: Cursor, start: number): void {
  cursor.index = start;
  let depth = 0;
  let moved = false;
  while (!cursor.atEnd) {
    const token = cursor.peek() as Token;
    if (token.kind === 'symbol' && token.text === '}' && depth === 0) {
      if (!moved) cursor.index += 1;
      return;
    }
    cursor.index += 1;
    moved = true;
    if (token.kind !== 'symbol') continue;
    if (token.text === '{') depth += 1;
    else if (token.text === '}') {
      depth -= 1;
      if (depth === 0) return;
    } else if (token.text === ';' && depth === 0) return;
  }
}

/** Skip a balanced `{...}`, `[...]` or `<...>` starting at the opening symbol. */
function skipBalanced(cursor: Cursor, open: string, close: string): void {
  cursor.symbol(open);
  let depth = 1;
  while (depth > 0) {
    const token = cursor.next();
    if (token.kind !== 'symbol') continue;
    if (token.text === open) depth += 1;
    else if (token.text === close) depth -= 1;
  }
}

function parseOptionName(cursor: Cursor): string {
  const part = (): string => {
    if (cursor.isSymbol('(')) {
      cursor.next();
      const name = cursor.fullIdent();
      cursor.symbol(')');
      return `(${name.replace(/^\./, '')})`;
    }
    return cursor.ident().text;
  };
  let name = part();
  while (cursor.isSymbol('.')) {
    cursor.next();
    name += `.${part()}`;
  }
  return name;
}

/** `option name = value;` */
function parseOption(cursor: Cursor): ProtoOption {
  const keyword = cursor.next();
  const name = parseOptionName(cursor);
  cursor.symbol('=');
  const value = parseValue(cursor);
  cursor.symbol(';');
  return { name, value, line: keyword.line };
}

/** A constant, or a `{ ... }` text-format aggregate. */
function parseValue(cursor: Cursor): ProtoValue {
  if (cursor.isSymbol('{') || cursor.isSymbol('<')) return parseAggregate(cursor);
  if (cursor.isSymbol('[')) {
    cursor.next();
    const items: ProtoValue[] = [];
    while (!cursor.isSymbol(']')) {
      items.push(parseValue(cursor));
      if (cursor.isSymbol(',')) cursor.next();
      else if (!cursor.isSymbol(']')) throw new ParseError(`expected ',' or ']' but found ${describe(cursor.next())}`, cursor.peek(-1));
    }
    cursor.next();
    return { kind: 'list', items };
  }
  const token = cursor.peek();
  if (token?.kind === 'string') return { kind: 'string', value: cursor.string() };
  if (token?.kind === 'symbol' && (token.text === '-' || token.text === '+')) {
    cursor.next();
    const operand = cursor.next();
    if (operand.kind !== 'number' && operand.kind !== 'ident') throw new ParseError(`expected a number after '${token.text}'`, operand);
    return { kind: 'number', value: `${token.text === '-' ? '-' : ''}${operand.text}` };
  }
  if (token?.kind === 'number') return { kind: 'number', value: cursor.next().text };
  if (token?.kind === 'ident' || (token?.kind === 'symbol' && token.text === '.')) {
    return { kind: 'ident', value: cursor.fullIdent() };
  }
  throw new ParseError(`expected a value but found ${token === undefined ? 'the end of the file' : describe(token)}`, token);
}

function parseAggregate(cursor: Cursor): ProtoValue {
  const open = cursor.next();
  const close = open.text === '<' ? '>' : '}';
  const fields: ProtoAggregateField[] = [];
  while (!cursor.isSymbol(close)) {
    const start = cursor.peek();
    let name: string;
    if (cursor.isSymbol('[')) {
      // `[ext.name]` or an Any type URL `[type.googleapis.com/pkg.Msg]`.
      cursor.next();
      name = '';
      while (!cursor.isSymbol(']')) name += cursor.next().text;
      cursor.next();
      name = `[${name}]`;
    } else {
      name = cursor.ident().text;
    }
    if (cursor.isSymbol(':')) cursor.next();
    const value = parseValue(cursor);
    fields.push({ name, value, line: start?.line ?? 1 });
    if (cursor.isSymbol(',') || cursor.isSymbol(';')) cursor.next();
  }
  cursor.next();
  return { kind: 'aggregate', fields };
}

function parseEnum(cursor: Cursor, scope: Scope): void {
  const keyword = cursor.next();
  const name = cursor.ident().text;
  scope.enums.push({ name, fullName: qualify(scope.prefix, name), file: scope.file, line: keyword.line });
  skipBalanced(cursor, '{', '}');
}

function skipExtend(cursor: Cursor): void {
  cursor.next();
  cursor.fullIdent();
  skipBalanced(cursor, '{', '}');
}

function qualify(prefix: string, name: string): string {
  return prefix === '' ? name : `${prefix}.${name}`;
}

/** `message Name { ... }`; nested declarations are added to the scope's flat lists. */
function parseMessage(cursor: Cursor, scope: Scope): void {
  const keyword = cursor.next();
  const name = cursor.ident().text;
  parseMessageBody(cursor, scope, name, keyword.line);
}

function parseMessageBody(cursor: Cursor, scope: Scope, name: string, line: number): void {
  const fullName = qualify(scope.prefix, name);
  const inner: Scope = { ...scope, prefix: fullName };
  const fields: ProtoField[] = [];
  let extensible = false;
  let incomplete = false;
  cursor.symbol('{');
  // Registered before its body is read, so nested messages follow it in the list.
  const index = scope.messages.length;
  scope.messages.push({ name, fullName, file: scope.file, line, fields, extensible, incomplete });

  while (!cursor.isSymbol('}')) {
    if (cursor.atEnd) throw new ParseError(`message ${name} is not closed`, cursor.peek(-1));
    const start = cursor.index;
    try {
      if (cursor.isSymbol(';')) cursor.next();
      else if (cursor.isWord('message') && cursor.peek(1)?.kind === 'ident' && cursor.isSymbol('{', 2)) parseMessage(cursor, inner);
      else if (cursor.isWord('enum') && cursor.peek(1)?.kind === 'ident' && cursor.isSymbol('{', 2)) parseEnum(cursor, inner);
      else if (cursor.isWord('extend') && !cursor.isSymbol('=', 2)) skipExtend(cursor);
      else if (cursor.isWord('option')) parseOption(cursor);
      else if ((cursor.isWord('reserved') || cursor.isWord('extensions')) && !cursor.isSymbol('=', 2)) {
        if (cursor.isWord('extensions')) extensible = true;
        while (!cursor.isSymbol(';')) {
          if (cursor.isSymbol('[')) skipBalanced(cursor, '[', ']');
          else cursor.next();
        }
        cursor.next();
      } else if (cursor.isWord('oneof') && cursor.peek(1)?.kind === 'ident' && cursor.isSymbol('{', 2)) {
        cursor.next();
        const oneof = cursor.ident().text;
        cursor.symbol('{');
        while (!cursor.isSymbol('}')) {
          if (cursor.isSymbol(';')) cursor.next();
          else if (cursor.isWord('option')) parseOption(cursor);
          else fields.push(...parseField(cursor, inner, oneof));
        }
        cursor.next();
      } else {
        fields.push(...parseField(cursor, inner, undefined));
      }
    } catch (error) {
      if (!(error instanceof ParseError)) throw error;
      record(scope.errors, error);
      incomplete = true;
      recover(cursor, start);
      if (cursor.atEnd) break;
    }
  }
  if (!cursor.atEnd) cursor.next();
  scope.messages[index] = { name, fullName, file: scope.file, line, fields, extensible, incomplete };
}

/** One field declaration (a plain field, a map, or a proto2 group, which also declares a message). */
function parseField(cursor: Cursor, scope: Scope, oneof: string | undefined): readonly ProtoField[] {
  const first = cursor.peek() as Token;
  let label: ProtoField['label'];
  if (first.kind === 'ident' && LABELS.has(first.text) && !cursor.isSymbol('=', 2) && !cursor.isSymbol('.', 1)) {
    label = cursor.next().text as ProtoField['label'];
  }
  if (cursor.isWord('map') && cursor.isSymbol('<', 1)) {
    cursor.next();
    cursor.symbol('<');
    const key = cursor.fullIdent();
    cursor.symbol(',');
    const value = cursor.fullIdent();
    cursor.symbol('>');
    const name = cursor.ident().text;
    finishField(cursor);
    return [{ name, type: `map<${key}, ${value}>`, map: { key, value }, ...(oneof === undefined ? {} : { oneof }), line: first.line }];
  }
  if (cursor.isWord('group') && cursor.peek(1)?.kind === 'ident' && cursor.isSymbol('=', 2)) {
    cursor.next();
    const groupName = cursor.ident().text;
    cursor.symbol('=');
    cursor.next();
    if (cursor.isSymbol('[')) skipBalanced(cursor, '[', ']');
    parseMessageBody(cursor, scope, groupName, first.line);
    return [{
      name: groupName.toLowerCase(),
      type: groupName,
      ...(label === undefined ? {} : { label }),
      ...(oneof === undefined ? {} : { oneof }),
      line: first.line,
    }];
  }
  const type = cursor.fullIdent();
  const name = cursor.ident().text;
  finishField(cursor);
  return [{ name, type, ...(label === undefined ? {} : { label }), ...(oneof === undefined ? {} : { oneof }), line: first.line }];
}

/** `= <number> [options];` */
function finishField(cursor: Cursor): void {
  cursor.symbol('=');
  const number = cursor.next();
  if (number.kind !== 'number') throw new ParseError(`expected a field number but found ${describe(number)}`, number);
  if (cursor.isSymbol('[')) skipBalanced(cursor, '[', ']');
  cursor.symbol(';');
}

function parseService(cursor: Cursor, scope: Scope): ProtoService {
  const keyword = cursor.next();
  const name = cursor.ident().text;
  const rpcs: ProtoRpc[] = [];
  cursor.symbol('{');
  while (!cursor.isSymbol('}')) {
    if (cursor.atEnd) throw new ParseError(`service ${name} is not closed`, cursor.peek(-1));
    const start = cursor.index;
    try {
      if (cursor.isSymbol(';')) cursor.next();
      else if (cursor.isWord('option')) parseOption(cursor);
      else if (cursor.isWord('rpc')) rpcs.push(parseRpc(cursor));
      else throw new ParseError(`unexpected ${describe(cursor.next())} in service ${name}`, cursor.peek(-1));
    } catch (error) {
      if (!(error instanceof ParseError)) throw error;
      record(scope.errors, error);
      recover(cursor, start);
      if (cursor.atEnd) break;
    }
  }
  if (!cursor.atEnd) cursor.next();
  return { name, fullName: qualify(scope.prefix, name), file: scope.file, line: keyword.line, column: keyword.column, rpcs };
}

/** `( [stream] Type )`; `stream` is a keyword only when a type follows it. */
function parseRpcType(cursor: Cursor): { type: string; stream: boolean } {
  cursor.symbol('(');
  let stream = false;
  if (cursor.isWord('stream') && !cursor.isSymbol(')', 1) && !cursor.isSymbol('.', 1)) {
    cursor.next();
    stream = true;
  }
  const type = cursor.fullIdent();
  cursor.symbol(')');
  return { type, stream };
}

function parseRpc(cursor: Cursor): ProtoRpc {
  const keyword = cursor.next();
  const name = cursor.ident();
  const request = parseRpcType(cursor);
  const returns = cursor.ident();
  if (returns.text !== 'returns') throw new ParseError(`expected 'returns' but found ${describe(returns)}`, returns);
  const response = parseRpcType(cursor);
  const options: ProtoOption[] = [];
  if (cursor.isSymbol('{')) {
    cursor.next();
    while (!cursor.isSymbol('}')) {
      if (cursor.isSymbol(';')) cursor.next();
      else if (cursor.isWord('option')) options.push(parseOption(cursor));
      else throw new ParseError(`unexpected ${describe(cursor.next())} in rpc ${name.text}`, cursor.peek(-1));
    }
    cursor.next();
    if (cursor.isSymbol(';')) cursor.next();
  } else {
    cursor.symbol(';');
  }
  const http = httpBindings(options);
  return {
    name: name.text,
    line: keyword.line,
    column: keyword.column,
    requestType: request.type,
    requestStream: request.stream,
    responseType: response.type,
    responseStream: response.stream,
    http: http.bindings,
    ...(http.unreadable === undefined ? {} : { httpUnreadable: http.unreadable }),
  };
}

/**
 * The HTTP bindings of an rpc's `google.api.http` option: the main rule and
 * every `additional_bindings` entry. Also accepts the field-by-field form
 * `option (google.api.http).get = "/v1/x";`.
 */
function httpBindings(options: readonly ProtoOption[]): { bindings: readonly HttpBinding[]; unreadable?: string } {
  const relevant = options.filter((option) => option.name === '(google.api.http)' || option.name.startsWith('(google.api.http).'));
  if (relevant.length === 0) return { bindings: [] };
  const fields: ProtoAggregateField[] = [];
  for (const option of relevant) {
    if (option.name === '(google.api.http)') {
      if (option.value.kind !== 'aggregate') return { bindings: [], unreadable: 'the option value is not a message' };
      fields.push(...option.value.fields);
    } else {
      fields.push({ name: option.name.slice('(google.api.http).'.length), value: option.value, line: option.line });
    }
  }
  const bindings: HttpBinding[] = [];
  const unreadable = collectRule(fields, relevant[0]?.line ?? 1, bindings);
  return unreadable === undefined ? { bindings } : { bindings, unreadable };
}

function collectRule(fields: readonly ProtoAggregateField[], line: number, out: HttpBinding[]): string | undefined {
  let method: string | undefined;
  let routePath: string | undefined;
  let body: string | undefined;
  let problem: string | undefined;
  const additional: HttpBinding[] = [];
  for (const field of fields) {
    if (HTTP_VERBS.has(field.name) && field.value.kind === 'string') {
      method = field.name.toUpperCase();
      routePath = field.value.value;
    } else if (field.name === 'custom' && field.value.kind === 'aggregate') {
      const kind = field.value.fields.find((item) => item.name === 'kind')?.value;
      const custom = field.value.fields.find((item) => item.name === 'path')?.value;
      if (kind?.kind === 'string' && custom?.kind === 'string') {
        method = kind.value.toUpperCase();
        routePath = custom.value;
      } else {
        problem = 'a custom binding without a literal kind and path';
      }
    } else if (field.name === 'body' && field.value.kind === 'string') {
      body = field.value.value;
    } else if (field.name === 'additional_bindings' && field.value.kind === 'aggregate') {
      problem = collectRule(field.value.fields, field.line, additional) ?? problem;
    } else if (field.name === 'additional_bindings' && field.value.kind === 'list') {
      // Text-format list form: `additional_bindings: [ { patch: "..." }, { ... } ]`.
      for (const item of field.value.items) {
        problem = item.kind === 'aggregate'
          ? collectRule(item.fields, field.line, additional) ?? problem
          : 'an additional_bindings entry is not a message';
      }
    } else if (field.name === 'additional_bindings') {
      problem = 'an additional_bindings entry is not a message';
    }
  }
  if (method === undefined || routePath === undefined) {
    out.push(...additional);
    return problem ?? 'no HTTP method and path in the rule';
  }
  out.push({ method, path: routePath, ...(body === undefined ? {} : { body }), line }, ...additional);
  return problem;
}

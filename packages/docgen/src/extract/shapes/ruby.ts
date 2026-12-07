import type { EndpointEntry, ShapeField, ShapeRef } from '../../types/entries.js';
import { dottedName, visitRuby } from '../ruby-ast.js';
import type { RubyCall, RubyNode, RubyPair } from '../ruby-ast.js';
import type { RubyRepo } from '../ruby-repo.js';
import { stringValue } from '../ruby-values.js';
import type { ShapeFields } from './common.js';
import { fillEntryShapes, memo, shapeField, withFields } from './common.js';

/**
 * Fields of a Rails `strong-params` request shape: the keys its `permit` or
 * `expect` call allows, read from the call at the shape's source line.
 *
 * Strong parameters say which keys may come in, not which must, nor their
 * types: every field is optional with type `unknown`. `tags: []` permits a
 * list of scalars (`list`); `address: [:city, :zip]` permits a nested hash,
 * listed as `address` plus `address.city` and `address.zip` (a field cannot
 * hold fields); `meta: {}` permits a hash with any keys. With
 * `params.require(:user).permit(...)` or `params.expect(user: [...])` the
 * fields are the keys inside `user`, which the shape's name shows. A key the
 * reader cannot see (a splat, a constant, a method call) makes the shape
 * incomplete. Response shapes are not named by the Ruby readers, so none are
 * read.
 */

const UNKNOWN = 'unknown';
const ROOT_METHODS = new Set(['require', 'fetch']);

export function fillRubyShapes(entries: readonly EndpointEntry[], repo: RubyRepo): EndpointEntry[] {
  const read = memo((key) => {
    const [file, line] = key.split('\0') as [string, string];
    return strongParamsAt(repo, file, Number(line));
  });
  return fillEntryShapes(entries, (shape: ShapeRef, _entry, role) => {
    if (role !== 'request' || shape.kind !== 'strong-params' || shape.source?.line === undefined) return shape;
    return withFields(shape, read(`${shape.source.file}\0${shape.source.line}`));
  });
}

function isParamsChain(call: RubyCall): boolean {
  let receiver = call.receiver;
  while (receiver?.kind === 'call' && receiver.receiver !== undefined && [...ROOT_METHODS, 'permit'].includes(receiver.name)) receiver = receiver.receiver;
  return dottedName(receiver) === 'params';
}

function strongParamsAt(repo: RubyRepo, file: string, line: number): ShapeFields | undefined {
  const parsed = repo.parse(file);
  if (parsed === undefined) return undefined;
  let call: RubyCall | undefined;
  visitRuby(parsed.statements, (node) => {
    if (call !== undefined) return false;
    if (node.kind === 'call' && node.line === line && (node.name === 'permit' || node.name === 'expect') && isParamsChain(node)) call = node;
    return call === undefined;
  });
  if (call === undefined) return undefined;
  const read = call.name === 'expect' ? expected(call) : permitted(call.args, call.pairs, call.splat);
  // Nothing certain read (no key, and not complete) counts as not read.
  if (read === undefined || (read.fields.length === 0 && !read.complete)) return undefined;
  return { ...read, complete: read.complete && parsed.syntaxError === undefined };
}

interface Permitted {
  readonly fields: ShapeField[];
  readonly complete: boolean;
}

/** `params.expect(user: [:name])` reads the keys inside `user`; `params.expect(:id)` reads one scalar. */
function expected(call: RubyCall): Permitted | undefined {
  const [pair, ...others] = call.pairs;
  if (pair !== undefined && others.length === 0 && call.args.length === 0 && !call.splat) {
    let value = pair.value;
    // `expect(comments: [[:body]])`: a list of hashes, each with these keys.
    if (value.kind === 'array' && value.elements.length === 1 && value.elements[0]?.kind === 'array') value = value.elements[0];
    if (value.kind === 'array') return permitted(value.elements, [], value.splat);
    if (value.kind === 'hash') return permitted([], value.pairs, value.splat);
    return undefined;
  }
  // `expect(:id)` raises when the key is missing: required.
  const required = permitted(call.args, call.pairs, call.splat);
  return { ...required, fields: required.fields.map((field) => shapeField({ ...field, optional: false })) };
}

/** Fields from permit arguments: scalars by name, then `key: []`, `key: [...]`, `key: {}`. */
function permitted(args: readonly RubyNode[], pairs: readonly RubyPair[], splat: boolean, prefix = '', depth = 0): Permitted {
  const fields: ShapeField[] = [];
  let complete = !splat && depth < 8;
  const add = (field: ShapeField): void => {
    if (!fields.some((item) => item.name === field.name)) fields.push(field);
  };
  const pair = (key: string, value: RubyNode): void => {
    const name = `${prefix}${key}`;
    if (value.kind === 'array' && value.elements.length === 0 && !value.splat) {
      add(shapeField({ name, type: UNKNOWN, optional: true, list: true }));
      return;
    }
    if (value.kind === 'hash' && value.pairs.length === 0 && !value.splat) {
      add(shapeField({ name, type: UNKNOWN, optional: true }));
      return;
    }
    if ((value.kind === 'array' || value.kind === 'hash') && depth < 8) {
      // `key: [[:a, :b]]` (the `expect` form) permits a list of hashes.
      const inner = value.kind === 'array' && value.elements.length === 1 && value.elements[0]?.kind === 'array' ? value.elements[0] : undefined;
      const source = inner ?? value;
      add(shapeField({ name, type: UNKNOWN, optional: true, list: inner !== undefined }));
      const nested = source.kind === 'array' ? permitted(source.elements, [], source.splat, `${name}.`, depth + 1) : permitted([], source.kind === 'hash' ? source.pairs : [], source.kind === 'hash' && source.splat, `${name}.`, depth + 1);
      for (const field of nested.fields) add(field);
      complete &&= nested.complete;
      return;
    }
    // The key is permitted, but what it may hold (`alerts: Notification::TYPES`) is not known.
    add(shapeField({ name, type: UNKNOWN, optional: true }));
    complete = false;
  };
  for (const arg of args) {
    if (arg.kind === 'hash') {
      if (arg.splat) complete = false;
      for (const item of arg.pairs) {
        const key = item.symbolKey ?? stringValue(item.key);
        if (key === undefined) complete = false;
        else pair(key, item.value);
      }
      continue;
    }
    if (arg.kind === 'array') {
      const nested = permitted(arg.elements, [], arg.splat, prefix, depth + 1);
      for (const field of nested.fields) add(field);
      complete &&= nested.complete;
      continue;
    }
    const key = arg.kind === 'str' || arg.kind === 'sym' ? stringValue(arg) : undefined;
    if (key === undefined) complete = false;
    else add(shapeField({ name: `${prefix}${key}`, type: UNKNOWN, optional: true }));
  }
  for (const item of pairs) {
    const key = item.symbolKey ?? stringValue(item.key);
    if (key === undefined) complete = false;
    else pair(key, item.value);
  }
  return { fields, complete };
}

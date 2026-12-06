import type { SyntaxNode } from '../../parse/tree-sitter.js';
import { children, field, namedChildren } from '../../parse/tree-sitter.js';
import type { ShapeField } from '../../types/entries.js';
import { evaluate, stringOf } from '../php-tree.js';
import type { PhpEvalContext } from '../php-tree.js';
import { shapeField } from './common.js';
import type { EntrySet, KeyedEntry } from './php-arrays.js';

/**
 * Laravel validation rules (a FormRequest's `rules()`) as request fields.
 *
 * A rule is a pipe string (`'required|string|max:255'`), a list of rules
 * (`['required', 'string', Rule::in([...])]`), or one rule object. Only the
 * rule names that say something about the field are kept: presence
 * (`required`, `present`, `accepted`, `sometimes`, `required_if` and the other
 * conditional forms), `nullable`, and the type rules. A custom rule object or
 * closure adds nothing. A rule the reader cannot see (a variable, a method
 * call, a ternary) leaves the field's flags unknown, so the shape is marked
 * incomplete.
 */

export interface RuleEntry extends KeyedEntry {
  /** Rule names, lower case, without their parameters (`max:255` → `max`). */
  readonly rules: readonly string[];
  /** False when part of the field's rules could not be read. */
  readonly known: boolean;
}

/** Rule names that make a field's type explicit, and the type written for it. */
const TYPE_RULES: ReadonlyMap<string, string> = new Map([
  ['string', 'string'],
  ['email', 'string'],
  ['url', 'string'],
  ['uuid', 'string'],
  ['ulid', 'string'],
  ['integer', 'integer'],
  ['int', 'integer'],
  ['numeric', 'numeric'],
  ['decimal', 'numeric'],
  ['boolean', 'boolean'],
  ['bool', 'boolean'],
  ['array', 'array'],
  ['list', 'array'],
  ['file', 'file'],
  ['image', 'file'],
  ['date', 'date'],
  ['json', 'json'],
]);

/** Rules that make a field required unconditionally. */
const REQUIRED_RULES = new Set(['required', 'present', 'accepted', 'declined']);
const LIST_RULES = new Set(['array', 'list']);
/** A placeholder for a part of a rule string the reader cannot know. */
const HOLE = '\u0001';

/** `requiredIf` → `required_if`. */
function snake(name: string): string {
  return name.replace(/([a-z0-9])([A-Z])/g, '$1_$2').toLowerCase();
}

/** The fixed text of a string expression, with `HOLE` for the parts that are not fixed. */
function ruleText(node: SyntaxNode, context: PhpEvalContext): string | undefined {
  const value = stringOf(evaluate(node, context));
  if (value !== undefined) return value;
  switch (node.type) {
    case 'encapsed_string':
      return namedChildren(node).map((part) => (part.type === 'string_content' ? part.text : HOLE)).join('');
    case 'binary_expression': {
      const [left, right] = [field(node, 'left'), field(node, 'right')];
      const operator = children(node).find((child) => !child.isNamed)?.type;
      if (operator !== '.' || left === undefined || right === undefined) return undefined;
      return (ruleText(left, context) ?? HOLE) + (ruleText(right, context) ?? HOLE);
    }
    case 'function_call_expression': {
      if (field(node, 'function')?.text.replace(/^\\/, '') !== 'sprintf') return undefined;
      const format = namedChildren(field(node, 'arguments') ?? node).find((child) => child.type === 'argument');
      const text = format === undefined ? undefined : stringOf(evaluate(namedChildren(format)[0], context));
      return text?.replace(/%[sd%]/g, HOLE);
    }
    default:
      return undefined;
  }
}

interface RuleNames {
  readonly rules: readonly string[];
  readonly known: boolean;
}

/** Rule names in a pipe string; a hole in a rule's name leaves it unknown. */
function namesInText(text: string): RuleNames {
  let known = true;
  const rules: string[] = [];
  for (const part of text.split('|')) {
    const name = part.split(':')[0]?.trim().toLowerCase() ?? '';
    if (name.includes(HOLE)) known = false;
    else if (name.length > 0) rules.push(name);
  }
  return { rules, known };
}

/** The rule a `Rule::requiredIf(...)`, `Rule::unique(...)->ignore(...)` or `new RequiredIf(...)` stands for. */
function ruleObjectName(node: SyntaxNode): string | undefined {
  let current = node;
  while (current.type === 'member_call_expression') {
    const object = field(current, 'object');
    if (object === undefined) return undefined;
    current = object;
  }
  if (current.type === 'scoped_call_expression') {
    const scope = field(current, 'scope')?.text.split('\\').pop();
    const name = field(current, 'name')?.text;
    if (scope === 'Rule' && name !== undefined) return snake(name);
    if (scope === 'File' && name !== undefined) return 'file';
    return '';
  }
  if (current.type === 'object_creation_expression') {
    const written = namedChildren(current).find((child) => child.type === 'name' || child.type === 'qualified_name')?.text.split('\\').pop() ?? '';
    return written === 'RequiredIf' || written === 'RequiredUnless' ? snake(written) : '';
  }
  return undefined;
}

function ruleNames(node: SyntaxNode, context: PhpEvalContext): RuleNames {
  if (node.type === 'array_creation_expression') {
    let known = true;
    const rules: string[] = [];
    for (const element of namedChildren(node)) {
      if (element.type !== 'array_element_initializer') continue;
      const parts = namedChildren(element).filter((child) => child.type !== 'comment');
      const value = parts.at(-1);
      if (value === undefined || parts.length !== 1 || value.type === 'variadic_unpacking') {
        known = false;
        continue;
      }
      const inner = ruleNames(value, context);
      rules.push(...inner.rules);
      known &&= inner.known;
    }
    return { rules, known };
  }
  if (node.type === 'anonymous_function' || node.type === 'arrow_function') return { rules: [], known: true };
  const object = ruleObjectName(node);
  if (object !== undefined) return { rules: object.length > 0 ? [object] : [], known: true };
  const text = ruleText(node, context);
  return text === undefined ? { rules: [], known: false } : namesInText(text);
}

/**
 * A key validated by one of two rule sets depending on the path taken: all
 * rules of both, except that a presence rule counts only when both have it.
 */
export function eitherRule(a: RuleEntry, b: RuleEntry): RuleEntry {
  const rules = [...a.rules, ...b.rules.filter((rule) => !a.rules.includes(rule))].filter(
    (rule) => !REQUIRED_RULES.has(rule) || (a.rules.includes(rule) && b.rules.includes(rule)),
  );
  return { key: a.key, conditional: a.conditional && b.conditional, rules, known: a.known && b.known };
}

export function ruleEntry(key: string, value: SyntaxNode, conditional: boolean, context: PhpEvalContext): RuleEntry {
  return { key, conditional, ...ruleNames(value, context) };
}

/**
 * Request fields from rule entries, in the order the rules declare them.
 * `tags.*` marks `tags` as a list (adding it when only its elements are
 * validated); other dotted keys (`address.city`, `items.*.id`) are kept as
 * written, Laravel's own path notation, because a field cannot hold fields.
 */
export function ruleFields(set: EntrySet<RuleEntry>): { readonly fields: readonly ShapeField[]; readonly complete: boolean } {
  const fields: ShapeField[] = [];
  const index = new Map<string, number>();
  let complete = set.complete;
  for (const entry of set.entries) {
    if (entry.key === '*' || entry.key.startsWith('*.')) {
      // Rules for every top-level key: the body is a map, whose keys a shape cannot list.
      complete = false;
      continue;
    }
    const element = /^([^.]+)\.\*$/.exec(entry.key)?.[1];
    if (element !== undefined) {
      const at = index.get(element);
      if (at !== undefined) fields[at] = { ...(fields[at] as ShapeField), list: true };
      else {
        index.set(element, fields.length);
        fields.push(shapeField({ name: element, type: 'array', optional: true, list: true }));
      }
      continue;
    }
    const rules = new Set(entry.rules);
    const type = entry.rules.map((rule) => TYPE_RULES.get(rule)).find((found) => found !== undefined) ?? 'mixed';
    const required = !entry.conditional && !rules.has('sometimes') && entry.rules.some((rule) => REQUIRED_RULES.has(rule));
    const field = shapeField({
      name: entry.key,
      type,
      optional: !required,
      nullable: rules.has('nullable'),
      list: entry.rules.some((rule) => LIST_RULES.has(rule)),
    });
    const at = index.get(entry.key);
    if (at !== undefined) fields[at] = { ...field, ...((fields[at] as ShapeField).list === true ? { list: true } : {}) };
    else {
      index.set(entry.key, fields.length);
      fields.push(field);
    }
  }
  return { fields, complete: complete && set.entries.every((entry) => entry.known) };
}

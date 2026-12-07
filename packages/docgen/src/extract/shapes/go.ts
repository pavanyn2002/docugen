import type { EndpointEntry, ShapeField, ShapeRef } from '../../types/entries.js';
import { compareStrings } from '../../util/sort.js';
import { GoDirResolver, goDirOf, importAliases } from '../endpoints/go-packages.js';
import { collectNested, fillEntryShapes, memo, shapeField, withFields } from './common.js';
import type { NestedRead, NestedRoot, ShapeRole } from './common.js';
import { readGoShapeFile, tagValue } from './go-read.js';
import type { GoShapeFile, GoShapeStruct } from './go-read.js';

/**
 * Fields of the Go request and response shapes the Go endpoint reader names
 * (`c.ShouldBindJSON(&req)`, `json.NewDecoder(r.Body).Decode(&req)`,
 * `c.JSON(200, resp)`, `json.NewEncoder(w).Encode(resp)`).
 *
 * The name is resolved from the handler's file: `form.Login` through that
 * file's imports to a repository package directory, `Login` in the handler's
 * own package. A named type defined as another struct type (`type A B`,
 * `type A = pkg.B`) is followed. Slices, maps and types outside the
 * repository keep their name only.
 *
 * Field rules (encoding/json):
 * - the name is the `json` tag name, otherwise the Go field name; `json:"-"`
 *   and unexported fields are skipped;
 * - an embedded struct without a tag name is flattened into the outer struct
 *   (the shallower field wins a name clash, as encoding/json decides; two at
 *   the same depth cancel out unless exactly one is tagged); an embedded type
 *   outside the repository, or one that is not a struct, makes the shape
 *   incomplete; an embedded struct with a tag name is an ordinary field;
 * - optional depends on the direction: in a request a field is required (not
 *   optional) only with `binding:"required"` (Gin) or `validate:"required"`
 *   (go-playground/validator), since the decoder accepts any field missing;
 *   in a response a field is optional only with `omitempty` / `omitzero`;
 * - nullable: a pointer; list: a slice or array other than `[]byte` (base64
 *   text on the wire);
 * - a type with its own `MarshalJSON` (response) or `UnmarshalJSON`
 *   (request), or a file with a syntax error, makes the shape incomplete:
 *   the wire format is then what that code writes.
 */

export interface GoShapeSources {
  /** Every Go source file the endpoint reader considered, repository-relative. */
  readonly files: readonly string[];
  /** Contents of a repository-relative file, undefined when unreadable. */
  readonly read: (file: string) => string | undefined;
  /** Package directory → package name, as the endpoint reader found them. */
  readonly packageNames: ReadonlyMap<string, string>;
}

interface Found {
  readonly struct: GoShapeStruct;
  readonly file: GoShapeFile;
  /** True when the declaring package gives the type its own JSON encoding for this direction. */
  readonly custom: boolean;
}

interface Collected {
  readonly field: ShapeField;
  readonly depth: number;
  readonly tagged: boolean;
  /** The struct the field's `shape` names. */
  readonly target?: Found;
}

/** A read with the structs its fields' `shape` names resolved to. */
type GoRead = NestedRead<Found>;

const MAX_DEPTH = 8;

/**
 * Entries with their shapes' fields, and the nested structs those fields name
 * (for `EndpointsResult.shapes`), named like the endpoint reader's shapes:
 * the field's `shape` text, kind `go`, and the declaring file and line.
 */
export function fillGoShapes(entries: readonly EndpointEntry[], sources: GoShapeSources): { entries: EndpointEntry[]; shapes: ShapeRef[] } {
  const resolver = new GoShapeResolver(sources);
  const read = memo((key: string) => {
    const [file, name, role] = key.split('\u0000') as [string, string, ShapeRole];
    return resolver.fieldsOf(name, file, role);
  });
  const roots: NestedRoot<Found>[] = [];
  const filled = fillEntryShapes(entries, (shape, entry, role) => {
    if (shape.kind !== 'go') return shape;
    // With `source`, the endpoint reader already found the declaring file: the name is local to it.
    const from = shape.source?.file ?? entry.handler?.file ?? entry.source.file;
    const name = shape.source === undefined ? shape.name : shape.name.replace(/^\*?[A-Za-z_]\w*\./, '');
    const fields = read(`${from}\u0000${name}\u0000${role}`);
    if (fields !== undefined) roots.push({ kind: shape.kind, role, read: fields });
    return withFields(shape, fields);
  });
  const idOf = (target: Found): string => `${target.struct.file}#${target.struct.name}`;
  const reads = new Map<string, GoRead>();
  const shapes = collectNested(roots, {
    id: idOf,
    read: (target, role) => {
      const key = `${idOf(target)}\u0000${role}`;
      const known = reads.get(key) ?? resolver.foundFields(target, role);
      reads.set(key, known);
      return known;
    },
    ref: (name, kind, target) => ({ name, kind, source: { file: target.struct.file, line: target.struct.line } }),
  });
  return { entries: filled, shapes };
}

class GoShapeResolver {
  private readonly byDir = new Map<string, string[]>();
  private readonly parsed = new Map<string, GoShapeFile | null>();
  private readonly dirs: GoDirResolver;

  constructor(private readonly sources: GoShapeSources) {
    for (const file of [...sources.files].sort(compareStrings)) {
      const dir = goDirOf(file);
      this.byDir.set(dir, [...(this.byDir.get(dir) ?? []), file]);
    }
    this.dirs = new GoDirResolver(this.byDir.keys());
  }

  private file(path: string): GoShapeFile | undefined {
    if (!this.parsed.has(path)) {
      const text = this.sources.read(path);
      let value: GoShapeFile | null = null;
      if (text !== undefined) {
        try {
          value = readGoShapeFile(path, text);
        } catch {
          value = null;
        }
      }
      this.parsed.set(path, value);
    }
    return this.parsed.get(path) ?? undefined;
  }

  /** The repository directory an alias names in `from`'s imports. */
  private dirOfAlias(from: GoShapeFile, alias: string): string | undefined {
    const aliases = importAliases(from.imports, (importPath) => {
      const dir = this.dirs.resolve(importPath);
      return dir === undefined ? undefined : this.sources.packageNames.get(dir);
    });
    const importPath = aliases.get(alias);
    return importPath === undefined ? undefined : this.dirs.resolve(importPath);
  }

  /** The struct a type written in `fromFile` names, following defined types and aliases. */
  resolve(written: string, fromFile: string, role: ShapeRole, depth = 0): Found | undefined {
    const text = written.replace(/^\*+/, '').replace(/\[[^\]]*\]$/, '').trim();
    const match = /^(?:([A-Za-z_]\w*)\.)?([A-Za-z_]\w*)$/.exec(text);
    if (match === null || depth > MAX_DEPTH) return undefined;
    const from = this.file(fromFile);
    if (from === undefined) return undefined;
    const dir = match[1] === undefined ? goDirOf(fromFile) : this.dirOfAlias(from, match[1]);
    if (dir === undefined) return undefined;
    const name = match[2] as string;
    for (const path of this.byDir.get(dir) ?? []) {
      const file = this.file(path);
      if (file === undefined) continue;
      const struct = file.structs.find((item) => item.name === name);
      if (struct !== undefined) return { struct, file, custom: this.customJson(dir, name, role) };
      const defined = file.named.get(name);
      if (defined !== undefined) {
        // `type A B` / `type A = pkg.B`: the same fields, unless A encodes itself.
        const target = /^\*?(?:[A-Za-z_]\w*\.)?[A-Za-z_]\w*(?:\[[^\]]*\])?$/.test(defined) ? this.resolve(defined, path, role, depth + 1) : undefined;
        return target === undefined ? undefined : { ...target, custom: target.custom || this.customJson(dir, name, role) };
      }
    }
    return undefined;
  }

  private customJson(dir: string, name: string, role: ShapeRole): boolean {
    return (this.byDir.get(dir) ?? []).some((path) => {
      const file = this.file(path);
      return file !== undefined && (role === 'response' ? file.marshalers : file.unmarshalers).has(name);
    });
  }

  fieldsOf(written: string, fromFile: string, role: ShapeRole): GoRead | undefined {
    const text = written.trim();
    const found = /^struct\s*\{/.test(text) ? this.inline(text, fromFile) : /^(?:\[|map\[|chan\b|func\b|interface\b)/.test(text.replace(/^\*+/, '')) ? undefined : this.resolve(text, fromFile, role);
    return found === undefined ? undefined : this.foundFields(found, role);
  }

  /** Fields of a struct already found, with the structs its fields name. */
  foundFields(found: Found, role: ShapeRole): GoRead {
    const state = { complete: !found.custom };
    const kept = settle(this.collect(found, role, 0, new Set(), state));
    const nested = new Map<string, Found>();
    for (const item of kept) {
      if (item.field.shape !== undefined && item.target !== undefined && !nested.has(item.field.shape)) nested.set(item.field.shape, item.target);
    }
    return { fields: kept.map((item) => item.field), complete: state.complete, nested };
  }

  /**
   * An anonymous struct written in the handler (`var req struct { Name string }`):
   * its text is parsed on its own, and its field types resolve from the handler's file.
   */
  private inline(text: string, fromFile: string): Found | undefined {
    const from = this.file(fromFile);
    if (from === undefined) return undefined;
    let parsed: GoShapeFile;
    try {
      // The endpoint reader writes the type on one line and compacts it (`Role*string`, `Tags[]string`):
      // a field name needs its space back, and a tag ends its field. Untagged fields on one line
      // cannot be told apart; they parse with an error, which marks the shape incomplete.
      const spaced = text.replace(/(\w)(\*|\[\d*\])/g, '$1 $2').replace(/(`[^`]*`|"(?:[^"\\]|\\.)*")\s+(?=[A-Za-z_])/g, '$1; ');
      parsed = readGoShapeFile(fromFile, `package inline\ntype Inline ${spaced}\n`);
    } catch {
      return undefined;
    }
    const struct = parsed.structs[0];
    if (struct === undefined) return undefined;
    return { struct, file: { ...from, syntaxError: from.syntaxError || parsed.syntaxError }, custom: false };
  }

  private collect(found: Found, role: ShapeRole, depth: number, visited: Set<GoShapeStruct>, state: { complete: boolean }): Collected[] {
    visited.add(found.struct);
    if (found.file.syntaxError) state.complete = false;
    const out: Collected[] = [];
    for (const declared of found.struct.fields) {
      const json = tagValue(declared.tag, 'json');
      const [tagName = '', ...options] = (json ?? '').split(',');
      if (tagName === '-' && options.length === 0) continue;
      if (declared.name === undefined && tagName === '') {
        // An embedded struct: its fields are promoted into this one.
        const inner = this.resolve(declared.type, found.file.file, role);
        if (inner === undefined || visited.has(inner.struct) || depth >= MAX_DEPTH) {
          if (inner === undefined || depth >= MAX_DEPTH) state.complete = false;
          continue;
        }
        if (inner.custom) state.complete = false;
        out.push(...this.collect(inner, role, depth + 1, visited, state));
        continue;
      }
      const goName = declared.name ?? declared.type.replace(/^\*/, '').replace(/\[[\s\S]*$/, '').split('.').pop() ?? declared.type;
      if (!/^[A-Z]/.test(goName)) continue;
      const { field, target } = this.field(found.file, declared.type, tagName === '' ? goName : tagName, options, declared.tag, role);
      out.push({ field, depth, tagged: tagName !== '', ...(target === undefined ? {} : { target }) });
    }
    visited.delete(found.struct);
    return out;
  }

  private field(
    file: GoShapeFile,
    type: string,
    name: string,
    options: readonly string[],
    tag: string | undefined,
    role: ShapeRole,
  ): { field: ShapeField; target?: Found } {
    const required = [tagValue(tag, 'binding'), tagValue(tag, 'validate')].some((value) => value !== undefined && value.split(',').includes('required'));
    const omits = options.includes('omitempty') || options.includes('omitzero');
    const element = elementOf(type);
    const target = element.type === undefined ? undefined : this.resolve(element.type, file.file, role);
    const field = shapeField({
      name,
      type,
      optional: role === 'request' ? !required : omits,
      nullable: type.startsWith('*'),
      list: element.list,
      ...(target === undefined || element.type === undefined ? {} : { shape: element.type.replace(/^\*+/, '') }),
    });
    return target === undefined || field.shape === undefined ? { field } : { field, target };
  }
}

/** `[]*Photo` → `{ type: '*Photo', list: true }`; `[]byte` is not a list; maps have no element shape. */
function elementOf(type: string): { readonly type?: string; readonly list: boolean } {
  let text = type.replace(/^\*+/, '');
  const slice = /^\[[^\]]*\](.+)$/.exec(text);
  if (slice !== null) {
    text = slice[1] as string;
    if (text === 'byte' || text === 'uint8') return { list: false };
    return /^(?:\[|map\[)/.test(text) ? { list: true } : { type: text, list: true };
  }
  if (/^map\[/.test(text)) return { list: false };
  return { type: text, list: false };
}

/**
 * encoding/json's rule for promoted fields: per name, the shallowest wins; two
 * at that depth cancel out unless exactly one of them is tagged.
 */
function settle(collected: readonly Collected[]): Collected[] {
  const keep = new Set<Collected>();
  const byName = new Map<string, Collected[]>();
  for (const item of collected) byName.set(item.field.name, [...(byName.get(item.field.name) ?? []), item]);
  for (const group of byName.values()) {
    const depth = Math.min(...group.map((item) => item.depth));
    const shallow = group.filter((item) => item.depth === depth);
    const tagged = shallow.filter((item) => item.tagged);
    if (shallow.length === 1) keep.add(shallow[0] as Collected);
    else if (tagged.length === 1) keep.add(tagged[0] as Collected);
  }
  return collected.filter((item) => keep.has(item));
}

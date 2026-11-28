import { attributesBefore, matchingBracket, simpleTypeName } from '../csharp-source.js';
import type { CSharpAttribute, CSharpSource, CSharpTypeDecl } from '../csharp-source.js';

/**
 * The first of two passes over an EF Core model.
 *
 * An EF entity is a plain class: nothing on it says "table". What makes it one
 * is a `DbSet<T>` on a context, or a call to `modelBuilder.Entity<T>()`, usually
 * in another file. So this pass records three unjudged things — the classes and
 * their public properties, the sets a context declares, and the fluent
 * configuration written for each entity — and efcore.ts decides what they mean
 * once all of them have been read.
 */

export interface EfProperty {
  readonly name: string;
  /** The type as written, whitespace removed: `string?`, `ICollection<Order>`. */
  readonly type: string;
  readonly attributes: readonly CSharpAttribute[];
  readonly isStatic: boolean;
  /** EF maps a property by convention only when it can also write it. */
  readonly hasSetter: boolean;
  readonly line: number;
}

export interface EfClass {
  readonly file: string;
  readonly name: string;
  readonly line: number;
  readonly bases: readonly string[];
  /**
   * The bases as written, qualifier kept: `Core.Vault.Entities.Cipher`. The
   * qualifier is what tells a base apart from the class itself when both have
   * the same simple name.
   */
  readonly baseTexts: readonly string[];
  /** Declared with type parameters; `Foo` and `Foo<T>` are different classes. */
  readonly isGeneric: boolean;
  readonly attributes: readonly CSharpAttribute[];
  readonly properties: readonly EfProperty[];
  /** Declared `partial`: other declarations of the name in the same namespace are the same class. */
  readonly isPartial: boolean;
  readonly namespace?: string;
}

export interface EfDbSet {
  readonly entity: string;
  readonly property: string;
  readonly file: string;
  readonly line: number;
}

/** Fluent configuration for one entity, as the statements that make it up. */
export interface EfConfigScope {
  readonly entity: string;
  readonly file: string;
  readonly statements: readonly EfStatement[];
}

export interface EfStatement {
  /** Comment-free source text, string literals intact. */
  readonly code: string;
  readonly line: number;
}

const PROPERTY_HEAD =
  /(?:^|\s)public\s+((?:(?:virtual|required|override|new|static|abstract|sealed|readonly|partial|unsafe)\s+)*)([^;{}=()]+?)\s+([A-Za-z_@]\w*)\s*$/;
const NOT_A_PROPERTY = /\b(?:class|struct|record|interface|enum|event|delegate|operator|namespace)\b/;

/** Every class and record in the file, with its public auto-style properties. */
export function scanEfClasses(source: CSharpSource): readonly EfClass[] {
  return source.types
    .filter((decl) => decl.keyword === 'class' || decl.keyword === 'record')
    .map((decl) => ({
      file: source.file,
      name: decl.name,
      line: decl.line,
      bases: decl.bases,
      baseTexts: decl.baseTexts,
      isGeneric: decl.isGeneric === true,
      attributes: decl.attributes,
      properties: readProperties(source, decl),
      isPartial: decl.isPartial,
      ...(decl.namespace === undefined ? {} : { namespace: decl.namespace }),
    }));
}

function readProperties(source: CSharpSource, decl: CSharpTypeDecl): readonly EfProperty[] {
  if (decl.bodyStart === undefined || decl.bodyEnd === undefined) return [];
  const { flat } = source;
  const properties: EfProperty[] = [];
  let segmentStart = decl.bodyStart + 1;
  let i = segmentStart;

  while (i < decl.bodyEnd) {
    const char = flat[i];
    if (char === ';') {
      segmentStart = i + 1;
    } else if (char === '(' || char === '[') {
      // Skip a parameter list or indexer whole, so its contents never look like a member.
      const close = matchingBracket(flat, i);
      if (close !== -1) i = close;
    } else if (char === '{') {
      const close = matchingBracket(flat, i);
      if (close === -1 || close > decl.bodyEnd) break;
      const head = PROPERTY_HEAD.exec(flat.slice(segmentStart, i));
      if (head !== null && !NOT_A_PROPERTY.test(head[2] as string)) {
        const accessors = flat.slice(i + 1, close);
        const headStart = segmentStart + head.index + (head[0].length - head[0].trimStart().length);
        properties.push({
          name: (head[3] as string).replace(/^@/, ''),
          type: (head[2] as string).replace(/\s+/g, ''),
          attributes: attributesBefore(source, headStart),
          isStatic: /\bstatic\b/.test(head[1] as string),
          hasSetter: /\bget\b/.test(accessors) && /\b(?:set|init)\b/.test(accessors),
          line: source.lineAt(headStart),
        });
      }
      // Whatever the block was — accessors, a method body, a nested type — the
      // next member starts after it. An initializer (`= new();`) ends at its `;`.
      i = close;
      segmentStart = close + 1;
    }
    i += 1;
  }
  return properties;
}

const DB_SET = /\bDbSet\s*<\s*([\w.]+)\s*>\s+([A-Za-z_]\w*)\s*(?=\{|=>|=|;)/g;

/** `DbSet<T>` properties of every class that derives from a DbContext. */
export function scanDbSets(source: CSharpSource): readonly EfDbSet[] {
  const sets: EfDbSet[] = [];
  for (const decl of source.types) {
    if (decl.bodyStart === undefined || decl.bodyEnd === undefined) continue;
    if (!decl.bases.some((base) => /DbContext$/.test(base))) continue;
    const body = source.flat.slice(decl.bodyStart, decl.bodyEnd);
    DB_SET.lastIndex = 0;
    let match: RegExpExecArray | null;
    while ((match = DB_SET.exec(body)) !== null) {
      sets.push({
        entity: simpleTypeName(match[1] as string),
        property: match[2] as string,
        file: source.file,
        line: source.lineAt(decl.bodyStart + match.index),
      });
    }
  }
  return sets;
}

const ENTITY_CALL = /\.\s*Entity\s*<\s*([\w.]+)\s*>\s*\(/g;
const CONFIGURATION_BASE = /^IEntityTypeConfiguration\s*<\s*([\w.]+)\s*>$/;
/** Calls whose lambda configures a different type; their contents are not about this entity. */
const NESTED_BUILDER = /\.\s*(?:OwnsOne|OwnsMany|ComplexProperty|UsingEntity)\s*(?:<[^<>()]*>)?\s*\(/g;

/**
 * Fluent configuration, grouped by the entity it is about: the statement that
 * starts with `modelBuilder.Entity<T>(...)`, and the body of every
 * `IEntityTypeConfiguration<T>` class.
 */
export function scanConfigScopes(source: CSharpSource): readonly EfConfigScope[] {
  const scopes: EfConfigScope[] = [];

  ENTITY_CALL.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = ENTITY_CALL.exec(source.masked)) !== null) {
    const end = statementEnd(source.masked, match.index);
    const statements = [...splitStatements(source, match.index, end)];
    // `var eCipher = builder.Entity<Cipher>();` then `eCipher.ToTable(...)`,
    // `eCipher.HasIndex(...)` as separate statements: bitwarden's DbContext
    // configures every entity this way, and those statements were never read.
    const variable = /(?:\bvar|\bEntityTypeBuilder\s*<[^<>]*>)\s+([A-Za-z_]\w*)\s*=\s*[\w.]*$/.exec(
      source.masked.slice(Math.max(0, match.index - 120), match.index),
    )?.[1];
    if (variable !== undefined) statements.push(...variableStatements(source, variable, end));
    scopes.push({
      entity: simpleTypeName(match[1] as string),
      file: source.file,
      statements,
    });
    ENTITY_CALL.lastIndex = end;
  }

  for (const decl of source.types) {
    if (decl.bodyStart === undefined || decl.bodyEnd === undefined) continue;
    for (const base of decl.baseTexts) {
      const entity = CONFIGURATION_BASE.exec(base.replace(/^[\w.]*\./, ''))?.[1];
      if (entity === undefined) continue;
      scopes.push({
        entity: simpleTypeName(entity),
        file: source.file,
        statements: splitStatements(source, decl.bodyStart + 1, decl.bodyEnd),
      });
    }
  }
  return scopes;
}

/**
 * Statements after `from` that start with `variable.`, up to the end of the
 * enclosing block. A reassignment of the variable ends the search.
 */
function variableStatements(source: CSharpSource, variable: string, from: number): readonly EfStatement[] {
  const found: EfStatement[] = [];
  const masked = source.masked;
  let depth = 0;
  let statementStart = true;
  for (let i = from + 1; i < masked.length; i += 1) {
    const char = masked[i] as string;
    if (char === '{') depth += 1;
    else if (char === '}') {
      depth -= 1;
      if (depth < 0) break;
    }
    if (char === ';' || char === '{' || char === '}') {
      statementStart = true;
      continue;
    }
    if (!statementStart || /\s/.test(char)) continue;
    statementStart = false;
    if (!masked.startsWith(variable, i) || /\w/.test(masked[i + variable.length] ?? '')) continue;
    const rest = masked.slice(i + variable.length);
    if (/^\s*=(?!=)/.test(rest)) break;
    if (!/^\s*\./.test(rest)) continue;
    const end = statementEnd(masked, i);
    found.push(...splitStatements(source, i, end));
    i = end;
    statementStart = true;
  }
  return found;
}

/** Offset of the `;` that ends the statement starting at `from`, brackets balanced. */
function statementEnd(masked: string, from: number): number {
  let depth = 0;
  for (let i = from; i < masked.length; i += 1) {
    const char = masked[i];
    if (char === '(' || char === '{' || char === '[') depth += 1;
    else if (char === ')' || char === '}' || char === ']') {
      depth -= 1;
      if (depth < 0) return i;
    } else if (char === ';' && depth === 0) return i;
  }
  return masked.length;
}

function splitStatements(source: CSharpSource, from: number, to: number): readonly EfStatement[] {
  // Blank what configures an owned or join type, keeping every offset in place.
  const masked = source.masked.slice(from, to).split('');
  const code = source.code.slice(from, to).split('');
  NESTED_BUILDER.lastIndex = 0;
  const text = source.masked.slice(from, to);
  let nested: RegExpExecArray | null;
  while ((nested = NESTED_BUILDER.exec(text)) !== null) {
    const open = nested.index + nested[0].length - 1;
    const close = matchingBracket(text, open);
    if (close === -1) continue;
    // The first argument names the navigation and is kept; the builder lambda goes.
    const comma = firstTopLevelComma(text, open + 1, close);
    for (let i = comma === -1 ? close : comma; i < close; i += 1) {
      if (masked[i] !== '\n') masked[i] = ' ';
      if (code[i] !== '\n') code[i] = ' ';
    }
  }

  const statements: EfStatement[] = [];
  let start = 0;
  for (let i = 0; i <= masked.length; i += 1) {
    if (i < masked.length && masked[i] !== ';') continue;
    const piece = code.slice(start, i).join('');
    if (piece.trim() !== '') {
      const leading = piece.length - piece.trimStart().length;
      statements.push({ code: piece.trim(), line: source.lineAt(from + start + leading) });
    }
    start = i + 1;
  }
  return statements;
}

function firstTopLevelComma(text: string, from: number, to: number): number {
  let depth = 0;
  for (let i = from; i < to; i += 1) {
    const char = text[i];
    if (char === '(' || char === '{' || char === '[') depth += 1;
    else if (char === ')' || char === '}' || char === ']') depth -= 1;
    else if (char === ',' && depth === 0) return i;
  }
  return -1;
}

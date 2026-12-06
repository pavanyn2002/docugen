import { compareStrings } from '../../util/sort.js';
import type { CsFile, CsFunction, CsType, CsTypeRef } from './aspnet-syntax.js';
import { readConstants } from './aspnet-values.js';
import type { Constants } from './aspnet-values.js';

/**
 * The repository-wide view the ASP.NET readers share: every type by name,
 * partial classes joined, base classes resolved across files, and the project
 * (`.csproj` directory) each file belongs to.
 *
 * A solution routinely declares the same name twice (`GreeterService` in each
 * of twenty gRPC samples, `HomeController` in a web app and an identity
 * server). A reference is resolved to the declaration in the referring file's
 * own project, or failing that the one sharing the most leading directories
 * with it; when that still leaves a tie, nothing is chosen.
 */

export interface ProtoFile {
  readonly file: string;
  readonly text: string;
}

export interface Model {
  readonly files: readonly CsFile[];
  readonly constants: Constants;
  readonly protos: readonly ProtoFile[];
  /** Project directory of a file: the deepest `.csproj` directory above it, or '' when none is known. */
  projectOf(file: string): string;
  /** All classes and records with this simple name. */
  typesNamed(name: string): readonly CsType[];
  /** Every part of a (possibly partial) type: same name, namespace and keyword. */
  partsOf(type: CsType): readonly CsType[];
  /** The one declaration a name used in `fromFile` refers to, or undefined when absent or ambiguous. */
  resolveType(name: string, fromFile: string, exclude?: readonly CsType[]): TypeResolution;
  /** In-repo types that list `type` (by name) as their base class. */
  derivedOf(type: CsType): readonly CsType[];
  /** Functions with this name, across the repository. */
  functionsNamed(name: string): readonly CsFunction[];
}

export type TypeResolution =
  | { readonly kind: 'found'; readonly type: CsType }
  | { readonly kind: 'missing' }
  | { readonly kind: 'ambiguous'; readonly count: number };

export function buildModel(files: readonly CsFile[], projectDirs: readonly string[], protos: readonly ProtoFile[]): Model {
  const byName = new Map<string, CsType[]>();
  const functions = new Map<string, CsFunction[]>();
  for (const file of files) {
    for (const type of file.types) {
      if (type.keyword !== 'class' && type.keyword !== 'record') continue;
      byName.set(type.name, [...(byName.get(type.name) ?? []), type]);
    }
    for (const fn of file.functions) functions.set(fn.name, [...(functions.get(fn.name) ?? []), fn]);
  }
  const projects = [...projectDirs].sort((a, b) => b.length - a.length || compareStrings(a, b));
  const projectOf = (file: string): string => projects.find((dir) => dir === '' || file.startsWith(`${dir}/`)) ?? '';

  const derived = new Map<string, CsType[]>();
  for (const types of byName.values()) {
    for (const type of types) {
      const base = classBase(type);
      if (base !== undefined) derived.set(base.simple, [...(derived.get(base.simple) ?? []), type]);
    }
  }

  const partsOf = (type: CsType): readonly CsType[] => {
    if (!type.modifiers.includes('partial')) return [type];
    return (byName.get(type.name) ?? []).filter(
      (other) =>
        other === type ||
        (other.modifiers.includes('partial') &&
          other.keyword === type.keyword &&
          other.namespace === type.namespace &&
          other.outer.join('.') === type.outer.join('.')),
    );
  };

  const resolveType = (name: string, fromFile: string, exclude: readonly CsType[] = []): TypeResolution => {
    const candidates = (byName.get(name) ?? []).filter((candidate) => !exclude.includes(candidate));
    // Parts of one partial class are one type.
    const distinct = candidates.filter((candidate) => partsOf(candidate)[0] === candidate || !candidates.includes(partsOf(candidate)[0] as CsType));
    if (distinct.length === 0) return { kind: 'missing' };
    const chosen = nearest(distinct, fromFile, projectOf);
    return chosen.length === 1 ? { kind: 'found', type: chosen[0] as CsType } : { kind: 'ambiguous', count: chosen.length };
  };

  return {
    files,
    constants: readConstants(files),
    protos,
    projectOf,
    typesNamed: (name) => byName.get(name) ?? [],
    partsOf,
    resolveType,
    derivedOf: (type) =>
      (derived.get(type.name) ?? []).filter((candidate) => {
        const base = classBase(candidate);
        const resolved = base === undefined ? undefined : resolveType(base.simple, candidate.file, partsOf(candidate));
        return resolved?.kind === 'found' && partsOf(resolved.type).includes(type);
      }),
    functionsNamed: (name) => functions.get(name) ?? [],
  };
}

/**
 * The candidates closest to `fromFile`: those in its project if any, then
 * those sharing the most leading directories, when exactly one does.
 */
export function nearest<T extends { readonly file: string }>(
  candidates: readonly T[],
  fromFile: string,
  projectOf: (file: string) => string,
): readonly T[] {
  if (candidates.length < 2) return candidates;
  const project = projectOf(fromFile);
  const sameProject = project === '' ? [] : candidates.filter((candidate) => projectOf(candidate.file) === project);
  if (sameProject.length === 1) return sameProject;
  const pool = sameProject.length > 1 ? sameProject : candidates;
  const caller = fromFile.split('/').slice(0, -1);
  const shared = (file: string): number => {
    const parts = file.split('/').slice(0, -1);
    let count = 0;
    while (count < caller.length && count < parts.length && caller[count] === parts[count]) count += 1;
    return count;
  };
  const best = Math.max(...pool.map((candidate) => shared(candidate.file)));
  const closest = pool.filter((candidate) => shared(candidate.file) === best);
  return closest.length === 1 && (best > 0 || sameProject.length > 1) ? closest : pool;
}

/** The base class in a type's base list: the first entry that is not an interface by naming convention. */
export function classBase(type: CsType): CsTypeRef | undefined {
  return type.bases.find((base) => !/^I[A-Z]/.test(base.simple));
}

/** The base class across every part of a partial type: only one part need name it. */
export function classBaseOfParts(parts: readonly CsType[]): CsTypeRef | undefined {
  for (const part of parts) {
    const base = classBase(part);
    if (base !== undefined) return base;
  }
  return undefined;
}

/** Same name and parameter count. */
export function sameSignature(a: CsFunction, b: CsFunction): boolean {
  return a.name === b.name && a.params.length === b.params.length;
}

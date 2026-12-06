import type { Gap, SourceRef } from '../../types/core.js';
import type { EndpointProtocol, HttpMethod, ShapeRef, StreamingMode } from '../../types/entries.js';
import { policyOfAttribute } from './aspnet-auth.js';
import type { Authorization } from './aspnet-auth.js';
import { classBaseOfParts } from './aspnet-model.js';
import type { Model } from './aspnet-model.js';
import type { CsAttribute, CsFunction, CsType } from './aspnet-syntax.js';
import { attributeLabel } from './aspnet-values.js';

/**
 * What a `MapHub<T>()` or `MapGrpcService<T>()` call adds, before the route
 * group it was called on contributes its prefix and conventions.
 */
export interface MappedEndpoint {
  readonly method: HttpMethod;
  /** Path relative to the route builder; ignored when `absolute`. */
  readonly path: string;
  /** For an EVENT: the message name, appended as `#name` after the full connection path. */
  readonly event?: string;
  /** A gRPC path is fixed by the service definition and takes no route prefix. */
  readonly absolute?: boolean;
  readonly protocol: EndpointProtocol;
  readonly streaming?: StreamingMode;
  readonly file: string;
  readonly line: number;
  readonly handler?: SourceRef;
  readonly middleware: readonly string[];
  readonly requestShape?: ShapeRef;
  readonly responseShape?: ShapeRef;
}

export interface MappedResult {
  readonly endpoints: readonly MappedEndpoint[];
  readonly gaps: readonly Gap[];
  /** The class that was read, so unmapped classes can be reported. */
  readonly type?: CsType;
}

export const GUARDS: ReadonlySet<string> = new Set(['Authorize', 'AllowAnonymous']);

/** Guard labels of attributes, with named policies described. */
export function guardLabels(attributes: readonly CsAttribute[], file: string, model: Model, auth: Authorization): string[] {
  return attributes
    .filter((attribute) => GUARDS.has(attribute.name))
    .map((attribute) =>
      attribute.name === 'Authorize' ? auth.describe(attributeLabel(attribute), policyOfAttribute(attribute, model), file) : attributeLabel(attribute),
    );
}

/**
 * The class a `Map…<T>` call names, with its in-repo base classes (nearest
 * first) up to `stopAt`, and the base it could not follow when the chain
 * leaves the repository somewhere else.
 */
export function classChain(
  model: Model,
  type: CsType,
  stopAt: (base: { simple: string; qualifier?: string; args: readonly string[] }) => boolean,
): { readonly chain: readonly (readonly CsType[])[]; readonly reached: boolean; readonly unresolved?: string; readonly base?: { simple: string; qualifier?: string } } {
  const chain: CsType[][] = [];
  const seen = new Set<CsType>();
  let current: CsType | undefined = type;
  while (current !== undefined && !seen.has(current)) {
    const parts = model.partsOf(current);
    for (const part of parts) seen.add(part);
    chain.push([...parts]);
    const base = classBaseOfParts(parts);
    if (base === undefined) return { chain, reached: false };
    if (stopAt(base)) return { chain, reached: true, base };
    const resolved = model.resolveType(base.simple, current.file, parts);
    if (resolved.kind !== 'found') return { chain, reached: false, unresolved: base.text, base };
    current = resolved.type;
  }
  return { chain, reached: false };
}

/** Methods of a class chain, the most derived declaration of each name winning. */
export function chainMethods(chain: readonly (readonly CsType[])[], keep: (fn: CsFunction) => boolean): readonly { fn: CsFunction; level: number }[] {
  const found: { fn: CsFunction; level: number }[] = [];
  const names = new Set<string>();
  chain.forEach((parts, level) => {
    for (const part of parts) {
      for (const fn of part.methods) {
        if (fn.kind !== 'method' || names.has(`${fn.name}/${fn.params.length}`) || !keep(fn)) continue;
        found.push({ fn, level });
      }
    }
    for (const part of parts) for (const fn of part.methods) names.add(`${fn.name}/${fn.params.length}`);
  });
  return found;
}

/** A gap about a mapped class docgen could not read. */
export function mappedGap(kind: string, message: string, file: string, line: number): Gap {
  return { extractor: 'endpoints', kind, message, source: { file, line } };
}

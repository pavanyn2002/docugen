import { sameSignature } from './common.js';
import type { JvmMethod, JvmType } from './model.js';
import type { JvmProgram, TypeRef } from './program.js';

/**
 * Handler methods of a controller or resource class, own and inherited.
 *
 * Spring, JAX-RS and Micronaut all let a class inherit method mappings from an
 * interface it implements or a class it extends, and all let the class
 * re-map a method itself. The closest declaration wins.
 */

export interface Handler {
  /** The method carrying the mapping annotation. */
  readonly declared: JvmMethod;
  readonly declaredIn: TypeRef;
  /** The class's own implementation, when it overrides an inherited mapping. */
  readonly override?: JvmMethod;
}

export interface Handlers {
  readonly handlers: readonly Handler[];
  /** Supertypes (transitively) that contributed at least one mapped method. */
  readonly contributors: ReadonlySet<JvmType>;
  /** Names of supertypes not declared in the repository. */
  readonly missing: readonly string[];
  /** Every method declared on a supertype that is in the repository. */
  readonly inheritedMethods: readonly JvmMethod[];
}

export function collectHandlers(program: JvmProgram, owner: TypeRef, isMapped: (method: JvmMethod, owner: TypeRef) => boolean): Handlers {
  const handlers: Handler[] = [];
  const contributors = new Set<JvmType>();
  const own = owner.type.methods;
  for (const method of own) if (isMapped(method, owner)) handlers.push({ declared: method, declaredIn: owner });

  const seen = new Set<JvmType>([owner.type]);
  const queue: TypeRef[] = [owner];
  const missing: string[] = [];
  const inheritedMethods: JvmMethod[] = [];
  while (queue.length > 0) {
    const current = queue.shift() as TypeRef;
    const { found, missing: absent } = program.supertypes(current);
    missing.push(...absent);
    for (const ancestor of found) {
      if (seen.has(ancestor.type)) continue;
      seen.add(ancestor.type);
      queue.push(ancestor);
      for (const method of ancestor.type.methods) {
        inheritedMethods.push(method);
        if (!isMapped(method, ancestor)) continue;
        contributors.add(ancestor.type);
        const ownMethod = own.find((candidate) => sameSignature(candidate, method));
        if (ownMethod !== undefined && isMapped(ownMethod, owner)) continue;
        const already = handlers.some(
          (handler) => sameSignature(handler.declared, method) || (handler.override !== undefined && sameSignature(handler.override, method)),
        );
        if (already) continue;
        handlers.push({ declared: method, declaredIn: ancestor, ...(ownMethod === undefined ? {} : { override: ownMethod }) });
      }
    }
  }
  return { handlers, contributors, missing: [...new Set(missing)], inheritedMethods };
}

/** Methods the class overrides (`@Override` / `override`) that no visible supertype declares. */
export function unexplainedOverrides(owner: TypeRef, result: Handlers, isMapped: (method: JvmMethod, owner: TypeRef) => boolean): JvmMethod[] {
  return owner.type.methods.filter(
    (method) =>
      (method.modifiers.includes('override') || method.annotations.some((annotation) => annotation.name === 'Override')) &&
      !isMapped(method, owner) &&
      !result.inheritedMethods.some((candidate) => sameSignature(candidate, method)),
  );
}

import type { Gap, SourceRef } from '../../types/core.js';
import type { GatewaySource } from './discover.js';
import type { GatewayGuard } from './types.js';
import { gatewayGap } from './types.js';
import { kongPluginGuard, unclassifiedPluginGap } from './kong.js';
import { bool, k8s, record, refAt, str, strings } from './yaml.js';
import type { Json } from './yaml.js';

/**
 * The Kong Ingress Controller's plugin objects: `KongPlugin` (namespaced) and
 * `KongClusterPlugin`, attached to Ingress, Service and HTTPRoute objects by
 * the `konghq.com/plugins` annotation, or to everything when a cluster plugin
 * is labelled `global: "true"`.
 */

export interface KongPluginDef {
  readonly plugin: string;
  readonly config: Json;
  readonly source: SourceRef;
  /** A `KongClusterPlugin` labelled `global: "true"` applies to every route. */
  readonly global: boolean;
  readonly enabled: boolean;
}

/** KongPlugin by `namespace/name`, KongClusterPlugin by `name`. */
export type KongPluginRegistry = ReadonlyMap<string, KongPluginDef>;

export function buildKongPluginRegistry(sources: readonly GatewaySource[]): KongPluginRegistry {
  const registry = new Map<string, KongPluginDef>();
  for (const source of sources) {
    for (const doc of source.yaml?.docs ?? []) {
      const object = k8s(doc.value);
      if (object.kind !== 'KongPlugin' && object.kind !== 'KongClusterPlugin') continue;
      const body = record(doc.value);
      const def: KongPluginDef = {
        plugin: str(body['plugin']) ?? '',
        config: body['config'],
        source: refAt(source.file, doc, ['metadata', 'name']),
        global: object.kind === 'KongClusterPlugin' && object.labels['global'] === 'true',
        enabled: bool(body['disabled']) !== true,
      };
      registry.set(object.kind === 'KongPlugin' ? `${object.namespace}/${object.name}` : object.name, def);
    }
  }
  return registry;
}

/** Guards for a `konghq.com/plugins` annotation value. */
export function kongAnnotationGuards(
  value: string | undefined,
  namespace: string,
  registry: KongPluginRegistry,
  at: SourceRef,
): { readonly guards: readonly GatewayGuard[]; readonly gaps: readonly Gap[] } {
  const guards: GatewayGuard[] = [];
  const gaps: Gap[] = [];
  for (const name of strings(value)) {
    const def = registry.get(`${namespace}/${name}`) ?? registry.get(name);
    if (def === undefined) {
      gaps.push(gatewayGap(
        'gateway-reference-unresolved',
        `KongPlugin \`${name}\` named in \`konghq.com/plugins\` is not defined in any file docgen read. It may ` +
          'authenticate callers; the endpoints it applies to are shown without it.',
        at,
      ));
      continue;
    }
    if (!def.enabled) continue;
    const outcome = kongPluginGuard(def.plugin, def.config);
    if (outcome.type === 'guard') guards.push({ name: outcome.name, kind: 'kong', source: def.source });
    else if (outcome.type === 'unknown') gaps.push(unclassifiedPluginGap(def.plugin, def.source));
  }
  return { guards, gaps };
}

/** Global KongClusterPlugins as guards. */
export function kongGlobalGuards(registry: KongPluginRegistry): readonly GatewayGuard[] {
  return [...registry.values()].flatMap((def) => {
    if (!def.global || !def.enabled) return [];
    const outcome = kongPluginGuard(def.plugin, def.config);
    return outcome.type === 'guard' ? [{ name: outcome.name, kind: 'kong' as const, source: def.source }] : [];
  });
}

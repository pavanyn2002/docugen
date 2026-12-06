import path from 'node:path';
import picomatch from 'picomatch';
import type { SourceRef } from '../../types/core.js';
import type { ResolvedConfig } from '../../config/schema.js';
import type { GatewayReadResult, GatewayRouter } from './types.js';
import { toPosix } from '../../util/paths.js';

/**
 * Guards declared by hand in `docgen.config.json` under `gateways.guards`,
 * for a gateway docgen cannot read (a corporate SSO proxy, a managed WAF).
 * Each declaration is its own router: it adds to whatever else applies.
 */

export type GatewaysConfig = ResolvedConfig['gateways'];

export function readExplicitGuards(config: ResolvedConfig, configText: string | undefined): GatewayReadResult {
  const gateways: GatewaysConfig | undefined = (config as Partial<ResolvedConfig>).gateways;
  const declared = gateways?.guards ?? [];
  if (declared.length === 0) return { routers: [], gaps: [], files: [] };
  const file = config.configFile === undefined ? 'docgen.config.json' : toPosix(path.relative(config.root, config.configFile));
  const routers: GatewayRouter[] = declared.map((guard, index) => {
    const source: SourceRef = { file, ...lineOfName(configText, guard.name) };
    const methods = guard.methods.includes('*') ? undefined : guard.methods.map((method) => method.toUpperCase());
    return {
      kind: 'config',
      id: `config#${index}`,
      file,
      selection: 'priority',
      routes: guard.paths.map((pattern) => ({
        label: `configured guard ${guard.name} for ${pattern}`,
        source,
        upstreams: [],
        forwards: true,
        match: { type: 'regex', value: picomatch.makeRe(pattern, { dot: true }).source },
        ...(methods === undefined ? {} : { methods }),
        rewrites: [],
        guards: [{ name: guard.name, kind: 'config', source }],
        priority: 0,
      })),
      globalGuards: [],
      applications: guard.application === undefined ? 'all' : [guard.application],
      ...(guard.stripPrefix === undefined ? {} : { stripPrefix: guard.stripPrefix }),
    };
  });
  return { routers, gaps: [], files: [{ file, kind: 'config' }] };
}

/** The line of `"name": "<name>"` in the config text, so the guard links to where it was declared. */
function lineOfName(text: string | undefined, name: string): { line?: number } {
  if (text === undefined) return {};
  const index = text.search(new RegExp(`"name"\\s*:\\s*${JSON.stringify(name).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`));
  return index < 0 ? {} : { line: text.slice(0, index).split('\n').length };
}

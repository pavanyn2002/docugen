import type { Gap } from '../../types/core.js';
import type { EndpointEntry, ShapeRef } from '../../types/entries.js';

export async function resolvePythonShapes(args: {
  readonly root: string;
  readonly exclude: readonly string[];
  readonly entries: readonly EndpointEntry[];
}): Promise<{ entries: readonly EndpointEntry[]; shapes: readonly ShapeRef[]; gaps: readonly Gap[] }> {
  return { entries: args.entries, shapes: [], gaps: [] };
}

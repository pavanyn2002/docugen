import type { Gap } from '../../types/core.js';
import type { EndpointEntry, ShapeRef } from '../../types/entries.js';
import { compareStrings } from '../../util/sort.js';
import { resolvePythonShapes } from './python-shapes.js';
import { TsShapeResolver } from './ts-resolver.js';
import { TsProject } from './ts-modules.js';

/**
 * Structural request and response shapes for endpoints read from JavaScript,
 * TypeScript and Python: fills `ShapeRef.fields` where the shape an endpoint
 * names is declared in the repository and can be read, and names the shapes
 * FastAPI and Django REST framework handlers declare. Readers of other
 * languages fill `fields` themselves (Java, Kotlin, Go, C#, PHP, Ruby, .proto);
 * a shape that already has fields is left as it is.
 */
export interface ShapeResolution {
  readonly entries: readonly EndpointEntry[];
  /** Shapes only referred to from fields of other shapes. */
  readonly shapes: readonly ShapeRef[];
  readonly gaps: readonly Gap[];
}

const JS_FILE = /\.(?:[cm]?[jt]sx?)$/;
const PYTHON_FILE = /\.py$/;

const unread = (shape: ShapeRef | undefined): boolean => shape !== undefined && shape.fields === undefined;

export async function resolveEndpointShapes(args: {
  readonly root: string;
  readonly exclude: readonly string[];
  readonly entries: readonly EndpointEntry[];
}): Promise<ShapeResolution> {
  let entries = args.entries;
  const shapes: ShapeRef[] = [];
  const gaps: Gap[] = [];

  const js = entries.filter((entry) => JS_FILE.test(entry.source.file) && (unread(entry.requestShape) || unread(entry.responseShape)));
  if (js.length > 0) {
    const resolver = new TsShapeResolver(await TsProject.load(args.root, args.exclude));
    const resolved = new Map<EndpointEntry, EndpointEntry>();
    // One at a time: the resolver's cycle guard follows the reading in progress.
    for (const entry of js) {
      const request = entry.requestShape === undefined ? undefined : await resolver.resolve(entry.source.file, entry.requestShape);
      const response = entry.responseShape === undefined ? undefined : await resolver.resolve(entry.source.file, entry.responseShape);
      resolved.set(entry, {
        ...entry,
        ...(request === undefined ? {} : { requestShape: request }),
        ...(response === undefined ? {} : { responseShape: response }),
      });
    }
    entries = entries.map((entry) => resolved.get(entry) ?? entry);
    shapes.push(...resolver.nestedShapes());
    gaps.push(...resolver.gaps);
  }

  if (entries.some((entry) => PYTHON_FILE.test(entry.source.file))) {
    const python = await resolvePythonShapes({ root: args.root, exclude: args.exclude, entries });
    entries = python.entries;
    shapes.push(...python.shapes);
    gaps.push(...python.gaps);
  }

  return {
    entries,
    shapes: shapes.sort((a, b) =>
      compareStrings(a.kind, b.kind) || compareStrings(a.name, b.name) || compareStrings(a.source?.file ?? '', b.source?.file ?? '')),
    gaps,
  };
}

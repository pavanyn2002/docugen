import { catalogShapes } from '../../drift/shape-catalog.js';
import type { CatalogedShape } from '../../drift/shape-catalog.js';
import type { EndpointsResult, ShapeField, ShapeRef } from '../../types/entries.js';
import { cell, code, section, sourceLink, table } from '../markdown.js';

/**
 * The "Request and response shapes" section of api.md: each shape whose
 * declaration was read, listed once with its fields, and the links endpoint
 * rows use to point at it. Shapes are keyed exactly as in snapshot.json.
 */
export interface ShapeLinks {
  /** A shape name for a table cell: a link to its fields when they were read, plain code otherwise. */
  readonly cell: (shape: ShapeRef | undefined) => string;
  /** The section, or '' when no shape's fields were read. */
  readonly section: string;
}

/** `<a id>` for a shape key: lower case, runs of other characters as `-`, made unique in key order. */
function anchors(shapes: readonly CatalogedShape[]): ReadonlyMap<string, string> {
  const out = new Map<string, string>();
  const used = new Set<string>();
  for (const { key } of shapes) {
    const base = `shape-${key.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '')}`;
    let anchor = base;
    for (let n = 2; used.has(anchor); n += 1) anchor = `${base}-${n}`;
    used.add(anchor);
    out.set(key, anchor);
  }
  return out;
}

const yes = (value: boolean | undefined): string => (value === true ? 'yes' : '—');

export function shapeLinks(result: EndpointsResult, outDir: string): ShapeLinks {
  const catalog = catalogShapes(result.entries, result.shapes ?? []);
  const read = catalog.shapes.filter((item) => item.shape.fields !== undefined);
  const anchorOf = anchors(read);

  const link = (key: string | undefined, name: string): string => {
    const anchor = key === undefined ? undefined : anchorOf.get(key);
    const text = code(cell(name));
    return anchor === undefined ? text : `[${text}](#${anchor})`;
  };
  const shapeCell = (shape: ShapeRef | undefined): string =>
    shape === undefined ? '—' : link(catalog.keyOf(shape), shape.name);

  if (read.length === 0) return { cell: shapeCell, section: '' };

  const notRead = catalog.shapes.length - read.length;
  let body = [
    'Each shape an endpoint accepts or returns whose declaration was read, listed once. Required means the field must be',
    'present; nullable means it may be `null`; list means an array. Types are as written in the source.',
    ...(notRead > 0
      ? [`${notRead} other shape${notRead === 1 ? ' is' : 's are'} named by endpoints, but ${notRead === 1 ? 'its declaration was' : 'their declarations were'} not read.`]
      : []),
    // A blank line before the first shape's heading.
    '',
    '',
  ].join('\n');
  for (const { key, shape } of read) {
    const fields = shape.fields ?? [];
    const lines = [
      `<a id="${anchorOf.get(key) ?? ''}"></a>`,
      '',
      `Kind ${code(shape.kind)}${shape.source === undefined ? '' : ` · ${sourceLink(shape.source, outDir)}`}`,
      '',
      ...(shape.fieldsComplete === false
        ? ['_Not every field could be read (an inherited, spread or computed part); the list below may be incomplete._', '']
        : []),
      table([
        { header: 'Field', render: (field: ShapeField) => code(cell(field.name)) },
        {
          header: 'Type',
          render: (field: ShapeField) => (field.shape === undefined
            ? code(cell(field.type))
            : `${code(cell(field.type))}${linkedField(catalog.fieldShapeKey(shape, field.shape), field.shape, anchorOf)}`),
        },
        { header: 'Required', render: (field: ShapeField) => (field.optional === true ? 'optional' : 'required') },
        { header: 'Nullable', render: (field: ShapeField) => yes(field.nullable) },
        { header: 'List', render: (field: ShapeField) => yes(field.list) },
      ], fields),
    ];
    body += section(`${code(cell(shape.name))}${key.includes(' @ ') && shape.source !== undefined ? ` (${code(shape.source.file)})` : ''}`, lines.join('\n'), 3);
  }
  return { cell: shapeCell, section: section(`Request and response shapes (${read.length})`, body) };
}

/** ` → [Shape](#…)` after a field type that refers to another read shape. */
function linkedField(key: string | undefined, name: string, anchorOf: ReadonlyMap<string, string>): string {
  const anchor = key === undefined ? undefined : anchorOf.get(key);
  return anchor === undefined ? '' : ` → [${code(cell(name))}](#${anchor})`;
}

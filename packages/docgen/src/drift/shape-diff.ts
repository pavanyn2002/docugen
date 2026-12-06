import { compareStrings } from '../util/sort.js';
import type { EndpointFacts, ShapeFacts, ShapeFieldFacts, Snapshot } from './snapshot.js';

/**
 * Field-level comparison of request and response shapes.
 *
 * The endpoint rules in diff.ts compare a shape by name only, so removing a
 * required field from `CreateOrderDto` read as no change at all. These rules
 * compare the fields of a shape recorded on both sides, and judge each change
 * by how the shape is used: what breaks a client in a request body (a new
 * required field) is harmless in a response, and the reverse.
 *
 *   change                      request    response
 *   field added, required       breaking   additive
 *   field added, optional       additive   additive
 *   field removed               info       breaking
 *   optional -> required        breaking   additive
 *   required -> optional        additive   breaking
 *   nullable -> non-null        breaking   additive
 *   non-null -> nullable        additive   breaking
 *   list <-> single value       breaking   breaking
 *   type changed                breaking   breaking
 *
 * A shape used in both directions takes the stricter outcome. A shape is used
 * by an endpoint directly, or through the fields of a shape it uses, so a
 * change inside a nested shape is reported once, with every endpoint it
 * reaches. Removing a request field is `info`: a client that still sends it is
 * ignored by a lenient server; a server that rejects unknown fields (NestJS
 * `forbidNonWhitelisted`, zod `.strict()`, Pydantic `extra="forbid"`) would
 * refuse it, and the message says so.
 *
 * Nothing is claimed on partial knowledge: when either side's fields were not
 * all read (`complete: false`), a breaking outcome is reported as `info`. When
 * either side has no fields at all (not read), nothing is compared.
 */

export type ShapeImpact = 'breaking' | 'security' | 'additive' | 'info';

export interface ShapeChange {
  readonly change: 'added' | 'removed' | 'changed';
  /** `CreateOrderDto.customerId`, with ` (<file>)` when the shape key needed its file. */
  readonly subject: string;
  readonly field: string;
  readonly before?: string;
  readonly after?: string;
  readonly impact: ShapeImpact;
  readonly message: string;
  /** Key of the shape in the snapshot's `shapes` section. */
  readonly shape: string;
  /** Endpoints that use the shape, directly or through another shape, sorted. */
  readonly endpoints: readonly string[];
}

type Role = 'request' | 'response';
const ORDER: readonly ShapeImpact[] = ['breaking', 'security', 'additive', 'info'];
/** How many endpoints a message names before "and N more"; `--json` lists them all. */
const NAMED_ENDPOINTS = 5;

interface Usage {
  readonly request: Set<string>;
  readonly response: Set<string>;
}

/** Shape usage of one snapshot: for each shape key, the endpoints reaching it per direction. */
function usageOf(snapshot: Snapshot, out: Map<string, Usage>): void {
  const shapes = snapshot.shapes ?? {};
  const visit = (key: string, role: Role, endpoint: string, seen: Set<string>): void => {
    if (seen.has(key) || !Object.hasOwn(shapes, key)) return;
    seen.add(key);
    const usage = out.get(key) ?? { request: new Set<string>(), response: new Set<string>() };
    out.set(key, usage);
    usage[role].add(endpoint);
    for (const field of shapes[key]?.fields ?? []) {
      if (field.shape !== undefined) visit(field.shape, role, endpoint, seen);
    }
  };
  for (const [endpoint, facts] of Object.entries(snapshot.endpoints ?? {}) as [string, EndpointFacts][]) {
    if (facts.requestKey !== undefined) visit(facts.requestKey, 'request', endpoint, new Set());
    if (facts.responseKey !== undefined) visit(facts.responseKey, 'response', endpoint, new Set());
  }
}

const identity = (facts: ShapeFacts): string => `${facts.kind}\u0000${facts.name}\u0000${facts.file ?? ''}`;

/**
 * Pairs of the same shape on both sides: by key, then, for keys that exist on
 * one side only, by kind, name and file (a key gains ` @ <file>` when a second
 * shape of the same name appears elsewhere; that is still the same shape).
 */
function pairs(before: Readonly<Record<string, ShapeFacts>>, after: Readonly<Record<string, ShapeFacts>>): [string, string, ShapeFacts, ShapeFacts][] {
  const out: [string, string, ShapeFacts, ShapeFacts][] = [];
  const unmatchedBefore = new Map<string, string>();
  for (const [key, facts] of Object.entries(before)) {
    if (!Object.hasOwn(after, key)) unmatchedBefore.set(identity(facts), key);
  }
  for (const [key, facts] of Object.entries(after)) {
    if (Object.hasOwn(before, key)) out.push([key, key, before[key] as ShapeFacts, facts]);
    else {
      const old = unmatchedBefore.get(identity(facts));
      if (old !== undefined) out.push([old, key, before[old] as ShapeFacts, facts]);
    }
  }
  return out.sort((a, b) => compareStrings(a[1], b[1]));
}

interface FieldVerdict {
  readonly change: ShapeChange['change'];
  readonly field: string;
  readonly before?: string;
  readonly after?: string;
  readonly impact: Readonly<Record<Role, ShapeImpact>>;
  /** Sentence for the field, per direction, without the subject. */
  readonly says: Readonly<Record<Role, string>>;
}

const flag = (value: true | undefined): boolean => value === true;

/**
 * The type text without the part that only says "may be null or absent"
 * (`X | None`, `Optional[X]`, `X | null`, `X | undefined`): those are judged
 * by the optional and nullable rules, not again as a type change.
 */
function bareType(type: string): string {
  const optional = /^Optional\[(.*)\]$/s.exec(type.trim());
  const inner = optional === null ? type : (optional[1] as string);
  return inner.split('|').map((part) => part.trim()).filter((part) => !/^(None|null|undefined)$/.test(part)).join(' | ');
}

/** The field-level verdicts of one field present on either side. */
function fieldVerdicts(was: ShapeFieldFacts | undefined, now: ShapeFieldFacts | undefined): FieldVerdict[] {
  if (was === undefined && now !== undefined) {
    const required = !flag(now.optional);
    return [{
      change: 'added', field: 'field', after: now.type,
      impact: { request: required ? 'breaking' : 'additive', response: 'additive' },
      says: {
        request: required
          ? `was added as a required request field (${now.type}); clients that do not send it will be rejected`
          : `was added as an optional request field (${now.type})`,
        response: `was added to the response (${now.type})`,
      },
    }];
  }
  if (was !== undefined && now === undefined) {
    return [{
      change: 'removed', field: 'field', before: was.type,
      impact: { request: 'info', response: 'breaking' },
      says: {
        request: 'was removed from the request; a lenient server ignores it if clients still send it, one that rejects unknown fields refuses it',
        response: 'was removed from the response; clients reading it will no longer find it',
      },
    }];
  }
  if (was === undefined || now === undefined) return [];
  const out: FieldVerdict[] = [];
  const listChanged = flag(was.list) !== flag(now.list);
  if (listChanged) {
    const shape = (list: boolean): string => (list ? 'a list' : 'a single value');
    const says = `changed from ${shape(flag(was.list))} to ${shape(flag(now.list))} (${was.type} → ${now.type})`;
    out.push({ change: 'changed', field: 'list', before: String(flag(was.list)), after: String(flag(now.list)),
      impact: { request: 'breaking', response: 'breaking' }, says: { request: says, response: says } });
  } else if (was.type !== now.type && bareType(was.type) !== bareType(now.type)) {
    const says = `type changed from ${was.type} to ${now.type}`;
    out.push({ change: 'changed', field: 'type', before: was.type, after: now.type,
      impact: { request: 'breaking', response: 'breaking' }, says: { request: says, response: says } });
  }
  if (flag(was.optional) !== flag(now.optional)) {
    const tightened = !flag(now.optional);
    out.push({
      change: 'changed', field: 'optional', before: String(flag(was.optional)), after: String(flag(now.optional)),
      impact: tightened ? { request: 'breaking', response: 'additive' } : { request: 'additive', response: 'breaking' },
      says: tightened
        ? { request: 'is now required in the request; clients that omit it will be rejected', response: 'is now always present in the response' }
        : { request: 'is now optional in the request', response: 'may now be absent from the response; clients that rely on it must handle that' },
    });
  }
  if (flag(was.nullable) !== flag(now.nullable)) {
    const tightened = !flag(now.nullable);
    out.push({
      change: 'changed', field: 'nullable', before: String(flag(was.nullable)), after: String(flag(now.nullable)),
      impact: tightened ? { request: 'breaking', response: 'additive' } : { request: 'additive', response: 'breaking' },
      says: tightened
        ? { request: 'no longer accepts null in the request; clients that send null will be rejected', response: 'is no longer null in the response' }
        : { request: 'now accepts null in the request', response: 'may now be null in the response; clients that rely on a value must handle that' },
    });
  }
  return out;
}

const stricter = (a: ShapeImpact, b: ShapeImpact): ShapeImpact => (ORDER.indexOf(a) <= ORDER.indexOf(b) ? a : b);

function affected(endpoints: readonly string[]): string {
  const named = endpoints.slice(0, NAMED_ENDPOINTS).join(', ');
  const more = endpoints.length - NAMED_ENDPOINTS;
  return `Used by ${named}${more > 0 ? ` and ${more} more` : ''}.`;
}

function subjectOf(key: string, facts: ShapeFacts, field?: string): string {
  return `${facts.name}${field === undefined ? '' : `.${field}`}${key.includes(' @ ') ? ` (${facts.file ?? '?'})` : ''}`;
}

/** Field-level changes between the `shapes` sections of two snapshots. */
export function compareShapes(before: Snapshot, after: Snapshot): ShapeChange[] {
  // A snapshot written before shapes were recorded (or with none) has no
  // section; there is then nothing to compare field by field.
  if (before.shapes === undefined || after.shapes === undefined) return [];
  const usage = new Map<string, Usage>();
  usageOf(after, usage);
  const beforeUsage = new Map<string, Usage>();
  usageOf(before, beforeUsage);

  const out: ShapeChange[] = [];
  for (const [oldKey, key, was, now] of pairs(before.shapes, after.shapes)) {
    const used = usage.get(key);
    const usedBefore = beforeUsage.get(oldKey);
    const roles: Role[] = [];
    if ((used?.request.size ?? 0) > 0 || (usedBefore?.request.size ?? 0) > 0) roles.push('request');
    if ((used?.response.size ?? 0) > 0 || (usedBefore?.response.size ?? 0) > 0) roles.push('response');
    // A shape no endpoint reaches is not part of any contract.
    if (roles.length === 0) continue;
    const endpoints = [...new Set([...(used?.request ?? []), ...(used?.response ?? []), ...(usedBefore?.request ?? []), ...(usedBefore?.response ?? [])])]
      .sort(compareStrings);
    const tail = affected(endpoints);

    if (was.file !== undefined && now.file !== undefined && was.file !== now.file) {
      out.push({ change: 'changed', subject: subjectOf(key, now), field: 'file', before: was.file, after: now.file,
        impact: 'info', message: `Shape ${now.name} is now declared in ${now.file} (was ${was.file}). ${tail}`, shape: key, endpoints });
    }
    if (was.fields === undefined || now.fields === undefined) continue;
    const partial = was.complete === false || now.complete === false;
    if (was.complete !== now.complete) {
      out.push({ change: 'changed', subject: subjectOf(key, now), field: 'complete',
        before: String(was.complete !== false), after: String(now.complete !== false), impact: 'info',
        message: now.complete === false
          ? `Not every field of ${now.name} can be read any more; its field list may be incomplete. ${tail}`
          : `Every field of ${now.name} can now be read. ${tail}`,
        shape: key, endpoints });
    }

    const wasFields = new Map(was.fields.map((field) => [field.name, field]));
    const nowFields = new Map(now.fields.map((field) => [field.name, field]));
    const names = [...new Set([...wasFields.keys(), ...nowFields.keys()])].sort(compareStrings);
    for (const name of names) {
      for (const verdict of fieldVerdicts(wasFields.get(name), nowFields.get(name))) {
        let role = roles[0] as Role;
        for (const other of roles) if (stricter(verdict.impact[other], verdict.impact[role]) !== verdict.impact[role]) role = other;
        let impact = verdict.impact[role];
        const downgraded = partial && impact === 'breaking';
        if (downgraded) impact = 'info';
        const differ = roles.length === 2 && verdict.impact.request !== verdict.impact.response;
        const both = differ ? ` ${now.name} is used in both requests and responses; the stricter outcome is reported.` : '';
        // Used both ways with the same outcome and wording: name no direction.
        const label = roles.length === 2 && !differ && verdict.says.request === verdict.says.response ? 'Field'
          : role === 'request' ? 'Request field' : 'Response field';
        out.push({
          change: verdict.change,
          subject: subjectOf(key, now, name),
          field: verdict.field,
          ...(verdict.before === undefined ? {} : { before: verdict.before }),
          ...(verdict.after === undefined ? {} : { after: verdict.after }),
          impact,
          message: `${label} ${now.name}.${name} ${verdict.says[role]}.${both}` +
            `${downgraded ? ' Not reported as breaking: the fields of this shape were not fully read.' : ''} ${tail}`,
          shape: key,
          endpoints,
        });
      }
    }
  }
  return out;
}

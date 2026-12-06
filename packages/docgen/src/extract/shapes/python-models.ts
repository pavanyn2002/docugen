import type { SourceRef } from '../../types/core.js';
import type { ShapeField, ShapeRef } from '../../types/entries.js';
import { compareStrings } from '../../util/sort.js';
import type { PyClass, PyModule, PyProject } from './python-module.js';
import { camelize, pascalize, pyString, pyTypeFacts } from './python-types.js';

/**
 * Pydantic models and Django REST framework serializers, read from their
 * class bodies.
 *
 * Pydantic (v2 rules): a field is optional when it has a default (`= None`,
 * `= Field(default=...)`, `Field(default_factory=...)`), required otherwise,
 * including `Optional[X]` with no default, which is required and nullable.
 * `Field(alias=...)` is the wire name; a known `alias_generator` (`to_camel`,
 * `camelize`, `to_pascal`) is applied to the others, an unknown one makes the
 * shape incomplete. Bases in the repository are read first.
 *
 * DRF: declared fields (`x = serializers.CharField(required=False,
 * allow_null=True, many=True)`) are read with their options; a field that is
 * `read_only`, `write_only`, has a `default`, or `required=False` may be
 * absent. A `ModelSerializer`'s `Meta.fields` adds the model fields by name
 * only, so such a shape is incomplete (their types and optionality come from
 * the model).
 */

export interface PyRead {
  /** The class name as declared, so a shape named `schemas.Item` at one use and `Item` at another is one shape. */
  readonly name: string;
  readonly fields: readonly ShapeField[];
  readonly complete: boolean;
  readonly kind: 'pydantic' | 'drf-serializer';
  readonly source: SourceRef;
}

interface ModelField extends ShapeField {
  /** The attribute name, before an alias generator. */
  readonly declared: string;
  /** True when `Field(alias=...)` set the wire name. */
  readonly aliased: boolean;
}

interface ModelRead {
  /** `yes`: reaches pydantic's BaseModel; `unknown`: a base outside the repository may. */
  readonly model: 'yes' | 'no' | 'unknown';
  readonly fields: readonly ModelField[];
  readonly complete: boolean;
  /** `alias_generator` in effect: a callable name, or undefined for none. */
  readonly aliasGenerator?: string;
}

const PYDANTIC_ROOTS = new Set(['BaseModel', 'SQLModel', 'BaseSettings', 'GenericModel']);
const SKIPPED_BASES = /^(Generic|Protocol|ABC|object|typing\.Generic)(\[|$)/;
const DRF_ROOTS = new Set(['Serializer', 'ModelSerializer', 'HyperlinkedModelSerializer']);
const MAX_DEPTH = 6;

const short = (name: string): string => name.split('.').pop() as string;

function mergeModelFields<T extends ShapeField>(a: readonly T[], b: readonly T[]): T[] {
  const out = [...a];
  for (const field of b) {
    const index = out.findIndex((existing) => existing.name === field.name);
    if (index === -1) out.push(field);
    else out[index] = field;
  }
  return out;
}

export class PyShapeReader {
  private readonly models = new Map<string, Promise<ModelRead>>();
  private readonly serializers = new Map<string, Promise<PyRead | undefined>>();
  private readonly inProgress = new Set<string>();
  private readonly catalogue = new Map<string, ShapeRef>();

  constructor(private readonly project: PyProject) {}

  nestedShapes(): readonly ShapeRef[] {
    return [...this.catalogue.entries()].sort(([a], [b]) => compareStrings(a, b)).map(([, shape]) => shape);
  }

  /** True when `name` from `module` is a pydantic model in the repository. */
  async isModel(module: PyModule, name: string): Promise<boolean> {
    const found = await this.project.findClass(module, name);
    return found !== undefined && (await this.model(found.module, found.cls, 0)).model === 'yes';
  }

  /** A pydantic model's fields; undefined when the class is not (provably or possibly) a model. */
  async readModel(module: PyModule, name: string): Promise<PyRead | undefined> {
    const found = await this.project.findClass(module, name);
    if (found === undefined) return undefined;
    const read = await this.model(found.module, found.cls, 0);
    if (read.model === 'no') return undefined;
    return this.finishModel(found.module, found.cls, read);
  }

  private finishModel(module: PyModule, cls: PyClass, read: ModelRead): PyRead {
    const generator = read.aliasGenerator === undefined ? undefined : short(read.aliasGenerator);
    const rename = generator === undefined ? (name: string) => name
      : generator === 'to_camel' || generator === 'camelize' || generator === 'to_lower_camel' ? camelize
        : generator === 'to_pascal' || generator === 'pascalize' ? pascalize
          : undefined;
    const fields = read.fields.map(({ declared, aliased, ...field }) =>
      ({ ...field, name: aliased || rename === undefined ? field.name : rename(declared) }));
    return {
      name: cls.name,
      fields,
      // An alias generator docgen does not know renames fields in a way it cannot tell.
      complete: read.complete && read.model === 'yes' && (generator === undefined || rename !== undefined),
      kind: 'pydantic',
      source: { file: module.file, line: cls.line },
    };
  }

  private model(module: PyModule, cls: PyClass, depth: number): Promise<ModelRead> {
    const key = `${module.file}#${cls.name}#${cls.line}`;
    if (this.inProgress.has(key)) return Promise.resolve({ model: 'unknown', fields: [], complete: false });
    const known = this.models.get(key);
    if (known !== undefined) return known;
    this.inProgress.add(key);
    const read = this.readModelClass(module, cls, depth).finally(() => this.inProgress.delete(key));
    this.models.set(key, read);
    return read;
  }

  private async readModelClass(module: PyModule, cls: PyClass, depth: number): Promise<ModelRead> {
    let model: ModelRead['model'] = 'no';
    let fields: ModelField[] = [];
    let complete = true;
    let aliasGenerator: string | undefined;
    for (const base of cls.bases) {
      if (SKIPPED_BASES.test(base)) continue;
      const bare = base.replace(/\[.*$/s, '');
      if (PYDANTIC_ROOTS.has(short(bare))) { model = 'yes'; continue; }
      if (short(bare) === 'RootModel') return { model: 'no', fields: [], complete: false };
      const found = await this.project.findClass(module, bare);
      if (found === undefined) {
        if (model !== 'yes') model = 'unknown';
        complete = false;
        continue;
      }
      const inherited = await this.model(found.module, found.cls, depth);
      if (inherited.model === 'no') continue;
      if (inherited.model === 'yes') model = 'yes';
      else if (model !== 'yes') model = 'unknown';
      fields = mergeModelFields(fields, inherited.fields);
      complete &&= inherited.complete;
      aliasGenerator = inherited.aliasGenerator ?? aliasGenerator;
    }
    if (model === 'no') return { model, fields: [], complete: false };

    const config = cls.assignments.find((assignment) => assignment.name === 'model_config')?.call;
    const generator = config?.kwargs.get('alias_generator') ?? cls.inner.get('Config')?.assignments.find((item) => item.name === 'alias_generator')?.value;
    if (generator !== undefined) aliasGenerator = generator === 'None' ? undefined : generator;

    for (const assignment of cls.assignments) {
      if (assignment.annotation === undefined || assignment.name.startsWith('_') || assignment.name === 'model_config') continue;
      if (/^(typing\.)?ClassVar\b/.test(assignment.annotation)) continue;
      const facts = pyTypeFacts(assignment.annotation);
      const isField = assignment.call !== undefined && short(assignment.call.callee) === 'Field';
      const optional = assignment.value === undefined ? false
        : isField ? fieldHasDefault(assignment.call?.args ?? [], assignment.call?.kwargs ?? new Map())
          : assignment.value !== '...';
      const alias = isField ? pyString(assignment.call?.kwargs.get('alias')) : undefined;
      const shape = facts.named === undefined || depth >= MAX_DEPTH ? undefined : await this.nestedModel(module, facts.named, depth + 1);
      fields = mergeModelFields(fields, [{
        name: alias ?? assignment.name,
        declared: assignment.name,
        aliased: alias !== undefined,
        type: assignment.annotation,
        ...(optional ? { optional: true } : {}),
        ...(facts.nullable ? { nullable: true } : {}),
        ...(facts.list ? { list: true } : {}),
        ...(shape === undefined ? {} : { shape }),
      }]);
    }
    return { model, fields, complete, ...(aliasGenerator === undefined ? {} : { aliasGenerator }) };
  }

  /** A field's type naming another model or serializer in the repository: catalogue it, return its name. */
  private async nestedModel(module: PyModule, name: string, depth: number): Promise<string | undefined> {
    const found = await this.project.findClass(module, name);
    if (found === undefined) return undefined;
    const key = `${found.module.file}#${found.cls.name}#${found.cls.line}`;
    if (this.inProgress.has(key)) return found.cls.name;
    const read = await this.model(found.module, found.cls, depth);
    if (read.model !== 'yes') return undefined;
    this.register(found.cls.name, this.finishModel(found.module, found.cls, read));
    return found.cls.name;
  }

  private register(name: string, read: PyRead): void {
    this.catalogue.set(`${read.kind}\u0000${name}\u0000${read.source.file}`, {
      name, kind: read.kind, source: read.source, fields: read.fields, fieldsComplete: read.complete,
    });
  }

  /** A DRF serializer's fields; undefined when the class cannot be found. */
  async readSerializer(module: PyModule, name: string, depth = 0): Promise<PyRead | undefined> {
    const found = await this.project.findClass(module, name);
    if (found === undefined) return undefined;
    const key = `${found.module.file}#${found.cls.name}#${found.cls.line}`;
    if (this.inProgress.has(key)) return undefined;
    const known = this.serializers.get(key);
    if (known !== undefined) return known;
    this.inProgress.add(key);
    const read = this.readSerializerClass(found.module, found.cls, depth).finally(() => this.inProgress.delete(key));
    this.serializers.set(key, read);
    return read;
  }

  private async readSerializerClass(module: PyModule, cls: PyClass, depth: number): Promise<PyRead | undefined> {
    let fields: ShapeField[] = [];
    let complete = true;
    let isSerializer = false;
    let modelSerializer = false;
    for (const base of cls.bases) {
      const bare = short(base);
      if (DRF_ROOTS.has(bare)) {
        isSerializer = true;
        modelSerializer ||= bare !== 'Serializer';
        continue;
      }
      if (SKIPPED_BASES.test(base)) continue;
      const inherited = await this.readSerializer(module, base, depth);
      if (inherited === undefined) {
        complete = false;
        if (/Serializer$/.test(bare)) isSerializer = true;
        continue;
      }
      isSerializer = true;
      fields = mergeModelFields(fields, inherited.fields);
      complete &&= inherited.complete;
    }
    if (!isSerializer && !/Serializer$/.test(cls.name)) return undefined;

    for (const assignment of cls.assignments) {
      const call = assignment.call;
      if (call === undefined || !/(Field|Serializer)$/.test(short(call.callee)) || short(call.callee) === 'HiddenField') continue;
      const flag = (name: string): boolean => call.kwargs.get(name) === 'True';
      const optional = call.kwargs.get('required') === 'False' || flag('read_only') || flag('write_only') || call.kwargs.has('default');
      const list = flag('many') || /^(ListField|ListSerializer|MultipleChoiceField)$/.test(short(call.callee));
      const nested = /Serializer$/.test(short(call.callee)) && depth < MAX_DEPTH
        ? await this.nestedSerializer(module, call.callee, depth + 1) : undefined;
      fields = mergeModelFields(fields, [{
        name: assignment.name,
        type: short(call.callee),
        ...(optional ? { optional: true } : {}),
        ...(flag('allow_null') ? { nullable: true } : {}),
        ...(list ? { list: true } : {}),
        ...(nested === undefined ? {} : { shape: nested }),
      }]);
    }

    const meta = cls.inner.get('Meta');
    const metaFields = meta?.assignments.find((item) => item.name === 'fields');
    if (meta?.assignments.some((item) => item.name === 'exclude') === true || (metaFields !== undefined && metaFields.strings === undefined)) {
      // `fields = '__all__'`, `exclude = [...]` or a computed list: the model decides.
      complete = false;
    } else if (metaFields?.strings !== undefined) {
      const declared = new Map(fields.map((field) => [field.name, field]));
      const readOnly = new Set(meta?.assignments.find((item) => item.name === 'read_only_fields')?.strings ?? []);
      fields = metaFields.strings.map((name) => {
        const known = declared.get(name);
        if (known === undefined) {
          // A model field included by name: its type and whether it is required come from the model.
          complete = false;
          return { name, type: '', ...(readOnly.has(name) ? { optional: true } : {}) };
        }
        return readOnly.has(name) ? { ...known, optional: true } : known;
      });
    } else if (modelSerializer) {
      complete = false;
    }
    return { name: cls.name, fields, complete, kind: 'drf-serializer', source: { file: module.file, line: cls.line } };
  }

  private async nestedSerializer(module: PyModule, name: string, depth: number): Promise<string | undefined> {
    const found = await this.project.findClass(module, name);
    if (found === undefined) return undefined;
    const read = await this.readSerializer(module, name, depth);
    if (read === undefined) return this.inProgress.has(`${found.module.file}#${found.cls.name}#${found.cls.line}`) ? found.cls.name : undefined;
    this.register(found.cls.name, read);
    return found.cls.name;
  }
}

/** `Field(...)` arguments: whether they give the field a default, which makes it optional. */
function fieldHasDefault(args: readonly string[], kwargs: ReadonlyMap<string, string>): boolean {
  if (kwargs.has('default_factory')) return true;
  const value = kwargs.get('default') ?? args[0];
  return value !== undefined && value !== '...' && value !== 'PydanticUndefined';
}

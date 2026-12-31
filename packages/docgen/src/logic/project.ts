import path from 'node:path';
import fastGlob from '../util/glob.js';
import { resolveImport } from '../util/modules.js';
import { toPosix } from '../util/paths.js';
import { activeRepoFiles, readRepoText } from '../util/repo-files.js';
import { compareStrings } from '../util/sort.js';
import { loadPathAliases } from '../util/tsconfig.js';
import type { PathAlias } from '../util/tsconfig.js';
import { logicLanguageOf, readFileLogic } from './read.js';
import type { FileLogic, LogicImport, LogicLanguage, LogicUnit } from './read.js';

/**
 * Finds the unit a name in the code refers to, across files.
 *
 * Python and TypeScript follow imports and re-exports. The other languages use
 * a definition index: a type by its simple name, a Go function by its package
 * directory. When a receiver's type is not known, a method is followed only if
 * exactly one definition with that name exists in the repository.
 *
 * A wrong link here can only make a page be reviewed once too often, so
 * following a likely link is preferred to dropping it. Nothing is executed.
 */

const MAX_FILE_CHARS = 1_500_000;
const TEST_SOURCE = /(?:^|\/)(?:tests?|spec|specs|__tests__|__mocks__|testdata|fixtures|e2e)\/|(?:[._-](?:test|spec)|_test)\.\w+$|(?:^|\/)(?:test_[^/]+|conftest)\.py$|Tests?\.(?:java|kt|cs)$/;
const SELF: ReadonlySet<string> = new Set(['self', 'cls', 'this', '$this', 'static', 'super', 'base']);

export type UnitKey = string;

export function unitKey(file: string, name: string): UnitKey {
  return `${file}#${name}`;
}

export interface UnitRef { readonly file: string; readonly unit: LogicUnit }

/** Where a name is used: enough to resolve `self`, parameters and imports. */
export interface NameContext {
  readonly file: FileLogic;
  readonly owner?: string;
  /** Statements in reach, for the declared type of a parameter or local. */
  readonly texts: readonly string[];
}

interface DefinitionIndex {
  readonly types: ReadonlyMap<string, readonly string[]>;
  /** Functions and methods. */
  readonly callables: ReadonlyMap<string, readonly string[]>;
  /** Go package-level constants and variables, which may sit in any file of the package. */
  readonly values: ReadonlyMap<string, readonly string[]>;
}

const TYPE_DEFINITION: Readonly<Record<LogicLanguage, RegExp>> = {
  typescript: /\b(?:class|interface|enum)\s+([A-Za-z_$][\w$]*)/g,
  python: /^[ \t]*class\s+(\w+)/gm,
  java: /\b(?:class|interface|enum|record)\s+([A-Z]\w*)/g,
  kotlin: /\b(?:class|interface|object)\s+([A-Z]\w*)/g,
  go: /^(?:type\s+|\t)([A-Za-z_]\w*)(?:\[[^\]]*\])?\s+(?:struct|interface)\b/gm,
  ruby: /^[ \t]*(?:class|module)\s+(?:\w+::)*([A-Z]\w*)/gm,
  php: /\b(?:class|interface|trait|enum)\s+([A-Z]\w*)/g,
  c_sharp: /\b(?:class|interface|enum|record|struct)\s+([A-Z]\w*)/g,
};
const CALLABLE_DEFINITION: Readonly<Record<LogicLanguage, RegExp>> = {
  typescript: /^\s+(?:(?:public|private|protected|static|override|readonly)\s+)*(?:async\s+)?([a-zA-Z_$][\w$]*)\s*(?:<[^>\n]*>)?\([^;{}]{0,2000}\)\s*(?::[^;={}]{1,300})?\{/gm,
  python: /^[ \t]*(?:async[ \t]+)?def[ \t]+(\w+)/gm,
  java: /\b([a-z_]\w*)\s*\([^;{}]{0,2000}\)\s*(?:throws\s+[\w.,\s]+)?\{/g,
  kotlin: /\bfun\s+(?:<[^>\n]*>\s*)?(?:[\w<>?]+\.)?(\w+)\s*\(/g,
  go: /^func\s+(?:\([^)\n]*\)\s*)?([A-Za-z_]\w*)/gm,
  ruby: /^[ \t]*def\s+(?:self\.)?(\w+[?!]?)/gm,
  php: /\bfunction\s+&?(\w+)\s*\(/g,
  c_sharp: /\b([A-Z_]\w*)\s*(?:<[^>\n]*>)?\([^;{}]{0,2000}\)\s*(?:where\s+[^{;]{1,300})?(?:\{|=>)/g,
};
const GO_VALUE = /^(?:const |var |\t)([A-Za-z_]\w*)(?:,[ \t]*\w+)*(?:[ \t]+[\w.[\]*]+)?[ \t]*=/gm;
const NOT_CALLABLE: ReadonlySet<string> = new Set(['if', 'for', 'while', 'switch', 'catch', 'return', 'function', 'synchronized', 'constructor', 'new', 'super', 'this']);

export class LogicProject {
  private readonly packageNames = new Map<string, Promise<readonly UnitRef[]>>();
  private readonly parsed = new Map<string, Promise<FileLogic | undefined>>();
  private readonly indexes = new Map<LogicLanguage, Promise<DefinitionIndex>>();
  private readonly fileSet: ReadonlySet<string>;

  private constructor(
    readonly root: string,
    private readonly files: readonly string[],
    private readonly aliases: readonly PathAlias[],
  ) {
    this.fileSet = new Set(files);
  }

  static async open(root: string, exclude: readonly string[]): Promise<LogicProject> {
    const all = activeRepoFiles()?.universe() ??
      (await fastGlob('**/*', { cwd: root, ignore: [...exclude], dot: true, onlyFiles: true })).map(toPosix);
    const files = all.filter((file) => logicLanguageOf(file) !== undefined).sort(compareStrings);
    return new LogicProject(root, files, files.some((file) => logicLanguageOf(file) === 'typescript') ? await loadPathAliases(root) : []);
  }

  file(relative: string): Promise<FileLogic | undefined> {
    const existing = this.parsed.get(relative);
    if (existing !== undefined) return existing;
    const loading = this.load(relative);
    this.parsed.set(relative, loading);
    return loading;
  }

  private async load(relative: string): Promise<FileLogic | undefined> {
    if (!this.fileSet.has(relative)) return undefined;
    let text: string;
    try { text = await readRepoText(path.join(this.root, relative)); } catch { return undefined; }
    return text.length > MAX_FILE_CHARS ? undefined : readFileLogic(relative, text);
  }

  async unit(key: UnitKey): Promise<UnitRef | undefined> {
    const at = key.indexOf('#');
    const file = await this.file(key.slice(0, at));
    const unit = file?.byName.get(key.slice(at + 1));
    return file === undefined || unit === undefined ? undefined : { file: file.file, unit };
  }

  /** The units a dotted name refers to. Empty for a library, a local, or anything not found. */
  async resolve(context: NameContext, chain: readonly string[]): Promise<readonly UnitRef[]> {
    const [head, second] = chain as [string, string | undefined];
    const { file, owner } = context;
    if (SELF.has(head)) {
      if (owner === undefined || second === undefined) return [];
      const member = await this.member(file, owner, second);
      if (member === undefined) return chain.length > 2
        // `constructor(private service: AlbumService)` declares the field in the constructor.
        ? this.viaType({ ...context, texts: [...(await this.constructorTexts(file, owner)), ...context.texts] }, second, chain[2] as string) : [];
      const third = chain[2];
      return third === undefined ? [member] : [member, ...(await this.viaType({ file, owner, texts: [...member.unit.statements.map((s) => s.text), ...(await this.constructorTexts(file, owner))] }, second, third))];
    }
    // `const { refund } = require('./pricing')` is both a local constant and an import; the import says more.
    const isRequire = file.language === 'typescript' && (file.bindings?.imports.has(head) === true || file.imports.has(head));
    const local = head === '?' || isRequire ? undefined : this.localUnit(file, head, owner);
    const imported = local === undefined && head !== '?' ? await this.imported(file, head) : undefined;
    if (imported === 'external') return [];
    if (imported !== undefined && 'module' in imported) {
      if (second === undefined) {
        const main = this.exportNames(imported.module, 'default');
        return main === undefined ? [] : [{ file: imported.module.file, unit: main }];
      }
      const found = await this.exported(imported.module, second);
      return found === undefined ? [] : this.into(found, chain[2]);
    }
    const found = local === undefined ? imported : { file: file.file, unit: local };
    if (found !== undefined) return this.into(found, second);

    if (file.language !== 'python' && file.language !== 'typescript' && head !== '?') {
      const indexed = await this.fromIndex(file, head, second);
      if (indexed.length > 0) return indexed;
      // An unqualified call or field in a class: `service.refund()`, `validate()`.
      if (owner !== undefined) {
        const member = await this.member(file, owner, head);
        if (member !== undefined) {
          return second === undefined ? [member] : [member, ...(await this.viaType({ file, owner, texts: [...member.unit.statements.map((s) => s.text), ...(await this.constructorTexts(file, owner))] }, head, second))];
        }
      }
    }
    if (second === undefined) return [];
    // Kotlin and C# declare injected services in the class header.
    const declared = owner === undefined || file.language === 'typescript' || file.language === 'python' ? [] : await this.constructorTexts(file, owner);
    const typed = head === '?' ? [] : await this.viaType({ ...context, texts: [...context.texts, ...declared] }, head, second);
    if (typed.length > 0) return typed;
    return this.byUniqueName(file.language, chain.at(-1) as string);
  }

  /** `X`, or `X.member` when the member is known. */
  private async into(found: UnitRef, member: string | undefined): Promise<readonly UnitRef[]> {
    if (member === undefined) return [found];
    const file = await this.file(found.file);
    if (file === undefined) return [found];
    if (found.unit.kind === 'class') {
      const inside = await this.member(file, found.unit.name, member);
      return [inside ?? found];
    }
    const property = file.byName.get(`${found.unit.name}.${member}`);
    if (property !== undefined) return [{ file: file.file, unit: property }];
    if (found.unit.kind !== 'constant') return [found];
    // `settings = Settings()` then `settings.refund_days`: only that field, so
    // another setting changing does not touch this handler.
    const texts = found.unit.statements.map((statement) => statement.text);
    const viaInstance = await this.viaType({ file, texts }, found.unit.name, member);
    return [found, ...viaInstance];
  }

  private localUnit(file: FileLogic, name: string, owner: string | undefined): LogicUnit | undefined {
    const direct = file.byName.get(name);
    if (direct !== undefined) return direct;
    return owner === undefined ? undefined : file.byName.get(`${owner}.${name}`)?.kind === 'class' ? file.byName.get(`${owner}.${name}`) : undefined;
  }

  /** A member of a class, or of one of its bases. */
  async member(file: FileLogic, className: string, name: string, depth = 0): Promise<UnitRef | undefined> {
    const own = file.byName.get(`${className}.${name}`);
    if (own !== undefined) return { file: file.file, unit: own };
    if (depth >= 4) return undefined;
    const header = file.byName.get(className);
    const headline = header?.statements.find((statement) => statement.depth === 0);
    for (const chain of headline?.refs ?? []) {
      const base = chain.at(-1) as string;
      if (base === className.split('.').at(-1)) continue;
      const found = await this.typeNamed(file, chain);
      if (found === undefined || found.file === file.file && found.unit.name === className) continue;
      const baseFile = await this.file(found.file);
      const inherited = baseFile === undefined ? undefined : await this.member(baseFile, found.unit.name, name, depth + 1);
      if (inherited !== undefined) return inherited;
    }
    return undefined;
  }

  private async constructorTexts(file: FileLogic, owner: string): Promise<readonly string[]> {
    const texts: string[] = [];
    for (const name of ['constructor', '__init__', owner.split('.').at(-1) as string, 'initialize', '__construct']) {
      for (const statement of file.byName.get(`${owner}.${name}`)?.statements ?? []) texts.push(statement.text);
    }
    return texts.length > 0 ? texts : (file.byName.get(owner)?.statements ?? []).map((statement) => statement.text);
  }

  /** Follow `variable.member` through the variable's declared or constructed type. */
  private async viaType(context: NameContext, variable: string, member: string): Promise<readonly UnitRef[]> {
    for (const type of typesOf(variable, context.texts)) {
      const found = await this.typeNamed(context.file, type.split(/[.\\]/));
      if (found === undefined) continue;
      const file = await this.file(found.file);
      if (file === undefined) continue;
      const inside = await this.member(file, found.unit.name, member);
      const implementations = /\binterface\b|\bProtocol\b/.test(found.unit.statements[0]?.text ?? '') ? await this.implementations(file.language, found.unit.name, member) : [];
      if (inside !== undefined || implementations.length > 0) return [...(inside === undefined ? [] : [inside]), ...implementations];
    }
    return [];
  }

  /** `RefundServiceImpl` for `RefundService`, `RefundService` for `IRefundService`. */
  private async implementations(language: LogicLanguage, name: string, member: string): Promise<readonly UnitRef[]> {
    const { types } = await this.index(language);
    const candidates = [`${name}Impl`, `Default${name}`, `${name}Implementation`, ...(/^I[A-Z]/.test(name) ? [name.slice(1)] : [])];
    const found: UnitRef[] = [];
    for (const candidate of candidates) {
      for (const path of types.get(candidate) ?? []) {
        const file = await this.file(path);
        const unit = file?.byName.get(`${candidate}.${member}`);
        if (file !== undefined && unit !== undefined) found.push({ file: file.file, unit });
      }
    }
    return found;
  }

  private async typeNamed(file: FileLogic, chain: readonly string[]): Promise<UnitRef | undefined> {
    const name = chain.at(-1) as string;
    const local = file.byName.get(name);
    if (local?.kind === 'class') return { file: file.file, unit: local };
    const imported = await this.imported(file, chain[0] as string);
    if (imported === 'external') return undefined;
    if (imported !== undefined && 'unit' in imported) return imported.unit.kind === 'class' ? imported : undefined;
    if (imported !== undefined && chain.length > 1) {
      const found = await this.exported(imported.module, name);
      return found?.unit.kind === 'class' ? found : undefined;
    }
    if (file.language === 'python' || file.language === 'typescript') return undefined;
    return (await this.fromIndex(file, name, undefined)).find((candidate) => candidate.unit.kind === 'class');
  }

  // ── imports ────────────────────────────────────────────────────────────────

  private async imported(file: FileLogic, name: string): Promise<UnitRef | { readonly module: FileLogic } | 'external' | undefined> {
    const binding = file.bindings?.imports.get(name);
    const declared: LogicImport | undefined = binding === undefined ? file.imports.get(name)
      : { module: binding.specifier, ...(binding.importedName === '*' ? {} : { name: binding.importedName }) };
    if (declared === undefined) return this.starImported(file, name);
    if (file.language !== 'typescript' && file.language !== 'python') {
      return undefined;
    }
    const target = this.moduleFile(file, declared.module);
    if (declared.name === undefined) {
      const module = target === undefined ? undefined : await this.file(target);
      return module === undefined ? 'external' : { module };
    }
    const module = target === undefined ? undefined : await this.file(target);
    const found = module === undefined ? undefined : await this.exported(module, declared.name);
    if (found !== undefined) return found;
    if (file.language === 'python') {
      // `from package import module`.
      const submodule = this.moduleFile(file, `${declared.module}${declared.module.endsWith('.') ? '' : '.'}${declared.name}`);
      const loaded = submodule === undefined ? undefined : await this.file(submodule);
      if (loaded !== undefined) return { module: loaded };
    }
    return module === undefined ? 'external' : { module };
  }

  private async starImported(file: FileLogic, name: string): Promise<UnitRef | undefined> {
    for (const [local, target] of file.imports) {
      if (!local.startsWith('*')) continue;
      const path = this.moduleFile(file, target.module);
      const module = path === undefined ? undefined : await this.file(path);
      const found = module === undefined ? undefined : await this.exported(module, name);
      if (found !== undefined) return found;
    }
    return undefined;
  }

  private exportNames(module: FileLogic, name: string): LogicUnit | undefined {
    if (name !== 'default') return module.byName.get(name) ?? module.byName.get(`module.exports.${name}`) ?? module.byName.get(`default.${name}`);
    const local = module.bindings?.exports.get('default');
    return (local?.kind === 'local' ? module.byName.get(local.localName) : undefined) ?? module.byName.get('default') ?? this.commonJsMain(module) ??
      module.units.find((unit) => /^export default\b/.test(unit.statements[0]?.text ?? ''));
  }

  /** `module.exports = router` names another unit of the file. */
  private commonJsMain(module: FileLogic): LogicUnit | undefined {
    const main = module.byName.get('module.exports');
    const target = /^module\.exports = (?:new )?([\w$]+)$/.exec(main?.statements[0]?.text ?? '')?.[1];
    return (target === undefined ? undefined : module.byName.get(target)) ?? main;
  }

  /** What a module exports under a name, through re-exports. */
  private async exported(module: FileLogic, name: string, seen: ReadonlySet<string> = new Set()): Promise<UnitRef | undefined> {
    const key = `${module.file}#${name}`;
    if (seen.has(key) || seen.size > 12) return undefined;
    const next = new Set(seen).add(key);
    const renamed = module.bindings?.exports.get(name);
    const own = this.exportNames(module, renamed?.kind === 'local' && name !== 'default' ? renamed.localName : name);
    if (own !== undefined) return { file: module.file, unit: own };
    const follow = async (specifier: string, imported: string): Promise<UnitRef | undefined> => {
      const target = this.moduleFile(module, specifier);
      const loaded = target === undefined ? undefined : await this.file(target);
      return loaded === undefined ? undefined : this.exported(loaded, imported, next);
    };
    if (renamed?.kind === 'reexport') return follow(renamed.specifier, renamed.importedName);
    const binding = module.bindings?.imports.get(renamed?.kind === 'local' ? renamed.localName : name);
    if (binding !== undefined) return binding.importedName === '*' ? undefined : follow(binding.specifier, binding.importedName);
    const declared = module.imports.get(name);
    if (declared?.name !== undefined) return follow(declared.module, declared.name);
    for (const specifier of module.bindings?.starExports ?? []) {
      const found = await follow(specifier, name);
      if (found !== undefined) return found;
    }
    for (const [local, target] of module.imports) {
      if (!local.startsWith('*')) continue;
      const found = await follow(target.module, name);
      if (found !== undefined) return found;
    }
    return undefined;
  }

  private moduleFile(from: FileLogic, specifier: string): string | undefined {
    if (from.language === 'typescript') return resolveImport(from.file, specifier, this.fileSet, this.aliases);
    const dots = /^\.*/.exec(specifier)?.[0].length ?? 0;
    const parts = specifier.slice(dots).split('.').filter(Boolean);
    const directory = path.posix.dirname(from.file);
    const at = (base: string): string | undefined => {
      const joined = path.posix.normalize(path.posix.join(base, ...parts));
      return [`${joined}.py`, `${joined}/__init__.py`].find((candidate) => this.fileSet.has(candidate));
    };
    if (dots > 0) return at(path.posix.join(directory, ...Array.from({ length: dots - 1 }, () => '..')));
    // An absolute import is relative to a source root, which is some directory
    // above the importing file; the nearest one that has the module wins.
    for (let base = directory; ; base = path.posix.dirname(base)) {
      const found = at(base);
      if (found !== undefined && found !== from.file) return found;
      const source = at(path.posix.join(base, 'src'));
      if (source !== undefined) return source;
      if (base === '.' || base === '/') return undefined;
    }
  }

  // ── definition index ───────────────────────────────────────────────────────

  private index(language: LogicLanguage): Promise<DefinitionIndex> {
    const existing = this.indexes.get(language);
    if (existing !== undefined) return existing;
    const building = this.buildIndex(language);
    this.indexes.set(language, building);
    return building;
  }

  private async buildIndex(language: LogicLanguage): Promise<DefinitionIndex> {
    const types = new Map<string, string[]>();
    const callables = new Map<string, string[]>();
    const values = new Map<string, string[]>();
    const add = (map: Map<string, string[]>, name: string, file: string): void => {
      const files = map.get(name);
      if (files === undefined) map.set(name, [file]);
      else files.push(file);
    };
    for (const file of this.files) {
      if (logicLanguageOf(file) !== language || TEST_SOURCE.test(file)) continue;
      let text: string;
      try { text = await readRepoText(path.join(this.root, file)); } catch { continue; }
      if (text.length > MAX_FILE_CHARS) continue;
      for (const match of text.matchAll(TYPE_DEFINITION[language])) add(types, match[1] as string, file);
      for (const match of text.matchAll(CALLABLE_DEFINITION[language])) if (!NOT_CALLABLE.has(match[1] as string)) add(callables, match[1] as string, file);
      if (language === 'go') for (const match of text.matchAll(GO_VALUE)) add(values, match[1] as string, file);
    }
    return { types, callables, values };
  }

  private async fromIndex(file: FileLogic, head: string, second: string | undefined): Promise<readonly UnitRef[]> {
    if (file.language !== 'go') return this.lookUp(file, head, second);
    // Every file of a package that imports the same module gets the same answer.
    const key = `${path.posix.dirname(file.file)}\0${file.imports.get(head)?.module ?? ''}\0${head}\0${second ?? ''}`;
    let found = this.packageNames.get(key);
    if (found === undefined) {
      found = this.lookUp(file, head, second);
      this.packageNames.set(key, found);
    }
    return found;
  }

  private async lookUp(file: FileLogic, head: string, second: string | undefined): Promise<readonly UnitRef[]> {
    const { types, callables, values } = await this.index(file.language);
    const directory = path.posix.dirname(file.file);
    if (file.language === 'go') {
      const imported = file.imports.get(head);
      const name = imported === undefined ? head : second;
      if (name === undefined) return [];
      const inPackage = (candidate: string): boolean => {
        const at = path.posix.dirname(candidate);
        return imported === undefined ? at === directory : at !== '.' && (imported.module === at || imported.module.endsWith(`/${at}`));
      };
      const files = new Set([...(types.get(name) ?? []), ...(callables.get(name) ?? []), ...(values.get(name) ?? [])].filter(inPackage));
      for (const candidate of [...files].sort(compareStrings)) {
        const unit = (await this.file(candidate))?.byName.get(name);
        if (unit !== undefined) return [{ file: candidate, unit }];
      }
      return [];
    }
    const candidates = [...new Set(types.get(head) ?? [])];
    if (candidates.length === 0) return [];
    const wanted = file.imports.get(head)?.module.replace(/[\\.]/g, '/');
    const chosen = candidates.length === 1 ? candidates[0]
      : candidates.find((candidate) => wanted !== undefined && candidate.replace(/\.\w+$/, '').endsWith(wanted)) ??
        candidates.find((candidate) => path.posix.dirname(candidate) === directory);
    const target = chosen === undefined ? undefined : await this.file(chosen);
    const unit = target?.units.find((candidate) => candidate.kind === 'class' && candidate.name.split('.').at(-1) === head);
    return target === undefined || unit === undefined ? [] : this.into({ file: target.file, unit }, second);
  }

  private async byUniqueName(language: LogicLanguage, name: string): Promise<readonly UnitRef[]> {
    const files = (await this.index(language)).callables.get(name);
    if (files === undefined || files.length !== 1) return [];
    const file = await this.file(files[0] as string);
    const unit = file?.units.find((candidate) => candidate.kind === 'function' && candidate.owner !== undefined && candidate.name.endsWith(`.${name}`));
    return file === undefined || unit === undefined ? [] : [{ file: file.file, unit }];
  }
}

/** Type names a variable is declared or constructed with, as written near its use. */
const typePatterns = new Map<string, { readonly forms: readonly RegExp[]; readonly depends: RegExp }>();

function patternsFor(variable: string): { readonly forms: readonly RegExp[]; readonly depends: RegExp } {
  const known = typePatterns.get(variable);
  if (known !== undefined) return known;
  const name = variable.replace(/[$@]/g, '\\$&');
  const made = {
    forms: [
      new RegExp(`(?<![\\w.$])${name}\\??: (?:Annotated\\[|Optional\\[|readonly )?([A-Za-z_][\\w.]*)`),
      new RegExp(`(?<![\\w$])(?:self\\.|this\\.|@)?${name}(?:: [^=]{1,80})? :?= (?:await |new |& ?)?([A-Z_][\\w.]*)(?:\\(|\\.new\\b| \\{|\\{)`),
      new RegExp(`(?<![\\w.])((?:[\\w]+\\.)*[A-Z]\\w*)(?: ?<[^;(){}]*>)?\\??(?:\\[\\])? \\$?${name}(?![\\w$])`),
      new RegExp(`(?<![\\w.])${name} \\*? ?((?:\\w+\\.)?[A-Z]\\w*)`),
    ],
    depends: new RegExp(`(?<![\\w.])${name}\\b[^,]{0,60}Depends\\(`),
  };
  typePatterns.set(variable, made);
  return made;
}

/** The statements of a unit are asked about once per name it uses, so answers are kept with them. */
const typesFound = new WeakMap<readonly string[], Map<string, readonly string[]>>();

function typesOf(variable: string, texts: readonly string[]): readonly string[] {
  let answers = typesFound.get(texts);
  if (answers === undefined) typesFound.set(texts, answers = new Map());
  const known = answers.get(variable);
  if (known !== undefined) return known;
  const found = findTypes(variable, texts);
  answers.set(variable, found);
  return found;
}

function findTypes(variable: string, all: readonly string[]): readonly string[] {
  if (!/^[$@\w]+$/.test(variable)) return [];
  // Every form names the variable, and most statements do not.
  const texts = all.filter((text) => text.includes(variable));
  if (texts.length === 0) return [];
  const { forms, depends } = patternsFor(variable);
  const found: string[] = [];
  const add = (type: string | undefined): void => { if (type !== undefined && !found.includes(type)) found.push(type); };
  for (const pattern of forms) for (const text of texts) add(pattern.exec(text)?.[1]);
  // The bare `Depends(Service)` form names a type only for its own parameter.
  for (const text of texts) if (text.includes('Depends(') && depends.test(text)) add(/Depends\(([A-Z]\w*)\)/.exec(text)?.[1]);
  return found;
}

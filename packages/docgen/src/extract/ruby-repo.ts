import fg from '../util/glob.js';
import fs from 'node:fs';
import path from 'node:path';
import type { Gap } from '../types/core.js';
import { toPosix } from '../util/paths.js';
import { compareStrings } from '../util/sort.js';
import { parseRubySync } from './ruby-ast.js';
import type { ParsedRuby, RubyNode } from './ruby-ast.js';
import { constantText } from './ruby-values.js';
import { readRepoText } from '../util/repo-files.js';

/**
 * The Ruby files of a repository, read once, with the cheap indexes the Ruby
 * endpoint readers share: which files may declare routes, Grape or Sinatra
 * apps, ActionCable channels, and where each class or module name is declared.
 *
 * The indexes are substring and line tests only, used to decide which files
 * to parse; every fact the readers report comes from the syntax tree.
 */

/** Test and vendored Ruby: never the application being documented. */
export const RUBY_IGNORE_GLOBS: readonly string[] = Object.freeze([
  '**/spec/**',
  '**/test/**',
  '**/tests/**',
  '**/features/**',
  '**/*_spec.rb',
  '**/*_test.rb',
  '**/vendor/**',
  '**/node_modules/**',
  '**/tmp/**',
]);

export type RubyMarker = 'routes' | 'grape' | 'sinatra' | 'cable' | 'engine' | 'rackup' | 'webrick';

const MARKERS: readonly (readonly [RubyMarker, RegExp])[] = [
  ['routes', /\.routes\.(?:draw|append|prepend)\b/],
  ['grape', /\bGrape::API\b/],
  ['sinatra', /\bSinatra::|require\s*\(?\s*['"]sinatra['"]/],
  ['cable', /\bApplicationCable::|\bActionCable::(?:Channel|Connection)\b/],
  ['engine', /\bRails::Engine\b/],
  ['webrick', /\bHandler::WEBrick\b/],
];

const DECLARATION = /^[ \t]*(?:class|module)[ \t]+((?:::)?[A-Z]\w*(?:::[A-Z]\w*)*)/gm;

/** One class or module body as declared, with its lexical nesting. */
export interface RubyDeclaration {
  readonly file: string;
  readonly line: number;
  /** Full name: `Admin::ReportsController`. */
  readonly name: string;
  /** Enclosing namespaces, outermost first. */
  readonly nesting: readonly string[];
  readonly superclass?: string;
  readonly body: readonly RubyNode[];
  readonly isModule: boolean;
}

export class RubyRepo {
  private readonly texts = new Map<string, string | undefined>();
  private readonly parsedFiles = new Map<string, ParsedRuby>();
  private readonly declarationFiles = new Map<string, string[]>();
  private readonly marked = new Map<RubyMarker, string[]>();
  private readonly declarationCache = new Map<string, readonly RubyDeclaration[]>();

  private constructor(
    readonly root: string,
    readonly files: readonly string[],
  ) {}

  static async load(root: string, exclude: readonly string[]): Promise<RubyRepo> {
    const files = (
      await fg(['**/*.rb', '**/config.ru'], { cwd: root, ignore: [...exclude, ...RUBY_IGNORE_GLOBS], onlyFiles: true, dot: false })
    )
      .map(toPosix)
      .sort(compareStrings);
    const repo = new RubyRepo(root, files);
    const BATCH = 64;
    for (let start = 0; start < files.length; start += BATCH) {
      const batch = files.slice(start, start + BATCH);
      const contents = await Promise.all(
        batch.map((file) => readRepoText(path.join(root, file)).then((text) => text, () => undefined)),
      );
      batch.forEach((file, index) => repo.index(file, contents[index]));
    }
    return repo;
  }

  private index(file: string, text: string | undefined): void {
    if (text === undefined) return;
    let interesting = file.endsWith('config.ru') || file.includes('/config/') || file.startsWith('config/');
    if (file.endsWith('config.ru')) this.mark('rackup', file);
    for (const [marker, pattern] of MARKERS) {
      if (!pattern.test(text)) continue;
      this.mark(marker, file);
      interesting = true;
    }
    if (/(?:^|\/)app\/channels\//.test(file)) {
      this.mark('cable', file);
      interesting = true;
    }
    for (const match of text.matchAll(DECLARATION)) {
      const last = ((match[1] as string).split('::').pop() as string).toLowerCase();
      const list = this.declarationFiles.get(last);
      if (list === undefined) this.declarationFiles.set(last, [file]);
      else if (list[list.length - 1] !== file) list.push(file);
    }
    // Keep only what the readers will parse; controllers are read again on demand.
    if (interesting) this.texts.set(file, text);
  }

  private mark(marker: RubyMarker, file: string): void {
    const list = this.marked.get(marker);
    if (list === undefined) this.marked.set(marker, [file]);
    else list.push(file);
  }

  /** Files carrying a marker, in path order. */
  filesWith(marker: RubyMarker): readonly string[] {
    return this.marked.get(marker) ?? [];
  }

  has(file: string): boolean {
    return this.texts.has(file) || this.files.includes(file);
  }

  /** A file's text, read on demand; undefined when absent. */
  text(file: string): string | undefined {
    if (this.texts.has(file)) return this.texts.get(file);
    let text: string | undefined;
    try {
      text = fs.readFileSync(path.join(this.root, file), 'utf8');
    } catch {
      text = undefined;
    }
    this.texts.set(file, text);
    return text;
  }

  /** A file parsed once; syntax errors are reported by whoever reads it first via {@link takeSyntaxGap}. */
  parse(file: string): ParsedRuby | undefined {
    const cached = this.parsedFiles.get(file);
    if (cached !== undefined) return cached;
    const text = this.text(file);
    if (text === undefined) return undefined;
    const parsed = parseRubySync(file, text);
    this.parsedFiles.set(file, parsed);
    return parsed;
  }

  private readonly reportedSyntax = new Set<string>();

  /** The syntax-error gap of a parsed file, once per file across all readers. */
  takeSyntaxGap(file: string): Gap | undefined {
    if (this.reportedSyntax.has(file)) return undefined;
    this.reportedSyntax.add(file);
    return this.parsedFiles.get(file)?.syntaxError;
  }

  /** Every class or module declaration in a file. */
  declarationsIn(file: string): readonly RubyDeclaration[] {
    const cached = this.declarationCache.get(file);
    if (cached !== undefined) return cached;
    const parsed = this.parse(file);
    const found: RubyDeclaration[] = [];
    if (parsed !== undefined) collect(file, parsed.statements, [], found);
    this.declarationCache.set(file, found);
    return found;
  }

  /** Declarations of a class or module by full name, anywhere in the repository. */
  find(fullName: string): readonly RubyDeclaration[] {
    const name = fullName.replace(/^::/, '');
    return this.candidates(name).filter((declaration) => declaration.name === name);
  }

  /**
   * Declarations whose name matches ignoring case: what Rails' `camelize`
   * derives from `activitypub/outboxes` is `Activitypub::OutboxesController`,
   * while the class is `ActivityPub::OutboxesController` under an acronym
   * inflection. An exact match is preferred when there is one.
   */
  findIgnoringCase(fullName: string): readonly RubyDeclaration[] {
    const name = fullName.replace(/^::/, '');
    const exact = this.find(name);
    if (exact.length > 0) return exact;
    const lower = name.toLowerCase();
    return this.candidates(name).filter((declaration) => declaration.name.toLowerCase() === lower);
  }

  private candidates(name: string): readonly RubyDeclaration[] {
    const last = (name.split('::').pop() as string).toLowerCase();
    return (this.declarationFiles.get(last) ?? []).flatMap((file) => this.declarationsIn(file));
  }

  /**
   * Ruby constant lookup from a nesting: the innermost namespace first, then
   * outwards, then the top level. Returns the full name of the first
   * declaration found in the repository.
   */
  resolve(name: string, nesting: readonly string[]): string | undefined {
    if (name.startsWith('::')) return this.find(name).length > 0 ? name.slice(2) : undefined;
    for (let depth = nesting.length; depth > 0; depth -= 1) {
      const candidate = `${nesting.slice(0, depth).join('::')}::${name}`;
      if (this.find(candidate).length > 0) return candidate;
    }
    return this.find(name).length > 0 ? name : undefined;
  }

  /** The superclass chain of a class, as resolved full names (or as written when outside the repository). */
  ancestors(fullName: string, limit = 12): readonly string[] {
    const chain: string[] = [];
    let current: string | undefined = fullName;
    while (current !== undefined && chain.length < limit) {
      const declaration: RubyDeclaration | undefined = this.find(current).find((candidate) => candidate.superclass !== undefined);
      if (declaration?.superclass === undefined) break;
      const resolved: string = this.resolve(declaration.superclass, [...declaration.nesting]) ?? declaration.superclass.replace(/^::/, '');
      if (chain.includes(resolved) || resolved === fullName) break;
      chain.push(resolved);
      current = this.find(resolved).length > 0 ? resolved : undefined;
    }
    return chain;
  }

  /** A constant's literal value: `PREFIX = '/api'` inside `API::Mount` for `API::Mount::PREFIX`. */
  constant(fullName: string, nesting: readonly string[] = []): RubyNode | undefined {
    return this.constantEntry(fullName, nesting)?.value;
  }

  /** A constant's value with where it is declared: the file and the namespaces around it. */
  constantEntry(
    fullName: string,
    nesting: readonly string[] = [],
  ): { readonly value: RubyNode; readonly file: string; readonly nesting: readonly string[] } | undefined {
    const parts = fullName.replace(/^::/, '').split('::');
    const constName = parts.pop() as string;
    const owners = parts.length > 0 ? [parts.join('::')] : [...nesting].reverse().map((_, index) => nesting.slice(0, nesting.length - index).join('::'));
    for (const owner of owners) {
      const resolved = parts.length > 0 ? (this.resolve(owner, nesting) ?? owner) : owner;
      for (const declaration of this.find(resolved)) {
        for (const statement of declaration.body) {
          if (statement.kind === 'assign' && statement.target === constName) {
            return { value: statement.value, file: declaration.file, nesting: declaration.name.split('::') };
          }
        }
      }
    }
    return undefined;
  }
}

function collect(file: string, statements: readonly RubyNode[], nesting: readonly string[], into: RubyDeclaration[]): void {
  for (const statement of statements) {
    if (statement.kind !== 'class' && statement.kind !== 'module') {
      // `Foo = Class.new(Grape::API) do ... end` is rare; blocks are not searched for classes.
      continue;
    }
    const written = statement.name;
    const name = [...nesting, written].join('::');
    const superclass = statement.kind === 'class' ? constantText(statement.superclass) : undefined;
    into.push({
      file,
      line: statement.line,
      name,
      nesting,
      ...(superclass === undefined ? {} : { superclass }),
      body: statement.body,
      isModule: statement.kind === 'module',
    });
    collect(file, statement.body, [...nesting, ...written.split('::')], into);
  }
}

/**
 * Dependency names WITH their declared constraints, per manifest format.
 *
 * `parseManifestDependencies` in stack.ts answers "is this technology used";
 * this answers "at what version", which the tech stack page needs. It is a
 * separate reader on purpose: stack detection must stay tolerant of anything,
 * while a version printed in documentation must be exactly what the file says.
 *
 * Nothing here resolves a version. `^18.2.0` is reported as `^18.2.0`; a Maven
 * version inherited from a parent or held in a property is reported as managed
 * rather than looked up, because looking it up means evaluating the build.
 */

export type DependencyScope = 'runtime' | 'dev';

export interface ManifestDependency {
  readonly name: string;
  /** The constraint as written. Undefined when the manifest states none. */
  readonly constraint?: string;
  readonly scope: DependencyScope;
  /** 1-based line of the declaration, when it can be located. */
  readonly line?: number;
  /** True when the version comes from a parent, a BOM, a catalog or a property. */
  readonly managed?: boolean;
}

export interface ManifestRead {
  readonly dependencies: readonly ManifestDependency[];
  /**
   * What sets the versions of everything else: a Maven parent, a Gradle plugin.
   * Not a dependency, so it is kept out of the counts, but it is where a
   * framework's own version is stated.
   */
  readonly platforms?: readonly ManifestDependency[];
  /** Why part of the manifest could not be read. Empty when all of it was. */
  readonly problems: readonly string[];
  /** Package indexes the manifest configures, with any credentials masked. */
  readonly indexes?: readonly string[];
}

const EMPTY: ManifestRead = Object.freeze({ dependencies: [], problems: [] });

/** `scheme://user:password@host` and `scheme://token@host`. */
const URL_USERINFO = /([A-Za-z][A-Za-z0-9+.-]*:\/\/)[^\s/@"'<>`]+@/g;

/** Access tokens recognisable by their issuer's prefix, wherever they appear. */
const TOKEN_SHAPES: readonly RegExp[] = [
  /\bgh[opusr]_[A-Za-z0-9]{20,}/g,
  /\bgithub_pat_[A-Za-z0-9_]{20,}/g,
  /\bglpat-[A-Za-z0-9_-]{16,}/g,
  /\bnpm_[A-Za-z0-9]{20,}/g,
  /\bxox[baprs]-[A-Za-z0-9-]{10,}/g,
  /\bsk_(?:live|test)_[A-Za-z0-9]{10,}/g,
  /\bwhsec_[A-Za-z0-9]{10,}/g,
  /\bAKIA[0-9A-Z]{16}\b/g,
];

/**
 * Remove credentials from a string that is about to be printed.
 *
 * A dependency can be declared by URL, and a URL can carry a deploy token:
 * `git+https://bot:ghp_…@github.com/acme/sdk`. This page is committed and
 * marked verified, so the constraint is shown with the userinfo masked. Tokens
 * with a well-known prefix are masked wherever they sit, as a second line of
 * defence for shapes no reader anticipated.
 */
export function maskCredentials(value: string): string {
  let masked = value.replace(URL_USERINFO, '$1***@');
  // `user:password@registry.example.com/team/api:1.2` — userinfo with no
  // scheme, as someone might write an image reference. `name@sha256:…` has no
  // colon before the `@` and no slash after the host, so a digest is untouched.
  masked = masked.replace(/(^|[\s"'`=(,])[^\s/@:"'`]{1,200}:[^\s/@"'`]{1,2000}@(?=[A-Za-z0-9.-]{1,253}(?::\d{1,5})?\/)/g, '$1***@');
  masked = masked.replace(URL_WITH_PATH, maskUrlTail);
  for (const shape of TOKEN_SHAPES) masked = masked.replace(shape, '***');
  // The rest of the line after a key marker is key material.
  return masked.replace(/-----BEGIN[^\n]*/g, '-----BEGIN ***');
}

/** A URL from its scheme to the first character that cannot be part of one. */
const URL_WITH_PATH = /\b((?:[a-z][a-z0-9+.-]*\+)?[a-z][a-z0-9+.-]*:\/\/[^\s/?#"'`<>|)]+)([^\s"'`<>|)]*)/gi;

/**
 * Mask the parts of a URL after the host that can carry a credential.
 *
 * A registry or tarball URL may hold a token as a query parameter
 * (`?token=…`, `&sig=…`) or as a path segment (`/api/npm/<token>/pkg`). No
 * list of parameter names is complete, and a version page gains nothing from a
 * query string, so the whole query is dropped; a path segment is dropped when
 * it is long and mixes letters with digits, which is what generated tokens
 * look like and ordinary path words do not.
 */
function maskUrlTail(_match: string, origin: string, tail: string): string {
  const fragmentAt = tail.indexOf('#');
  const beforeFragment = fragmentAt === -1 ? tail : tail.slice(0, fragmentAt);
  const fragment = fragmentAt === -1 ? '' : tail.slice(fragmentAt);
  const queryAt = beforeFragment.indexOf('?');
  const pathPart = queryAt === -1 ? beforeFragment : beforeFragment.slice(0, queryAt);

  const maskedPath = pathPart
    .split('/')
    .map((segment) => (looksGenerated(segment) ? '***' : segment))
    .join('/');
  // A fragment can carry `#access_token=…` just as a query can.
  const safeFragment = /[=&]/.test(fragment) ? '#***' : fragment;
  return `${origin}${maskedPath}${queryAt === -1 ? '' : '?***'}${safeFragment}`;
}

/** At least twenty characters, letters and digits both present, nothing but token characters. */
function looksGenerated(segment: string): boolean {
  // A file name with an extension (`package-1.2.3.tgz`) is not a token.
  const core = segment.replace(/\.(?:tgz|tar\.gz|zip|git|whl|jar|gem)$/i, '');
  if (core.length < 20 || !/^[A-Za-z0-9_\-~+=%]+$/.test(core)) return false;
  // Words joined by hyphens are a name; a token has long unbroken runs.
  if (!/[A-Za-z]/.test(core) || !/\d/.test(core)) return false;
  return /[A-Za-z0-9]{16,}/.test(core) || /^[A-Za-z0-9+=_-]{32,}$/.test(core);
}

export function readManifest(fileName: string, contents: string): ManifestRead {
  const text = contents.replace(/\r\n/g, '\n');
  if (fileName === 'package.json') return readPackageJson(text);
  if (fileName === 'requirements.txt') return readRequirements(text);
  if (fileName === 'pyproject.toml' || fileName === 'Pipfile') return readPythonToml(text);
  if (fileName === 'go.mod') return readGoMod(text);
  if (fileName === 'pom.xml') return readPom(text);
  if (fileName.startsWith('build.gradle')) return readGradle(text);
  if (fileName === 'composer.json') return readComposer(text);
  if (fileName === 'Gemfile') return readGemfile(text);
  if (fileName === 'Cargo.toml') return readCargo(text);
  if (fileName.endsWith('.csproj')) return readCsproj(text);
  return EMPTY;
}

/** 1-based line of the first occurrence of `needle` at or after `fromLine`. */
function lineOf(text: string, needle: string, fromLine = 1, toLine = Number.MAX_SAFE_INTEGER): number | undefined {
  const lines = text.split('\n');
  for (let index = Math.max(0, fromLine - 1); index < Math.min(lines.length, toLine); index += 1) {
    if ((lines[index] as string).includes(needle)) return index + 1;
  }
  return undefined;
}

/**
 * The lines spanned by the object value of a top-level JSON key.
 *
 * A dependency's line is looked up by its name, and the same name can be a
 * script or a nested key elsewhere in the file. Searching only inside the
 * section it was read from is what keeps the link on the right line.
 */
function jsonSectionSpan(text: string, field: string): { readonly from: number; readonly to: number } | undefined {
  let depth = 0;
  let index = 0;
  while (index < text.length) {
    const char = text[index];
    if (char === '"') {
      const end = endOfJsonString(text, index);
      if (depth === 1 && text.slice(index + 1, end) === field) {
        const after = /^\s*:\s*\{/.exec(text.slice(end + 1));
        if (after !== null) {
          const open = end + 1 + after[0].length - 1;
          const close = matchingBrace(text, open);
          const lineAt = (offset: number): number => text.slice(0, offset).split('\n').length;
          return { from: lineAt(open), to: lineAt(close) };
        }
      }
      index = end + 1;
      continue;
    }
    if (char === '{' || char === '[') depth += 1;
    else if (char === '}' || char === ']') depth -= 1;
    index += 1;
  }
  return undefined;
}

/** Index of the quote closing the JSON string that opens at `open`. */
function endOfJsonString(text: string, open: number): number {
  let index = open + 1;
  while (index < text.length && text[index] !== '"') index += text[index] === '\\' ? 2 : 1;
  return Math.min(index, text.length - 1);
}

function matchingBrace(text: string, open: number): number {
  let depth = 0;
  let index = open;
  while (index < text.length) {
    const char = text[index];
    if (char === '"') {
      index = endOfJsonString(text, index) + 1;
      continue;
    }
    if (char === '{') depth += 1;
    else if (char === '}') {
      depth -= 1;
      if (depth === 0) return index;
    }
    index += 1;
  }
  return text.length - 1;
}

/** Line of the key `"name":` within a JSON section, falling back to the section's first line. */
function jsonKeyLine(text: string, name: string, span: { readonly from: number; readonly to: number } | undefined): number | undefined {
  if (span === undefined) return undefined;
  return lineOf(text, `${JSON.stringify(name)}:`, span.from, span.to) ?? lineOf(text, JSON.stringify(name), span.from, span.to);
}

/** Replace `<!-- … -->` with spaces, keeping line breaks so line numbers hold. */
function blankXmlComments(text: string): string {
  return text.replace(/<!--[\s\S]*?-->/g, (comment) => comment.replace(/[^\n]/g, ' '));
}

/** Replace the body of every `<tag>…</tag>` block with spaces, keeping line breaks. */
function blankXmlBlocks(text: string, tag: string): string {
  return text.replace(new RegExp(`<${tag}>[\\s\\S]*?</${tag}>`, 'g'), (block) => block.replace(/[^\n]/g, ' '));
}

/**
 * Remove `//` and block comments from Groovy or Kotlin build script text.
 *
 * Quote-aware, because a repository URL contains `//`, and line-preserving,
 * because the reader reports the line a dependency is declared on.
 */
function blankSlashComments(text: string): string {
  let out = '';
  let index = 0;
  while (index < text.length) {
    const char = text[index] as string;
    const next = text[index + 1];
    if (char === '"' || char === "'") {
      let end = index + 1;
      while (end < text.length && text[end] !== char && text[end] !== '\n') end += text[end] === '\\' ? 2 : 1;
      out += text.slice(index, Math.min(end + 1, text.length));
      index = Math.min(end + 1, text.length);
    } else if (char === '/' && next === '/') {
      const end = text.indexOf('\n', index);
      const stop = end === -1 ? text.length : end;
      out += ' '.repeat(stop - index);
      index = stop;
    } else if (char === '/' && next === '*') {
      const end = text.indexOf('*/', index + 2);
      const stop = end === -1 ? text.length : end + 2;
      out += text.slice(index, stop).replace(/[^\n]/g, ' ');
      index = stop;
    } else {
      out += char;
      index += 1;
    }
  }
  return out;
}

function dependency(
  name: string,
  constraint: string | undefined,
  scope: DependencyScope,
  line: number | undefined,
  managed = false,
): ManifestDependency {
  // Masked here, at the one place every reader passes through, so no format
  // can hand a credential to the page.
  const trimmed = constraint === undefined ? undefined : maskCredentials(constraint.trim());
  return {
    name: maskCredentials(name),
    ...(trimmed === undefined || trimmed === '' ? {} : { constraint: trimmed }),
    scope,
    ...(line === undefined ? {} : { line }),
    ...(managed ? { managed: true } : {}),
  };
}

function readPackageJson(text: string): ManifestRead {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return { dependencies: [], problems: ['It is not valid JSON.'] };
  }
  if (parsed === null || typeof parsed !== 'object') return EMPTY;

  const dependencies: ManifestDependency[] = [];
  const sections: readonly (readonly [string, DependencyScope])[] = [
    ['dependencies', 'runtime'],
    ['peerDependencies', 'runtime'],
    ['optionalDependencies', 'runtime'],
    ['devDependencies', 'dev'],
  ];
  const seen = new Set<string>();
  for (const [field, scope] of sections) {
    const section = (parsed as Record<string, unknown>)[field];
    if (section === null || typeof section !== 'object') continue;
    const span = jsonSectionSpan(text, field);
    for (const [name, value] of Object.entries(section as Record<string, unknown>)) {
      // A package listed as both a peer and a dev dependency is one dependency.
      if (seen.has(name)) continue;
      seen.add(name);
      dependencies.push(
        dependency(name, typeof value === 'string' ? value : undefined, scope, jsonKeyLine(text, name, span)),
      );
    }
  }
  return { dependencies, problems: [] };
}

/** Options that name a package index or a place to find packages. */
const PIP_INDEX_OPTION = /^(?:--index-url|-i|--extra-index-url|--find-links|-f)(?:\s+|=)(\S+)/;

function readRequirements(text: string): ManifestRead {
  const dependencies: ManifestDependency[] = [];
  const indexes: string[] = [];

  // A requirement may continue over several lines with a trailing backslash,
  // which is how `--hash` options are normally written.
  const logical: { text: string; line: number }[] = [];
  let pending: { text: string; line: number } | undefined;
  for (const [index, raw] of text.split('\n').entries()) {
    const continues = /\\\s*$/.test(raw);
    const part = raw.replace(/\\\s*$/, '');
    pending = pending === undefined ? { text: part, line: index + 1 } : { text: `${pending.text} ${part}`, line: pending.line };
    if (continues) continue;
    logical.push(pending);
    pending = undefined;
  }
  if (pending !== undefined) logical.push(pending);

  for (const entry of logical) {
    const line = entry.text.replace(/(?:^|\s)#.*$/, '').trim();
    if (line === '') continue;

    if (line.startsWith('-')) {
      const index = PIP_INDEX_OPTION.exec(line)?.[1];
      if (index !== undefined) indexes.push(maskCredentials(index));

      // `-e git+https://host/repo.git#egg=name` installs a named package from source.
      const editable = /^(?:-e|--editable)(?:\s+|=)(\S+)/.exec(line)?.[1];
      const egg = editable === undefined ? undefined : /[#&]egg=([A-Za-z0-9_.-]+)/.exec(editable)?.[1];
      if (editable !== undefined && egg !== undefined) {
        dependencies.push(dependency(egg, editable.replace(/#.*$/, ''), 'runtime', entry.line));
      }
      // Every other option line (-r, -c, --no-binary, …) declares no package.
      continue;
    }

    // Per-requirement options such as `--hash=sha256:…` are not part of the version.
    const requirement = line.replace(/\s+--[A-Za-z][\w-]*(?:[=\s]\S+)?(?=\s|$)/g, '').trim();
    const match = /^([A-Za-z0-9_.-]+)(?:\[[^\]]*\])?\s*([^;]*)/.exec(requirement);
    if (match?.[1] === undefined) continue;
    dependencies.push(dependency(match[1], match[2], 'runtime', entry.line));
  }
  return { dependencies, problems: [], ...(indexes.length === 0 ? {} : { indexes }) };
}

const PY_KEYED_RUNTIME = /^(?:packages|tool\.poetry\.dependencies)$/;
const PY_KEYED_DEV = /^(?:dev-packages|tool\.poetry\.dev-dependencies|tool\.poetry\.group\.[^.]+\.dependencies)$/;
/** Tables that configure where packages are fetched from. */
const PY_INDEX_TABLE = /^(?:tool\.uv\.index|tool\.poetry\.source|tool\.pdm\.source|tool\.uv|tool\.pip|source)$/;

/**
 * Whether `key` in `section` holds a list of requirement strings, and in what
 * scope. Named keys only: `[tool.uv]` also holds `index-url`, and reading every
 * quoted string in the table turned `"https://user:pw@host"` into a dependency
 * called `https`.
 */
function pythonListScope(section: string, key: string): DependencyScope | undefined {
  if (section === 'project') return key === 'dependencies' ? 'runtime' : undefined;
  if (section === 'tool.uv') return key === 'dev-dependencies' ? 'dev' : undefined;
  if (section === 'project.optional-dependencies' || section === 'dependency-groups' || section === 'tool.pdm.dev-dependencies') {
    return 'dev';
  }
  return undefined;
}

/** Net `[` minus `]` outside quoted strings. */
function bracketBalance(value: string): number {
  let depth = 0;
  let quote: string | undefined;
  for (const char of value) {
    if (quote !== undefined) {
      if (char === quote) quote = undefined;
    } else if (char === '"' || char === "'") quote = char;
    else if (char === '[') depth += 1;
    else if (char === ']') depth -= 1;
  }
  return depth;
}

/** A TOML line with its trailing comment removed, leaving `#` inside strings alone. */
function withoutTomlComment(line: string): string {
  let quote: string | undefined;
  for (let index = 0; index < line.length; index += 1) {
    const char = line[index];
    if (quote !== undefined) {
      if (char === quote) quote = undefined;
    } else if (char === '"' || char === "'") quote = char;
    else if (char === '#') return line.slice(0, index);
  }
  return line;
}

function readPythonToml(text: string): ManifestRead {
  const dependencies: ManifestDependency[] = [];
  const indexes: string[] = [];
  let section = '';
  /** The key whose (possibly multi-line) array value is being read. */
  let listKey = '';
  let listDepth = 0;

  for (const [index, rawLine] of text.split('\n').entries()) {
    const line = withoutTomlComment(rawLine);
    const header = listDepth > 0 ? null : /^\s*\[+\s*([^\]]+?)\s*\]+\s*$/.exec(line);
    if (header?.[1] !== undefined) {
      section = header[1];
      listKey = '';
      listDepth = 0;
      continue;
    }

    if (PY_INDEX_TABLE.test(section)) {
      const url = /^\s*(?:index-url|extra-index-url|url|default-index)\s*=\s*(?:\[\s*)?["']([^"']+)["']/.exec(line)?.[1];
      if (url !== undefined && /^[a-z][a-z0-9+.-]*:\/\//i.test(url)) indexes.push(maskCredentials(url));
    }

    if (PY_KEYED_RUNTIME.test(section) || PY_KEYED_DEV.test(section)) {
      const keyed = /^\s*["']?([A-Za-z0-9_.-]+)["']?\s*=\s*(.+)$/.exec(line);
      if (keyed?.[1] === undefined || keyed[1] === 'python') continue;
      const value = keyed[2] as string;
      const constraint = /^["']([^"']*)["']/.exec(value)?.[1] ?? /version\s*=\s*["']([^"']*)["']/.exec(value)?.[1];
      dependencies.push(
        dependency(keyed[1], constraint === '*' ? undefined : constraint, PY_KEYED_DEV.test(section) ? 'dev' : 'runtime', index + 1),
      );
      continue;
    }

    // Either a new `key = [ … ]`, or the continuation of the list already open.
    let value = line;
    if (listDepth <= 0) {
      const assignment = /^\s*["']?([A-Za-z0-9_.-]+)["']?\s*=\s*(.*)$/.exec(line);
      if (assignment?.[1] === undefined) continue;
      listKey = assignment[1];
      listDepth = 0;
      value = assignment[2] ?? '';
      // Only an array holds requirement strings; `key = "text"` does not.
      if (!value.trimStart().startsWith('[')) {
        listKey = '';
        continue;
      }
    }
    listDepth += bracketBalance(value);

    const scope = pythonListScope(section, listKey);
    if (scope === undefined) continue;

    for (const item of value.matchAll(/["']([A-Za-z0-9_.-]+)(?:\[[^\]]*\])?\s*([^"';]*)(?:;[^"']*)?["']/g)) {
      const start = item.index ?? 0;
      const before = value.slice(0, start);
      const after = value.slice(start + item[0].length);
      // A quoted word followed by `=` is a key, and one preceded by `=` is the
      // value of an inline table such as `{ include-group = "test" }`.
      if (/^\s*=/.test(after) || /=\s*$/.test(before) || item[1] === undefined) continue;
      // `"https://…"` is a URL, not a requirement named `https`.
      if ((item[2] ?? '').startsWith(':')) continue;
      dependencies.push(dependency(item[1], item[2], scope, index + 1));
    }
  }
  return { dependencies, problems: [], ...(indexes.length === 0 ? {} : { indexes }) };
}

function readGoMod(text: string): ManifestRead {
  const dependencies: ManifestDependency[] = [];
  let inBlock = false;
  for (const [index, line] of text.split('\n').entries()) {
    if (/^\s*require\s*\(/.test(line)) {
      inBlock = true;
      continue;
    }
    if (inBlock && /^\s*\)/.test(line)) {
      inBlock = false;
      continue;
    }
    const match = inBlock
      ? /^\s*(\S+)\s+(v\S+)(.*)$/.exec(line)
      : /^\s*require\s+(\S+)\s+(v\S+)(.*)$/.exec(line);
    if (match?.[1] === undefined) continue;
    // `// indirect` is a transitive requirement recorded by the toolchain.
    if (/\/\/\s*indirect/.test(match[3] ?? '')) continue;
    dependencies.push(dependency(match[1], match[2], 'runtime', index + 1));
  }
  return { dependencies, problems: [] };
}

function readPom(text: string): ManifestRead {
  const dependencies: ManifestDependency[] = [];
  // A commented-out dependency is not a dependency.
  const clean = blankXmlComments(text);
  // Nor is one under <dependencyManagement>, which only pins versions, or one
  // under <build> / <reporting>, which belongs to a plugin and not the project.
  const masked = ['dependencyManagement', 'build', 'reporting'].reduce(blankXmlBlocks, clean);

  // Literal values in <properties>, so `<version>${jackson.version}</version>`
  // can be shown as the version the same file states.
  const properties = new Map<string, string>();
  for (const block of clean.matchAll(/<properties>([\s\S]*?)<\/properties>/g)) {
    for (const entry of (block[1] as string).matchAll(/<([A-Za-z0-9_.-]+)>\s*([^<]*?)\s*<\/\1>/g)) {
      const value = entry[2] as string;
      if (value !== '' && !value.includes('${') && !properties.has(entry[1] as string)) properties.set(entry[1] as string, value);
    }
  }
  const resolve = (version: string | undefined): string | undefined => {
    if (version === undefined) return undefined;
    const reference = /^\$\{([^}]+)\}$/.exec(version)?.[1];
    if (reference !== undefined) return properties.get(reference);
    return version.includes('${') ? undefined : version;
  };

  for (const match of masked.matchAll(/<dependency>([\s\S]*?)<\/dependency>/g)) {
    // Exclusions name other artifacts; they must not be read as this one's.
    const block = (match[1] as string).replace(/<exclusions>[\s\S]*?<\/exclusions>/g, '');
    const artifact = /<artifactId>\s*([^<\s]+)\s*<\/artifactId>/.exec(block)?.[1];
    if (artifact === undefined) continue;
    const version = resolve(/<version>\s*([^<]+?)\s*<\/version>/.exec(block)?.[1]);
    const scope = /<scope>\s*([^<\s]+)\s*<\/scope>/.exec(block)?.[1];
    const line = masked.slice(0, match.index).split('\n').length;
    const managed = version === undefined;
    dependencies.push(
      dependency(
        artifact,
        version,
        // `test` is not shipped; `provided` is supplied by the container at run time.
        scope === 'test' || scope === 'provided' ? 'dev' : 'runtime',
        line,
        managed,
      ),
    );
  }

  const platforms: ManifestDependency[] = [];
  const parent = /<parent>([\s\S]*?)<\/parent>/.exec(clean);
  if (parent !== null) {
    const artifact = /<artifactId>\s*([^<\s]+)\s*<\/artifactId>/.exec(parent[1] as string)?.[1];
    const version = resolve(/<version>\s*([^<]+?)\s*<\/version>/.exec(parent[1] as string)?.[1]);
    if (artifact !== undefined && version !== undefined) {
      const parentLine = clean.slice(0, parent.index).split('\n').length;
      platforms.push(dependency(artifact, version, 'runtime', lineOf(clean, '<version>', parentLine)));
    }
  }
  return { dependencies, platforms, problems: [] };
}

const GRADLE_DEV = /^(?:test|androidTest|integrationTest|detekt|ktlint|kapt[A-Z]?Test|ksp[A-Z]?Test)/;

function readGradle(text: string): ManifestRead {
  const dependencies: ManifestDependency[] = [];
  const platforms: ManifestDependency[] = [];
  // Comments are blanked first: a dependency that was commented out is not one.
  for (const [index, line] of blankSlashComments(text).split('\n').entries()) {
    // `id 'org.springframework.boot' version '3.3.0'` / `id("...") version "..."`
    const plugin = /^\s*id\s*\(?\s*["']([A-Za-z0-9_.-]+)["']\s*\)?\s+version\s+["']([^"'$]+)["']/.exec(line);
    if (plugin?.[1] !== undefined) {
      // The Spring Boot plugin plays the role the starter parent plays in Maven.
      const name = plugin[1] === 'org.springframework.boot' ? 'spring-boot-starter-parent' : plugin[1];
      platforms.push(dependency(name, plugin[2], 'runtime', index + 1));
      continue;
    }
    const match =
      /^\s*([A-Za-z]+)\s*\(?\s*(?:platform\s*\(\s*)?["']([A-Za-z0-9_.-]+):([A-Za-z0-9_.-]+)(?::([^"'@]+))?(?:@[^"']*)?["']/.exec(
        line,
      );
    if (match?.[1] === undefined || match[3] === undefined) continue;
    const configuration = match[1];
    if (!/(?:implementation|api|compileOnly|runtimeOnly|annotationProcessor|kapt|ksp|classpath|compile|runtime)$/i.test(configuration)) {
      continue;
    }
    const version = match[4];
    const managed = version === undefined || version.includes('$');
    dependencies.push(
      dependency(
        `${match[2]}:${match[3]}`,
        managed ? undefined : version,
        GRADLE_DEV.test(configuration) ? 'dev' : 'runtime',
        index + 1,
        managed,
      ),
    );
  }
  return { dependencies, platforms, problems: [] };
}

function readComposer(text: string): ManifestRead {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return { dependencies: [], problems: ['It is not valid JSON.'] };
  }
  if (parsed === null || typeof parsed !== 'object') return EMPTY;

  const dependencies: ManifestDependency[] = [];
  for (const [field, scope] of [['require', 'runtime'], ['require-dev', 'dev']] as const) {
    const section = (parsed as Record<string, unknown>)[field];
    if (section === null || typeof section !== 'object') continue;
    const span = jsonSectionSpan(text, field);
    for (const [name, value] of Object.entries(section as Record<string, unknown>)) {
      // The platform itself and its extensions are requirements, not packages.
      if (name === 'php' || name.startsWith('ext-') || name.startsWith('lib-')) continue;
      dependencies.push(
        dependency(name, typeof value === 'string' ? value : undefined, scope, jsonKeyLine(text, name, span)),
      );
    }
  }
  return { dependencies, problems: [] };
}

function readGemfile(text: string): ManifestRead {
  const dependencies: ManifestDependency[] = [];
  /** Depth of `group :development, :test do` blocks currently open. */
  const groups: boolean[] = [];
  for (const [index, raw] of text.split('\n').entries()) {
    const line = raw.replace(/#.*$/, '');
    const group = /^\s*group\s+(.+?)\s+do\b/.exec(line);
    if (group !== null) {
      groups.push(/:(?:development|test)\b/.test(group[1] as string));
      continue;
    }
    if (/^\s*(?:source|platforms?|install_if|path|git|github)\b.*\bdo\b/.test(line)) {
      groups.push(false);
      continue;
    }
    if (/^\s*end\b/.test(line)) {
      groups.pop();
      continue;
    }
    const gem = /^\s*gem\s+["']([^"']+)["']((?:\s*,\s*["'][^"']*["'])*)(.*)$/.exec(line);
    if (gem?.[1] === undefined) continue;
    const constraint = [...(gem[2] ?? '').matchAll(/["']([^"']*)["']/g)].map((item) => item[1]).join(', ');
    const inlineDev = /group:\s*(?:\[[^\]]*)?:(?:development|test)\b/.test(gem[3] ?? '');
    dependencies.push(
      dependency(gem[1], constraint, groups.some(Boolean) || inlineDev ? 'dev' : 'runtime', index + 1),
    );
  }
  return { dependencies, problems: [] };
}

function readCargo(text: string): ManifestRead {
  const dependencies: ManifestDependency[] = [];
  let scope: DependencyScope | undefined;
  for (const [index, line] of text.split('\n').entries()) {
    const header = /^\s*\[+\s*([^\]]+?)\s*\]+/.exec(line);
    if (header?.[1] !== undefined) {
      const name = header[1];
      scope = /(?:^|\.)(?:dev-|build-)dependencies$/.test(name)
        ? 'dev'
        : /(?:^|\.)dependencies$/.test(name)
          ? 'runtime'
          : undefined;
      continue;
    }
    if (scope === undefined) continue;
    const match = /^\s*([A-Za-z0-9_-]+)\s*=\s*(.+)$/.exec(line);
    if (match?.[1] === undefined) continue;
    const value = match[2] as string;
    const literal = /^["']([^"']*)["']/.exec(value)?.[1] ?? /version\s*=\s*["']([^"']*)["']/.exec(value)?.[1];
    const managed = literal === undefined && /workspace\s*=\s*true/.test(value);
    dependencies.push(dependency(match[1], literal, scope, index + 1, managed));
  }
  return { dependencies, problems: [] };
}

function readCsproj(text: string): ManifestRead {
  const dependencies: ManifestDependency[] = [];
  // A commented-out reference is not a reference.
  const source = blankXmlComments(text);
  /** `Condition="'$(Configuration)' == 'Debug'"`: present only in debug builds. */
  const debugOnly = (attributes: string): boolean =>
    /\bCondition\s*=\s*"[^"]*\$\(Configuration\)[^"]*==\s*'Debug'/i.test(attributes);

  for (const match of source.matchAll(/<PackageReference\b([^>]*?)(?:\/>|>([\s\S]*?)<\/PackageReference>)/g)) {
    const attributes = match[1] as string;
    const name = /\bInclude\s*=\s*"([^"]+)"/.exec(attributes)?.[1];
    if (name === undefined) continue;
    const version =
      /\bVersion\s*=\s*"([^"]+)"/.exec(attributes)?.[1] ?? /<Version>\s*([^<]+?)\s*<\/Version>/.exec(match[2] ?? '')?.[1];
    const managed = version === undefined || version.includes('$(');

    // The enclosing ItemGroup, when the reference sits inside one that is still open.
    const before = source.slice(0, match.index);
    const groupOpen = before.lastIndexOf('<ItemGroup');
    const groupAttributes =
      groupOpen !== -1 && before.lastIndexOf('</ItemGroup>') < groupOpen
        ? before.slice(groupOpen, before.indexOf('>', groupOpen) === -1 ? before.length : before.indexOf('>', groupOpen))
        : '';

    dependencies.push(
      dependency(
        name,
        managed ? undefined : version,
        /\bPrivateAssets\s*=\s*"all"/i.test(attributes) || debugOnly(attributes) || debugOnly(groupAttributes) ? 'dev' : 'runtime',
        before.split('\n').length,
        managed,
      ),
    );
  }
  return { dependencies, problems: [] };
}

// ── declared language and runtime versions ───────────────────────────────────

export interface DeclaredVersion {
  readonly language: string;
  /** The version or constraint exactly as written. */
  readonly value: string;
  readonly line?: number;
  /** What kind of declaration it is, e.g. `engines.node`, `go directive`. */
  readonly declaredAs: string;
}

function declared(
  language: string,
  value: string | undefined,
  declaredAs: string,
  line: number | undefined,
): readonly DeclaredVersion[] {
  const trimmed = value?.trim();
  if (trimmed === undefined || trimmed === '' || trimmed.includes('${') || trimmed.includes('$(')) return [];
  return [{ language, value: trimmed, declaredAs, ...(line === undefined ? {} : { line }) }];
}

const TOOL_VERSION_LANGUAGES: Readonly<Record<string, string>> = Object.freeze({
  nodejs: 'Node.js',
  node: 'Node.js',
  python: 'Python',
  golang: 'Go',
  go: 'Go',
  ruby: 'Ruby',
  java: 'Java',
  php: 'PHP',
  rust: 'Rust',
  dotnet: '.NET',
  'dotnet-core': '.NET',
  kotlin: 'Kotlin',
  elixir: 'Elixir',
  bun: 'Bun',
  deno: 'Deno',
});

/** Language and runtime versions a file states outright. */
export function readDeclaredVersions(fileName: string, contents: string): readonly DeclaredVersion[] {
  const text = contents.replace(/\r\n/g, '\n');
  const firstLine = text.split('\n').find((line) => line.trim() !== '' && !line.trim().startsWith('#'))?.trim();

  if (fileName === '.nvmrc' || fileName === '.node-version') return declared('Node.js', firstLine, fileName, 1);
  if (fileName === '.python-version') return declared('Python', firstLine, fileName, 1);
  if (fileName === '.ruby-version') return declared('Ruby', firstLine?.replace(/^ruby-/, ''), fileName, 1);

  if (fileName === '.tool-versions') {
    return text.split('\n').flatMap((line, index) => {
      const match = /^\s*([A-Za-z0-9_-]+)\s+(\S+)/.exec(line);
      const language = match?.[1] === undefined ? undefined : TOOL_VERSION_LANGUAGES[match[1]];
      return language === undefined ? [] : declared(language, match?.[2], '.tool-versions', index + 1);
    });
  }

  if (fileName === 'package.json') {
    try {
      const engines = (JSON.parse(text) as { engines?: unknown }).engines;
      if (engines === null || typeof engines !== 'object') return [];
      const node = (engines as Record<string, unknown>)['node'];
      return typeof node === 'string' ? declared('Node.js', node, 'engines.node', lineOf(text, '"node"', lineOf(text, '"engines"'))) : [];
    } catch {
      return [];
    }
  }

  if (fileName === 'pyproject.toml') {
    const requires = /^\s*requires-python\s*=\s*["']([^"']+)["']/m.exec(text);
    if (requires !== null) return declared('Python', requires[1], 'requires-python', lineOf(text, 'requires-python'));
    // Poetry states the interpreter as a dependency named `python`.
    const poetry = /^\s*python\s*=\s*["']([^"']+)["']/m.exec(text);
    return poetry === null ? [] : declared('Python', poetry[1], 'tool.poetry.dependencies.python', lineOf(text, poetry[0].trim()));
  }
  if (fileName === 'setup.py' || fileName === 'setup.cfg') {
    const match = /python_requires\s*=\s*["']?([^"'\n,)]+)["']?/.exec(text);
    return match === null ? [] : declared('Python', match[1], 'python_requires', lineOf(text, 'python_requires'));
  }
  if (fileName === 'Pipfile') {
    const match = /^\s*python_version\s*=\s*["']([^"']+)["']/m.exec(text);
    return match === null ? [] : declared('Python', match[1], 'requires.python_version', lineOf(text, 'python_version'));
  }

  if (fileName === 'go.mod') {
    const match = /^\s*go\s+(\d[\w.]*)/m.exec(text);
    return match === null ? [] : declared('Go', match[1], 'go directive', lineOf(text, match[0].trim()));
  }

  if (fileName === 'pom.xml') {
    const clean = blankXmlComments(text);
    for (const tag of ['java.version', 'maven.compiler.release', 'maven.compiler.source', 'maven.compiler.target']) {
      const match = new RegExp(`<${tag.replace(/\./g, '\\.')}>\\s*([^<]+?)\\s*</`).exec(clean);
      if (match !== null) return declared('Java', match[1], `<${tag}>`, lineOf(clean, `<${tag}>`));
    }
    return [];
  }
  if (fileName.startsWith('build.gradle')) {
    const toolchain = /JavaLanguageVersion\.of\(\s*(\d+)\s*\)/.exec(text);
    if (toolchain !== null) return declared('Java', toolchain[1], 'Java toolchain', lineOf(text, 'JavaLanguageVersion.of'));
    const compat = /sourceCompatibility\s*=?\s*(?:JavaVersion\.VERSION_)?["']?([\d._]+)["']?/.exec(text);
    return compat === null
      ? []
      : declared('Java', (compat[1] as string).replace(/_/g, '.'), 'sourceCompatibility', lineOf(text, 'sourceCompatibility'));
  }

  if (fileName.endsWith('.csproj') || fileName === 'Directory.Build.props') {
    const match = /<TargetFrameworks?>\s*([^<]+?)\s*<\/TargetFrameworks?>/.exec(text);
    return match === null ? [] : declared('.NET', match[1], '<TargetFramework>', lineOf(text, '<TargetFramework'));
  }
  if (fileName === 'global.json') {
    const match = /"version"\s*:\s*"([^"]+)"/.exec(text);
    return match === null ? [] : declared('.NET SDK', match[1], 'global.json sdk.version', lineOf(text, '"version"'));
  }

  if (fileName === 'Gemfile') {
    const match = /^\s*ruby\s+["']([^"']+)["']/m.exec(text);
    return match === null ? [] : declared('Ruby', match[1], 'ruby directive', lineOf(text, match[0].trim()));
  }

  if (fileName === 'composer.json') {
    try {
      const require = (JSON.parse(text) as { require?: unknown }).require;
      if (require === null || typeof require !== 'object') return [];
      const php = (require as Record<string, unknown>)['php'];
      return typeof php === 'string' ? declared('PHP', php, 'require.php', lineOf(text, '"php"')) : [];
    } catch {
      return [];
    }
  }

  if (fileName === 'Cargo.toml') {
    const rust = /^\s*rust-version\s*=\s*["']([^"']+)["']/m.exec(text);
    const edition = /^\s*edition\s*=\s*["']([^"']+)["']/m.exec(text);
    return [
      ...(rust === null ? [] : declared('Rust', rust[1], 'rust-version', lineOf(text, 'rust-version'))),
      ...(edition === null ? [] : declared('Rust', `edition ${edition[1] as string}`, 'edition', lineOf(text, 'edition'))),
    ];
  }

  return [];
}

/** Files, by basename, that can state a language or runtime version. */
export const VERSION_FILES: readonly string[] = Object.freeze([
  '.nvmrc',
  '.node-version',
  '.python-version',
  '.ruby-version',
  '.tool-versions',
  'package.json',
  'pyproject.toml',
  'setup.py',
  'setup.cfg',
  'Pipfile',
  'go.mod',
  'pom.xml',
  'build.gradle',
  'build.gradle.kts',
  'Directory.Build.props',
  'global.json',
  'Gemfile',
  'composer.json',
  'Cargo.toml',
]);

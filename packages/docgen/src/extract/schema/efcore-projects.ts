/**
 * The `<Nullable>` setting of the project a C# file belongs to.
 *
 * With nullable reference types enabled, EF Core maps `string Name` as a
 * required column and `string? Name` as an optional one; without them, both
 * are optional unless configured. So whether `string` proves "not null"
 * depends on the project, which is read here from its MSBuild files as text
 * (nothing is evaluated): the nearest `.csproj` at or above the file, and
 * failing a setting there, the nearest `Directory.Build.props` at or above
 * that project, which MSBuild imports into it (and the next one above when
 * that file imports its parent's `Directory.Build.props`).
 */

/** Project files the reader looks at, as globs for the provider. */
export const PROJECT_FILE_GLOBS: readonly string[] = Object.freeze(['**/*.csproj', '**/Directory.Build.props']);

/** `<Import Project="...Directory.Build.props" />`, usually through `GetPathOfFileAbove`. */
const IMPORTS_PARENT_PROPS = /<Import\b[^>]*\bProject\s*=\s*"[^"]*Directory\.Build\.props/i;
const NULLABLE = /<Nullable>\s*(enable|disable|warnings|annotations)\s*<\/Nullable>/i;

/** `true` when the setting enables the annotation context. Undefined when the file does not set it. */
function settingOf(text: string): boolean | undefined {
  const value = NULLABLE.exec(text)?.[1]?.toLowerCase();
  if (value === undefined) return undefined;
  return value === 'enable' || value === 'annotations';
}

/**
 * A lookup from a repo-relative `.cs` path to whether its project enables
 * nullable reference types. `projectFiles` maps repo-relative paths of
 * `.csproj` and `Directory.Build.props` files to their contents.
 */
export function nullableProjects(projectFiles: ReadonlyMap<string, string>): (file: string) => boolean {
  const projectsIn = new Map<string, string[]>();
  const props = new Map<string, string>();
  for (const [file, text] of projectFiles) {
    const directory = directoryOf(file);
    if (file.endsWith('.csproj')) projectsIn.set(directory, [...(projectsIn.get(directory) ?? []), text]);
    else if (file.endsWith('Directory.Build.props')) props.set(directory, text);
  }
  const cache = new Map<string, boolean>();

  return (file: string): boolean => {
    const start = directoryOf(file);
    const cached = cache.get(start);
    if (cached !== undefined) return cached;

    let directory: string | undefined = start;
    let projectDirectory: string | undefined;
    while (directory !== undefined) {
      if (projectsIn.has(directory)) {
        projectDirectory = directory;
        break;
      }
      directory = parentOf(directory);
    }
    // Two projects in one directory that disagree do not say which one compiles the file.
    const settings = [...new Set((projectsIn.get(projectDirectory ?? '\u0000') ?? []).map(settingOf))];
    let enabled: boolean | undefined = settings.length <= 1 ? settings[0] : false;
    for (let current: string | undefined = projectDirectory ?? start; enabled === undefined && current !== undefined; current = parentOf(current)) {
      const text = props.get(current);
      if (text !== undefined) {
        // MSBuild imports only the nearest Directory.Build.props; it imports a parent only when told to.
        enabled = settingOf(text) ?? (IMPORTS_PARENT_PROPS.test(text) ? undefined : false);
      }
    }
    const result = enabled ?? false;
    cache.set(start, result);
    return result;
  };
}

function directoryOf(file: string): string {
  return file.split('/').slice(0, -1).join('/');
}

function parentOf(directory: string): string | undefined {
  if (directory === '') return undefined;
  return directory.split('/').slice(0, -1).join('/');
}

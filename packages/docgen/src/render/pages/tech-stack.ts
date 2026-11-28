import type { GenerationContext } from '../../types/core.js';
import type { Inventory } from '../../detect/inventory.js';
import { maskCredentials } from '../../detect/inventory-manifests.js';
import { workspaceLabel } from '../../detect/ownership.js';
import { cell, code, note, renderFrontMatter, section, sourceLink, table } from '../markdown.js';

/**
 * tech-stack.md — what the system is built with, and where it runs.
 *
 * Every row is read from a file in the repository and links to it. Versions
 * are constraints exactly as declared, not what a lockfile resolved them to,
 * because that is what the file a reader will open actually says.
 */
export const TECH_STACK_FILE = 'tech-stack.md';

const NONE = '_None detected in this repository._\n';

export function renderTechStackPage(args: {
  inventory: Inventory;
  context: GenerationContext;
  outDir: string;
}): string {
  const { inventory, context, outDir } = args;
  const link = (ref: Parameters<typeof sourceLink>[0]): string => sourceLink(ref, outDir);

  let body = `${renderFrontMatter({ title: 'Tech stack', confidence: 'verified', context })}# Tech stack\n\n`;
  body += note([
    'Read from manifests, build files and infrastructure files. Nothing here was run, resolved',
    'or looked up: a version is the constraint the file declares, and every row links to that file.',
  ]);

  // ── languages ──────────────────────────────────────────────────────────────
  body += section(
    `Languages (${inventory.languages.length})`,
    inventory.languages.length === 0
      ? NONE
      : table(
          [
            { header: 'Language', render: (row: Inventory['languages'][number]) => row.name },
            { header: 'Source files', render: (row: Inventory['languages'][number]) => String(row.files) },
          ],
          inventory.languages,
        ),
  );
  body += section(
    `Declared language and runtime versions (${inventory.versions.length})`,
    inventory.versions.length === 0
      ? '_No file in this repository states a language or runtime version._\n'
      : table(
          [
            { header: 'Runtime', render: (row: Inventory['versions'][number]) => row.language },
            { header: 'Version', render: (row: Inventory['versions'][number]) => code(row.value) },
            { header: 'Declared as', render: (row: Inventory['versions'][number]) => code(row.declaredAs) },
            {
              header: 'Source',
              render: (row: Inventory['versions'][number]) =>
                `${link(row.source)}${row.alsoIn === 0 ? '' : ` and ${row.alsoIn} more file${row.alsoIn === 1 ? '' : 's'}`}`,
            },
          ],
          inventory.versions,
        ),
  );

  // ── frameworks ─────────────────────────────────────────────────────────────
  body += section(
    `Frameworks and libraries (${inventory.technologies.length})`,
    inventory.technologies.length === 0
      ? NONE
      : table(
          [
            { header: 'Technology', render: (row: Inventory['technologies'][number]) => row.name },
            { header: 'Category', render: (row: Inventory['technologies'][number]) => cell(row.category) },
            { header: 'Version', render: (row: Inventory['technologies'][number]) => versionCell(row.version, row.managed) },
            { header: 'Where', render: (row: Inventory['technologies'][number]) => code(workspaceLabel(row.workspace)) },
            { header: 'Source', render: (row: Inventory['technologies'][number]) => link(row.source) },
          ],
          inventory.technologies,
        ),
  );

  let dependencies = '';
  for (const manifest of inventory.manifests) {
    dependencies += `### ${link({ file: manifest.file })}\n\n`;
    dependencies += `${manifest.runtimeCount} runtime, ${manifest.devCount} development or test.\n\n`;
    if (manifest.runtime.length > 0) {
      dependencies += table(
        [
          { header: 'Runtime dependency', render: (row: (typeof manifest.runtime)[number]) => code(row.name) },
          { header: 'Version', render: (row: (typeof manifest.runtime)[number]) => versionCell(row.constraint, row.managed) },
        ],
        manifest.runtime,
      );
      dependencies += manifest.omitted > 0 ? `\n…and ${manifest.omitted} more runtime dependencies in this file.\n\n` : '\n';
    }
  }
  body += section(`Direct dependencies (${inventory.manifests.length} manifest${inventory.manifests.length === 1 ? '' : 's'})`, dependencies === '' ? NONE : dependencies);

  // ── data stores ────────────────────────────────────────────────────────────
  body += section(
    `Data stores and messaging (${inventory.dataStores.length})`,
    inventory.dataStores.length === 0
      ? NONE
      : table(
          [
            { header: 'System', render: (row: Inventory['dataStores'][number]) => row.name },
            { header: 'Kind', render: (row: Inventory['dataStores'][number]) => cell(row.kind) },
            { header: 'Known from', render: (row: Inventory['dataStores'][number]) => cell(row.detail) },
            { header: 'Source', render: (row: Inventory['dataStores'][number]) => link(row.source) },
          ],
          inventory.dataStores,
        ),
  );

  // ── tooling ────────────────────────────────────────────────────────────────
  body += section(
    `Build, test and tooling (${inventory.tooling.length})`,
    inventory.tooling.length === 0
      ? NONE
      : table(
          [
            { header: 'Tool', render: (row: Inventory['tooling'][number]) => row.name },
            { header: 'Kind', render: (row: Inventory['tooling'][number]) => cell(row.kind) },
            { header: 'Version', render: (row: Inventory['tooling'][number]) => versionCell(row.version, false) },
            { header: 'Source', render: (row: Inventory['tooling'][number]) => link(row.source) },
          ],
          inventory.tooling,
        ),
  );

  // ── runtime and infrastructure ─────────────────────────────────────────────
  const images = inventory.dockerfiles.flatMap((file) => file.stages.map((stage) => ({ file: file.file, ...stage })));
  let infrastructure = '### Container images\n\n';
  infrastructure +=
    images.length === 0
      ? NONE
      : table(
          [
            { header: 'Base image', render: (row: (typeof images)[number]) => code(row.image) },
            { header: 'Stage', render: (row: (typeof images)[number]) => (row.alias === undefined ? '—' : code(row.alias)) },
            { header: 'Source', render: (row: (typeof images)[number]) => link({ file: row.file, line: row.line }) },
          ],
          images,
        );

  const services = inventory.compose.flatMap((file) => file.services.map((service) => ({ file: file.file, ...service })));
  infrastructure += '\n### Compose services\n\n';
  infrastructure +=
    services.length === 0
      ? NONE
      : table(
          [
            { header: 'Service', render: (row: (typeof services)[number]) => code(row.name) },
            {
              header: 'Image',
              render: (row: (typeof services)[number]) =>
                row.image !== undefined ? code(row.image) : row.built ? '_built from a local Dockerfile_' : '—',
            },
            {
              header: 'Source',
              render: (row: (typeof services)[number]) => link({ file: row.file, ...(row.line === undefined ? {} : { line: row.line }) }),
            },
          ],
          services,
        );

  infrastructure += '\n### Continuous integration\n\n';
  infrastructure +=
    inventory.ci.length === 0
      ? NONE
      : table(
          [
            { header: 'System', render: (row: Inventory['ci'][number]) => row.system },
            { header: 'Workflow', render: (row: Inventory['ci'][number]) => cell(row.name) },
            { header: 'Source', render: (row: Inventory['ci'][number]) => link({ file: row.file }) },
          ],
          inventory.ci,
        );

  infrastructure += '\n### Deployment and platform configuration\n\n';
  infrastructure +=
    inventory.platforms.length === 0
      ? NONE
      : table(
          [
            { header: 'What', render: (row: Inventory['platforms'][number]) => row.name },
            { header: 'Detail', render: (row: Inventory['platforms'][number]) => cell(row.detail) },
            { header: 'Source', render: (row: Inventory['platforms'][number]) => link(row.source) },
          ],
          inventory.platforms,
        );
  body += section('Runtime and infrastructure', infrastructure);

  // ── not determined ─────────────────────────────────────────────────────────
  if (inventory.notes.length > 0) {
    body += section(
      `Not determined (${inventory.notes.length})`,
      `${note([
        'These are things docgen saw but could not read or resolve. They are **not** claims that',
        'something is missing — they mark the limits of what the files themselves state.',
      ])}${table(
        [
          { header: 'Kind', render: (row: Inventory['notes'][number]) => code(row.kind) },
          { header: 'Detail', render: (row: Inventory['notes'][number]) => cell(row.message) },
          { header: 'Source', render: (row: Inventory['notes'][number]) => link(row.source) },
        ],
        inventory.notes,
      )}`,
    );
  }

  // The readers mask credentials where they read them. This is the backstop:
  // the page is committed and marked verified, so nothing credential-shaped
  // leaves here whatever a future reader forgets.
  return maskCredentials(body);
}

function versionCell(version: string | undefined, managed: boolean | undefined): string {
  if (version !== undefined) return code(version);
  return managed === true ? '_managed elsewhere_' : '_not stated_';
}

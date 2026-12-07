import fg from '../../util/glob.js';
import fs from 'node:fs/promises';
import path from 'node:path';
import type { Gap } from '../../types/core.js';
import { loadGrammar } from '../../parse/tree-sitter.js';
import { toPosix } from '../../util/paths.js';
import { compareStrings } from '../../util/sort.js';
import { PHP_TREE_IGNORE_GLOBS } from '../php-tree.js';
import { composerAppsRequiring } from '../php-composer.js';
import { buildDoctrineSchema } from './doctrine-build.js';
import { doctrineNaming, readNamingConfig } from './doctrine-naming.js';
import type { DoctrineNamingId, NamingConfig } from './doctrine-naming.js';
import { scanDoctrineFile } from './doctrine-scan.js';
import type { DoctrineClass } from './doctrine-scan.js';
import { EMPTY_RESULT } from './types.js';
import type { SchemaProvider, SchemaProviderContext, SchemaProviderResult } from './types.js';

export { buildDoctrineSchema } from './doctrine-build.js';
export { scanDoctrineFile } from './doctrine-scan.js';
export { doctrineNaming, readNamingConfig } from './doctrine-naming.js';

/**
 * Doctrine ORM entities (Symfony and any other PHP application using
 * Doctrine), read from the PHP syntax tree: `#[ORM\...]` attributes and the
 * legacy `@ORM\...` docblock annotations.
 *
 * Applications are found by their composer.json requiring `doctrine/orm` or
 * `doctrine/doctrine-bundle`; only their PHP files are read.
 *
 * The entities are the declaration. Doctrine migrations are generated from
 * them (`doctrine:migrations:diff`) and replay history, so they are not read;
 * XML and YAML mapping files are reported, not read.
 *
 * Names Doctrine derives (a table without `Table(name:)`, a column without
 * `Column(name:)`, join columns and join tables) follow the naming strategy
 * configured for DoctrineBundle in `config/packages/doctrine.yaml`. When no
 * configuration is found, the Symfony recipe's `underscore_number_aware` is
 * assumed and a gap says so.
 */
const DOCTRINE_PACKAGES: readonly string[] = Object.freeze(['doctrine/orm', 'doctrine/doctrine-bundle']);

export const doctrineProvider: SchemaProvider = {
  id: 'doctrine',
  name: 'Doctrine entities',

  async run(context: SchemaProviderContext): Promise<SchemaProviderResult> {
    const ignore = [...context.exclude, ...PHP_TREE_IGNORE_GLOBS];
    // Only applications that depend on Doctrine ORM are walked.
    const apps = await composerAppsRequiring(context.root, ignore, DOCTRINE_PACKAGES);
    if (apps.length === 0) return EMPTY_RESULT;
    const files = (await fg(apps.map((app) => `${app}**/*.php`), { cwd: context.root, ignore, onlyFiles: true })).map(toPosix).sort(compareStrings);
    if (files.length === 0) return EMPTY_RESULT;

    const classes: DoctrineClass[] = [];
    const enums = new Map<string, string>();
    const gaps: Gap[] = [];
    let loaded = false;
    for (const file of files) {
      const contents = await readText(context.root, file);
      if (contents === undefined) continue;
      const mapping = /Doctrine\\ORM\\Mapping|[#@]\[?ORM\\/.test(contents);
      // Backed enums type the columns of enum-typed properties.
      const backedEnum = /\benum\s+\w+\s*:\s*(?:string|int)\b/.test(contents);
      if (!mapping && !backedEnum) continue;
      if (!loaded) {
        await loadGrammar('php');
        loaded = true;
      }
      const scanned = scanDoctrineFile(file, contents);
      classes.push(...scanned.classes);
      for (const [name, backing] of scanned.enums) enums.set(name, backing);
      if (mapping) gaps.push(...scanned.gaps);
    }

    const mappingFiles = (
      await fg(['**/*.orm.xml', '**/*.orm.yml', '**/*.orm.yaml', '**/*.dcm.xml', '**/*.dcm.yml'], { cwd: context.root, ignore, onlyFiles: true })
    )
      .map(toPosix)
      .sort(compareStrings);
    for (const file of mappingFiles) {
      gaps.push({
        extractor: 'schema',
        kind: 'doctrine-mapping-file-not-read',
        message: `${file} is a Doctrine XML or YAML mapping file. Only attribute and annotation mappings are read, so the entity it maps is not listed.`,
        source: { file },
      });
    }

    if (!classes.some((item) => item.role === 'entity')) {
      return gaps.length === 0 || mappingFiles.length === 0 ? EMPTY_RESULT : { entries: [], gaps };
    }

    const config = readNamingConfig(await namingConfigFiles(context.root, ignore));
    const namingId: DoctrineNamingId = config.kind === 'configured' ? config.id : config.kind === 'bundle-default' ? 'default' : 'underscore_number_aware';
    const built = buildDoctrineSchema(classes, doctrineNaming(namingId), enums);
    const namingGap = namingStrategyGap(config);
    return {
      entries: built.entries,
      gaps: [...gaps, ...built.gaps, ...(namingGap === undefined ? [] : [namingGap])],
    };
  },
};

async function readText(root: string, relative: string): Promise<string | undefined> {
  try {
    return await fs.readFile(path.join(root, relative), 'utf8');
  } catch {
    return undefined;
  }
}

/** DoctrineBundle configuration, Symfony 4+ layout first, then Symfony 3's app/config. */
async function namingConfigFiles(root: string, ignore: readonly string[]): Promise<{ file: string; text: string }[]> {
  const found = (
    await fg(['config/packages/doctrine.{yaml,yml}', '**/config/packages/doctrine.{yaml,yml}', 'app/config/config.yml'], {
      cwd: root,
      ignore: [...ignore],
      onlyFiles: true,
    })
  )
    .map(toPosix)
    .sort((a, b) => a.split('/').length - b.split('/').length || compareStrings(a, b));
  const result: { file: string; text: string }[] = [];
  for (const file of [...new Set(found)]) {
    const text = await readText(root, file);
    if (text !== undefined) result.push({ file, text });
  }
  return result;
}

function namingStrategyGap(config: NamingConfig): Gap | undefined {
  if (config.kind === 'not-found') {
    return {
      extractor: 'schema',
      kind: 'doctrine-naming-strategy-assumed',
      message:
        'No DoctrineBundle configuration (config/packages/doctrine.yaml) was found, so table and column names the entities do not ' +
        "state were derived with the Symfony recipe's underscore_number_aware naming strategy. Plain Doctrine keeps class and " +
        'property names as written; a different strategy would name them differently.',
    };
  }
  if (config.kind === 'custom') {
    return {
      extractor: 'schema',
      kind: 'doctrine-naming-strategy-custom',
      message:
        `${config.file} configures the naming strategy '${config.service}', which docgen cannot read. Table and column names ` +
        'the entities do not state were derived with underscore_number_aware instead and may be wrong.',
      source: { file: config.file },
    };
  }
  return undefined;
}

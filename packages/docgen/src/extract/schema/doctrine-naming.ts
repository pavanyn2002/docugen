/**
 * Doctrine ORM's naming strategies: how a table or column is named when the
 * mapping does not say.
 *
 * These follow Doctrine's own classes exactly:
 * - `DefaultNamingStrategy` (Doctrine's default, and DoctrineBundle's when
 *   `naming_strategy` is not configured): the short class name and the
 *   property name, unchanged.
 * - `UnderscoreNamingStrategy` (`doctrine.orm.naming_strategy.underscore`):
 *   snake_case, splitting before an upper-case letter that follows a
 *   lower-case one.
 * - the number-aware variant (`underscore_number_aware`, the Symfony recipe's
 *   choice), which also splits after a digit.
 */

export type DoctrineNamingId = 'default' | 'underscore' | 'underscore_number_aware';

export interface DoctrineNaming {
  readonly id: DoctrineNamingId;
  classToTableName(className: string): string;
  propertyToColumnName(property: string): string;
  /** The join column of a to-one association with no `JoinColumn(name:)`. */
  joinColumnName(property: string): string;
  /** The join table of a many-to-many association with no `JoinTable(name:)`. */
  joinTableName(sourceClass: string, targetClass: string): string;
  /** A join-table column referencing `className`; `referenced` is `id` unless Doctrine passes `source` / `target`. */
  joinKeyColumnName(className: string, referenced?: string): string;
  /** A column of an embedded value object, under the default column prefix. */
  embeddedFieldToColumnName(property: string, embeddedColumn: string): string;
}

const REFERENCE_COLUMN = 'id';

function shortClass(className: string): string {
  return className.split('\\').pop() as string;
}

function defaultNaming(): DoctrineNaming {
  return {
    id: 'default',
    classToTableName: shortClass,
    propertyToColumnName: (property) => property,
    joinColumnName: (property) => `${property}_${REFERENCE_COLUMN}`,
    joinTableName: (source, target) => `${shortClass(source)}_${shortClass(target)}`.toLowerCase(),
    joinKeyColumnName: (className, referenced) => `${shortClass(className)}_${referenced ?? REFERENCE_COLUMN}`.toLowerCase(),
    embeddedFieldToColumnName: (property, column) => `${property}_${column}`,
  };
}

function underscoreNaming(numberAware: boolean): DoctrineNaming {
  const pattern = numberAware ? /(?<=[a-z0-9])([A-Z])/g : /(?<=[a-z])([A-Z])/g;
  const underscore = (text: string): string => text.replace(pattern, '_$1').toLowerCase();
  const classToTableName = (className: string): string => underscore(shortClass(className));
  return {
    id: numberAware ? 'underscore_number_aware' : 'underscore',
    classToTableName,
    propertyToColumnName: underscore,
    joinColumnName: (property) => `${underscore(property)}_${REFERENCE_COLUMN}`,
    joinTableName: (source, target) => `${classToTableName(source)}_${classToTableName(target)}`,
    joinKeyColumnName: (className, referenced) => `${classToTableName(className)}_${referenced ?? REFERENCE_COLUMN}`,
    embeddedFieldToColumnName: (property, column) => `${underscore(property)}_${column}`,
  };
}

export function doctrineNaming(id: DoctrineNamingId): DoctrineNaming {
  return id === 'default' ? defaultNaming() : underscoreNaming(id === 'underscore_number_aware');
}

/** What the configuration says about the naming strategy. */
export type NamingConfig =
  | { readonly kind: 'configured'; readonly id: DoctrineNamingId; readonly file: string }
  /** DoctrineBundle is configured but names no strategy: its default is Doctrine's default. */
  | { readonly kind: 'bundle-default'; readonly file: string }
  /** A service id docgen does not know; its rules cannot be read. */
  | { readonly kind: 'custom'; readonly service: string; readonly file: string }
  | { readonly kind: 'not-found' };

const KNOWN: Readonly<Record<string, DoctrineNamingId>> = Object.freeze({
  'doctrine.orm.naming_strategy.default': 'default',
  'doctrine.orm.naming_strategy.underscore': 'underscore',
  'doctrine.orm.naming_strategy.underscore_number_aware': 'underscore_number_aware',
});

/**
 * Read `naming_strategy:` from DoctrineBundle configuration files, given as
 * (path, text) in the order to try. Comments are ignored; the first file
 * with an `orm:` section decides.
 */
export function readNamingConfig(files: readonly { readonly file: string; readonly text: string }[]): NamingConfig {
  for (const { file, text } of files) {
    const lines = text.split(/\r?\n/).map((line) => line.replace(/(^|\s)#.*$/, ''));
    const values = [
      ...new Set(
        lines.flatMap((line) => {
          const match = /^\s*naming_strategy\s*:\s*['"]?([\w.\\]+)['"]?\s*$/.exec(line);
          return match === null ? [] : [match[1] as string];
        }),
      ),
    ];
    if (values.length === 1) {
      const id = KNOWN[values[0] as string];
      return id === undefined ? { kind: 'custom', service: values[0] as string, file } : { kind: 'configured', id, file };
    }
    if (values.length > 1) return { kind: 'custom', service: values.join(', '), file };
    if (lines.some((line) => /^\s*orm\s*:/.test(line))) return { kind: 'bundle-default', file };
  }
  return { kind: 'not-found' };
}

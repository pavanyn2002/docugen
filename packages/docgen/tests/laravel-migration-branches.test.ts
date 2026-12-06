import { beforeAll, describe, expect, it } from 'vitest';
import { loadGrammar } from '../src/parse/tree-sitter.js';
import { foldLaravelMigrations } from '../src/extract/schema/laravel-migrations.js';

// foldLaravelMigrations reads the PHP syntax tree synchronously; the grammar is loaded once up front.
beforeAll(() => loadGrammar('php'));

const php = (body: string): string =>
  `<?php\nreturn new class extends Migration {\n    public function up(): void\n    {\n${body}\n    }\n};\n`;

const fold = (...bodies: string[]) =>
  foldLaravelMigrations(bodies.map((body, index) => ({ file: `database/migrations/${index + 1}.php`, contents: php(body) })));

const columns = (result: ReturnType<typeof fold>, table: string): string[] | undefined =>
  result.entries.find((entry) => entry.name === table)?.fields.map((field) => field.name);

const gapsOf = (result: ReturnType<typeof fold>, kind: string) => result.gaps.filter((gap) => gap.kind === kind);

const albums = `Schema::create('albums', function (Blueprint $table) {
    $table->increments('id');
    $table->string('public_id', 26);
    $table->unsignedInteger('artist_id');
    $table->string('artist_ulid', 26);
    $table->string('name');
});`;

// The shape of koel's 2025_07_20_165510_promote_public_ids migration.
const promote = `if (DB::getDriverName() === 'sqlite') {
    Schema::create('albums_new', static function (Blueprint $table): void {
        $table->string('id', 26)->primary();
        $table->string('name');
    });
    Schema::dropIfExists('albums');
    Schema::rename('albums_new', 'albums');
} else {
    Schema::table('albums', static function (Blueprint $table): void {
        $table->dropColumn(['id', 'artist_id']);
    });
    Schema::table('albums', static function (Blueprint $table): void {
        $table->renameColumn('public_id', 'id');
        $table->renameColumn('artist_ulid', 'artist_id');
    });
}`;

describe('Laravel migrations: conditional schema changes', () => {
  it('applies only the generic else branch of a database-driver check (koel promote_public_ids)', () => {
    const result = fold(albums, promote);
    expect(columns(result, 'albums')?.sort()).toEqual(['artist_id', 'id', 'name']);
    expect(result.entries.map((entry) => entry.name)).toEqual(['albums']);
    const [conditional] = gapsOf(result, 'laravel-migration-conditional');
    expect(conditional?.message).toContain("if (DB::getDriverName() === 'sqlite')");
    expect(conditional?.message).toContain('`else` branch');
    expect(conditional?.source).toEqual({ file: 'database/migrations/2.php', line: 5 });
  });

  it('applies an if-branch that excludes one driver, and skips one that targets a driver', () => {
    const result = fold(
      albums,
      `if (DB::getDriverName() !== 'sqlite') {
    Schema::table('albums', function (Blueprint $table) { $table->string('mysql_only'); });
}
if (DB::getDriverName() === 'pgsql') {
    Schema::table('albums', function (Blueprint $table) { $table->string('pgsql_only'); });
}`,
    );
    expect(columns(result, 'albums')).toContain('mysql_only');
    expect(columns(result, 'albums')).not.toContain('pgsql_only');
    expect(gapsOf(result, 'laravel-migration-conditional')).toHaveLength(2);
  });

  it('skips every branch of a condition it cannot evaluate, including nested ones, and says so', () => {
    const result = fold(
      albums,
      `if (config('features.extra')) {
    Schema::table('albums', function (Blueprint $table) { $table->string('extra'); });
    if (DB::getDriverName() === 'sqlite') {
        Schema::drop('albums');
    } else {
        Schema::table('albums', function (Blueprint $table) { $table->string('nested'); });
    }
} elseif ($other) {
    Schema::drop('albums');
}
Schema::table('albums', function (Blueprint $table) { $table->string('after'); });`,
    );
    expect(columns(result, 'albums')).toEqual(expect.arrayContaining(['after', 'name']));
    expect(columns(result, 'albums')).not.toContain('extra');
    expect(columns(result, 'albums')).not.toContain('nested');
    const gaps = gapsOf(result, 'laravel-migration-conditional');
    expect(gaps).toHaveLength(1);
    expect(gaps[0]?.message).toContain("if (config('features.extra'))");
    expect(gaps[0]?.message).toContain('None of them is applied');
  });

  it('evaluates hasTable and hasColumn guards against the schema folded so far', () => {
    const result = fold(
      albums,
      `if (!Schema::hasTable('albums')) {
    Schema::create('albums', function (Blueprint $table) { $table->id(); });
}
if (!Schema::hasTable('genres')) {
    Schema::create('genres', function (Blueprint $table) { $table->id(); $table->string('name'); });
}
if (Schema::hasColumn('albums', 'name')) {
    Schema::table('albums', function (Blueprint $table) { $table->renameColumn('name', 'title'); });
}`,
    );
    expect(columns(result, 'albums')).toContain('public_id');
    expect(columns(result, 'albums')).toContain('title');
    expect(columns(result, 'genres')).toEqual(['id', 'name']);
    expect(gapsOf(result, 'laravel-migration-conditional')).toHaveLength(3);
  });

  it('chooses a branch inside a Blueprint closure the same way', () => {
    const result = fold(
      albums,
      `Schema::table('albums', function (Blueprint $table) {
    if (DB::getDriverName() === 'sqlite') {
        $table->string('sqlite_only');
    } else {
        $table->string('everywhere_else');
    }
    $table->string('always');
});`,
    );
    expect(columns(result, 'albums')).toEqual(expect.arrayContaining(['always', 'everywhere_else']));
    expect(columns(result, 'albums')).not.toContain('sqlite_only');
    expect(gapsOf(result, 'laravel-migration-statement-not-folded')).toEqual([]);
    expect(gapsOf(result, 'laravel-migration-conditional')).toHaveLength(1);
  });

  it('does not mistake a condition that calls Schema:: for a schema change', () => {
    const result = fold(
      albums,
      `if (Schema::hasTable('playlist_user')) {
    return;
}
Schema::table('albums', function (Blueprint $table) { $table->string('cover'); });`,
    );
    expect(columns(result, 'albums')).toContain('cover');
    expect(gapsOf(result, 'laravel-migration-conditional')).toEqual([]);
  });
});

describe('Laravel migrations: renames', () => {
  it('reports renameColumn of a column the table does not have', () => {
    const result = fold(albums, `Schema::table('albums', function (Blueprint $table) { $table->renameColumn('missing', 'found'); });`);
    expect(columns(result, 'albums')).not.toContain('found');
    expect(gapsOf(result, 'laravel-migration-column-unknown')).toMatchObject([
      { source: { file: 'database/migrations/2.php' } },
    ]);
    expect(gapsOf(result, 'laravel-migration-column-unknown')[0]?.message).toContain("renameColumn('missing', 'found')");
  });

  it("follows the Blueprint's $table->rename() like Schema::rename (koel playlist_collaborators)", () => {
    const result = fold(
      `Schema::create('playlists', function (Blueprint $table) { $table->id(); });
Schema::create('playlist_collaborators', function (Blueprint $table) {
    $table->id();
    $table->foreignId('playlist_id')->constrained();
});
Schema::create('notes', function (Blueprint $table) {
    $table->id();
    $table->unsignedBigInteger('collaboration_id');
    $table->foreign('collaboration_id')->references('id')->on('playlist_collaborators');
});`,
      `Schema::table('playlist_collaborators', static function (Blueprint $table): void {
    $table->rename('playlist_user');
    $table->integer('position')->default(0);
});`,
    );
    expect(result.entries.map((entry) => entry.name)).toEqual(['notes', 'playlist_user', 'playlists']);
    expect(columns(result, 'playlist_user')).toEqual(['id', 'playlist_id', 'position']);
    expect(result.entries.find((entry) => entry.name === 'notes')?.relations).toEqual([
      { field: 'collaboration_id', targetModel: 'playlist_user', cardinality: 'many-to-one' },
    ]);
    expect(gapsOf(result, 'laravel-migration-statement-not-folded')).toEqual([]);
  });

  it('reports a rename of a table no migration creates', () => {
    const result = fold(`Schema::rename('ghosts', 'spirits');`);
    expect(gapsOf(result, 'laravel-migration-table-unknown')).toHaveLength(1);
  });
});

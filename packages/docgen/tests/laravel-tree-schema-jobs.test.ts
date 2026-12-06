import { beforeAll, describe, expect, it } from 'vitest';
import { loadGrammar } from '../src/parse/tree-sitter.js';
import { foldLaravelMigrations } from '../src/extract/schema/laravel-migrations.js';
import { parseLaravelQueuedClasses, parseLaravelSchedule, queuedBaseClasses } from '../src/extract/jobs/laravel-jobs.js';

beforeAll(() => loadGrammar('php'));

const migration = (body: string): string =>
  `<?php\nuse Illuminate\\Support\\Facades\\Schema;\nreturn new class extends Migration {\n    public function up(): void\n    {\n${body}\n    }\n};\n`;

const fold = (...bodies: string[]) =>
  foldLaravelMigrations(bodies.map((body, index) => ({ file: `database/migrations/${index + 1}.php`, contents: migration(body) })));

const columns = (result: ReturnType<typeof fold>, table: string) =>
  result.entries.find((entry) => entry.name === table)?.fields.map((field) => field.name);

describe('Laravel migrations on the syntax tree', () => {
  it('reads arrow-function closures, fully qualified facades and else if chains', () => {
    const result = fold(
      `\\Illuminate\\Support\\Facades\\Schema::create('users', fn (Blueprint $table) => $table->id());
Schema::table('users', function (Blueprint $table) {
    $table->string('name', length: 100);
});
if (DB::getDriverName() === 'sqlite') {
    Schema::table('users', fn ($t) => $t->string('sqlite'));
} else if (DB::getDriverName() === 'pgsql') {
    Schema::table('users', fn ($t) => $t->string('pgsql'));
} else {
    Schema::table('users', fn ($t) => $t->string('generic'));
}`,
    );
    expect(columns(result, 'users')).toEqual(['generic', 'id', 'name']);
    expect(result.entries[0]).toMatchObject({ extractionMethod: 'ast', certainty: 'high' });
    expect(result.gaps.map((gap) => gap.kind)).toEqual(['laravel-migration-conditional']);
  });

  it('reads the alternative if syntax, reports raw SQL through any connection, and skips comments', () => {
    const result = fold(
      `Schema::create('posts', function (Blueprint $table) {
    // $table->string('commented');
    /* $table->string('also_commented'); */
    $table->id();
});
if (Schema::hasTable('posts')):
    Schema::table('posts', fn ($t) => $t->string('title'));
endif;
DB::connection('pgsql')->statement('CREATE INDEX ...');`,
    );
    expect(columns(result, 'posts')).toEqual(['id', 'title']);
    expect(result.gaps.map((gap) => gap.kind).sort()).toEqual(['laravel-migration-conditional', 'laravel-migration-raw-sql']);
  });

  it('resolves foreignIdFor through use statements and reports a file that does not parse', () => {
    const result = foldLaravelMigrations([
      {
        file: 'database/migrations/1.php',
        contents:
          "<?php\nuse App\\Models\\Team as Squad;\nreturn new class { public function up() {\n" +
          "  Schema::create('members', function ($table) { $table->id(); $table->foreignIdFor(Squad::class)->constrained(); });\n} };\n",
      },
      { file: 'database/migrations/2.php', contents: "<?php\nreturn new class { public function up() { Schema::create('x', function ($t) { $t->id( }) } };\n" },
    ]);
    expect(result.entries.find((entry) => entry.name === 'members')?.relations).toEqual([
      { field: 'team_id', targetModel: 'teams', cardinality: 'many-to-one' },
    ]);
    expect(result.gaps.map((gap) => gap.kind)).toContain('source-syntax-error');
    expect(result.gaps.find((gap) => gap.kind === 'source-syntax-error')?.source?.file).toBe('database/migrations/2.php');
  });
});

describe('Laravel jobs on the syntax tree', () => {
  it('reads onQueue in the constructor, several classes per file, and skips abstract and handle-less classes', () => {
    const contents =
      '<?php\nnamespace App\\Jobs;\nuse Illuminate\\Contracts\\Queue\\ShouldQueue;\n' +
      "class First implements ShouldQueue { public function __construct() { $this->onQueue('emails'); } public function handle() {} }\n" +
      'abstract class Base implements ShouldQueue { public function handle() {} }\n' +
      'class Mail implements ShouldQueue {}\n' +
      "final class Second implements \\Illuminate\\Contracts\\Queue\\ShouldQueue { public string $queue = 'reports'; public function handle() {} }\n";
    const entries = parseLaravelQueuedClasses('app/Jobs/Many.php', contents);
    expect(entries.map((entry) => [entry.id, entry.channel, entry.handler?.line])).toEqual([
      ['job:laravel-queue:App\\Jobs\\First', 'emails', 4],
      ['job:laravel-queue:App\\Jobs\\Second', 'reports', 7],
    ]);
    expect(queuedBaseClasses([contents]).get('Base')).toEqual({ hasHandle: true });
  });

  it('reads a schedule from the kernel and from the facade, with class targets and closures', () => {
    const kernel =
      '<?php\nclass Kernel { protected function schedule(Schedule $schedule): void {\n' +
      '  $schedule->command(PruneCommand::class)->weekly()->withoutOverlapping();\n' +
      "  $schedule->call(function () {})->everyMinute();\n" +
      "  $schedule->exec('node script.js')->cron('0 0 * * *');\n} }\n";
    const result = parseLaravelSchedule('app/Console/Kernel.php', kernel);
    expect(result.entries.map((entry) => [entry.name, entry.kind, entry.schedule])).toEqual([
      ['PruneCommand', 'scheduled-task', 'weekly()'],
      ['closure (app/Console/Kernel.php:4)', 'scheduled-task', 'everyMinute()'],
      ['node script.js', 'cron', '0 0 * * *'],
    ]);
    expect(result.entries.every((entry) => entry.extractionMethod === 'ast')).toBe(true);
  });
});

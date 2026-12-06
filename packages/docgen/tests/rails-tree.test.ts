import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { loadGrammar } from '../src/parse/tree-sitter.js';
import { parseRailsSchema, railsStructureSqlGlobs } from '../src/extract/schema/rails-schema.js';
import { sqlDdlProvider } from '../src/extract/schema/sql-ddl.js';
import {
  extractRailsJobs,
  parseRailsJobClasses,
  parseSolidQueueRecurring,
  parseWheneverSchedule,
} from '../src/extract/jobs/rails-jobs.js';

beforeAll(() => loadGrammar('ruby'));

const roots: string[] = [];
async function repo(files: Record<string, string>): Promise<string> {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'docgen-rails-tree-'));
  roots.push(root);
  for (const [relative, contents] of Object.entries(files)) {
    await fs.mkdir(path.dirname(path.join(root, relative)), { recursive: true });
    await fs.writeFile(path.join(root, relative), contents, 'utf8');
  }
  return root;
}
afterAll(async () => Promise.all(roots.map((root) => fs.rm(root, { recursive: true, force: true }))));

describe('Rails schema.rb on the syntax tree', () => {
  it('reads columns from a block whose variable is not t, and hash-rocket options', () => {
    const parsed = parseRailsSchema(
      'db/schema.rb',
      'ActiveRecord::Schema[7.1].define(version: 1) do\n' +
        '  create_table("events", :id => :uuid) { |table|\n' +
        '    table.string "kind", :null => false, :default => "click"\n' +
        '    table.index ["kind"], unique: true, name: "by_kind"\n' +
        '  }\n' +
        'end\n',
    );
    expect(parsed.entries[0]?.fields).toEqual([
      { name: 'id', type: 'uuid', nullable: false, isPrimaryKey: true },
      { name: 'kind', type: 'string', nullable: false, isUnique: true, defaultValue: '"click"' },
    ]);
    expect(parsed.entries[0]?.indexes).toEqual([{ name: 'by_kind', fields: ['kind'], unique: true }]);
  });

  it('lists a Scenic view without columns and says why', () => {
    const parsed = parseRailsSchema(
      'db/schema.rb',
      'ActiveRecord::Schema[7.1].define(version: 1) do\n  create_view "user_ips", sql_definition: <<-SQL\n      SELECT 1 AS user_id\n  SQL\nend\n',
    );
    expect(parsed.entries.map((entry) => [entry.id, entry.kind, entry.fields.length])).toEqual([['schema:view:user_ips', 'view', 0]]);
    expect(parsed.gaps.map((gap) => gap.kind)).toEqual(['rails-schema-view-columns-not-read']);
  });

  it('reports a computed table name and a file that does not parse', () => {
    const parsed = parseRailsSchema('db/schema.rb', 'create_table table_name do |t|\n  t.string "a"\nend\ncreate_table "b" do |t|\n  t.string "c" ,,\nend\n');
    expect(parsed.gaps.map((gap) => gap.kind).sort()).toEqual([
      'rails-implicit-primary-key-type',
      'rails-schema-table-unresolved',
      'source-syntax-error',
    ]);
  });
});

describe('db/structure.sql', () => {
  const structure = 'CREATE TABLE public.users (\n    id bigint NOT NULL,\n    email character varying NOT NULL\n);\n';

  it('is read by the SQL reader when it is the only dump', async () => {
    const root = await repo({ 'db/structure.sql': structure });
    const result = await sqlDdlProvider.run({ root, exclude: [] });
    expect(result.entries.map((entry) => entry.name)).toContain('users');
  });

  it('is left to schema.rb when both dumps exist in the same directory', async () => {
    const root = await repo({
      'db/structure.sql': structure,
      'db/schema.rb': 'ActiveRecord::Schema[7.1].define(version: 1) do\n  create_table "users" do |t|\n  end\nend\n',
    });
    expect(await railsStructureSqlGlobs({ root, exclude: [] })).toEqual(['db/structure.sql', 'db/*_structure.sql']);
  });
});

describe('Rails job classes on the syntax tree', () => {
  it('qualifies nested names and reads a conditional queue as computed', () => {
    const classes = parseRailsJobClasses(
      'app/jobs/billing/charge_job.rb',
      'module Billing\n  class ChargeJob < ApplicationJob\n    queue_as :low if Rails.env.production?\n    def perform; end\n  end\nend\n',
    );
    expect(classes).toEqual([
      {
        file: 'app/jobs/billing/charge_job.rb',
        name: 'Billing::ChargeJob',
        line: 2,
        superclass: 'ApplicationJob',
        sidekiq: false,
        queueComputedLine: 3,
        performLine: 4,
      },
    ]);
  });

  it('reads sidekiq_options with a hash-rocket key and ignores a perform call inside another method', async () => {
    const root = await repo({
      'app/workers/sync_worker.rb':
        "class SyncWorker\n  include Sidekiq::Worker\n  sidekiq_options 'queue' => :critical\n  def perform(id)\n  end\nend\n",
      'app/workers/base_worker.rb': 'class BaseWorker\n  include Sidekiq::Job\n  def run\n    perform\n  end\nend\n',
    });
    const result = await extractRailsJobs({ root, exclude: [] });
    expect(result.entries.map((entry) => [entry.name, entry.channel, entry.runtime, entry.extractionMethod])).toEqual([
      ['SyncWorker', 'critical', 'sidekiq', 'ast'],
    ]);
  });
});

describe('jobs that inherit perform from an application base class', () => {
  // discourse: `Jobs::Base` includes Sidekiq::Worker and defines perform; ~400
  // jobs subclass it (directly or through Jobs::Scheduled) in files that never
  // mention Sidekiq.
  it('lists the subclasses, skips the intermediate base, and keeps the base that defines perform', async () => {
    const root = await repo({
      'app/jobs/base.rb':
        'module Jobs\n  class Base\n    include Sidekiq::Worker\n    def perform(*args)\n      execute(*args)\n    end\n  end\n' +
        '  class Scheduled < Base\n  end\nend\n',
      'app/jobs/regular/send_email.rb': 'module Jobs\n  class SendEmail < ::Jobs::Base\n    sidekiq_options queue: "low"\n    def execute(args); end\n  end\nend\n',
      'app/jobs/scheduled/cleanup.rb': 'module Jobs\n  class Cleanup < Jobs::Scheduled\n    def execute(args); end\n  end\nend\n',
      'app/models/user.rb': 'class User < ApplicationRecord\nend\n',
    });
    const result = await extractRailsJobs({ root, exclude: [] });
    expect(result.entries.map((entry) => [entry.name, entry.channel, entry.handler])).toEqual([
      ['Jobs::Base', undefined, { file: 'app/jobs/base.rb', line: 4 }],
      ['Jobs::Cleanup', undefined, undefined],
      ['Jobs::SendEmail', 'low', undefined],
    ]);
    const base = result.gaps.find((gap) => gap.kind === 'rails-job-base-not-listed');
    expect(base?.message).toContain('Jobs::Scheduled');
  });

  it('reads jobs kept in an engine or plugin jobs directory', async () => {
    const root = await repo({
      'plugins/events/jobs/regular/remind.rb': 'class RemindJob < ApplicationJob\n  def perform; end\nend\n',
    });
    const result = await extractRailsJobs({ root, exclude: [] });
    expect(result.entries.map((entry) => entry.name)).toEqual(['RemindJob']);
  });
});

describe('whenever on the syntax tree', () => {
  it('reads parenthesised and brace forms', () => {
    const parsed = parseWheneverSchedule(
      'config/schedule.rb',
      "set :output, 'log/cron.log'\nevery(1.hour) { runner 'Feed.refresh' }\nevery :sunday, at: '12pm' do\n  rake(\"backup\")\n  command some_command\nend\n",
    );
    expect(parsed.entries.map((entry) => [entry.name, entry.schedule, entry.source.line])).toEqual([
      ['Feed.refresh', 'every 1.hour', 2],
      ['backup', "every :sunday, at: '12pm'", 4],
    ]);
    expect(parsed.gaps.map((gap) => [gap.kind, gap.source?.line])).toEqual([['whenever-task-unresolved', 5]]);
  });
});

describe('Solid Queue recurring.yml', () => {
  const file = 'config/recurring.yml';

  it('reads the production group with schedules verbatim and queues', () => {
    const parsed = parseSolidQueueRecurring(
      file,
      [
        'default: &default',
        '  queue: background',
        'production:',
        '  cleanup:',
        '    <<: *default',
        '    class: CleanupJob',
        '    schedule: every hour',
        '  digest:',
        '    command: "Digest.deliver_all"',
        '    schedule: "0 7 * * *"',
        '  broken:',
        '    class: BrokenJob',
        'development:',
        '  local_only:',
        '    class: LocalJob',
        '    schedule: every minute',
      ].join('\n'),
    );
    expect(parsed.entries.map((entry) => [entry.name, entry.kind, entry.schedule, entry.channel, entry.runtime])).toEqual([
      ['cleanup', 'scheduled-task', 'every hour', 'background', 'solid-queue'],
      ['digest', 'cron', '0 7 * * *', undefined, 'solid-queue'],
    ]);
    expect(parsed.gaps.map((gap) => gap.kind)).toEqual(['solid-queue-task-unread']);
  });

  it('reads every group when there is no production group, naming repeats by environment', () => {
    const parsed = parseSolidQueueRecurring(
      file,
      'development:\n  ping:\n    class: PingJob\n    schedule: every minute\nstaging:\n  ping:\n    class: PingJob\n    schedule: every hour\n',
    );
    expect(parsed.entries.map((entry) => entry.name)).toEqual(['ping (development)', 'ping (staging)']);
  });

  it('reads a file whose top level is tasks, and reports an ERB template', () => {
    expect(parseSolidQueueRecurring(file, 'ping:\n  class: PingJob\n  schedule: every minute\n').entries.map((entry) => entry.name)).toEqual(['ping']);
    expect(parseSolidQueueRecurring(file, 'production:\n  a:\n    class: A\n    schedule: <%= ENV["S"] %>\n').gaps.map((gap) => gap.kind)).toEqual([
      'rails-schedule-file-templated',
    ]);
  });

  it('is found by the Rails jobs reader', async () => {
    const root = await repo({ 'config/recurring.yml': 'production:\n  ping:\n    class: PingJob\n    schedule: every minute\n' });
    const result = await extractRailsJobs({ root, exclude: [] });
    expect(result.entries.map((entry) => entry.id)).toEqual(['job:solid-queue:ping']);
  });
});

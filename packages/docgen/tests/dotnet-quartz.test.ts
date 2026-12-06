import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { extractDotnetJobs, parseDotnetJobs } from '../src/extract/jobs/dotnet-jobs.js';
import type { DotnetJobsResult } from '../src/extract/jobs/dotnet-jobs.js';
import { loadGrammar } from '../src/parse/tree-sitter.js';

const created: string[] = [];
beforeAll(() => loadGrammar('c_sharp'));
afterAll(async () => {
  await Promise.all(created.map((root) => fs.rm(root, { recursive: true, force: true })));
});

async function repository(files: Record<string, string>): Promise<DotnetJobsResult> {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'docgen-quartz-'));
  created.push(root);
  for (const [file, text] of Object.entries(files)) {
    await fs.mkdir(path.dirname(path.join(root, file)), { recursive: true });
    await fs.writeFile(path.join(root, file), text, 'utf8');
  }
  return extractDotnetJobs({ root, exclude: [] });
}

const JOB = (name: string): string =>
  `using Quartz;\npublic class ${name} : IJob\n{\n    public Task Execute(IJobExecutionContext context) => Task.CompletedTask;\n}\n`;
const summary = (result: DotnetJobsResult): readonly string[] =>
  result.entries.map((entry) => `${entry.runtime} ${entry.kind} ${entry.name} ${entry.schedule ?? '-'}`);

describe('Quartz.NET triggers', () => {
  it('links a ScheduleJob<T> trigger in another file to the job class', async () => {
    const result = await repository({
      'Jobs/InvoiceJob.cs': JOB('InvoiceJob'),
      'Program.cs':
        'builder.Services.AddQuartz(q =>\n{\n' +
        '    q.ScheduleJob<InvoiceJob>(trigger => trigger.WithIdentity("invoices").WithCronSchedule("0 0 2 * * ?"));\n' +
        '});\n',
    });
    expect(summary(result)).toEqual(['quartz cron InvoiceJob 0 0 2 * * ?']);
    expect(result.entries[0]?.source).toEqual({ file: 'Jobs/InvoiceJob.cs', line: 2 });
    expect(result.entries.every((entry) => entry.extractionMethod === 'ast' && entry.certainty === 'high')).toBe(true);
    expect(result.gaps.map((gap) => gap.kind)).not.toContain('quartz-schedule-not-linked');
  });

  it('links AddJob<T> and AddTrigger through a shared job key', async () => {
    const result = await repository({
      'Jobs/CleanupJob.cs': JOB('CleanupJob'),
      'Program.cs':
        'services.AddQuartz(q =>\n{\n' +
        '    var jobKey = new JobKey("cleanup");\n' +
        '    q.AddJob<CleanupJob>(opts => opts.WithIdentity(jobKey));\n' +
        '    q.AddTrigger(opts => opts.ForJob(jobKey).WithIdentity("cleanup-trigger").WithCronSchedule(Schedules.Nightly));\n' +
        '});\n' +
        'static class Schedules { public const string Nightly = "0 30 1 * * ?"; }\n',
    });
    expect(summary(result)).toEqual(['quartz cron CleanupJob 0 30 1 * * ?']);
  });

  it('links JobBuilder identities to a trigger ForJob, with a simple schedule as written', () => {
    const result = parseDotnetJobs(
      'Scheduler.cs',
      JOB('ReportJob') +
        'public static class Setup {\n  public static async Task Run(IScheduler scheduler) {\n' +
        '    var job = JobBuilder.Create<ReportJob>().WithIdentity("report", "group1").Build();\n' +
        '    var trigger = TriggerBuilder.Create().ForJob("report").StartNow()\n' +
        '      .WithSimpleSchedule(x => x.WithIntervalInSeconds(10).RepeatForever()).Build();\n' +
        '    await scheduler.ScheduleJob(trigger);\n  }\n}\n',
    );
    expect(summary(result)).toEqual(['quartz scheduled-task ReportJob WithIntervalInSeconds(10).RepeatForever()']);
  });

  it('links ScheduleJob(job, trigger) through the variables passed to it', () => {
    const result = parseDotnetJobs(
      'Scheduler.cs',
      JOB('SyncJob') +
        'public static class Setup {\n  public static async Task Run(IScheduler scheduler) {\n' +
        '    IJobDetail job = JobBuilder.Create(typeof(SyncJob)).Build();\n' +
        '    ITrigger trigger = TriggerBuilder.Create().WithSchedule(CronScheduleBuilder.CronSchedule("0 */5 * * * ?")).Build();\n' +
        '    await scheduler.ScheduleJob(job, trigger);\n  }\n}\n',
    );
    expect(summary(result)).toEqual(['quartz cron SyncJob 0 */5 * * * ?']);
  });

  // bitwarden/server: jobs derive from an abstract `BaseJob : IJob` in another
  // project, and each hosted service pairs `typeof(Job)` with a trigger variable
  // or with the job's own static `GetTrigger()`.
  it('links (typeof(T), trigger) pairs and finds jobs that derive from a Quartz base in another file', async () => {
    const result = await repository({
      'src/Core/Jobs/BaseJob.cs': 'using Quartz;\npublic abstract class BaseJob : IJob { public Task Execute(IJobExecutionContext c) => Task.CompletedTask; }\n',
      'src/Admin/Jobs/DeleteSendsJob.cs': 'public class DeleteSendsJob : BaseJob { }\n',
      'src/Admin/Jobs/AliveJob.cs': 'public class AliveJob : BaseJob { }\n',
      'src/Billing/Jobs/AliveJob.cs':
        'public class AliveJob : BaseJob {\n  public static ITrigger GetTrigger() =>\n' +
        '    TriggerBuilder.Create().WithIdentity("billing-alive").WithCronSchedule("0 0 * * * ?").Build();\n}\n',
      'src/Admin/Jobs/JobsHostedService.cs':
        'public class JobsHostedService : BaseJobsHostedService {\n  public override async Task StartAsync(CancellationToken t) {\n' +
        '    var everyFiveMinutes = TriggerBuilder.Create().WithIdentity("five").WithCronSchedule("0 */5 * * * ?").Build();\n' +
        '    var hourly = TriggerBuilder.Create().WithIdentity("hourly").WithCronSchedule("0 0 * * * ?").Build();\n' +
        '    Jobs = new List<Tuple<Type, ITrigger>> {\n' +
        '      new Tuple<Type, ITrigger>(typeof(DeleteSendsJob), everyFiveMinutes),\n' +
        '      new Tuple<Type, ITrigger>(typeof(AliveJob), hourly),\n    };\n  }\n}\n',
      'src/Billing/Jobs/JobsHostedService.cs':
        'public class BillingJobsHostedService : BaseJobsHostedService {\n  void Add() { Jobs = new() { new(typeof(AliveJob), AliveJob.GetTrigger()) }; }\n}\n',
    });
    expect(result.entries.map((entry) => `${entry.name} ${entry.schedule ?? '-'} ${entry.source.file}`)).toEqual([
      'AliveJob 0 0 * * * ? src/Admin/Jobs/AliveJob.cs',
      'AliveJob 0 0 * * * ? src/Billing/Jobs/AliveJob.cs',
      'DeleteSendsJob 0 */5 * * * ? src/Admin/Jobs/DeleteSendsJob.cs',
    ]);
    expect(result.gaps.map((gap) => gap.kind)).toEqual([]);
  });

  it('lists one entry per trigger when a job has several', () => {
    const result = parseDotnetJobs(
      'Program.cs',
      JOB('PingJob') +
        'class Setup { void Configure(IServiceCollectionQuartzConfigurator q) {\n' +
        '  q.ScheduleJob<PingJob>(t => t.WithIdentity("fast").WithCronSchedule("0 * * * * ?"));\n' +
        '  q.ScheduleJob<PingJob>(t => t.WithIdentity("slow").WithCronSchedule("0 0 * * * ?"));\n} }\n',
    );
    expect(result.entries.map((entry) => `${entry.id} ${entry.schedule ?? '-'}`)).toEqual([
      'job:quartz:PingJob:fast 0 * * * * ?',
      'job:quartz:PingJob:slow 0 0 * * * ?',
    ]);
  });

  it('reports a schedule or a job it cannot read instead of guessing', () => {
    const result = parseDotnetJobs(
      'Program.cs',
      JOB('ExportJob') +
        'class Setup { void Configure(IServiceCollectionQuartzConfigurator q, IConfiguration config) {\n' +
        '  q.ScheduleJob<ExportJob>(t => t.WithCronSchedule(config["Export:Cron"]));\n' +
        '  q.AddTrigger(t => t.ForJob(KeyFor()).WithCronSchedule("0 0 3 * * ?"));\n} }\n',
    );
    expect(summary(result)).toEqual(['quartz scheduled-task ExportJob -']);
    expect(result.gaps.map((gap) => gap.kind).sort()).toEqual(['quartz-schedule-unresolved', 'quartz-trigger-job-unresolved']);
  });
});

describe('Hangfire overloads and receivers on the syntax tree', () => {
  it('takes the cron after the job expression, also behind a queue argument or by name', () => {
    const result = parseDotnetJobs(
      'Jobs.cs',
      'public class Jobs {\n  private readonly IRecurringJobManager _manager;\n  void Register() {\n' +
        '    RecurringJob.AddOrUpdate("queued", "critical", () => X.Run(), Cron.Hourly());\n' +
        '    this._manager.AddOrUpdate("named", () => X.Run(), cronExpression: "*/10 * * * *");\n' +
        '  }\n}\n',
    );
    expect(result.entries.map((entry) => `${entry.name} | ${entry.schedule ?? '-'}`)).toEqual([
      'named | */10 * * * *',
      'queued | Cron.Hourly',
    ]);
  });

  it('reports a jobs file that does not parse completely', () => {
    const result = parseDotnetJobs(
      'Workers.cs',
      'public class Poller : BackgroundService {\n  protected override Task ExecuteAsync(CancellationToken t) { return ( }\n}\n',
    );
    expect(result.gaps.find((gap) => gap.kind === 'source-syntax-error')?.extractor).toBe('jobs');
    expect(result.entries.map((entry) => entry.name)).toEqual(['Poller']);
  });
});

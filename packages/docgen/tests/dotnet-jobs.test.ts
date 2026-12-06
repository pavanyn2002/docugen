import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { extractDotnetJobs, parseDotnetJobs } from '../src/extract/jobs/dotnet-jobs.js';
import { loadGrammar } from '../src/parse/tree-sitter.js';

const created: string[] = [];

beforeAll(() => loadGrammar('c_sharp'));

afterAll(async () => {
  await Promise.all(created.map((root) => fs.rm(root, { recursive: true, force: true })));
});

const HOSTED = `
using Microsoft.Extensions.Hosting;

public class OutboxPublisher : BackgroundService
{
    protected override Task ExecuteAsync(CancellationToken stoppingToken) => Task.CompletedTask;
}

public abstract class PollingService : BackgroundService { }

public class Warmup : IHostedService
{
    public Task StartAsync(CancellationToken ct) => Task.CompletedTask;
    public Task StopAsync(CancellationToken ct) => Task.CompletedTask;
}

// public class Retired : BackgroundService { }
public class NotAJob : SomethingElse { }
`;

const HANGFIRE = `
using Hangfire;

public static class Jobs
{
    public static void Register(IRecurringJobManager manager)
    {
        RecurringJob.AddOrUpdate("nightly-report", () => Reports.Run(), Cron.Daily);
        RecurringJob.AddOrUpdate<Cleaner>("cleanup", x => x.Sweep(), "0 */6 * * *");
        manager.AddOrUpdate("sync", () => Sync.Run(), Cron.MinuteInterval(15));
        RecurringJob.AddOrUpdate(jobId, () => Other.Run(), Cron.Hourly);
        RecurringJob.AddOrUpdate("from-config", () => Other.Run(), configuration["Cron"]);
        // RecurringJob.AddOrUpdate("commented", () => X.Run(), Cron.Daily);
        cache.AddOrUpdate("not-hangfire", 1, (k, v) => v);
    }
}
`;

const QUARTZ = `
using Quartz;

[DisallowConcurrentExecution]
public class InvoiceJob : IJob
{
    public Task Execute(IJobExecutionContext context) => Task.CompletedTask;
}
`;

describe('.NET background jobs', () => {
  it('lists hosted services as workers, skipping abstract bases and comments', () => {
    const result = parseDotnetJobs('Workers.cs', HOSTED);

    expect(result.entries.map((entry) => `${entry.kind} ${entry.name} ${entry.runtime}`)).toEqual([
      'worker OutboxPublisher dotnet-hosted-service',
      'worker Warmup dotnet-hosted-service',
    ]);
    expect(result.entries[0]?.source).toEqual({ file: 'Workers.cs', line: 4 });
    expect(result.entries.every((entry) => entry.extractionMethod === 'ast' && entry.certainty === 'high')).toBe(true);
  });

  it('reads Hangfire recurring jobs with their schedules as written', () => {
    const result = parseDotnetJobs('Jobs.cs', HANGFIRE);

    expect(result.entries.map((entry) => `${entry.name} | ${entry.schedule ?? '-'}`)).toEqual([
      'cleanup | 0 */6 * * *',
      'from-config | -',
      'nightly-report | Cron.Daily',
      'sync | Cron.MinuteInterval(15)',
    ]);
    expect(result.entries.every((entry) => entry.kind === 'cron' && entry.runtime === 'hangfire')).toBe(true);
  });

  it('reports a computed job id or schedule instead of guessing', () => {
    const kinds = parseDotnetJobs('Jobs.cs', HANGFIRE).gaps.map((gap) => gap.kind);

    expect(kinds).toContain('hangfire-job-id-unresolved');
    expect(kinds).toContain('hangfire-schedule-unresolved');
  });

  it('never reads an unrelated AddOrUpdate as a job', () => {
    const result = parseDotnetJobs('Jobs.cs', HANGFIRE);
    expect(result.entries.some((entry) => entry.name === 'not-hangfire' || entry.name === 'commented')).toBe(false);
  });

  it('lists Quartz jobs and says their trigger is configured elsewhere', () => {
    const result = parseDotnetJobs('InvoiceJob.cs', QUARTZ);

    expect(result.entries.map((entry) => `${entry.kind} ${entry.name} ${entry.runtime}`)).toEqual([
      'scheduled-task InvoiceJob quartz',
    ]);
    expect(result.entries[0]?.schedule).toBeUndefined();
    expect(result.gaps.map((gap) => gap.kind)).toContain('quartz-schedule-not-linked');
  });

  // A project that declares `global using Hangfire;` once has no `using` in the
  // files that register jobs. The call shape is what proves the job.
  it('reads Hangfire and Quartz jobs in a file with no using directive', () => {
    const result = parseDotnetJobs(
      'Jobs/NoUsing.cs',
      'public static class Registrar {\n' +
        '    public static void Register() {\n' +
        '        RecurringJob.AddOrUpdate("global-using-job", () => X(), "*/5 * * * *");\n' +
        '    }\n' +
        '}\n' +
        'public class QJ : IJob {\n' +
        '    public Task Execute(IJobExecutionContext context) => Task.CompletedTask;\n' +
        '}\n',
    );
    expect(result.entries.map((entry) => `${entry.runtime} ${entry.name} ${entry.schedule ?? '-'}`)).toEqual([
      'hangfire global-using-job */5 * * * *',
      'quartz QJ -',
    ]);
  });

  it('does not read an unrelated IJob interface as a Quartz job', () => {
    const result = parseDotnetJobs(
      'Jobs/Own.cs',
      'public interface IJob { void Run(); }\npublic class Cleanup : IJob { public void Run() { } }\n',
    );
    expect(result.entries).toEqual([]);
  });

  it('does not read a concurrent dictionary AddOrUpdate as a Hangfire job', () => {
    const result = parseDotnetJobs(
      'Cache.cs',
      'public class Cache { void Put() { _items.AddOrUpdate("key", 1, (k, v) => v + 1); } }\n',
    );
    expect(result.entries).toEqual([]);
  });

  it('lists a hosted service that derives from an abstract base in another file', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'docgen-dotnet-jobs-'));
    created.push(root);
    await fs.mkdir(path.join(root, 'src'), { recursive: true });
    await fs.writeFile(
      path.join(root, 'src', 'PollingBase.cs'),
      'public abstract class PollingBase : BackgroundService { }\n',
      'utf8',
    );
    await fs.writeFile(
      path.join(root, 'src', 'Middle.cs'),
      'public abstract class TimedPolling : PollingBase { }\n',
      'utf8',
    );
    await fs.writeFile(
      path.join(root, 'src', 'Workers.cs'),
      'public class OrderPoller : TimedPolling { }\npublic class Plain : SomethingElse { }\n',
      'utf8',
    );

    const result = await extractDotnetJobs({ root, exclude: [] });
    expect(result.entries.map((entry) => `${entry.runtime} ${entry.name}`)).toEqual([
      'dotnet-hosted-service OrderPoller',
    ]);
  });

  it('skips test projects when reading a repository', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'docgen-dotnet-jobs-'));
    created.push(root);
    await fs.mkdir(path.join(root, 'src'), { recursive: true });
    await fs.mkdir(path.join(root, 'App.Tests'), { recursive: true });
    await fs.writeFile(path.join(root, 'src', 'Workers.cs'), HOSTED, 'utf8');
    await fs.writeFile(path.join(root, 'App.Tests', 'FakeWorker.cs'), 'public class Fake : BackgroundService { }', 'utf8');

    const result = await extractDotnetJobs({ root, exclude: [] });
    expect(result.entries.map((entry) => entry.name)).toEqual(['OutboxPublisher', 'Warmup']);
  });
});

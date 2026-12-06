import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { extractGoJobs, parseGoJobs } from '../src/extract/jobs/go-jobs.js';
import { loadGrammar } from '../src/parse/tree-sitter.js';

beforeAll(() => loadGrammar('go'));

const summary = (source: string) => {
  const result = parseGoJobs('worker/cron.go', source);
  return {
    jobs: result.entries.map((entry) => [entry.name, entry.kind, entry.schedule, entry.runtime]),
    gaps: result.gaps.map((gap) => [gap.kind, gap.source?.line]),
  };
};

describe('robfig/cron', () => {
  it('reads AddFunc and AddJob specs verbatim, with the handler', () => {
    const source = [
      'package worker',
      'import "github.com/robfig/cron/v3"',
      'const nightly = "0 3 * * *"',
      'func cleanup() {}',
      'func Start() {',
      '\tc := cron.New(cron.WithSeconds())',
      '\tc.AddFunc("0 */5 * * * *", cleanup)',
      '\tc.AddJob(nightly, reportJob{})',
      '\tc.AddFunc("@hourly", func() {})',
      '\tc.AddFunc("@every 1h30m", cleanup)',
      '\tc.Schedule(cron.Every(5*time.Minute), reportJob{})',
      '}',
    ].join('\n');
    const result = parseGoJobs('worker/cron.go', source);
    expect(result.entries.map((entry) => [entry.name, entry.kind, entry.schedule])).toEqual([
      ['cleanup', 'cron', '0 */5 * * * *'],
      ['cron.go:8', 'cron', '0 3 * * *'],
      ['cron.go:9', 'cron', '@hourly'],
      ['cleanup', 'scheduled-task', '@every 1h30m'],
      ['cron.go:11', 'scheduled-task', '@every 5 * time.Minute'],
    ]);
    expect(result.entries[0]).toMatchObject({
      id: 'job:robfig-cron:cleanup',
      source: { file: 'worker/cron.go', line: 7 },
      handler: { file: 'worker/cron.go', line: 4 },
      extractionMethod: 'ast',
      certainty: 'high',
      runtime: 'robfig-cron',
    });
    expect(result.gaps).toEqual([]);
  });

  it('reports a schedule that comes from configuration instead of guessing it', () => {
    const { jobs, gaps } = summary(
      'package worker\nimport "github.com/robfig/cron"\nfunc Start(cfg Config) {\n\tc := cron.New()\n\tc.AddFunc(cfg.Spec, run)\n}\n',
    );
    expect(jobs).toEqual([]);
    expect(gaps).toEqual([['go-cron-schedule-unresolved', 5]]);
  });

  it('ignores AddFunc in a file that does not import a scheduler', () => {
    expect(summary('package m\nfunc f() { registry.AddFunc("x", g) }\n')).toEqual({ jobs: [], gaps: [] });
  });
});

describe('go-co-op/gocron', () => {
  it('reads v2 job definitions and task names', () => {
    const source = [
      'package jobs',
      'import "github.com/go-co-op/gocron/v2"',
      'func Run(s gocron.Scheduler) {',
      '\ts.NewJob(gocron.CronJob("*/10 * * * *", false), gocron.NewTask(sync))',
      '\ts.NewJob(gocron.DurationJob(time.Hour), gocron.NewTask(purge, 10), gocron.WithName("purge-expired"))',
      '\ts.NewJob(gocron.DailyJob(1, gocron.NewAtTimes(gocron.NewAtTime(10, 30, 0))), gocron.NewTask(report))',
      '\ts.NewJob(gocron.CronJob(task.Schedule(), true), gocron.NewTask(task.Run))',
      '}',
    ].join('\n');
    const { jobs, gaps } = summary(source);
    expect(jobs).toEqual([
      ['sync', 'cron', '*/10 * * * *', 'gocron'],
      ['purge-expired', 'scheduled-task', 'DurationJob(time.Hour)', 'gocron'],
      ['report', 'scheduled-task', 'DailyJob(1, gocron.NewAtTimes(gocron.NewAtTime(10, 30, 0)))', 'gocron'],
    ]);
    expect(gaps).toEqual([['go-cron-schedule-unresolved', 7]]);
  });

  it('reads v1 builder chains as written', () => {
    const source = [
      'package jobs',
      'import "github.com/go-co-op/gocron"',
      'func Run(s *gocron.Scheduler) {',
      '\ts.Every(1).Day().At("10:30").Do(backup)',
      '\ts.Cron("0 1 * * *").Tag("rotate").Do(rotate, logger)',
      '\ts.Every(interval).Minutes().Do(poll)',
      '}',
    ].join('\n');
    const { jobs, gaps } = summary(source);
    expect(jobs).toEqual([
      ['backup', 'scheduled-task', 'Every(1).Day().At("10:30")', 'gocron'],
      ['rotate', 'cron', '0 1 * * *', 'gocron'],
    ]);
    expect(gaps).toEqual([['go-cron-schedule-unresolved', 6]]);
  });
});

describe('extractGoJobs', () => {
  const roots: string[] = [];
  afterAll(async () => Promise.all(roots.map((root) => fs.rm(root, { recursive: true, force: true }))));

  it('reads application files and skips tests and vendored code', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'docgen-go-jobs-'));
    roots.push(root);
    const source = 'package m\nimport "github.com/robfig/cron/v3"\nfunc S(c *cron.Cron) { c.AddFunc("0 0 * * *", tick) }\n';
    for (const file of ['cmd/main.go', 'cmd/main_test.go', 'vendor/x/main.go']) {
      await fs.mkdir(path.dirname(path.join(root, file)), { recursive: true });
      await fs.writeFile(path.join(root, file), source, 'utf8');
    }
    const result = await extractGoJobs({ root, exclude: [] });
    expect(result.entries.map((entry) => entry.source.file)).toEqual(['cmd/main.go']);
  });
});

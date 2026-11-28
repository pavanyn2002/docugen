import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { extractPythonJobs, parseCeleryJobs } from '../src/extract/jobs/python-jobs.js';
import { parseApschedulerJobs } from '../src/extract/jobs/python-queue-jobs.js';
import { jobsExtractor } from '../src/extract/jobs/index.js';
import { loadConfig } from '../src/config/load.js';
import { createLogger } from '../src/util/logger.js';
import type { JobEntry, JobsResult } from '../src/types/entries.js';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures', 'python-jobs-app');
const result = await extractPythonJobs({ root: ROOT, exclude: [] });
const byName = (name: string): JobEntry | undefined => result.entries.find((entry) => entry.name === name);

describe('Celery', () => {
  it('names a task by its module path when no name is given', () => {
    expect(byName('app.tasks.send_welcome')).toMatchObject({
      kind: 'queue-consumer',
      runtime: 'celery',
      source: { file: 'app/tasks.py', line: 8 },
    });
  });

  it('uses an explicit task name and literal queue', () => {
    expect(byName('billing.charge')).toMatchObject({ kind: 'queue-consumer', channel: 'payments', runtime: 'celery' });
  });

  it('reads a decorator whose arguments span lines', () => {
    expect(byName('app.tasks.rebuild_index')).toBeDefined();
  });

  it('ignores a commented-out task', () => {
    expect(byName('app.tasks.retired')).toBeUndefined();
  });

  it('renders a crontab() beat entry as a five-field cron expression', () => {
    expect(byName('nightly-report (app.tasks.rebuild_index)')).toMatchObject({
      kind: 'scheduled-task',
      schedule: '0 */3 * * *',
      runtime: 'celery-beat',
    });
  });

  it('renders numeric and timedelta schedules as intervals', () => {
    expect(byName('heartbeat (app.tasks.send_welcome)')?.schedule).toBe('every 30s');
    expect(byName('sweep (billing.charge)')?.schedule).toBe('every 5m');
  });

  it('omits a beat entry whose schedule is computed, and says so', () => {
    expect(byName('dynamic (billing.charge)')).toBeUndefined();
    expect(
      result.gaps.some((gap) => gap.kind === 'celery-schedule-unresolved' && gap.message.includes('dynamic')),
    ).toBe(true);
  });

  it('reads Django CELERY_BEAT_SCHEDULE', () => {
    expect(byName('weekly-digest (app.tasks.send_welcome)')?.schedule).toBe('30 7 * * 1');
  });

  it('reads add_periodic_task', () => {
    expect(byName('ping every 10 (send_welcome)')).toMatchObject({ schedule: 'every 10s', runtime: 'celery-beat' });
  });
});

describe('RQ', () => {
  it('records a function enqueued by reference, on its queue', () => {
    expect(byName('build_report')).toMatchObject({ kind: 'queue-consumer', channel: 'emails', runtime: 'rq' });
  });

  it('records a function enqueued by dotted path', () => {
    expect(byName('app.mailers.send_digest')).toMatchObject({ channel: 'emails', runtime: 'rq' });
  });

  it('reads the @job decorator', () => {
    expect(byName('app.queues.resize_image')).toMatchObject({ channel: 'low', runtime: 'rq' });
  });

  it('reports a computed enqueue target instead of guessing', () => {
    const gap = result.gaps.find((entry) => entry.kind === 'rq-enqueue-target-unresolved');
    expect(gap?.source).toMatchObject({ file: 'app/queues.py', line: 18 });
    expect(gap?.message).toContain('emails');
  });
});

describe('APScheduler', () => {
  it('reads scheduled_job cron and interval triggers', () => {
    expect(byName('app.scheduler.purge_sessions')).toMatchObject({
      kind: 'cron',
      schedule: '0 3 * * *',
      runtime: 'apscheduler',
    });
    expect(byName('poll-inbox')).toMatchObject({ kind: 'scheduled-task', schedule: 'every 5m' });
  });

  it('reads add_job with keyword and CronTrigger forms', () => {
    expect(result.entries.find((entry) => entry.schedule === '0 5 * * mon-fri')?.name).toBe('app.scheduler.tidy');
    expect(byName('tidy-nightly')?.schedule).toBe('15 2 * * *');
  });

  it('reports a computed trigger', () => {
    expect(result.gaps.some((gap) => gap.kind === 'apscheduler-schedule-unresolved')).toBe(true);
  });
});

describe('jobs extractor with Python sources', () => {
  it('includes Python jobs and names their runtimes', async () => {
    const config = await loadConfig({ root: ROOT });
    const logger = createLogger({
      level: 'silent',
      stderr: { write: () => true } as unknown as NodeJS.WritableStream,
      stdout: { write: () => true } as unknown as NodeJS.WritableStream,
    });
    const full = (await jobsExtractor.run({ root: config.root, config, logger })) as JobsResult;

    expect(full.applicable).toBe(true);
    expect(full.detected).toEqual(expect.arrayContaining(['apscheduler', 'celery', 'celery-beat', 'rq']));
    expect(new Set(full.entries.map((entry) => entry.id)).size).toBe(full.entries.length);
  });
});

// ── review findings ──────────────────────────────────────────────────────────

const source = (file: string, lines: readonly string[]): { file: string; code: string } => ({
  file,
  code: lines.join('\n'),
});

describe('APScheduler cron defaults', () => {
  const schedules = (lines: readonly string[]): readonly (string | undefined)[] =>
    parseApschedulerJobs(source('app/jobs.py', ['from apscheduler.schedulers.background import BackgroundScheduler', ...lines]))
      .entries.map((entry) => entry.schedule);

  // APScheduler sets every field less significant than the last one given to
  // its minimum. `hour=5` is once a day at 05:00, not every minute of that hour.
  it('fills fields below the least significant one given with their minimum', () => {
    expect(schedules(["sched.add_job(tidy, 'cron', hour=5)"])).toEqual(['0 5 * * *']);
    expect(schedules(["sched.add_job(tidy, 'cron', month=6)"])).toEqual(['0 0 1 6 *']);
    expect(schedules(["sched.add_job(tidy, 'cron', day_of_week='mon-fri')"])).toEqual(['0 0 * * mon-fri']);
    expect(schedules(["sched.add_job(tidy, 'cron', day_of_week='mon-fri', hour=5)"])).toEqual(['0 5 * * mon-fri']);
    expect(schedules(["sched.add_job(tidy, 'cron', minute='*/15')"])).toEqual(['*/15 * * * *']);
    expect(schedules(["sched.add_job(tidy, 'cron', hour=3, minute=30)"])).toEqual(['30 3 * * *']);
  });

  // APScheduler counts weekdays from Monday = 0; five-field cron from Sunday = 0.
  it('converts a numeric day_of_week to cron numbering', () => {
    expect(schedules(["sched.add_job(weekly, 'cron', day_of_week=0, hour=3, minute=0)"])).toEqual(['0 3 * * 1']);
    expect(schedules(["sched.add_job(weekly, 'cron', day_of_week=6, hour=3)"])).toEqual(['0 3 * * 0']);
  });

  it('reports a numeric weekday range or step instead of converting it loosely', () => {
    const parsed = parseApschedulerJobs(
      source('app/jobs.py', [
        'from apscheduler.schedulers.background import BackgroundScheduler',
        "sched.add_job(weekly, 'cron', day_of_week='0-4', hour=3)",
      ]),
    );
    expect(parsed.entries).toEqual([]);
    expect(parsed.gaps.map((gap) => gap.kind)).toEqual(['apscheduler-schedule-unresolved']);
  });

  it('reports a cron trigger that names no field', () => {
    const parsed = parseApschedulerJobs(
      source('app/jobs.py', ['import apscheduler', "sched.add_job(tick, 'cron')"]),
    );
    expect(parsed.entries).toEqual([]);
    expect(parsed.gaps.map((gap) => gap.kind)).toEqual(['apscheduler-schedule-unresolved']);
  });
});

describe('Celery crontab keeps its own rules', () => {
  // crontab() leaves an omitted field as `*` and counts weekdays from Sunday = 0.
  it('does not apply the APScheduler defaults or weekday shift', () => {
    const parsed = parseCeleryJobs(
      source('proj/celery.py', [
        'from celery import Celery',
        'from celery.schedules import crontab',
        "app = Celery('proj')",
        'app.conf.beat_schedule = {',
        "    'hourly-window': {'task': 'proj.tasks.a', 'schedule': crontab(hour=5)},",
        "    'sunday': {'task': 'proj.tasks.b', 'schedule': crontab(minute=0, hour=3, day_of_week=0)},",
        '}',
      ]),
    );
    expect(parsed.entries.map((entry) => entry.schedule)).toEqual(['* 5 * * *', '0 3 * * 0']);
  });
});

describe('Celery task decorators are told apart from other @task decorators', () => {
  it('ignores an Invoke tasks file that merely mentions celery', () => {
    const parsed = parseCeleryJobs(
      source('tasks.py', [
        'from invoke import task',
        '',
        '@task',
        'def celery(c):',
        '    c.run("celery -A app worker")',
        '',
        '@task',
        'def lint(c):',
        '    c.run("ruff .")',
      ]),
    );
    expect(parsed.entries).toEqual([]);
  });

  it('ignores @x.task on a receiver that is not a Celery app', () => {
    const parsed = parseCeleryJobs(
      source('flows.py', [
        'import prefect',
        '# migrated from celery',
        '@prefect.task',
        'def extract():',
        '    pass',
        '',
        '@dag.task',
        'def load():',
        '    pass',
      ]),
    );
    expect(parsed.entries).toEqual([]);
  });

  it('accepts task imported from celery, shared_task, and an app built by a factory', () => {
    const parsed = parseCeleryJobs(
      source('app/work.py', [
        'from celery import shared_task, task',
        'from app.factory import make_celery',
        'celery = make_celery(flask_app)',
        '',
        '@task',
        'def legacy():',
        '    pass',
        '',
        '@shared_task',
        'def shared():',
        '    pass',
        '',
        '@celery.task',
        'def via_factory():',
        '    pass',
      ]),
    );
    expect(parsed.entries.map((entry) => entry.name)).toEqual([
      'app.work.legacy',
      'app.work.shared',
      'app.work.via_factory',
    ]);
  });

  it('accepts an app imported from the module that creates it', async () => {
    const all = await extractPythonJobs({ root: ROOT, exclude: [] });
    expect(all.entries.map((entry) => entry.name)).toContain('app.reports.nightly_report');
  });
});

describe('Celery task names derived from the file path', () => {
  // Celery names a task by its import path. Under a src/ layout that path does
  // not include `src`, and in general the repository path only approximates it.
  it('drops a leading src/ and says the name is derived', () => {
    const parsed = parseCeleryJobs(
      source('src/app/jobs.py', [
        'from celery import shared_task',
        '',
        '@shared_task',
        'def send_email():',
        '    pass',
        '',
        "@shared_task(name='explicit.name')",
        'def other():',
        '    pass',
      ]),
    );
    expect(parsed.entries.map((entry) => entry.name)).toEqual(['app.jobs.send_email', 'explicit.name']);
    const gap = parsed.gaps.find((item) => item.kind === 'celery-task-name-derived');
    expect(gap?.message).toContain('app.jobs.send_email');
    expect(gap?.message).not.toContain('explicit.name');
  });

  it('records one summary gap for the whole repository', () => {
    expect(result.gaps.filter((gap) => gap.kind === 'celery-task-name-derived')).toHaveLength(1);
  });
});

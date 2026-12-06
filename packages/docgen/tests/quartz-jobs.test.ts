import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { extractSpringJobs, parseSpringJobs } from '../src/extract/jobs/spring-jobs.js';
import { loadJvmGrammars } from '../src/extract/jvm-tree.js';

beforeAll(() => loadJvmGrammars());

describe('Spring jobs from the Kotlin syntax tree', () => {
  it('reads @Scheduled and listeners on Kotlin functions, with escaped placeholders', () => {
    const result = parseSpringJobs(
      'Jobs.kt',
      `@Component
class Jobs {
    @Scheduled(cron = "0 15 * * * *")
    fun hourly() {}

    @Scheduled(fixedDelayString = "\\\${jobs.delay}")
    fun configured() {}

    @KafkaListener(topics = ["orders", Topics.AUDIT], groupId = "billing")
    fun onOrder(payload: String) {}
}`,
    );

    expect(result.entries.find((entry) => entry.name === 'Jobs.hourly')).toMatchObject({ kind: 'cron', schedule: '0 15 * * * *', extractionMethod: 'ast', certainty: 'high' });
    expect(result.entries.find((entry) => entry.name === 'Jobs.configured')?.schedule).toBe('${jobs.delay}');
    expect(result.entries.find((entry) => entry.name === 'orders')).toMatchObject({ channel: 'orders', runtime: 'spring-kafka' });
    expect(result.gaps.map((gap) => gap.kind)).toContain('spring-listener-destination-unresolved');
  });

  it("reads Quarkus' @Scheduled(every) and {config} placeholders", () => {
    const result = parseSpringJobs(
      'TaskBean.java',
      `import io.quarkus.scheduler.Scheduled;
class TaskBean {
    @Scheduled(every = "10s", identity = "task-job") void tick() {}
    @Scheduled(cron = "{cron.expr}") void configured() {}
}`,
    );

    expect(result.entries.find((entry) => entry.name === 'TaskBean.tick')).toMatchObject({ schedule: 'every 10s', runtime: 'quarkus-scheduler', kind: 'scheduled-task' });
    expect(result.entries.find((entry) => entry.name === 'TaskBean.configured')?.schedule).toBe('{cron.expr}');
    expect(result.gaps.map((gap) => gap.kind)).toEqual(['spring-schedule-from-property']);
  });

  it('resolves a destination given as a constant of the same file', () => {
    const result = parseSpringJobs(
      'Listeners.java',
      `class Listeners {
          static final String QUEUE = "emails";
          @RabbitListener(queues = QUEUE) void onEmail(String body) {}
      }`,
    );

    expect(result.entries.map((entry) => entry.name)).toEqual(['emails']);
  });
});

describe('Quartz jobs', () => {
  it('binds a cron trigger to its job by identity and by variable', () => {
    const result = parseSpringJobs(
      'Scheduler.java',
      `import org.quartz.*;
class ReportJob implements Job { public void execute(JobExecutionContext c) {} }
class CleanupJob implements Job { public void execute(JobExecutionContext c) {} }
class Setup {
    void start(Scheduler scheduler) throws Exception {
        JobDetail report = JobBuilder.newJob(ReportJob.class).withIdentity("report", "g").build();
        Trigger nightly = TriggerBuilder.newTrigger().withIdentity("nightly")
            .withSchedule(CronScheduleBuilder.cronSchedule("0 0 2 * * ?")).forJob("report").build();
        JobDetail cleanup = JobBuilder.newJob(CleanupJob.class).build();
        Trigger often = TriggerBuilder.newTrigger()
            .withSchedule(SimpleScheduleBuilder.simpleSchedule().withIntervalInMinutes(15).repeatForever()).build();
        scheduler.scheduleJob(cleanup, often);
    }
}`,
    );

    expect(result.entries.find((entry) => entry.name === 'report')).toMatchObject({
      kind: 'cron',
      schedule: '0 0 2 * * ?',
      runtime: 'quartz',
      handler: { file: 'Scheduler.java', line: 2 },
    });
    expect(result.entries.find((entry) => entry.name === 'CleanupJob')).toMatchObject({ kind: 'scheduled-task', schedule: 'every 15m' });
    expect(result.gaps).toEqual([]);
  });

  it('binds a trigger bean to a job bean, in Kotlin', () => {
    const result = parseSpringJobs(
      'QuartzConfig.kt',
      `import org.quartz.JobBuilder
import org.quartz.TriggerBuilder
import org.quartz.CronScheduleBuilder
import org.springframework.scheduling.quartz.QuartzJobBean

class SyncJob : QuartzJobBean() {
    override fun executeInternal(context: JobExecutionContext) {}
}

@Configuration
class QuartzConfig {
    @Bean
    fun syncJobDetail(): JobDetail = JobBuilder.newJob(SyncJob::class.java).withIdentity("sync").storeDurably().build()

    @Bean
    fun syncTrigger(syncJobDetail: JobDetail): Trigger = TriggerBuilder.newTrigger().forJob(syncJobDetail)
        .withSchedule(CronScheduleBuilder.cronSchedule("0 */5 * * * ?")).build()
}`,
    );

    expect(result.entries).toEqual([
      expect.objectContaining({ name: 'sync', kind: 'cron', schedule: '0 */5 * * * ?', handler: { file: 'QuartzConfig.kt', line: 6 } }),
    ]);
  });

  it('reports a job with no trigger, an unbound trigger and a non-literal schedule', () => {
    const result = parseSpringJobs(
      'Jobs.java',
      `import org.quartz.Job;
public class OrphanJob implements Job { public void execute(JobExecutionContext c) {} }
abstract class BaseJob implements Job {}
class Setup {
    Trigger t(String cron) {
        return TriggerBuilder.newTrigger().withSchedule(CronScheduleBuilder.cronSchedule(cron)).forJob(somewhere).build();
    }
}`,
    );

    expect(result.entries).toEqual([expect.objectContaining({ name: 'OrphanJob', kind: 'scheduled-task' })]);
    expect(result.gaps.map((gap) => gap.kind).sort()).toEqual(['quartz-trigger-not-found', 'quartz-trigger-unbound']);
  });
});

describe('Spring jobs provider', () => {
  let root = '';
  afterAll(async () => {
    if (root !== '') await fs.rm(root, { recursive: true, force: true });
  });

  it('binds Quartz across files and reports a file that does not parse', async () => {
    root = await fs.mkdtemp(path.join(os.tmpdir(), 'docgen-quartz-'));
    const dir = path.join(root, 'src/main/java/app');
    await fs.mkdir(dir, { recursive: true });
    await fs.writeFile(path.join(dir, 'MailJob.java'), 'package app;\nimport org.quartz.*;\npublic class MailJob implements Job {\n  public void execute(JobExecutionContext c) {}\n}\n');
    await fs.writeFile(
      path.join(dir, 'Config.java'),
      'package app;\nimport org.quartz.*;\nclass Config {\n  @Bean JobDetail mail() { return JobBuilder.newJob(MailJob.class).build(); }\n' +
        '  @Bean Trigger mailTrigger() { return TriggerBuilder.newTrigger().forJob(mail()).withSchedule(CronScheduleBuilder.cronSchedule("0 0 * * * ?")).build(); }\n}\n',
    );
    await fs.writeFile(path.join(dir, 'Broken.java'), 'package app;\nclass Broken {\n  @Scheduled(fixedRate = 10) void tick() {}\n  void x( {\n}\n');

    const result = await extractSpringJobs({ root, exclude: [] });

    expect(result.entries.find((entry) => entry.name === 'MailJob')).toMatchObject({
      schedule: '0 0 * * * ?',
      handler: { file: 'src/main/java/app/MailJob.java', line: 3 },
    });
    expect(result.gaps.find((gap) => gap.kind === 'source-syntax-error')?.source?.file).toBe('src/main/java/app/Broken.java');
  });
});

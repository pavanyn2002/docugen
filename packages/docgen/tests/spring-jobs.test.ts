import { describe, expect, it } from 'vitest';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { extractSpringJobs, parseSpringJobs } from '../src/extract/jobs/spring-jobs.js';
import { loadJvmGrammars } from '../src/extract/jvm-tree.js';

const FIXTURE = path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures', 'spring-app');

const SOURCE = `
package com.example.jobs;

@Component
public class ReportJobs {

    @Scheduled(cron = "0 0 * * * *")
    public void hourly() {}

    // @Scheduled(fixedRate = 1000)
    public void retired() {}

    @Scheduled(fixedRate = 5000)
    @Transactional(readOnly = true)
    public void poll() {}

    @Scheduled(fixedDelay = 30, timeUnit = TimeUnit.SECONDS)
    void sweep() {}

    @Scheduled(cron = "\${reports.cron}")
    public void configured() {}

    @Scheduled(cron = Schedules.NIGHTLY)
    public void constant() {}

    @KafkaListener(topics = {"orders.created", "orders.cancelled"}, groupId = "billing")
    public void onOrder(String payload) {}

    @RabbitListener(queues = "emails")
    public void onEmail(Message message) {}

    @JmsListener(destination = "\${app.queue}")
    public void onJms(String body) {}

    @SqsListener("thumbnails")
    public void onThumb(String body) {}
}
`;

// parseSpringJobs reads the syntax tree synchronously, so the grammars are loaded first.
await loadJvmGrammars();
const parsed = parseSpringJobs('src/main/java/com/example/jobs/ReportJobs.java', SOURCE);
const byName = (name: string) => parsed.entries.find((entry) => entry.name === name);

describe('Spring scheduled methods', () => {
  it('reads a cron expression as written, six fields and all', () => {
    expect(byName('ReportJobs.hourly')).toMatchObject({
      kind: 'cron',
      schedule: '0 0 * * * *',
      runtime: 'spring-scheduled',
      source: { line: 7 },
    });
  });

  it('ignores a commented-out annotation', () => {
    expect(byName('ReportJobs.retired')).toBeUndefined();
  });

  it('reads fixedRate past other annotations, in milliseconds by default', () => {
    expect(byName('ReportJobs.poll')).toMatchObject({ kind: 'scheduled-task', schedule: 'every 5000ms' });
  });

  it('honours timeUnit', () => {
    expect(byName('ReportJobs.sweep')?.schedule).toBe('every 30s');
  });

  it('keeps a property placeholder as the trigger and flags it', () => {
    expect(byName('ReportJobs.configured')?.schedule).toBe('${reports.cron}');
    expect(parsed.gaps.some((gap) => gap.kind === 'spring-schedule-from-property')).toBe(true);
  });

  it('lists a job whose trigger is a constant without inventing a schedule', () => {
    expect(byName('ReportJobs.constant')).toBeDefined();
    expect(byName('ReportJobs.constant')?.schedule).toBeUndefined();
    expect(parsed.gaps.some((gap) => gap.kind === 'spring-schedule-unresolved')).toBe(true);
  });
});

describe('Spring message listeners', () => {
  it('lists one consumer per Kafka topic', () => {
    expect(byName('orders.created')).toMatchObject({
      kind: 'queue-consumer',
      channel: 'orders.created',
      runtime: 'spring-kafka',
    });
    expect(byName('orders.cancelled')).toBeDefined();
  });

  it('reads RabbitMQ, JMS and SQS listeners', () => {
    expect(byName('emails')?.runtime).toBe('spring-amqp');
    expect(byName('thumbnails')?.runtime).toBe('spring-sqs');
    expect(byName('${app.queue}')?.runtime).toBe('spring-jms');
    expect(parsed.gaps.some((gap) => gap.kind === 'spring-listener-destination-from-property')).toBe(true);
  });
});

describe('Spring jobs review regressions', () => {
  it('lists one entry per schedule inside @Schedules and for repeated @Scheduled', () => {
    const result = parseSpringJobs(
      'Jobs.java',
      `class Jobs {
          @Schedules({
              @Scheduled(cron = "0 0 6 * * *"),
              @Scheduled(cron = "0 0 18 * * *")
          })
          void twiceDaily() {}

          @Scheduled(fixedRate = 1000)
          @Scheduled(cron = "0 30 * * * *")
          void repeated() {}
      }`,
    );

    const schedules = (name: string) =>
      result.entries.filter((entry) => entry.name === name).map((entry) => entry.schedule);
    expect(schedules('Jobs.twiceDaily')).toEqual(['0 0 6 * * *', '0 0 18 * * *']);
    expect(schedules('Jobs.repeated')).toEqual(['every 1000ms', '0 30 * * * *']);
    expect(new Set(result.entries.map((entry) => entry.id)).size).toBe(result.entries.length);
  });

  it('lists a class-level listener that dispatches to handler methods', () => {
    const result = parseSpringJobs(
      'OrderEvents.java',
      `@Component
       @KafkaListener(topics = "orders", groupId = "audit")
       class OrderEvents {
           @KafkaHandler
           void created(OrderCreated event) {}

           @KafkaHandler
           void cancelled(OrderCancelled event) {}
       }`,
    );

    expect(result.entries).toHaveLength(1);
    expect(result.entries[0]).toMatchObject({ name: 'orders', kind: 'queue-consumer', runtime: 'spring-kafka' });
  });

  it('gives two consumer groups on one topic distinct ids', () => {
    const result = parseSpringJobs(
      'Listeners.java',
      `class Listeners {
          @KafkaListener(topics = "orders", groupId = "billing")
          void bill(String payload) {}

          @KafkaListener(topics = "orders", groupId = "shipping")
          void ship(String payload) {}

          @RabbitListener(queues = "emails")
          void first(String body) {}

          @RabbitListener(queues = "emails")
          void second(String body) {}
      }`,
    );

    expect(result.entries).toHaveLength(4);
    expect(new Set(result.entries.map((entry) => entry.id)).size).toBe(4);
  });

  it('does not document jobs declared in test sources', async () => {
    const result = await extractSpringJobs({ root: FIXTURE, exclude: [] });

    expect(result.entries).toEqual([]);
  });
});

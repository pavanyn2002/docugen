import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { loadGrammar } from '../src/parse/tree-sitter.js';
import { extractSymfonyJobs, parseSymfonyJobs, readMessengerRouting } from '../src/extract/jobs/symfony-jobs.js';

beforeAll(() => loadGrammar('php'));

const php = (body: string): string =>
  '<?php\nnamespace App\\MessageHandler;\nuse App\\Message\\SendEmail;\nuse App\\Message\\Resize;\n' +
  'use Symfony\\Component\\Messenger\\Attribute\\AsMessageHandler;\nuse Symfony\\Component\\Scheduler\\Attribute\\AsCronTask;\n' +
  'use Symfony\\Component\\Scheduler\\Attribute\\AsPeriodicTask;\nuse Symfony\\Component\\Scheduler\\RecurringMessage;\n' +
  body;

const summary = (result: ReturnType<typeof parseSymfonyJobs>) =>
  result.entries.map((entry) => [entry.name, entry.kind, entry.channel ?? entry.schedule, entry.runtime]);

describe('Symfony Messenger handlers', () => {
  it('reads class and method handlers, the message from the parameter or handles:, and the transport', () => {
    const routing = readMessengerRouting(
      "framework:\n  messenger:\n    transports:\n      async: '%env(X)%'\n    routing:\n      'App\\Message\\SendEmail': async\n      App\\Message\\Other: [async, slow]\n",
    );
    expect([...routing]).toEqual([
      ['App\\Message\\SendEmail', ['async']],
      ['App\\Message\\Other', ['async', 'slow']],
    ]);
    const result = parseSymfonyJobs(
      'src/MessageHandler/Handlers.php',
      php(`#[AsMessageHandler]
final class SendEmailHandler { public function __invoke(SendEmail $message): void {} }

#[AsMessageHandler(fromTransport: 'images', handles: Resize::class, method: 'run')]
final class ResizeHandler { public function run($message): void {} }

final class Several {
    #[AsMessageHandler]
    public function onOther(\\App\\Message\\Other $message): void {}
    #[AsMessageHandler]
    public function onUnrouted(\\App\\Message\\Local $message): void {}
}`),
      routing,
    );
    expect(summary(result)).toEqual([
      ['SendEmailHandler', 'queue-consumer', 'async', 'symfony-messenger'],
      ['ResizeHandler::run', 'queue-consumer', 'images', 'symfony-messenger'],
      ['Several::onOther', 'queue-consumer', 'async, slow', 'symfony-messenger'],
      ['Several::onUnrouted', 'queue-consumer', 'Local', 'symfony-messenger'],
    ]);
    expect(result.entries.every((entry) => entry.extractionMethod === 'ast' && entry.certainty === 'high')).toBe(true);
    expect(result.entries[0]?.handler).toEqual({ file: 'src/MessageHandler/Handlers.php', line: 10 });
  });

  it('reads the older MessageHandlerInterface and reports handlers it cannot read', () => {
    const result = parseSymfonyJobs(
      'src/H.php',
      php(`final class Legacy implements \\Symfony\\Component\\Messenger\\Handler\\MessageHandlerInterface { public function __invoke(SendEmail $m) {} }
#[AsMessageHandler]
final class Untyped { public function __invoke($message) {} }
final class Subscriber implements MessageSubscriberInterface { public static function getHandledMessages(): iterable { yield SendEmail::class; } }`),
    );
    expect(summary(result)).toEqual([['Legacy', 'queue-consumer', 'SendEmail', 'symfony-messenger']]);
    expect(result.gaps.map((gap) => gap.kind)).toEqual(['symfony-message-handler-unresolved', 'symfony-message-subscriber-not-read']);
  });
});

describe('Symfony Scheduler tasks', () => {
  it('reads AsCronTask, AsPeriodicTask and RecurringMessage as written', () => {
    const result = parseSymfonyJobs(
      'src/Schedule.php',
      php(`#[AsCronTask('0 3 * * *')]
final class NightlyCleanup { public function __invoke(): void {} }

final class Reports {
    #[AsPeriodicTask(frequency: '1 day', from: '04:00')]
    public function daily(): void {}
    #[AsPeriodicTask(3600)]
    public function hourly(): void {}
    #[AsCronTask($expression)]
    public function computed(): void {}
}

final class MainSchedule {
    public function getSchedule(): Schedule {
        return (new Schedule())->add(
            RecurringMessage::cron('*/5 * * * *', new SendEmail()),
            RecurringMessage::every('2 hours', new Resize(1)),
            RecurringMessage::trigger($trigger, new SendEmail()),
        );
    }
}`),
    );
    expect(summary(result)).toEqual([
      ['NightlyCleanup', 'cron', '0 3 * * *', 'symfony-scheduler'],
      ['Reports::daily', 'scheduled-task', 'every 1 day', 'symfony-scheduler'],
      ['Reports::hourly', 'scheduled-task', 'every 3600 seconds', 'symfony-scheduler'],
      ['SendEmail', 'cron', '*/5 * * * *', 'symfony-scheduler'],
      ['Resize', 'scheduled-task', 'every 2 hours', 'symfony-scheduler'],
    ]);
    expect(result.gaps.map((gap) => gap.kind)).toEqual(['symfony-schedule-unresolved', 'symfony-schedule-unresolved']);
  });
});

describe('Symfony jobs from a repository', () => {
  const created: string[] = [];
  afterAll(async () => {
    await Promise.all(created.map((root) => fs.rm(root, { recursive: true, force: true })));
  });

  it('applies messenger.yaml routing, skips tests and vendor, and reports unparseable files', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'docgen-symfony-jobs-'));
    created.push(root);
    const files: Record<string, string> = {
      'composer.json': '{"require": {"symfony/messenger": "^7.0"}}',
      'config/packages/messenger.yaml': "framework:\n  messenger:\n    routing:\n      '*': async\n",
      'src/MessageHandler/A.php': php('#[AsMessageHandler]\nclass A { public function __invoke(SendEmail $m) {} }'),
      'src/MessageHandler/Broken.php': php('#[AsMessageHandler]\nclass Broken { public function __invoke(SendEmail $m) {'),
      'tests/MessageHandler/T.php': php('#[AsMessageHandler]\nclass T { public function __invoke(SendEmail $m) {} }'),
      'vendor/x/V.php': php('#[AsMessageHandler]\nclass V { public function __invoke(SendEmail $m) {} }'),
    };
    for (const [relative, contents] of Object.entries(files)) {
      await fs.mkdir(path.dirname(path.join(root, relative)), { recursive: true });
      await fs.writeFile(path.join(root, relative), contents, 'utf8');
    }
    const result = await extractSymfonyJobs({ root, exclude: [] });
    // The unterminated class may or may not survive tree-sitter's recovery; the gap says it may be missing.
    expect(result.entries.map((entry) => [entry.name, entry.channel])).toContainEqual(['A', 'async']);
    expect(result.entries.map((entry) => entry.name)).not.toContain('T');
    expect(result.entries.map((entry) => entry.name)).not.toContain('V');
    expect(result.gaps.map((gap) => gap.kind)).toEqual(['source-syntax-error']);
  });
});

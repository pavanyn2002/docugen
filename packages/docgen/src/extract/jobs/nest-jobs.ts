import fg from '../../util/glob.js';
import path from 'node:path';
import type { Gap } from '../../types/core.js';
import type { JobEntry } from '../../types/entries.js';
import { toPosix } from '../../util/paths.js';
import { compareStrings } from '../../util/sort.js';
import { readRepoText } from '../../util/repo-files.js';
import { getProperty, literalString, positionOf, ts, walk } from '../../util/ts-ast.js';
import { staticEvaluation, staticString } from '../endpoints/nest.js';
import { JS_TEST_SOURCE_GLOBS } from '../test-sources.js';

/**
 * Background work a NestJS application declares with decorators:
 * `@Processor('queue')` classes (`@nestjs/bullmq`, `@nestjs/bull`), and
 * `@Cron`, `@Interval` and `@Timeout` methods (`@nestjs/schedule`).
 *
 * Queue names usually live in an enum or a constant of another module, so they
 * are followed there. A trigger that cannot be read is reported, not guessed.
 */
export async function extractNestJobs(args: { root: string; exclude: readonly string[] }): Promise<{
  readonly entries: readonly JobEntry[];
  readonly gaps: readonly Gap[];
}> {
  const files = (
    await fg(['**/*.{ts,js,mjs}'], { cwd: args.root, ignore: [...args.exclude, ...JS_TEST_SOURCE_GLOBS], onlyFiles: true })
  ).map(toPosix).sort(compareStrings);
  const entries: JobEntry[] = [];
  const gaps: Gap[] = [];
  let evaluation: Awaited<ReturnType<typeof staticEvaluation>> | undefined;

  for (const file of files) {
    let contents: string;
    try {
      contents = await readRepoText(path.join(args.root, file));
    } catch {
      continue;
    }
    if (!/@nestjs\/(?:bullmq|bull|schedule)['"]/.test(contents) || !/@(?:Processor|Cron|Interval|Timeout)\s*\(/.test(contents)) continue;
    evaluation ??= await staticEvaluation(args.root, files);
    const module = await evaluation.loadModule(file);
    if (module === undefined) continue;

    const found: { readonly name: string; readonly from: string; readonly call: ts.CallExpression; readonly node: ts.ClassDeclaration | ts.MethodDeclaration }[] = [];
    walk(module.source, (node) => {
      if (!ts.isClassDeclaration(node) && !ts.isMethodDeclaration(node)) return;
      for (const { expression } of ts.getDecorators(node) ?? []) {
        if (!ts.isCallExpression(expression) || !ts.isIdentifier(expression.expression)) continue;
        const imported = module.bindings.imports.get(expression.expression.text);
        if (imported !== undefined) found.push({ name: imported.importedName, from: imported.specifier, call: expression, node });
      }
    });

    for (const { name, from, call, node } of found) {
      const text = async (expression: ts.Expression | undefined): Promise<string | undefined> =>
        expression === undefined ? undefined : staticString(module, expression, evaluation as NonNullable<typeof evaluation>);
      const handler = positionOf(module.source, node.name ?? node, file);
      const base = { source: positionOf(module.source, call, file), extractionMethod: 'ast', certainty: 'high', handler } as const;
      const [first, second] = call.arguments;
      const unresolved = (what: string, expression: ts.Expression | undefined): void => {
        gaps.push({
          extractor: 'jobs',
          kind: 'nest-job-trigger-unresolved',
          message:
            `@${name}(${(expression?.getText(module.source) ?? '').slice(0, 60)}) declares a ${what} that could not be read ` +
            'statically. The job exists but it is not listed.',
          source: base.source,
        });
      };

      if (name === 'Processor' && /^@nestjs\/bull(?:mq)?$/.test(from)) {
        const expression = first !== undefined && ts.isObjectLiteralExpression(first) ? getProperty(first, 'name') : first;
        const queue = await text(expression);
        if (queue === undefined) unresolved('queue name', expression);
        else entries.push({ ...base, id: `job:worker:${queue}`, name: queue, kind: 'queue-consumer', channel: queue, runtime: from.slice('@nestjs/'.length) });
        continue;
      }
      if (from !== '@nestjs/schedule' || !ts.isMethodDeclaration(node)) continue;
      const className = ts.isClassLike(node.parent) ? node.parent.name?.text : undefined;
      const method = `${className === undefined ? '' : `${className}.`}${node.name.getText(module.source)}`;
      const job = { ...base, runtime: 'nestjs-schedule' };

      if (name === 'Cron') {
        // `CronExpression.EVERY_HOUR` is an enum of the library, and says what it is.
        const schedule = first !== undefined && /^CronExpression\.\w+$/.test(first.getText(module.source))
          ? first.getText(module.source)
          : await text(first);
        const named = second !== undefined && ts.isObjectLiteralExpression(second) ? literalString(getProperty(second, 'name')) : undefined;
        if (schedule === undefined) unresolved('schedule', first);
        else entries.push({ ...job, id: `job:cron:${method}`, name: named ?? method, kind: 'cron', schedule });
      } else if (name === 'Interval' || name === 'Timeout') {
        const duration = second ?? first;
        const milliseconds = duration === undefined ? undefined : product(duration);
        const named = second === undefined ? undefined : await text(first);
        if (milliseconds === undefined) unresolved(name === 'Interval' ? 'interval' : 'delay', duration);
        else entries.push({
          ...job, id: `job:scheduled:${method}`, name: named ?? method, kind: 'scheduled-task',
          schedule: name === 'Interval' ? `every ${milliseconds} ms` : `once, ${milliseconds} ms after start`,
        });
      }
    }
  }
  return { entries, gaps };
}

/** A number, or a product of numbers as durations are usually written: `24 * 60 * 60 * 1000`. */
function product(expression: ts.Expression): number | undefined {
  if (ts.isParenthesizedExpression(expression)) return product(expression.expression);
  if (ts.isNumericLiteral(expression)) return Number(expression.text);
  if (!ts.isBinaryExpression(expression) || expression.operatorToken.kind !== ts.SyntaxKind.AsteriskToken) return undefined;
  const left = product(expression.left);
  const right = product(expression.right);
  return left === undefined || right === undefined ? undefined : left * right;
}

import fs from 'node:fs/promises';
import path from 'node:path';
import { loadConfig } from '../config/load.js';
import { compareTraffic, parseTraffic } from '../drift/traffic.js';
import { runExtraction } from '../pipeline.js';
import { projectRenderResults } from '../render/projection.js';
import type { EndpointsResult } from '../types/entries.js';
import { colors } from '../util/colors.js';
import { DocgenError } from '../util/errors.js';
import type { Logger } from '../util/logger.js';

export interface TrafficCommandOptions {
  readonly cwd: string;
  readonly configFile?: string;
  /** An access log, a HAR file, or `METHOD /path` lines. */
  readonly file: string;
  /** A prefix the traffic carries that the code does not (`/api` added by a gateway). */
  readonly basePath?: string;
  readonly failOnUnknown?: boolean;
  readonly limit?: number;
  readonly json?: boolean;
  readonly logger: Logger;
}

/**
 * `docgen traffic <file>`: which requests in real traffic hit a route the code
 * declares, which hit nothing docgen knows about, and which declared routes
 * this traffic never reached. Reads only the file it is given.
 */
export async function runTrafficCommand(options: TrafficCommandOptions): Promise<void> {
  let text: string;
  const file = path.resolve(options.cwd, options.file);
  try {
    text = await fs.readFile(file, 'utf8');
  } catch (cause) {
    throw new DocgenError({
      code: 'traffic-unreadable',
      message: `Cannot read traffic file ${file}.`,
      remedy: 'Pass an access log, a HAR export, or a file of `METHOD /path` lines.',
      file,
      cause,
    });
  }
  const traffic = parseTraffic(text);
  if (traffic.requests.length === 0) {
    throw new DocgenError({
      code: 'traffic-empty',
      message: `No HTTP requests were found in ${file} (${traffic.skippedLines} line(s) not recognised).`,
      remedy: 'Use the combined or common access-log format, a HAR file, or lines such as `GET /orders/12`.',
      file,
    });
  }
  const config = await loadConfig({ root: options.cwd, ...(options.configFile === undefined ? {} : { configFile: options.configFile }) });
  const run = await runExtraction({ config, logger: options.logger, only: ['endpoints'] });
  const endpoints = projectRenderResults(run.graph, run.results).get('endpoints') as EndpointsResult | undefined;
  const comparison = compareTraffic(endpoints?.entries ?? [], traffic, {
    ...(options.basePath === undefined ? {} : { basePath: options.basePath }),
  });
  const limit = options.limit ?? 30;

  if (options.json === true) {
    options.logger.output(JSON.stringify({ ok: !(options.failOnUnknown === true && comparison.unknown.length > 0), ...comparison }, null, 2));
  } else {
    const c = colors();
    options.logger.heading('docgen traffic');
    options.logger.info(`  requests   ${comparison.requests}${comparison.skippedLines > 0 ? c.dim(` (${comparison.skippedLines} line(s) skipped)`) : ''}`);
    options.logger.info(`  declared   ${comparison.declared} HTTP route(s), ${comparison.matched} reached by this traffic`);
    options.logger.heading(`Seen in traffic, not in the code (${comparison.unknown.length})`);
    if (comparison.unknown.length === 0) options.logger.info(`  ${c.green('none')}`);
    for (const route of comparison.unknown.slice(0, limit)) {
      options.logger.info(`  ${c.red(route.method.padEnd(7))} ${route.path} ${c.dim(`×${route.count}`)}`);
    }
    if (comparison.unknown.length > limit) options.logger.info(`  ${c.dim(`… and ${comparison.unknown.length - limit} more (use --json)`)}`);
    options.logger.heading(`In the code, not seen in this traffic (${comparison.unexercised.length})`);
    for (const route of comparison.unexercised.slice(0, limit)) {
      options.logger.info(`  ${route.method.padEnd(7)} ${route.path} ${c.dim(`${route.file}${route.line === undefined ? '' : `:${route.line}`}`)}`);
    }
    if (comparison.unexercised.length > limit) options.logger.info(`  ${c.dim(`… and ${comparison.unexercised.length - limit} more (use --json)`)}`);
    options.logger.info(`\n  ${c.dim('A route seen in traffic but not in the code is served by something docgen did not read: a runtime registration, a gateway, an unsupported framework, or an old deployment.')}`);
  }

  if (options.failOnUnknown === true && comparison.unknown.length > 0) {
    throw new DocgenError({
      code: 'traffic-unknown-routes',
      message: `${comparison.unknown.length} route(s) in traffic are not declared in the code.`,
      remedy: 'Find what serves them (see the list above). If a gateway adds a prefix, pass it with --base.',
    });
  }
}

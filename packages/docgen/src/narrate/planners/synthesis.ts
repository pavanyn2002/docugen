import { clusterModules, moduleGraph } from '../../render/module-clusters.js';
import { clusterName } from '../../render/module-graph.js';
import type { DepsResult } from '../../types/entries.js';
import { toPosix } from '../../util/paths.js';
import { compareStrings } from '../../util/sort.js';
import type { EvidenceRequest, PlanContext, UnitSpec } from '../types.js';
import { findFiles, unitSlug } from './shared.js';
import { planFlowUnits } from './synthesis-flows.js';
import { planSecurityUnit } from './synthesis-security.js';
import {
  capEvidence,
  factBlock,
  findComposeFiles,
  findDockerfiles,
  findEntrypoints,
  findManifests,
  findReadmes,
  isCodeFile,
  joinFacts,
  maxFilesPerUnit,
  routerFiles,
  stackLines,
  whole,
  workspaceLines,
} from './synthesis-shared.js';

/**
 * The cross-cutting pages: overview, architecture, flows, security, setup and
 * deployment.
 *
 * Each is a fixed list of sections. Fixed, because a section a model may invent
 * is a heading with nothing behind it; and each `about` says what the section
 * must establish and, where the honest answer is intent, to ask instead.
 */
export async function planSynthesisUnits(context: PlanContext): Promise<readonly UnitSpec[]> {
  const units = [
    await planOverview(context),
    await planArchitecture(context),
    ...planFlowUnits(context),
    await planSecurityUnit(context),
    await planSetup(context),
    await planDeployment(context),
  ];
  return units.filter((unit): unit is UnitSpec => unit !== undefined && unit.evidence.length > 0);
}

async function planOverview(context: PlanContext): Promise<UnitSpec | undefined> {
  const routes = context.bundle.routes?.entries ?? [];
  const endpoints = context.bundle.endpoints?.entries ?? [];

  // The screens nearest the root are the product's front door.
  const screenFiles = [...routes]
    .filter((route) => route.kind === 'page')
    .sort((a, b) => a.path.split('/').length - b.path.split('/').length || compareStrings(a.path, b.path))
    .slice(0, 3)
    .map((route) => toPosix((route.component ?? route.source).file));

  const evidence: EvidenceRequest[] = [
    ...whole(await findReadmes(context)),
    ...whole(await findManifests(context)),
    ...whole(screenFiles),
    // Several routers, as the architecture page gets. One file made the overview describe one
    // endpoint group and ask about the rest, which the extracted facts already list.
    ...whole(routerFiles(endpoints, 3)),
  ];

  const groups = context.surfaces.filter((surface) => surface.kind === 'endpoint-group').map((surface) => surface.title);
  const screens = context.surfaces.filter((surface) => surface.kind === 'screen').map((surface) => surface.title);

  return {
    id: 'overview',
    slug: unitSlug('overview'),
    page: 'overview',
    title: 'Product overview',
    order: 0,
    task:
      'Introduce this codebase to someone who has never seen it: what the product is, what can be ' +
      'done with it, and which parts it is made of. Use the README and manifests for what the ' +
      'authors say it is, and the code for what it does. Do not guess a purpose from names.',
    sections: [
      {
        id: 'what-it-is',
        heading: 'What it is',
        about:
          'What the product is and who uses it, only where a README, manifest description or the code ' +
          'says so. If none of them says who the users are or what problem it solves, leave this out ' +
          'and raise an unknown asking.',
      },
      {
        id: 'main-capabilities',
        heading: 'Main capabilities',
        about:
          'The main things a user or API client can do, one claim each, each tied to the screen, ' +
          'endpoint or handler in the excerpts that provides it.',
      },
      {
        id: 'parts',
        heading: 'Parts of the system',
        about:
          'The deployable parts or workspaces listed in the facts and what each one is, from its ' +
          'manifest, README or entry file. A part whose role the excerpts do not show is an unknown.',
      },
    ],
    facts: joinFacts([
      factBlock('Detected stack', stackLines(context)),
      factBlock('Workspaces', workspaceLines(context)),
      factBlock('Counts from static analysis', [
        `- Screens and routes: ${routes.length}`,
        `- API endpoints: ${endpoints.length}`,
        `- Tables and collections: ${context.bundle.schema?.entries.length ?? 0}`,
        `- Background jobs: ${context.bundle.jobs?.entries.length ?? 0}`,
      ]),
      factBlock('Endpoint groups', listed(groups, 40)),
      factBlock('Screens', listed(screens, 40)),
    ]),
    evidence: capEvidence(evidence, maxFilesPerUnit(context)),
  };
}

async function planArchitecture(context: PlanContext): Promise<UnitSpec | undefined> {
  const endpoints = context.bundle.endpoints?.entries ?? [];
  const jobs = context.bundle.jobs?.entries ?? [];

  const dataFiles = await findFiles(
    context,
    [
      '**/prisma/schema.prisma',
      '**/database.*',
      '**/db.*',
      '**/data-source.*',
      '**/ormconfig.*',
      '**/knexfile.*',
      '**/drizzle.config.*',
    ],
    { limit: 30, deep: 8 },
  );
  const dataEvidence: EvidenceRequest[] = dataFiles
    .filter((file) => isCodeFile(file) || /\.(?:prisma|json|ya?ml|toml)$/.test(file))
    .slice(0, 3)
    // A Prisma schema is mostly models, which the data model page covers; its
    // head holds the datasource, which is what architecture needs.
    .map((file) => (file.endsWith('.prisma') ? { file, lines: [1] } : { file }));

  // Workflow files schedule CI, not application work.
  const jobFiles = [...new Set(jobs.map((job) => toPosix((job.handler ?? job.source).file)))]
    .filter((file) => !file.startsWith('.github/'))
    .sort(compareStrings)
    .slice(0, 2);

  const evidence: EvidenceRequest[] = [
    ...whole(await findEntrypoints(context)),
    ...whole(routerFiles(endpoints, 3)),
    ...dataEvidence,
    ...whole(await findComposeFiles(context)),
    ...whole(jobFiles),
  ];

  const technologies = context.run.stack.technologies;
  const stores = technologies.filter((tech) => tech.category === 'datastore' || tech.category === 'orm');
  const runtimes = [...new Set(jobs.map((job) => job.runtime).filter((value): value is string => value !== undefined))];

  return {
    id: 'architecture',
    slug: unitSlug('architecture'),
    page: 'architecture',
    title: 'Architecture',
    order: 0,
    task:
      'Explain how this system is put together at runtime, from the entry files, routing, data ' +
      'access and infrastructure definitions shown. Describe what the code does; why it was ' +
      'structured this way is not in the code and must be asked, not stated.',
    sections: [
      {
        id: 'components',
        heading: 'Components',
        about:
          'The runtime components (applications, services, workers) and what each is responsible ' +
          'for, as shown by its entry file, compose definition or manifest.',
      },
      {
        id: 'request-path',
        heading: 'How a request is handled',
        about:
          'How a request travels in this codebase: the entrypoint that starts the server, how routes ' +
          'are registered, how a handler is reached, and how it gets to a data store. One claim per ' +
          'hop, each cited to the line that makes the hop.',
      },
      {
        id: 'data-stores',
        heading: 'Data stores',
        about:
          'Which databases, caches or object stores are connected to, by which component, and through ' +
          'which library or connection code. Only stores whose connection is visible.',
      },
      {
        id: 'external-services',
        heading: 'External services',
        about:
          'Third-party services or APIs the code calls (payments, email, auth providers, cloud ' +
          'SDKs), where the call or client setup is visible in the excerpts.',
      },
      {
        id: 'background-work',
        heading: 'Background work',
        about:
          'How asynchronous work is triggered and processed: queues, schedulers or workers set up in ' +
          'the excerpts, and what enqueues or consumes. Omit if none is shown.',
      },
    ],
    facts: joinFacts([
      factBlock('Workspaces', workspaceLines(context)),
      factBlock('Detected stack', stackLines(context)),
      factBlock(
        'Data stores and ORMs detected',
        stores.map((tech) => `- ${tech.name}`),
      ),
      factBlock(
        'Job runtimes detected',
        runtimes.sort(compareStrings).map((runtime) => `- ${runtime}`),
      ),
      moduleSummary(context.run.results.get('deps') as DepsResult | undefined),
    ]),
    evidence: capEvidence(evidence, maxFilesPerUnit(context)),
  };
}

async function planSetup(context: PlanContext): Promise<UnitSpec | undefined> {
  const readmes = await findReadmes(context, 2);
  const manifests = await findManifests(context, 4);
  const taskFiles = await findFiles(context, ['Makefile', 'makefile', 'Taskfile.yml', 'Taskfile.yaml', 'justfile', 'Justfile'], {
    limit: 2,
  });
  const compose = await findComposeFiles(context);

  // Without any of these there is nothing that says how to run the project.
  if (readmes.length + manifests.length + taskFiles.length + compose.length === 0) return undefined;

  const envExamples = await findFiles(
    context,
    ['.env.example', '.env.sample', '.env.template', '.env.dist', '*/.env.example', '*/.env.sample', '*/.env.template'],
    { limit: 2 },
  );
  const versionPins = await findFiles(context, ['.nvmrc', '.node-version', '.python-version', '.tool-versions', 'global.json'], {
    limit: 3,
  });
  const extras = await findFiles(context, ['CONTRIBUTING*', 'requirements*.txt', 'Dockerfile'], { limit: 3 });

  const evidence: EvidenceRequest[] = [
    ...whole(readmes),
    ...whole(manifests),
    ...whole(taskFiles),
    ...whole(envExamples),
    ...whole(compose),
    ...whole(versionPins),
    ...whole(extras),
  ];

  const envNames = [...new Set((context.bundle.config?.entries ?? []).map((entry) => entry.name))].sort(compareStrings);

  return {
    id: 'setup',
    slug: unitSlug('setup'),
    page: 'setup',
    title: 'Local setup',
    order: 0,
    task:
      'Write the steps a new developer follows to run this project locally, using only commands, ' +
      'versions and settings that appear in the README, manifests, task files and example ' +
      'environment files shown. Do not supply a command the repository does not declare.',
    sections: [
      {
        id: 'prerequisites',
        heading: 'Prerequisites',
        about: 'The runtimes and tools the repository declares it needs, with versions where a file pins one.',
      },
      {
        id: 'install',
        heading: 'Install',
        about: 'The command(s) that install dependencies, as written in a README, manifest script or task file.',
      },
      {
        id: 'configure',
        heading: 'Configure',
        about:
          'Which environment variables must be set before it runs, from the example environment file ' +
          'and the facts list. Names and what the file says about them only; never a value.',
      },
      {
        id: 'run',
        heading: 'Run',
        about: 'The command(s) that start the application locally, and any service that must be started first.',
      },
      {
        id: 'test',
        heading: 'Test',
        about: 'How the tests are run, from a declared script or task. Omit if none is declared.',
      },
      {
        id: 'common-tasks',
        heading: 'Common tasks',
        about: 'Other declared scripts a developer will use: lint, format, migrate, seed, build.',
      },
    ],
    facts: joinFacts([
      factBlock('Detected stack', stackLines(context)),
      factBlock('Workspaces', workspaceLines(context)),
      factBlock('Environment variables read by the code (names only)', listed(envNames.map((name) => `\`${name}\``), 60)),
    ]),
    evidence: capEvidence(evidence, maxFilesPerUnit(context)),
  };
}

async function planDeployment(context: PlanContext): Promise<UnitSpec | undefined> {
  const workflows = await findFiles(context, ['.github/workflows/*.yml', '.github/workflows/*.yaml'], { limit: 8 });
  const otherCi = await findFiles(
    context,
    ['.gitlab-ci.yml', 'Jenkinsfile', 'azure-pipelines.yml', '.circleci/config.yml', 'bitbucket-pipelines.yml'],
    { limit: 3 },
  );
  const dockerfiles = await findDockerfiles(context);
  const compose = await findComposeFiles(context);
  const platform = await findFiles(
    context,
    ['vercel.json', 'netlify.toml', 'render.yaml', 'fly.toml', 'Procfile', 'app.yaml', 'serverless.yml', 'serverless.yaml'],
    { limit: 4 },
  );
  const manifests = await findFiles(
    context,
    ['k8s/**/*.{yml,yaml}', 'deploy/**/*.{yml,yaml}', 'helm/**/*.{yml,yaml}', 'charts/**/*.{yml,yaml}'],
    { limit: 6, deep: 6 },
  );
  const terraform = await findFiles(context, ['**/*.tf'], { limit: 6, deep: 6 });

  const evidence: EvidenceRequest[] = [
    ...whole(dockerfiles.slice(0, 2)),
    ...whole(workflows.slice(0, 4)),
    ...whole(otherCi),
    ...whole(platform),
    ...whole(compose),
    ...whole(manifests),
    ...whole(terraform),
    ...whole(dockerfiles.slice(2)),
    ...whole(workflows.slice(4)),
  ];
  if (evidence.length === 0) return undefined;

  const scheduled = (context.bundle.jobs?.entries ?? [])
    .filter((job) => toPosix(job.source.file).startsWith('.github/'))
    .map((job) => `- ${job.name}${job.schedule === undefined ? '' : ` — \`${job.schedule}\``} (${toPosix(job.source.file)})`);

  return {
    id: 'deployment',
    slug: unitSlug('deployment'),
    page: 'deployment',
    title: 'Deployment and operations',
    order: 0,
    task:
      'Describe how this project is built, checked and shipped, from the CI workflows, container ' +
      'definitions and platform or infrastructure files shown. State only what those files do. ' +
      'Where they do not show a deployment target or environment, ask rather than assume one.',
    sections: [
      {
        id: 'build',
        heading: 'Build',
        about: 'How an artefact or container image is built: the stages and commands in the files shown.',
      },
      {
        id: 'pipeline',
        heading: 'CI pipeline',
        about: 'What CI runs and when: the triggers, the jobs and their order, as written in the workflow files.',
      },
      {
        id: 'environments-and-release',
        heading: 'Environments and release',
        about:
          'How and where it is deployed, only if a workflow or platform file shows a deploy step or ' +
          'target. If none does, leave this out and raise an unknown asking how releases happen.',
      },
      {
        id: 'runtime',
        heading: 'Runtime',
        about: 'The process or container entrypoint, exposed ports and health checks declared in the files shown.',
      },
      {
        id: 'infrastructure',
        heading: 'Infrastructure',
        about: 'Infrastructure-as-code or platform configuration present, and what resources it declares.',
      },
    ],
    facts: joinFacts([
      factBlock('Detected stack', stackLines(context)),
      factBlock('Scheduled workflows found by static analysis', scheduled.sort(compareStrings)),
      factBlock(
        'Deployment-related files found',
        [...new Set(evidence.map((request) => request.file))].sort(compareStrings).map((file) => `- ${file}`),
      ),
    ]),
    evidence: capEvidence(evidence, maxFilesPerUnit(context)),
  };
}

function listed(items: readonly string[], limit: number): readonly string[] {
  const shown = items.slice(0, limit).map((item) => `- ${item}`);
  return items.length > limit ? [...shown, `- … and ${items.length - limit} more`] : shown;
}

/**
 * Import edges between top-level areas of the code, most-used first.
 *
 * A fact, not an interpretation: it counts imports the module graph recorded.
 * Kept short because its job is to orient, not to replace `modules.mmd`.
 */
function moduleSummary(deps: DepsResult | undefined): string {
  if (deps === undefined || deps.entries.length === 0) return '';
  if (deps.entries.some((entry) => entry.language !== undefined)) return clusterSummary(deps);

  const edges = new Map<string, number>();
  const areas = new Map<string, number>();
  for (const entry of deps.entries) {
    const from = areaOf(entry.module);
    areas.set(from, (areas.get(from) ?? 0) + 1);
    for (const imported of entry.imports) {
      const to = areaOf(imported);
      if (to === from) continue;
      const key = `${from} → ${to}`;
      edges.set(key, (edges.get(key) ?? 0) + 1);
    }
  }

  const areaLines = [...areas.entries()]
    .sort((a, b) => b[1] - a[1] || compareStrings(a[0], b[0]))
    .slice(0, 12)
    .map(([area, count]) => `- ${area}: ${count} module(s)`);
  const edgeLines = [...edges.entries()]
    .sort((a, b) => b[1] - a[1] || compareStrings(a[0], b[0]))
    .slice(0, 12)
    .map(([edge, count]) => `- ${edge}: ${count} import(s)`);

  return joinFacts([
    factBlock('Code areas (JavaScript/TypeScript module graph)', areaLines),
    factBlock('Imports between areas', edgeLines),
  ]);
}

/**
 * The same facts where other languages take part. Their directories nest
 * deeper than the top-level areas above, so the areas are the clusters of the
 * module diagram.
 */
function clusterSummary(deps: DepsResult): string {
  const graph = moduleGraph(deps.entries);
  const { clusters, edges } = clusterModules(graph, { maxClusters: 24, maxEdges: 60, splitFiles: false });
  const nameOf = new Map(clusters.map((cluster) => [cluster.id, clusterName(cluster)]));
  const areaLines = [...clusters]
    .sort((a, b) => b.modules.length - a.modules.length || compareStrings(a.id, b.id))
    .slice(0, 12)
    .map((cluster) => `- ${clusterName(cluster)}: ${cluster.modules.length} module(s)`);
  const edgeLines = [...edges]
    .sort((a, b) => b.count - a.count || compareStrings(a.from, b.from) || compareStrings(a.to, b.to))
    .slice(0, 12)
    .map((edge) => `- ${nameOf.get(edge.from)} → ${nameOf.get(edge.to)}: ${edge.count} import(s)`);
  const languages = (deps.coverage ?? []).filter((item) => item.status === 'read').map((item) => item.language);
  return joinFacts([
    factBlock(`Code areas (module graph of ${languages.join(', ')})`, areaLines),
    factBlock('Imports between areas', edgeLines),
  ]);
}

/** Containers whose first child directory is the meaningful unit. */
const CONTAINER_DIRS: ReadonlySet<string> = new Set(['src', 'app', 'lib', 'packages', 'apps', 'services']);

function areaOf(modulePath: string): string {
  const segments = toPosix(modulePath).split('/');
  if (segments.length === 1) return '(root)';
  const first = segments[0] as string;
  if (CONTAINER_DIRS.has(first) && segments.length > 2) return `${first}/${segments[1] as string}`;
  return first;
}

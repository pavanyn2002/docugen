import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { loadConfig } from '../src/config/load.js';
import { maskCredentials, readDeclaredVersions, readManifest } from '../src/detect/inventory-manifests.js';
import {
  classifyImage,
  helmChart,
  kubernetesKinds,
  parseCompose,
  parseDockerfile,
  terraformProviders,
  workflowName,
} from '../src/detect/inventory-infra.js';
import { runExtraction } from '../src/pipeline.js';
import { renderAll } from '../src/render/index.js';
import { createLogger } from '../src/util/logger.js';

const created: string[] = [];

async function makeRepo(files: Record<string, string>): Promise<string> {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'docgen-techstack-'));
  created.push(root);
  for (const [relative, contents] of Object.entries(files)) {
    const target = path.join(root, relative);
    await fs.mkdir(path.dirname(target), { recursive: true });
    await fs.writeFile(target, contents, 'utf8');
  }
  return root;
}

afterAll(async () => {
  await Promise.all(created.map((root) => fs.rm(root, { recursive: true, force: true })));
});

const silent = createLogger({
  level: 'silent',
  stderr: { write: () => true } as unknown as NodeJS.WritableStream,
  stdout: { write: () => true } as unknown as NodeJS.WritableStream,
});

async function techStackPage(root: string): Promise<string> {
  const config = await loadConfig({ root });
  const run = await runExtraction({ config, logger: silent });
  const page = renderAll(run).find((file) => file.path.endsWith('/tech-stack.md'));
  if (page === undefined) throw new Error('tech-stack.md was not rendered');
  return page.contents;
}

const byName = (read: ReturnType<typeof readManifest>, name: string) =>
  read.dependencies.find((item) => item.name === name);

describe('manifest dependency versions', () => {
  it('reads package.json ranges, scopes and lines', () => {
    const read = readManifest(
      'package.json',
      '{\n  "dependencies": {\n    "express": "^4.19.2"\n  },\n  "devDependencies": {\n    "vitest": "^2.0.0"\n  }\n}\n',
    );
    expect(byName(read, 'express')).toEqual({ name: 'express', constraint: '^4.19.2', scope: 'runtime', line: 3 });
    expect(byName(read, 'vitest')).toMatchObject({ constraint: '^2.0.0', scope: 'dev', line: 6 });
  });

  it('reports an unparseable package.json instead of throwing', () => {
    expect(readManifest('package.json', '{ nope').problems).toEqual(['It is not valid JSON.']);
  });

  it('reads requirements.txt pins without extras, markers or comments', () => {
    const read = readManifest(
      'requirements.txt',
      '# comment\nFlask==3.0.0\nuvicorn[standard]>=0.30 ; python_version > "3.8"\n-r other.txt\nrequests  # latest\n',
    );
    expect(read.dependencies).toEqual([
      { name: 'Flask', constraint: '==3.0.0', scope: 'runtime', line: 2 },
      { name: 'uvicorn', constraint: '>=0.30', scope: 'runtime', line: 3 },
      { name: 'requests', scope: 'runtime', line: 5 },
    ]);
  });

  it('reads pyproject list and Poetry forms, ignoring non-dependency tables', () => {
    const listed = readManifest(
      'pyproject.toml',
      '[project]\nname = "x"\ndependencies = [\n  "fastapi[standard]>=0.115,<1.0",\n  "sqlmodel",\n]\n\n' +
        '[project.optional-dependencies]\ndev = ["pytest>=8"]\n\n[project.scripts]\nrq = "x:main"\n',
    );
    expect(byName(listed, 'fastapi')).toMatchObject({ constraint: '>=0.115,<1.0', scope: 'runtime' });
    expect(byName(listed, 'sqlmodel')).toMatchObject({ scope: 'runtime' });
    expect(byName(listed, 'pytest')).toMatchObject({ constraint: '>=8', scope: 'dev' });
    expect(byName(listed, 'rq')).toBeUndefined();

    const poetry = readManifest(
      'pyproject.toml',
      '[tool.poetry.dependencies]\npython = "^3.12"\ndjango = "^5.0"\ncelery = { version = "^5.4", extras = ["redis"] }\n\n' +
        '[tool.poetry.group.dev.dependencies]\nruff = "^0.6"\n',
    );
    expect(poetry.dependencies.map((item) => `${item.name} ${item.constraint} ${item.scope}`)).toEqual([
      'django ^5.0 runtime',
      'celery ^5.4 runtime',
      'ruff ^0.6 dev',
    ]);
  });

  it('reads go.mod requirements and skips indirect ones', () => {
    const read = readManifest(
      'go.mod',
      'module x\n\ngo 1.22\n\nrequire (\n\tgithub.com/gin-gonic/gin v1.10.0\n\tgolang.org/x/sys v0.20.0 // indirect\n)\n\nrequire gorm.io/gorm v1.25.10\n',
    );
    expect(read.dependencies.map((item) => `${item.name}@${item.constraint}`)).toEqual([
      'github.com/gin-gonic/gin@v1.10.0',
      'gorm.io/gorm@v1.25.10',
    ]);
  });

  it('marks Maven versions held in a property or a parent as managed', () => {
    const read = readManifest(
      'pom.xml',
      '<project>\n<dependencyManagement><dependencies><dependency><artifactId>bom</artifactId><version>1</version></dependency></dependencies></dependencyManagement>\n' +
        '<dependencies>\n<dependency><groupId>g</groupId><artifactId>spring-boot-starter-web</artifactId></dependency>\n' +
        '<dependency><artifactId>lib</artifactId><version>${lib.version}</version></dependency>\n' +
        '<dependency><artifactId>guava</artifactId><version>33.0.0-jre</version></dependency>\n' +
        '<dependency><artifactId>junit-jupiter</artifactId><version>5.10.2</version><scope>test</scope></dependency>\n</dependencies>\n</project>\n',
    );
    expect(byName(read, 'bom')).toBeUndefined();
    expect(byName(read, 'spring-boot-starter-web')).toMatchObject({ managed: true, scope: 'runtime' });
    expect(byName(read, 'spring-boot-starter-web')?.constraint).toBeUndefined();
    expect(byName(read, 'lib')).toMatchObject({ managed: true });
    expect(byName(read, 'guava')).toMatchObject({ constraint: '33.0.0-jre', scope: 'runtime' });
    expect(byName(read, 'junit-jupiter')).toMatchObject({ constraint: '5.10.2', scope: 'dev' });
  });

  it('reads Gradle coordinates in both DSLs', () => {
    const read = readManifest(
      'build.gradle.kts',
      'dependencies {\n  implementation("org.springframework.boot:spring-boot-starter-web")\n' +
        '  implementation("com.google.guava:guava:33.0.0-jre")\n  testImplementation("org.mockito:mockito-core:5.11.0")\n}\n',
    );
    expect(byName(read, 'org.springframework.boot:spring-boot-starter-web')).toMatchObject({ managed: true, scope: 'runtime' });
    expect(byName(read, 'com.google.guava:guava')).toMatchObject({ constraint: '33.0.0-jre' });
    expect(byName(read, 'org.mockito:mockito-core')).toMatchObject({ constraint: '5.11.0', scope: 'dev' });
  });

  it('reads composer.json without treating the platform as a package', () => {
    const read = readManifest(
      'composer.json',
      '{"require":{"php":"^8.2","ext-json":"*","laravel/framework":"^11.0"},"require-dev":{"phpunit/phpunit":"^11.0"}}',
    );
    expect(read.dependencies.map((item) => `${item.name} ${item.scope}`)).toEqual([
      'laravel/framework runtime',
      'phpunit/phpunit dev',
    ]);
  });

  it('reads Gemfile constraints and development groups', () => {
    const read = readManifest(
      'Gemfile',
      "source 'https://rubygems.org'\ngem 'rails', '~> 7.1', '>= 7.1.2'\ngem 'pg'\n\ngroup :development, :test do\n  gem 'rspec-rails', '~> 6.1'\nend\n",
    );
    expect(byName(read, 'rails')).toMatchObject({ constraint: '~> 7.1, >= 7.1.2', scope: 'runtime' });
    expect(byName(read, 'pg')).toMatchObject({ scope: 'runtime' });
    expect(byName(read, 'rspec-rails')).toMatchObject({ constraint: '~> 6.1', scope: 'dev' });
  });

  it('reads Cargo dependency tables only', () => {
    const read = readManifest(
      'Cargo.toml',
      '[package]\nname = "x"\n\n[features]\nflask = []\n\n[dependencies]\naxum = "0.7"\nserde = { version = "1", features = ["derive"] }\nshared = { workspace = true }\n\n[dev-dependencies]\ninsta = "1"\n',
    );
    expect(read.dependencies.map((item) => item.name)).toEqual(['axum', 'serde', 'shared', 'insta']);
    expect(byName(read, 'serde')).toMatchObject({ constraint: '1' });
    expect(byName(read, 'shared')).toMatchObject({ managed: true });
    expect(byName(read, 'insta')).toMatchObject({ scope: 'dev' });
  });

  it('reads csproj package references, including centrally managed ones', () => {
    const read = readManifest(
      'Api.csproj',
      '<Project>\n<ItemGroup>\n<PackageReference Include="Npgsql" Version="8.0.3" />\n<PackageReference Include="MediatR" />\n</ItemGroup>\n</Project>\n',
    );
    expect(byName(read, 'Npgsql')).toMatchObject({ constraint: '8.0.3', line: 3 });
    expect(byName(read, 'MediatR')).toMatchObject({ managed: true });
  });
});

describe('declared language versions', () => {
  it.each([
    ['.nvmrc', 'v20.11.0\n', 'Node.js', 'v20.11.0'],
    ['.python-version', '3.12\n', 'Python', '3.12'],
    ['.ruby-version', 'ruby-3.3.0\n', 'Ruby', '3.3.0'],
    ['package.json', '{"engines":{"node":">=20.11.0"}}', 'Node.js', '>=20.11.0'],
    ['pyproject.toml', '[project]\nrequires-python = ">=3.10,<4.0"\n', 'Python', '>=3.10,<4.0'],
    ['go.mod', 'module x\n\ngo 1.22.3\n', 'Go', '1.22.3'],
    ['pom.xml', '<properties><java.version>17</java.version></properties>', 'Java', '17'],
    ['build.gradle.kts', 'java { toolchain { languageVersion = JavaLanguageVersion.of(21) } }', 'Java', '21'],
    ['Api.csproj', '<Project><PropertyGroup><TargetFramework>net8.0</TargetFramework></PropertyGroup></Project>', '.NET', 'net8.0'],
    ['Gemfile', "ruby '3.2.2'\n", 'Ruby', '3.2.2'],
    ['composer.json', '{"require":{"php":"^8.2"}}', 'PHP', '^8.2'],
    ['Cargo.toml', '[package]\nrust-version = "1.75"\n', 'Rust', '1.75'],
  ])('reads %s', (file, contents, language, value) => {
    expect(readDeclaredVersions(file, contents)).toContainEqual(expect.objectContaining({ language, value }));
  });

  it('reads .tool-versions entries it recognises', () => {
    const versions = readDeclaredVersions('.tool-versions', 'nodejs 20.11.0\npython 3.12.1\nterraform 1.7.0\n');
    expect(versions.map((item) => `${item.language} ${item.value}`)).toEqual(['Node.js 20.11.0', 'Python 3.12.1']);
  });

  // A property reference is not a version; printing it would look like one.
  it('does not report a version held in a property', () => {
    expect(readDeclaredVersions('pom.xml', '<java.version>${jdk}</java.version>')).toEqual([]);
  });
});

describe('infrastructure readers', () => {
  it('reads every base image of a multi-stage Dockerfile', () => {
    const stages = parseDockerfile(
      '# build\nFROM node:20-alpine AS build\nRUN npm ci\nFROM build AS test\nFROM --platform=linux/amd64 nginx:1.27\nARG BASE\nFROM ${BASE}\n',
    );
    expect(stages).toEqual([
      { image: 'node:20-alpine', alias: 'build', line: 2 },
      { image: 'nginx:1.27', line: 5 },
      { image: '${BASE}', line: 7, unresolved: true },
    ]);
  });

  it('reads Compose services, images and lines', () => {
    const read = parseCompose(
      'services:\n  db:\n    image: postgres:16\n  cache:\n    image: redis:7-alpine\n  api:\n    build: .\n',
    );
    expect(read.services).toEqual([
      { name: 'api', built: true, line: 6 },
      { name: 'cache', image: 'redis:7-alpine', built: false, line: 4 },
      { name: 'db', image: 'postgres:16', built: false, line: 2 },
    ]);
  });

  it('reports an unparseable Compose file instead of throwing', () => {
    expect(parseCompose('services:\n  db: [unclosed\n').problem).toBe('It is not valid YAML.');
  });

  it('classifies data store images by repository name, not substring', () => {
    expect(classifyImage('postgres:16')).toEqual({ name: 'PostgreSQL', kind: 'Database' });
    expect(classifyImage('docker.io/bitnami/postgresql:16.2')).toEqual({ name: 'PostgreSQL', kind: 'Database' });
    expect(classifyImage('redis/redis-stack:latest')).toEqual({ name: 'Redis', kind: 'Cache' });
    expect(classifyImage('confluentinc/cp-kafka:7.6.0')).toEqual({ name: 'Kafka', kind: 'Message broker' });
    expect(classifyImage('prometheuscommunity/postgres-exporter')).toBeUndefined();
    expect(classifyImage('myorg/api:1.0')).toBeUndefined();
  });

  it('reads workflow names, Kubernetes kinds, Helm charts and Terraform providers', () => {
    expect(workflowName('name: "CI"\non: push\n')).toBe('CI');
    expect(workflowName('on: push\n')).toBeUndefined();
    expect(kubernetesKinds('apiVersion: apps/v1\nkind: Deployment\n---\napiVersion: v1\nkind: Service\n')).toEqual([
      'Deployment',
      'Service',
    ]);
    expect(kubernetesKinds('kind: NotAManifest\n')).toEqual([]);
    expect(helmChart('apiVersion: v2\nname: api\nversion: 0.3.1\n')).toEqual({ name: 'api', version: '0.3.1' });
    expect(
      terraformProviders(
        'terraform {\n  required_providers {\n    aws = {\n      source  = "hashicorp/aws"\n      version = "~> 5.0"\n    }\n  }\n}\n\nprovider "aws" {\n  region = "eu-west-1"\n}\n\nprovider "random" {}\n',
      ),
    ).toEqual([
      { name: 'aws', source: 'hashicorp/aws', version: '~> 5.0', line: 3 },
      { name: 'random', line: 14 },
    ]);
  });
});

describe('tech-stack.md', () => {
  const files = {
    'package.json': JSON.stringify(
      {
        name: 'shop',
        engines: { node: '>=20.11.0' },
        dependencies: { express: '^4.19.2', pg: '^8.11.5' },
        devDependencies: { typescript: '^5.5.0', vitest: '^2.0.0', eslint: '^9.0.0' },
      },
      null,
      2,
    ),
    'package-lock.json': '{}',
    'src/app.ts': "import express from 'express';\nexport const app = express();\napp.get('/health', (_req, res) => res.send('ok'));\n",
    'worker/requirements.txt': 'celery==5.4.0\nredis>=5.0\n',
    'worker/tasks.py': 'x = 1\n',
    Dockerfile: 'FROM node:20-alpine AS build\nRUN npm ci\nFROM gcr.io/distroless/nodejs20-debian12\n',
    'docker-compose.yml': 'services:\n  db:\n    image: postgres:16\n  cache:\n    image: redis:7-alpine\n',
    '.github/workflows/ci.yml': 'name: CI\non: [push]\njobs: {}\n',
    'infra/main.tf': 'terraform {\n  required_providers {\n    aws = {\n      source = "hashicorp/aws"\n      version = "~> 5.0"\n    }\n  }\n}\n',
    '.env': 'DATABASE_PASSWORD=hunter2\n',
    '.env.example': 'DATABASE_PASSWORD=\n',
  };

  it('lists languages, declared versions and framework versions with their sources', async () => {
    const page = await techStackPage(await makeRepo(files));

    expect(page).toContain('confidence: verified');
    expect(page).toMatch(/\| TypeScript \| 1 \|/);
    expect(page).toMatch(/\| Python \| 1 \|/);
    expect(page).toContain('| Node.js | `>=20.11.0` | `engines.node` | [package.json:');
    expect(page).toMatch(/\| Express \| web-framework \| `\^4\.19\.2` \| .* \| \[package\.json:\d+\]/);
    expect(page).toMatch(/\| Celery \| job-runner \| `==5\.4\.0` \| .* \| \[worker\/requirements\.txt:1\]/);
  });

  it('lists direct dependencies per manifest with runtime and development counts', async () => {
    const page = await techStackPage(await makeRepo(files));
    expect(page).toContain('2 runtime, 3 development or test.');
    expect(page).toContain('| `pg` | `^8.11.5` |');
    expect(page).not.toContain('| `vitest` |');
  });

  it('lists data stores, tooling, images, CI and Terraform', async () => {
    const page = await techStackPage(await makeRepo(files));
    expect(page).toContain('| PostgreSQL | Database | Compose service `db`, image `postgres:16` | [docker-compose.yml:2]');
    expect(page).toContain('| Redis | Cache | Compose service `cache`, image `redis:7-alpine` |');
    expect(page).toMatch(/\| Vitest \| Test runner \| `\^2\.0\.0` \|/);
    expect(page).toMatch(/\| npm \| Package manager \| _not stated_ \| \[package-lock\.json\]/);
    expect(page).toContain('| `node:20-alpine` | `build` | [Dockerfile:1]');
    expect(page).toContain('| `gcr.io/distroless/nodejs20-debian12` | — | [Dockerfile:3]');
    expect(page).toContain('| GitHub Actions | CI | [.github/workflows/ci.yml]');
    expect(page).toContain('| Terraform provider | hashicorp/aws ~> 5.0 | [infra/main.tf:3]');
  });

  // The page is committed. A real .env holds credentials and is never opened.
  it('notes the environment template without reading any value', async () => {
    const page = await techStackPage(await makeRepo(files));
    expect(page).toContain('| Environment template | — | [.env.example]');
    expect(page).not.toContain('hunter2');
    expect(page).not.toContain('DATABASE_PASSWORD');
  });

  it('states empty sections instead of omitting them', async () => {
    const page = await techStackPage(await makeRepo({ 'notes.txt': 'nothing here\n' }));
    expect(page).toContain('## Languages (0)');
    expect(page).toContain('_None detected in this repository._');
    expect(page).toContain('## Runtime and infrastructure');
  });

  it('records what it could not read under Not determined', async () => {
    const page = await techStackPage(
      await makeRepo({
        'pom.xml':
          '<project><dependencies><dependency><artifactId>spring-boot-starter-web</artifactId></dependency></dependencies></project>',
        'docker-compose.yml': 'services:\n  db: [unclosed\n',
        Dockerfile: 'ARG BASE\nFROM ${BASE}\n',
      }),
    );
    expect(page).toContain('`version-managed-elsewhere`');
    expect(page).toContain('`compose-unreadable`');
    expect(page).toContain('`docker-image-from-argument`');
    expect(page).toContain('| Spring Boot | web-framework | _managed elsewhere_ |');
  });

  // The starter carries no version of its own; the parent that manages it does.
  it('takes a framework version from the Maven parent or Gradle plugin', async () => {
    const maven = await techStackPage(
      await makeRepo({
        'pom.xml':
          '<project>\n<parent>\n<groupId>org.springframework.boot</groupId>\n<artifactId>spring-boot-starter-parent</artifactId>\n<version>3.3.1</version>\n</parent>\n' +
          '<dependencies><dependency><artifactId>spring-boot-starter-web</artifactId></dependency></dependencies>\n</project>\n',
      }),
    );
    expect(maven).toMatch(/\| Spring Boot \| web-framework \| `3\.3\.1` \| .* \| \[pom\.xml:5\]/);

    const gradle = await techStackPage(
      await makeRepo({
        'build.gradle':
          "plugins {\n  id 'org.springframework.boot' version '3.2.5'\n}\ndependencies {\n  implementation 'org.springframework.boot:spring-boot-starter-web'\n}\n",
      }),
    );
    expect(gradle).toMatch(/\| Spring Boot \| web-framework \| `3\.2\.5` \|/);
  });

  // A client library's version is not the database's version.
  it('keeps data stores out of the frameworks table', async () => {
    const page = await techStackPage(await makeRepo(files));
    const frameworks = page.slice(page.indexOf('## Frameworks and libraries'), page.indexOf('## Direct dependencies'));
    expect(frameworks).not.toContain('PostgreSQL');
    expect(page).toContain('| PostgreSQL | Client library or migrations |');
  });

  it('folds identical version declarations into one row', async () => {
    const project = '<Project><PropertyGroup><TargetFramework>net8.0</TargetFramework></PropertyGroup></Project>';
    const page = await techStackPage(
      await makeRepo({ 'src/Api/Api.csproj': project, 'src/Domain/Domain.csproj': project, 'src/Web/Web.csproj': project }),
    );
    expect(page).toContain('## Declared language and runtime versions (1)');
    expect(page).toMatch(/\| \.NET \| `net8\.0` \| `<TargetFramework>` \| \[src\/Api\/Api\.csproj:1\]\([^)]*\) and 2 more files \|/);
  });

  it('is byte-identical across runs', async () => {
    const root = await makeRepo(files);
    expect(await techStackPage(root)).toBe(await techStackPage(root));
  });

  it('is linked from the generated README', async () => {
    const config = await loadConfig({ root: await makeRepo(files) });
    const run = await runExtraction({ config, logger: silent });
    const readme = renderAll(run).find((file) => file.path.endsWith('/README.md'));
    expect(readme?.contents).toContain('[Tech stack](tech-stack.md)');
  });
});

describe('the version shown for a detected technology', () => {
  // SQLAlchemy is proven by Flask-SQLAlchemy too, but the wrapper's version is not SQLAlchemy's.
  it("is the technology's own package, not a package that merely implies it", async () => {
    const root = await makeRepo({
      'requirements.txt': ['Flask==3.0.0', 'Flask-SQLAlchemy==3.1.1', 'SQLAlchemy==2.0.23', ''].join(String.fromCharCode(10)),
      'app.py': 'x = 1',
    });
    const page = await techStackPage(root);
    const row = page.split(String.fromCharCode(10)).find((line) => line.startsWith('| SQLAlchemy |')) ?? '';

    expect(row).toContain('==2.0.23');
    expect(row).not.toContain('==3.1.1');
  });
});

// ── review findings: credentials and fabricated rows ─────────────────────────

const NL = String.fromCharCode(10);
const lines = (...parts: readonly string[]): string => parts.join(NL) + NL;
const constraintOf = (read: ReturnType<typeof readManifest>, name: string) => byName(read, name)?.constraint;

describe('credentials in dependency specifiers', () => {
  const GH = 'ghp_abcdefghijklmnopqrstuvwxyz0123456789';
  const GL = 'glpat-ABCDEFGHIJKLMNOPQRST';

  it('masks the userinfo of a URL', () => {
    expect(maskCredentials(`git+https://deploy-bot:${GH}@github.com/acme/sdk.git#v1`)).toBe(
      'git+https://***@github.com/acme/sdk.git#v1',
    );
    expect(maskCredentials('https://token123456@host.example/simple')).toBe('https://***@host.example/simple');
    expect(maskCredentials('ssh://git@github.com/acme/x.git')).toBe('ssh://***@github.com/acme/x.git');
  });

  it('leaves an ordinary constraint and a scoped package untouched', () => {
    expect(maskCredentials('^18.2.0')).toBe('^18.2.0');
    expect(maskCredentials('>=0.141.1,<1.0.0')).toBe('>=0.141.1,<1.0.0');
    expect(maskCredentials('npm:@scope/pkg@1.2.3')).toBe('npm:@scope/pkg@1.2.3');
    expect(maskCredentials('https://github.com/acme/x.git')).toBe('https://github.com/acme/x.git');
  });

  it.each([
    GH,
    'gho_abcdefghijklmnopqrstuvwxyz0123456789',
    'github_pat_11ABCDEFG0abcdefghijklmnop',
    GL,
    'npm_abcdefghijklmnopqrstuvwxyz0123456789',
    'xoxb-1234567890-abcdefghijklmnop',
    'sk_live_51HabcDEFghiJKLmnoPQRstu',
    'whsec_abcdefghijklmnopqrstuvwxyz',
    'AKIAIOSFODNN7EXAMPLE',
  ])('masks a bare %s token wherever it appears', (token) => {
    expect(maskCredentials(`value ${token} end`)).not.toContain(token);
  });

  it('masks a private key marker', () => {
    expect(maskCredentials('-----BEGIN RSA PRIVATE KEY-----MIIabc')).not.toContain('MIIabc');
  });

  it('never returns the token from package.json', () => {
    const read = readManifest(
      'package.json',
      JSON.stringify({ dependencies: { 'private-sdk': `git+https://deploy-bot:${GH}@github.com/acme/private-sdk.git#v1.2.0` } }),
    );
    expect(constraintOf(read, 'private-sdk')).toBe('git+https://***@github.com/acme/private-sdk.git#v1.2.0');
  });

  it('never returns the token from requirements.txt, including index options', () => {
    const read = readManifest(
      'requirements.txt',
      lines(
        `--index-url https://ci:${GL}@pypi.example.com/simple`,
        `--extra-index-url=https://ci:${GL}@extra.example.com/simple`,
        `internal-lib @ git+https://oauth2:${GL}@gitlab.example.com/acme/internal-lib.git@v2`,
        'flask==3.0.0',
      ),
    );
    expect(JSON.stringify(read)).not.toContain(GL);
    expect(constraintOf(read, 'internal-lib')).toBe('@ git+https://***@gitlab.example.com/acme/internal-lib.git@v2');
    expect(read.dependencies.map((item) => item.name)).toEqual(['internal-lib', 'flask']);
    expect(read.indexes).toEqual(['https://***@pypi.example.com/simple', 'https://***@extra.example.com/simple']);
  });

  it('never returns the token from pyproject, Gemfile, composer, go.mod or Cargo', () => {
    const reads = [
      readManifest(
        'pyproject.toml',
        lines('[project]', 'dependencies = [', `  "internal-lib @ git+https://oauth2:${GL}@gitlab.example.com/a/b.git",`, ']'),
      ),
      readManifest('Gemfile', lines(`source "https://user:${GH}@gems.example.com"`, `gem "private", git: "https://x:${GH}@github.com/a/b.git"`)),
      readManifest(
        'composer.json',
        JSON.stringify({ require: { 'acme/pkg': `dev-main#https://u:${GH}@github.com/a/b` }, repositories: [{ type: 'vcs', url: `https://u:${GH}@github.com/a/b` }] }),
      ),
      readManifest('go.mod', lines('module x', '', `replace example.com/a => https://u:${GH}@github.com/a/b v1.0.0`, 'require example.com/a v1.0.0')),
      readManifest('Cargo.toml', lines('[dependencies]', `private = { git = "https://u:${GH}@github.com/a/b" }`)),
    ];
    expect(JSON.stringify(reads)).not.toContain(GH);
    expect(JSON.stringify(reads)).not.toContain(GL);
  });

  it('does not print a credential anywhere on the rendered page', async () => {
    const root = await makeRepo({
      'package.json': JSON.stringify({
        name: 'x',
        dependencies: { 'private-sdk': `git+https://deploy-bot:${GH}@github.com/acme/private-sdk.git` },
      }),
      'py/requirements.txt': lines(
        `--index-url https://ci:${GL}@pypi.example.com/simple`,
        `internal-lib @ git+https://oauth2:${GL}@gitlab.example.com/acme/internal-lib.git`,
      ),
      'py/app.py': 'x = 1',
      Dockerfile: lines(`FROM registry.example.com/base:1`, `ARG TOKEN=${GH}`),
      'docker-compose.yml': lines('services:', '  app:', `    image: https://u:${GH}@registry.example.com/app:1`),
      'src/a.js': 'export const a = 1;',
    });
    const page = await techStackPage(root);

    expect(page).not.toContain(GH);
    expect(page).not.toContain(GL);
    expect(page).toContain('https://***@github.com/acme/private-sdk.git');
    expect(page).toContain('package-index-configured');
  });
});

describe('requirements.txt version cells', () => {
  const read = readManifest(
    'requirements.txt',
    lines(
      'Django==4.2.1 --hash=sha256:aaaabbbbccccdddd --hash=sha256:eeeeffff0000',
      'requests>=2.31 ; python_version < "3.9"',
      'uvicorn[standard]==0.30.0  # the server',
      '-r base.txt',
      '-c constraints.txt',
      '--no-binary :all:',
      '-e .',
      '-e git+https://github.com/acme/tool.git#egg=acme-tool',
      'celery==5.4.0 \\',
      '    --hash=sha256:1234',
    ),
  );

  it('keeps only the version specifier', () => {
    expect(constraintOf(read, 'Django')).toBe('==4.2.1');
    expect(constraintOf(read, 'requests')).toBe('>=2.31');
    expect(constraintOf(read, 'uvicorn')).toBe('==0.30.0');
    expect(constraintOf(read, 'celery')).toBe('==5.4.0');
  });

  it('skips option-only lines and names an editable install by its egg', () => {
    expect(read.dependencies.map((item) => item.name)).toEqual(['Django', 'requests', 'uvicorn', 'acme-tool', 'celery']);
    expect(constraintOf(read, 'acme-tool')).toBe('git+https://github.com/acme/tool.git');
  });
});

describe('pyproject.toml', () => {
  it('does not read an index URL as a dependency named https', () => {
    const read = readManifest(
      'pyproject.toml',
      lines(
        '[project]',
        'dependencies = ["fastapi>=0.115"]',
        '',
        '[tool.uv]',
        'index-url = "https://user:hunter2pw@pypi.example.com/simple"',
        'dev-dependencies = ["pytest>=8"]',
        '',
        '[[tool.uv.index]]',
        'url = "https://user:hunter2pw@other.example.com/simple"',
      ),
    );
    expect(read.dependencies.map((item) => item.name)).toEqual(['fastapi', 'pytest']);
    expect(JSON.stringify(read)).not.toContain('hunter2pw');
    expect(read.indexes).toEqual(['https://***@pypi.example.com/simple', 'https://***@other.example.com/simple']);
  });
});

describe('Dockerfile base images', () => {
  it('does not read a continued RUN line as a FROM instruction', () => {
    const stages = parseDockerfile(
      lines('FROM node:20', 'RUN echo "SELECT id \\', 'FROM accounts \\', 'WHERE 1=1" > /q.sql', 'CMD ["node"]'),
    );
    expect(stages.map((stage) => stage.image)).toEqual(['node:20']);
  });

  it('honours the escape directive', () => {
    const stages = parseDockerfile(
      lines('# escape=`', 'FROM mcr.microsoft.com/windows/servercore:ltsc2022', 'RUN echo a `', 'FROM b'),
    );
    expect(stages.map((stage) => stage.image)).toEqual(['mcr.microsoft.com/windows/servercore:ltsc2022']);
  });

  it('skips a heredoc body', () => {
    const stages = parseDockerfile(
      lines('FROM python:3.12', 'RUN <<EOF', 'FROM not-an-image', 'EOF', 'COPY <<-"SQL" /x.sql', 'FROM also_not', 'SQL', 'FROM alpine:3.20 AS final'),
    );
    expect(stages.map((stage) => stage.image)).toEqual(['python:3.12', 'alpine:3.20']);
  });

  it('ignores comments and reads a FROM split across lines', () => {
    const stages = parseDockerfile(lines('# FROM commented:1', 'FROM --platform=$BUILDPLATFORM \\', '  golang:1.22 AS build'));
    expect(stages).toEqual([{ image: 'golang:1.22', alias: 'build', line: 2 }]);
  });

  it('does not list a later stage that continues an earlier one, and flags an argument', () => {
    const stages = parseDockerfile(lines('ARG BASE=node:20', 'FROM ${BASE} AS deps', 'FROM deps AS build', 'FROM $BASE', 'FROM scratch'));
    expect(stages.map((stage) => [stage.image, stage.unresolved === true])).toEqual([
      ['${BASE}', true],
      ['$BASE', true],
      ['scratch', false],
    ]);
  });
});

describe('pom.xml', () => {
  const pom = lines(
    '<project>',
    '  <properties>',
    '    <jackson.version>2.17.1</jackson.version>',
    '    <java.version>17</java.version>',
    '  </properties>',
    '  <dependencyManagement>',
    '    <dependencies>',
    '      <dependency><artifactId>managed-bom</artifactId><version>1.0</version></dependency>',
    '    </dependencies>',
    '  </dependencyManagement>',
    '  <dependencies>',
    '    <!--',
    '    <dependency><artifactId>log4j</artifactId><version>1.2.17</version></dependency>',
    '    -->',
    '    <dependency><artifactId>jackson-databind</artifactId><version>${jackson.version}</version></dependency>',
    '    <dependency><artifactId>from-parent</artifactId><version>${revision}</version></dependency>',
    '    <dependency><artifactId>junit</artifactId><version>4.13</version><scope>test</scope></dependency>',
    '    <dependency><artifactId>servlet-api</artifactId><version>6.0</version><scope>provided</scope></dependency>',
    '  </dependencies>',
    '</project>',
  );
  const read = readManifest('pom.xml', pom);

  it('ignores a dependency inside a comment or under dependencyManagement', () => {
    expect(read.dependencies.map((item) => item.name)).toEqual(['jackson-databind', 'from-parent', 'junit', 'servlet-api']);
  });

  it('resolves a version held in a literal property of the same file', () => {
    expect(byName(read, 'jackson-databind')).toMatchObject({ constraint: '2.17.1', line: 15 });
    expect(byName(read, 'jackson-databind')?.managed).toBeUndefined();
    expect(byName(read, 'from-parent')).toMatchObject({ managed: true });
  });

  it('counts test and provided dependencies as not runtime', () => {
    expect(byName(read, 'junit')?.scope).toBe('dev');
    expect(byName(read, 'servlet-api')?.scope).toBe('dev');
  });
});

describe('Compose service lines', () => {
  it('points at the service key, not an earlier mention of the same name', () => {
    const read = parseCompose(
      lines(
        'services:',
        '  web:',
        '    image: nginx:1.27',
        '    depends_on:',
        '      db:',
        '        condition: service_healthy',
        '  db:',
        '    image: postgres:16',
        'volumes:',
        '  web: {}',
      ),
    );
    expect(read.services).toEqual([
      { name: 'db', image: 'postgres:16', built: false, line: 7 },
      { name: 'web', image: 'nginx:1.27', built: false, line: 2 },
    ]);
  });
});

describe('JSON manifest lines', () => {
  it('finds a dependency inside its own section, not an earlier key with the same name', () => {
    const text = lines(
      '{',
      '  "name": "x",',
      '  "scripts": {',
      '    "express": "node server.js",',
      '    "dependencies": "echo"',
      '  },',
      '  "devDependencies": {',
      '    "vitest": "^2.0.0"',
      '  },',
      '  "dependencies": {',
      '    "express": "^4.19.2"',
      '  }',
      '}',
    );
    const read = readManifest('package.json', text);
    expect(byName(read, 'express')?.line).toBe(11);
    expect(byName(read, 'vitest')?.line).toBe(8);
  });

  it('does the same for composer.json', () => {
    const text = lines('{', '  "scripts": { "laravel/framework": "x" },', '  "require": {', '    "laravel/framework": "^11.0"', '  }', '}');
    expect(byName(readManifest('composer.json', text), 'laravel/framework')?.line).toBe(4);
  });
});

describe('other manifest formats', () => {
  it('Gradle: ignores commented-out dependencies and separates test configurations', () => {
    const read = readManifest(
      'build.gradle',
      lines(
        'dependencies {',
        "  // implementation 'org.old:gone:1.0'",
        '  /*',
        "  implementation 'org.old:block:1.0'",
        '  */',
        "  implementation 'org.live:kept:2.0' // trailing",
        "  testImplementation 'org.junit:junit:5.0'",
        '}',
      ),
    );
    expect(read.dependencies.map((item) => [item.name, item.scope])).toEqual([
      ['org.live:kept', 'runtime'],
      ['org.junit:junit', 'dev'],
    ]);
  });

  it('Gemfile: a commented gem is not a dependency and a test group is not runtime', () => {
    const read = readManifest(
      'Gemfile',
      lines("# gem 'old'", "gem 'rails', '~> 7.1' # web", 'group :test do', "  gem 'rspec'", 'end', "gem 'pg'"),
    );
    expect(read.dependencies.map((item) => [item.name, item.scope])).toEqual([
      ['rails', 'runtime'],
      ['rspec', 'dev'],
      ['pg', 'runtime'],
    ]);
  });

  it('go.mod: skips indirect requirements, comments and replace directives', () => {
    const read = readManifest(
      'go.mod',
      lines(
        'module x',
        'require (',
        '  github.com/gin-gonic/gin v1.10.0',
        '  // github.com/old/gone v1.0.0',
        '  golang.org/x/sys v0.20.0 // indirect',
        ')',
        'replace github.com/a/b => ../b',
        'replace github.com/c/d v1.0.0 => github.com/e/f v1.2.0',
      ),
    );
    expect(read.dependencies.map((item) => item.name)).toEqual(['github.com/gin-gonic/gin']);
  });

  it('Cargo: dev-dependencies are not runtime and a commented entry is ignored', () => {
    const read = readManifest(
      'Cargo.toml',
      lines('[dependencies]', 'axum = "0.7"', '# old = "1"', '[dev-dependencies]', 'tokio-test = "0.4"', '[features]', 'flask = []'),
    );
    expect(read.dependencies.map((item) => [item.name, item.scope])).toEqual([
      ['axum', 'runtime'],
      ['tokio-test', 'dev'],
    ]);
  });

  it('csproj: ignores a commented PackageReference', () => {
    const read = readManifest(
      'App.csproj',
      lines(
        '<Project>',
        '  <ItemGroup>',
        '    <!-- <PackageReference Include="Old.Gone" Version="1.0.0" /> -->',
        '    <PackageReference Include="Serilog" Version="4.0.0" />',
        '  </ItemGroup>',
        "  <ItemGroup Condition=\"'$(Configuration)' == 'Debug'\">",
        '    <PackageReference Include="Debug.Only" Version="2.0.0" />',
        '  </ItemGroup>',
        '</Project>',
      ),
    );
    expect(read.dependencies.map((item) => [item.name, item.scope, item.line])).toEqual([
      ['Serilog', 'runtime', 4],
      ['Debug.Only', 'dev', 7],
    ]);
  });

  it('composer: require-dev is not runtime', () => {
    const read = readManifest('composer.json', JSON.stringify({ require: { 'a/b': '^1' }, 'require-dev': { 'phpunit/phpunit': '^11' } }));
    expect(read.dependencies.map((item) => [item.name, item.scope])).toEqual([
      ['a/b', 'runtime'],
      ['phpunit/phpunit', 'dev'],
    ]);
  });
});

describe('credentials that are not URL userinfo', () => {
  // A registry or tarball URL can carry its token as a parameter or a path segment.
  it.each([
    ['https://npm.example.com/pkg.tgz?token=Sup3rQueryTok', 'https://npm.example.com/pkg.tgz?***'],
    ['https://npm.example.com/pkg.tgz?v=1&access_token=Sup3rQueryTok', 'https://npm.example.com/pkg.tgz?***'],
    ['https://host.example/dl/pkg.tgz?sig=abc123&expires=99', 'https://host.example/dl/pkg.tgz?***'],
    ['https://host.example/cb#access_token=Sup3rFragmentTok', 'https://host.example/cb#***'],
    [
      'https://artifactory.example.com/api/npm/AKCp8hyQ1x2y3z4w5v6u7t8s9r0q/pkg/-/pkg-1.0.0.tgz',
      'https://artifactory.example.com/api/npm/***/pkg/-/pkg-1.0.0.tgz',
    ],
    ['git+https://host.example/acme/sdk.git?auth=Sup3rGitAuth#v1.2.3', 'git+https://host.example/acme/sdk.git?***#v1.2.3'],
  ])('masks %s', (input, expected) => {
    expect(maskCredentials(input)).toBe(expected);
  });

  it.each([
    'https://github.com/acme/x.git#v1.2.3',
    'https://registry.npmjs.org/left-pad/-/left-pad-1.3.0.tgz',
    'https://github.com/spring-projects/spring-petclinic',
    'https://example.com/a-reasonably-long-but-ordinary-path-name/file.tar.gz',
    'github:acme/widgets#semver:^2.0.0',
    '^18.2.0',
  ])('leaves %s alone', (input) => {
    expect(maskCredentials(input)).toBe(input);
  });

  it('keeps a query token off the page', async () => {
    const root = await makeRepo({
      'package.json': JSON.stringify({
        name: 'x',
        dependencies: {
          priv: 'https://npm.example.com/pkg.tgz?token=Sup3rQueryTok',
          vendored: 'https://artifactory.example.com/api/npm/AKCp8hyQ1x2y3z4w5v6u7t8s9r0q/v/-/v-1.0.0.tgz',
        },
      }),
      'index.js': 'module.exports = 1;',
    });
    const page = await techStackPage(root);

    expect(page).not.toContain('Sup3rQueryTok');
    expect(page).not.toContain('AKCp8hyQ1x2y3z4w5v6u7t8s9r0q');
    expect(page).toContain('https://npm.example.com/pkg.tgz?***');
  });
});

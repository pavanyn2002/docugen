import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { computeFindings } from '../src/analysis/findings.js';
import { loadConfig } from '../src/config/load.js';
import { depsExtractor } from '../src/extract/deps/index.js';
import { goHeader } from '../src/extract/deps/go.js';
import { readProjectReferences } from '../src/extract/deps/dotnet.js';
import { analyzeChangeImpact } from '../src/graph/impact.js';
import { runExtraction } from '../src/pipeline.js';
import type { DepsResult } from '../src/types/entries.js';
import { createLogger } from '../src/util/logger.js';

const silent = createLogger({
  level: 'silent',
  stderr: { write: () => true } as unknown as NodeJS.WritableStream,
  stdout: { write: () => true } as unknown as NodeJS.WritableStream,
});

let root: string;
beforeEach(async () => { root = await fs.mkdtemp(path.join(os.tmpdir(), 'docgen-modules-')); });
afterEach(async () => { await fs.rm(root, { recursive: true, force: true }); });

async function write(files: Readonly<Record<string, string>>): Promise<void> {
  for (const [file, contents] of Object.entries(files)) {
    await fs.mkdir(path.dirname(path.join(root, file)), { recursive: true });
    await fs.writeFile(path.join(root, file), contents);
  }
}

async function deps(files: Readonly<Record<string, string>>): Promise<DepsResult> {
  await write(files);
  return (await depsExtractor.run({ root, config: await loadConfig({ root }), logger: silent })) as DepsResult;
}

const importsOf = (result: DepsResult, module: string): readonly string[] | undefined =>
  result.entries.find((entry) => entry.module === module)?.imports;
const inferredOf = (result: DepsResult, module: string): readonly string[] | undefined =>
  result.entries.find((entry) => entry.module === module)?.inferredImports;
const unresolved = (result: DepsResult): readonly string[] =>
  result.gaps.filter((gap) => gap.kind === 'import-unresolved').map((gap) => `${gap.source?.file}: ${gap.message}`);

describe('Python modules', () => {
  it('resolves absolute, relative, package and submodule imports', async () => {
    const result = await deps({
      'shop/__init__.py': '',
      'shop/app.py': [
        'import os', 'import shop.db.session as session', 'from shop.models import user, Order', 'from . import settings',
        'from .db import *', 'from .. import nothing_above', 'def late():', '    from shop.late import thing',
        'try:', '    import requests', 'except ImportError:', '    pass',
        'TEXT = """', 'import shop.fake', '"""', '# import shop.commented',
      ].join('\n'),
      'shop/settings.py': '', 'shop/late.py': '', 'shop/fake.py': '', 'shop/commented.py': '',
      'shop/db/__init__.py': '', 'shop/db/session.py': 'from ..settings import URL\n',
      'shop/models/__init__.py': 'from .order import Order\n', 'shop/models/order.py': '', 'shop/models/user.py': '',
    });
    expect(importsOf(result, 'shop/app.py')).toEqual([
      'shop/db/__init__.py', 'shop/db/session.py', 'shop/late.py', 'shop/models/__init__.py', 'shop/models/user.py', 'shop/settings.py',
    ]);
    expect(importsOf(result, 'shop/db/session.py')).toEqual(['shop/settings.py']);
    expect(result.entries.find((entry) => entry.module === 'shop/app.py')?.importSources?.[1]).toEqual({ file: 'shop/app.py', line: 2 });
    // `from .. import x` in a top-level package leaves the package; nothing there matches.
    expect(unresolved(result)).toEqual([expect.stringContaining('shop/app.py: 1 import(s)')]);
    expect(result.coverage).toEqual([expect.objectContaining({ language: 'Python', files: 11, internal: 8, external: 2, unresolved: 1 })]);
  });

  it('finds src layouts, sibling distributions and Django project directories without configuration', async () => {
    const result = await deps({
      'packages/api/pyproject.toml': '', 'packages/api/src/acme_api/__init__.py': '',
      'packages/api/src/acme_api/main.py': 'from acme_core.util import x\nimport acme_api.views\n',
      'packages/api/src/acme_api/views.py': '',
      'packages/core/pyproject.toml': '', 'packages/core/src/acme_core/__init__.py': '', 'packages/core/src/acme_core/util.py': '',
      'site/manage.py': 'import blog.models\n', 'site/blog/__init__.py': '', 'site/blog/models.py': '',
    });
    expect(importsOf(result, 'packages/api/src/acme_api/main.py')).toEqual(['packages/api/src/acme_api/views.py', 'packages/core/src/acme_core/util.py']);
    expect(importsOf(result, 'site/manage.py')).toEqual(['site/blog/models.py']);
    expect(unresolved(result)).toEqual([]);
  });

  it('does not take a directory for an installed package of the same name', async () => {
    const result = await deps({
      'app/__init__.py': '', 'app/main.py': 'from alembic import op\nimport redis\n',
      'alembic/env.py': '', 'examples/redis/__init__.py': '',
    });
    expect(importsOf(result, 'app/main.py')).toEqual([]);
    expect(unresolved(result)).toEqual([]);
  });

  it('does not take a module for the package it wraps', async () => {
    const result = await deps({
      'app/__init__.py': '', 'app/dbs/redis.py': 'import redis\nfrom redis.client import Redis\n', 'app/dbs/cache.py': 'import redis\n',
      'app/dbs/impl/__init__.py': '', 'app/dbs/impl/milvus.py': 'import impl\n', 'scripts/yaml.py': 'import yaml.nodes\n',
    });
    expect(result.entries.flatMap((entry) => entry.imports)).toEqual([]);
    expect(unresolved(result)).toEqual([]);
  });

  it('marks a script importing its neighbour as inferred', async () => {
    const result = await deps({ 'scripts/run.py': 'import helpers\n', 'scripts/helpers.py': '' });
    expect(importsOf(result, 'scripts/run.py')).toEqual(['scripts/helpers.py']);
    expect(inferredOf(result, 'scripts/run.py')).toEqual(['scripts/helpers.py']);
  });
});

describe('Java and Kotlin modules', () => {
  it('matches imports to the files that declare the types', async () => {
    const result = await deps({
      'src/main/java/org/x/App.java': [
        'package org.x;', '/* import org.x.model.Hidden; */', 'import java.util.List;', 'import org.x.model.User;',
        'import org.x.model.User.Role;', 'import static org.x.util.Text.trim;', 'import org.x.kt.greet;', 'import org.x.model.Missing;',
        'class App { String s = "import org.x.model.Hidden;"; }',
      ].join('\n'),
      'src/main/java/org/x/model/User.java': 'package org.x.model; public class User { enum Role { A } }',
      'src/main/java/org/x/model/Hidden.java': 'package org.x.model; class Hidden {}',
      'src/main/java/org/x/util/Text.java': 'package org.x.util; public class Text { static String trim(String s) { return s; } }',
      'src/main/kotlin/org/x/kt/Greet.kt': 'package org.x.kt\nimport org.x.model.User as Person\nfun greet(who: Person) = who\n',
    });
    expect(importsOf(result, 'src/main/java/org/x/App.java')).toEqual([
      'src/main/java/org/x/model/User.java', 'src/main/java/org/x/util/Text.java', 'src/main/kotlin/org/x/kt/Greet.kt',
    ]);
    expect(importsOf(result, 'src/main/kotlin/org/x/kt/Greet.kt')).toEqual(['src/main/java/org/x/model/User.java']);
    expect(unresolved(result)).toEqual([expect.stringContaining('org.x.model.Missing')]);
  });

  it('reads `import a.b.*` as the types the file uses, and says they are inferred', async () => {
    const result = await deps({
      'src/A.java': 'package a; import b.*; class A { One one; void f() { Two.go(); } Own own; }',
      'src/Own.java': 'package a; class Own {}',
      'src/b/One.java': 'package b; public class One {}', 'src/b/Two.java': 'package b; public class Two { public static void go() {} }',
      'src/b/Unused.java': 'package b; public class Unused {}', 'src/b/Own.java': 'package b; public class Own {}',
    });
    expect(importsOf(result, 'src/A.java')).toEqual(['src/b/One.java', 'src/b/Two.java']);
    expect(inferredOf(result, 'src/A.java')).toEqual(['src/b/One.java', 'src/b/Two.java']);
  });

  it('picks the class of the build module the importer depends on, or none', async () => {
    const pom = (name: string, dependency = ''): string =>
      `<project><artifactId>${name}</artifactId><dependencies>${dependency === '' ? '' : `<dependency><artifactId>${dependency}</artifactId></dependency>`}</dependencies></project>`;
    const result = await deps({
      'one/pom.xml': pom('one'), 'one/src/main/java/c/T.java': 'package c; public class T {}',
      'two/pom.xml': pom('two'), 'two/src/main/java/c/T.java': 'package c; public class T {}',
      'app/pom.xml': pom('app', 'two'), 'app/src/main/java/App.java': 'import c.T; class App {}',
      'other/pom.xml': pom('other'), 'other/src/main/java/Other.java': 'import c.T; class Other {}',
    });
    expect(importsOf(result, 'app/src/main/java/App.java')).toEqual(['two/src/main/java/c/T.java']);
    expect(importsOf(result, 'other/src/main/java/Other.java')).toEqual([]);
    expect(unresolved(result)).toEqual([expect.stringContaining('other/src/main/java/Other.java')]);
  });
});

describe('Go packages', () => {
  it('takes vendored packages for the external code they are', async () => {
    const result = await deps({
      'go.mod': 'module shop\n\nrequire example.org/x v1.0.0\n', 'main.go': 'package main\n\nimport "example.org/x"\n',
      'vendor/example.org/x/x.go': 'package x\n',
    });
    expect(result.entries.map((entry) => [entry.module, entry.imports])).toEqual([['.', []]]);
    expect(unresolved(result)).toEqual([]);
  });

  it('resolves import paths through go.mod, per package', async () => {
    const result = await deps({
      'go.mod': 'module corp.dev\n\ngo 1.22\n\nrequire (\n\tcorp.dev/sdk v1.2.0\n\tgithub.com/x/y v0.1.0 // indirect\n)\n',
      'main.go': 'package main\n\nimport (\n\t"fmt"\n\tdb "corp.dev/internal/db"\n\t_ "corp.dev/sdk/client"\n\t"corp.dev/gen"\n)\n\nfunc main() {}\n',
      'internal/db/a.go': '/*\nfunc comment\n*/\npackage db\n\nimport "corp.dev/internal/log"\n\nvar x = `import "corp.dev/internal/fake"`\n',
      'internal/db/b.go': 'package db\n\nimport "corp.dev/internal/log"\n',
      'internal/db/a_test.go': 'package db\n\nimport "corp.dev/internal/fake"\n',
      'internal/db/gen.go': '//go:build ignore\n\npackage main\n\nimport "corp.dev/internal/fake"\n',
      'internal/log/log.go': 'package log\n', 'internal/fake/fake.go': 'package fake\n',
      'tools/go.mod': 'module corp.dev/tools\n', 'tools/t.go': 'package main\n\nimport "corp.dev/internal/log"\n',
    });
    expect(importsOf(result, '.')).toEqual(['internal/db']);
    expect(importsOf(result, 'internal/db')).toEqual(['internal/log']);
    expect(importsOf(result, 'tools')).toEqual(['internal/log']);
    expect(result.entries.find((entry) => entry.module === 'internal/db')).toMatchObject({
      unit: 'package', files: [{ file: 'internal/db/a.go' }, { file: 'internal/db/b.go' }],
      importSources: [{ file: 'internal/db/a.go', line: 6 }],
    });
    // `corp.dev/sdk` is a required module; `corp.dev/gen` can only be a missing directory.
    expect(unresolved(result)).toEqual([expect.stringMatching(/main\.go: 1 import.*corp\.dev\/gen\./)]);
  });

  it('never cuts a header inside a comment', () => {
    expect(goHeader('package a\nimport "b"\nfunc f() {}')).toBe('package a\nimport "b"\n');
    const commented = '/*\ntype T\n*/\npackage a\nimport "b"\n';
    expect(goHeader(commented)).toBe(commented);
  });
});

describe('.NET projects', () => {
  it('reads project references, whatever slashes and case they use', async () => {
    const result = await deps({
      'Shop.sln': '',
      'src/Api/Api.csproj': '<Project><ItemGroup>\n<!-- <ProjectReference Include="..\\Old\\Old.csproj" /> -->\n<ProjectReference Include="..\\core\\Core.csproj" /><ProjectReference Include="$(MSBuildThisFileDirectory)../Data/Data.csproj"><Private>false</Private></ProjectReference>\n<ProjectReference Include="$(Shared)\\X.csproj" /></ItemGroup></Project>',
      'src/Api/Controllers/Home.cs': 'using Shop.Core;', 'src/Core/Core.csproj': '<Project/>', 'src/Data/Data.csproj': '<Project/>', 'src/Old/Old.csproj': '<Project/>',
      'Directory.Build.props': '<Project><ItemGroup><ProjectReference Include="a.csproj" /></ItemGroup></Project>',
    });
    expect(importsOf(result, 'src/Api/Api.csproj')).toEqual(['src/Core/Core.csproj', 'src/Data/Data.csproj']);
    expect(result.entries.find((entry) => entry.module === 'src/Api/Api.csproj')).toMatchObject({
      unit: 'project', extractionMethod: 'manifest', files: [{ file: 'src/Api/Controllers/Home.cs' }], importSources: [{ line: 3 }, { line: 3 }],
    });
    expect(unresolved(result)).toEqual([expect.stringContaining('$(Shared)')]);
    expect(result.gaps.map((gap) => gap.kind)).toContain('project-references-not-applied');
  });

  it('expands an Include with several projects or a wildcard', () => {
    expect(readProjectReferences(`<ProjectReference\n Include='a.csproj; b.csproj' />`).map((item) => item.include)).toEqual(['a.csproj', 'b.csproj']);
  });
});

describe('JavaScript and TypeScript modules', () => {
  it('keeps packages apart from files when tsconfig sets a baseUrl', async () => {
    const result = await deps({
      'web/tsconfig.json': '{"compilerOptions":{"baseUrl":"."}}', 'web/src/b.ts': '',
      'web/src/a.ts': "import React from 'react';\nimport { b } from 'src/b';\nimport c = require('./c');\nimport 'src/a.module.css';\nimport 'normalize.css';\nimport 'katex/dist/katex.css';\n", 'web/src/c.ts': '',
    });
    expect(result.entries.find((entry) => entry.module === 'web/src/a.ts')).toMatchObject({ imports: ['web/src/b.ts', 'web/src/c.ts'], externals: ['katex', 'normalize.css', 'react'] });
    expect(result.gaps).toEqual([]);
  });

  it('follows the aliases Nuxt defines, as inferred dependencies', async () => {
    const result = await deps({
      'ui/nuxt.config.ts': 'export default defineNuxtConfig({})', 'ui/app/lib/api.ts': '', 'ui/shared.ts': '',
      'ui/app/a.ts': "import { x } from '~/lib/api';\nimport s from '~~/shared';\nimport C from '~/C.vue';\nimport n from '~/none';\nimport vue from 'vue';\n",
    });
    expect(result.entries.find((entry) => entry.module === 'ui/app/a.ts')).toMatchObject({
      imports: ['ui/app/lib/api.ts', 'ui/shared.ts'], inferredImports: ['ui/app/lib/api.ts', 'ui/shared.ts'], externals: ['vue'],
    });
    expect(unresolved(result)).toEqual([expect.stringContaining('~/none')]);
  });

  it('resolves declaration files, module kinds, bundler queries and directories written with a slash', async () => {
    const result = await deps({
      'tsconfig.json': '{"compilerOptions":{"paths":{"@ui*":["./ui/*"]}}}', 'ui/index.ts': '', 'types.d.ts': '', 'job.ts': '', 'esm.mts': '', 'lib/index.js': '',
      'a.ts': "import type { T } from './types';\nimport W from './job?worker&inline';\nimport e from './esm.mjs';\nimport l from './lib/';\nimport u from '@ui';\nimport i from './icon.svg?react';\n",
    });
    expect(importsOf(result, 'a.ts')).toEqual(['esm.mts', 'job.ts', 'lib/index.js', 'types.d.ts', 'ui/index.ts']);
    expect(unresolved(result)).toEqual([]);
  });

  it('adds nothing to an entry that needs none of the new fields', async () => {
    const result = await deps({ 'a.ts': "import './b';", 'b.ts': '' });
    expect(Object.keys(result.entries[0] ?? {})).toEqual(['id', 'source', 'extractionMethod', 'certainty', 'module', 'imports', 'externals']);
  });
});

describe('languages without a reader', () => {
  it('says which languages are not read, with or without other code', async () => {
    const only = await deps({ 'app/a.rb': '', 'app/b.rb': '', 'lib/c.php': '' });
    expect(only.applicable).toBe(false);
    expect(only.skips.map((item) => item.message).join('\n')).toMatch(/Ruby are not read \(2 file\(s\)\)[\s\S]*PHP are not read \(1 file/);
    const mixed = await deps({ 'x.ts': '' });
    expect(mixed.coverage?.map((item) => [item.language, item.status])).toEqual([
      ['Ruby', 'unsupported'], ['JavaScript / TypeScript', 'read'], ['PHP', 'unsupported'],
    ]);
    // Not a gap: an upgrade must not report new unresolved items for code nobody touched.
    expect(mixed.gaps).toEqual([]);
  });
});

describe('module dependencies in the evidence graph', () => {
  const files = {
    'go.mod': 'module m\n', 'api/api.go': 'package api\n\nimport "m/store"\n', 'store/a.go': 'package store\n\nimport "m/util"\n',
    'store/b.go': 'package store\n', 'util/u.go': 'package util\n', 'cli/c.go': 'package cli\n\nimport "m/util"\n',
  };
  const extract = async () => runExtraction({ config: await loadConfig({ root }), logger: silent });

  it('leads from any file of a package to what depends on it, and not to what it imports', async () => {
    await write(files);
    const run = await extract();
    const impact = (file: string): readonly string[] => analyzeChangeImpact({
      current: run.graph, changes: { base: 'HEAD', changes: [{ file, status: 'modified' }] } as never,
    }).files[0]!.impacted.filter((item) => item.node.kind === 'module').map((item) => item.node.label);
    expect(impact('store/b.go')).toEqual(['store', 'api']);
    expect(impact('store/a.go')).toEqual(['store', 'api']);
    expect([...impact('util/u.go')].sort()).toEqual(['api', 'cli', 'store', 'util']);
  });

  it('is identical on a second run', async () => {
    await write(files);
    const [first, second] = [await extract(), await extract()];
    expect(second.context.evidenceFingerprint).toBe(first.context.evidenceFingerprint);
  });

  it('does not call a module of another language unused because nothing imports it', async () => {
    await write({ 'A.java': 'package a; class A {}', 'b.py': '' });
    const none = (await computeFindings(await extract())).findings.find((finding) => finding.id === 'unreachable-modules');
    expect(none).toMatchObject({ items: [], unavailable: expect.stringContaining('JavaScript and TypeScript') });
    await write({ 'src/lonely.ts': '' });
    const some = (await computeFindings(await extract())).findings.find((finding) => finding.id === 'unreachable-modules');
    expect(some?.items.map((item) => item.label)).toEqual(['src/lonely.ts']);
  });
});

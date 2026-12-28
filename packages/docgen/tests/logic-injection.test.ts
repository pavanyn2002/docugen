import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { LogicProject } from '../src/logic/project.js';

const roots: string[] = [];
afterEach(async () => { await Promise.all(roots.splice(0).map((root) => fs.rm(root, { recursive: true, force: true }))); });

async function resolves(files: Readonly<Record<string, string>>, file: string, unit: string, chain: readonly string[]): Promise<readonly string[]> {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'docgen-inject-'));
  roots.push(root);
  for (const [name, text] of Object.entries(files)) await fs.writeFile(path.join(root, name), text);
  const project = await LogicProject.open(root, []);
  const logic = await project.file(file);
  const found = logic?.byName.get(unit);
  if (logic === undefined || found === undefined) throw new Error(`no ${unit} in ${[...(logic?.byName.keys() ?? [])].join(', ')}`);
  const refs = await project.resolve({ file: logic, ...(found.owner === undefined ? {} : { owner: found.owner }), texts: found.statements.map((statement) => statement.text) }, chain);
  return refs.map((ref) => `${ref.file}#${ref.unit.name}`);
}

// A second class with the same method name, so nothing can be found by a unique name.
describe('a service injected through the constructor is followed to its method', () => {
  it('NestJS: a parameter property', async () => {
    expect(await resolves({
      'a.controller.ts': "import { AlbumService } from './a.service.js';\n@Controller('a')\nexport class AController {\n  constructor(private service: AlbumService) {}\n  @Get()\n  getAll(q: Q) {\n    return this.service.getAll(q);\n  }\n}\n",
      'a.service.ts': 'export class AlbumService {\n  getAll(q: Q) {\n    return q;\n  }\n}\nexport class Other {\n  getAll() {\n    return 1;\n  }\n}\n',
    }, 'a.controller.ts', 'AController.getAll', ['this', 'service', 'getAll'])).toEqual(['a.service.ts#AlbumService.getAll']);
  });

  it('PHP: a promoted property', async () => {
    expect(await resolves({
      'A.php': "<?php\nclass AController {\n  public function __construct(private AlbumService $service) {}\n  public function index() {\n    return $this->service->getAll();\n  }\n}\n",
      'S.php': '<?php\nclass AlbumService {\n  public function getAll() {\n    return 1;\n  }\n}\nclass Other {\n  public function getAll() {\n    return 2;\n  }\n}\n',
    }, 'A.php', 'AController.index', ['this', 'service', 'getAll'])).toEqual(['S.php#AlbumService.getAll']);
  });

  it('Kotlin: a primary constructor', async () => {
    expect(await resolves({
      'A.kt': 'class AController(private val service: AlbumService) {\n  fun index(): Int {\n    return service.getAll()\n  }\n}\n',
      'S.kt': 'class AlbumService {\n  fun getAll(): Int {\n    return 1\n  }\n}\nclass Other {\n  fun getAll(): Int {\n    return 2\n  }\n}\n',
    }, 'A.kt', 'AController.index', ['service', 'getAll'])).toContain('S.kt#AlbumService.getAll');
  });

  it('C#: a primary constructor', async () => {
    expect(await resolves({
      'A.cs': 'public class AController(AlbumService service) {\n  public int Index() {\n    return service.GetAll();\n  }\n}\n',
      'S.cs': 'public class AlbumService {\n  public int GetAll() {\n    return 1;\n  }\n}\npublic class Other {\n  public int GetAll() {\n    return 2;\n  }\n}\n',
    }, 'A.cs', 'AController.Index', ['service', 'GetAll'])).toContain('S.cs#AlbumService.GetAll');
  });
});

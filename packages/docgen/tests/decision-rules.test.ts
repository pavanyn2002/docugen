import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { LogicProject } from '../src/logic/project.js';
import { rulesOf } from '../src/logic/rules.js';
import { runSyncCommand } from '../src/commands/sync.js';
import { sayRule } from '../src/render/pages/rules.js';
import type { Logger } from '../src/util/logger.js';

const roots: string[] = [];
afterEach(async () => { await Promise.all(roots.splice(0).map((root) => fs.rm(root, { recursive: true, force: true }))); });

async function open(files: Readonly<Record<string, string>>): Promise<string> {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'docgen-rules-'));
  roots.push(root);
  for (const [name, text] of Object.entries(files)) await fs.writeFile(path.join(root, name), text);
  return root;
}
async function rules(files: Readonly<Record<string, string>> | string, file: string, symbol: string): Promise<readonly string[]> {
  const project = await LogicProject.open(typeof files === 'string' ? files : await open(files), []);
  const logic = await project.file(file);
  const unit = logic?.byName.get(symbol);
  if (logic === undefined || unit === undefined) throw new Error(`no ${symbol}`);
  return (await rulesOf(project, logic, unit)).rules.map((rule, index) => sayRule(rule, index === 0));
}
const fixture = (name: string): string => path.join(import.meta.dirname, 'fixtures', name);

describe('decision rules of the refund service', () => {
  it('states every rule, in order, with its boundaries', async () => {
    expect(await rules(fixture('refund-fastapi'), 'app.py', 'submit_refund')).toEqual([
      'When `total_cents` is at most 0, or `days` is less than 0: responds with 422 (“Invalid input”). `days` equal to 0 does not meet this condition.',
      'When `final_sale` holds, or `days` is more than (60 when `premium` holds, otherwise 30): responds with 409 (“Not eligible”). `days` equal to 60 or 30 does not meet this condition.',
      'Otherwise returns `{ "refund_cents": refund(total_cents, premium) }`.',
    ]);
    expect(await rules(fixture('refund-fastapi'), 'app.py', 'refund')).toEqual([
      'When `premium` holds: returns `total_cents`.',
      'Otherwise returns `total_cents - 500`, never below 0.',
    ]);
  });

  it('gives the values of constants imported from another module', async () => {
    expect((await rules(fixture('refund-fastapi-split'), 'app.py', 'submit_refund'))[1]).toContain('`PREMIUM_WINDOW_DAYS` (60) when `premium` holds, otherwise `STANDARD_WINDOW_DAYS` (30)');
    expect((await rules(fixture('refund-fastapi-split'), 'pricing.py', 'refund'))[1]).toContain('`STANDARD_FEE_CENTS` is 500');
  });

  it('writes a page that links each rule to its line and each entry point to the functions it uses', async () => {
    const root = await open({});
    await fs.cp(fixture('refund-fastapi-split'), root, { recursive: true });
    const none = (): void => {};
    await runSyncCommand({ cwd: root, logger: { info: none, warn: none, error: none, debug: none, heading: none, output: none } as unknown as Logger });
    const page = await fs.readFile(path.join(root, 'docs/generated/rules.md'), 'utf8');
    expect(page).toContain('- `POST /refund`: `submit_refund`, `get_member`, `refund`');
    expect(page).toMatch(/never below 0\. \[L7\]\(\.\.\/\.\.\/pricing\.py#L7\)/);
  });
});

describe('reading decisions', () => {
  it('nested conditions keep every enclosing condition', async () => {
    expect(await rules({ 'a.py': 'def f(a, b):\n    if a:\n        if b > 3:\n            raise ValueError("no")\n        return 1\n    return 2\n' }, 'a.py', 'f')).toEqual([
      'When `a` holds, and when `b` is more than 3: raises `ValueError` (“no”). `b` equal to 3 does not meet this condition.',
      'When `a` holds: returns 1.',
      'Otherwise returns 2.',
    ]);
  });

  it('switch, match and case, with and without a subject', async () => {
    const expected = ['When `tier` is "gold": returns 0.', 'When `tier` is "silver" or "bronze": returns 5.', 'When no case matches: returns 9.'];
    expect(await rules({ 'a.py': 'def f(tier):\n    match tier:\n        case "gold":\n            return 0\n        case "silver" | "bronze":\n            return 5\n        case _:\n            return 9\n' }, 'a.py', 'f')).toEqual(expected);
    expect(await rules({ 'a.go': 'package a\n\nfunc F(tier string) int {\n\tswitch tier {\n\tcase "gold":\n\t\treturn 0\n\tcase "silver", "bronze":\n\t\treturn 5\n\tdefault:\n\t\treturn 9\n\t}\n}\n' }, 'a.go', 'F')).toEqual(expected);
    expect((await rules({ 'a.go': 'package a\n\nfunc F(a int) int {\n\tswitch {\n\tcase a > 5:\n\t\treturn 1\n\tdefault:\n\t\treturn 2\n\t}\n}\n' }, 'a.go', 'F'))[0]).toContain('When `a` is more than 5: returns 1');
  });

  it('else branches say what did not hold', async () => {
    expect(await rules({ 'a.ts': 'export function f(a: number) {\n  if (a >= 10) { return 1; } else if (a < 0) { return 2; } else { return 3; }\n}\n' }, 'a.ts', 'f')).toEqual([
      'When `a` is at least 10: returns 1.',
      'Otherwise, when `a` is less than 0: returns 2. `a` equal to 0 does not meet this condition.',
      'When none of those holds: returns 3.',
    ]);
  });

  it('`and` binds tighter than `or`, and negation is carried through', async () => {
    expect(await rules({ 'a.py': 'def f(a, b, c):\n    if a or b and not c:\n        return 1\n    if not (a and b == 2):\n        return 2\n    return 3\n' }, 'a.py', 'f')).toEqual([
      'When `a` holds, or (`b` holds and `c` does not hold): returns 1.',
      'When `a` does not hold, or `b` is not 2: returns 2.',
      'Otherwise returns 3.',
    ]);
  });

  it('a local is explained only when it has one value on every path', async () => {
    const one = await rules({ 'a.py': 'def f(d, vip):\n    limit = 60 if vip else 30\n    if d > limit:\n        return False\n    return True\n' }, 'a.py', 'f');
    expect(one[0]).toBe('When `d` is more than `limit` (60 when `vip` holds, otherwise 30): returns `False`. `d` equal to 60 or 30 does not meet this condition.');
    const two = await rules({ 'a.py': 'def f(d, vip):\n    limit = 30\n    if vip:\n        limit = 60\n    if d > limit:\n        return False\n    return True\n' }, 'a.py', 'f');
    expect(two[0]).toBe('When `d` is more than `limit`: returns `False`.');
    const changed = await rules({ 'a.py': 'def f(d):\n    limit = 30\n    limit += d\n    if d > limit:\n        return False\n    return True\n' }, 'a.py', 'f');
    expect(changed[0]).toBe('When `d` is more than `limit`: returns `False`.');
  });

  it('a `let` or a computed constant is not given a value', async () => {
    const files = { 'a.ts': 'let LIMIT = 5;\nconst OTHER = Number(process.env.X);\nexport function f(a: number) {\n  if (a > LIMIT || a > OTHER) return 1;\n  return 2;\n}\n' };
    expect((await rules(files, 'a.ts', 'f'))[0]).toBe('When `a` is more than `LIMIT`, or `a` is more than `OTHER`: returns 1.');
  });

  it('a condition it cannot put into words is shown as code', async () => {
    const [first] = await rules({ 'a.py': 'def f(xs):\n    if any(x.late for x in xs):\n        return 1\n    return 2\n' }, 'a.py', 'f');
    expect(first).toBe('When `any(x.late for x in xs)` holds: returns 1.');
  });

  it('items skipped in a loop are said to be skipped', async () => {
    expect(await rules({ 'a.py': 'def f(xs):\n    for x in xs:\n        if x.done:\n            continue\n        x.state = "late"\n' }, 'a.py', 'f')).toEqual([
      'When inside `for x in xs`, and when `x.done` holds: skips to the next one.',
      'When inside `for x in xs`: sets `x.state` to "late".',
    ]);
  });

  it('a callback\'s return is not the function\'s, but what it throws is', async () => {
    expect(await rules({ 'a.ts': "export function f(xs: X[]) {\n  const ys = xs.map((x) => { if (x.a) { return 1; } throw new Error('bad'); });\n  if (ys.length === 0) return null;\n  return ys;\n}\n" }, 'a.ts', 'f')).not.toContain('When `x.a` holds: returns 1.');
  });

  it('a function that decides nothing has no rules', async () => {
    expect(await rules({ 'a.py': 'def f(a):\n    return g(a)\n' }, 'a.py', 'f')).toEqual([]);
  });

  const statuses: readonly [string, string, string, string][] = [
    ['NestJS exceptions', 'a.ts', "import { ConflictException } from '@nestjs/common';\nexport function f(a) {\n  if (a) throw new ConflictException('taken');\n}\n", 'responds with 409 (“taken”)'],
    ['the same name from elsewhere', 'a.ts', "import { ConflictException } from './errors';\nexport function f(a) {\n  if (a) throw new ConflictException('taken');\n}\n", 'raises `ConflictException` (“taken”)'],
    ['Express', 'a.ts', "export function f(a, res) {\n  if (a) return res.status(403).json({ error: 'no' });\n}\n", 'responds with 403'],
    ['Go net/http', 'a.go', 'package a\n\nfunc f(w http.ResponseWriter, a bool) {\n\tif a {\n\t\thttp.Error(w, "gone", http.StatusGone)\n\t\treturn\n\t}\n}\n', 'responds with 410 (“gone”)'],
    ['Rails', 'a.rb', 'def f(a)\n  return head :forbidden unless a.ok?\nend\n', 'responds with 403'],
    ['Laravel', 'a.php', '<?php\nfunction f($a) {\n  if ($a > 5) { abort(422, "big"); }\n}\n', 'responds with 422 (“big”)'],
    ['Spring', 'A.java', 'class A {\n  void f(int a) {\n    if (a > 5) {\n      throw new ResponseStatusException(HttpStatus.UNPROCESSABLE_ENTITY, "big");\n    }\n  }\n}\n', 'responds with 422 (“big”)'],
    ['ASP.NET Core', 'A.cs', 'class A {\n  IActionResult f(int a) {\n    if (a > 5) return NotFound("none");\n    return Ok(a);\n  }\n}\n', 'responds with 404 (“none”)'],
  ];
  it.each(statuses)('%s', async (_, file, text, outcome) => {
    const symbol = /^[AB]\./.test(file) ? 'A.f' : 'f';
    expect((await rules({ [file]: text }, file, symbol))[0]).toContain(outcome);
  });
});

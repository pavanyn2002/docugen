import { describe, expect, it } from 'vitest';
import { buildCli, HELP_GROUPS } from '../src/cli.js';

function rootHelp(): string {
  const program = buildCli();
  program.configureOutput({ getOutHelpWidth: () => 200 });
  return program.helpInformation();
}

describe('grouped --help', () => {
  it('lists every top-level command exactly once, in its group', () => {
    const help = rootHelp();
    const names = buildCli().commands.map((command) => command.name());
    for (const name of names) {
      const lines = help.split('\n').filter((line) => new RegExp(`^  ${name}(\\s|$)`).test(line));
      expect(lines, name).toHaveLength(1);
    }
    // Groups appear in order, core first.
    const order = HELP_GROUPS.map(([title]) => help.indexOf(`${title}:`));
    expect(order.every((position) => position > 0)).toBe(true);
    expect([...order].sort((a, b) => a - b)).toEqual(order);
    expect(help.indexOf('  extract ')).toBeLessThan(help.indexOf('  bootstrap '));
  });

  it('names no command that does not exist, and leaves only help ungrouped', () => {
    const names = new Set(buildCli().commands.map((command) => command.name()));
    const grouped = HELP_GROUPS.flatMap(([, members]) => members);
    expect(grouped.filter((name) => !names.has(name))).toEqual([]);
    expect(new Set(grouped).size).toBe(grouped.length);
    const help = rootHelp();
    const other = help.slice(help.indexOf('Other:'));
    expect(other.split('\n').filter((line) => line.startsWith('  ')).map((line) => line.trim().split(/\s/)[0])).toEqual(['help']);
  });

  it('keeps subcommand help unchanged', () => {
    const check = buildCli().commands.find((command) => command.name() === 'check');
    const help = check?.helpInformation() ?? '';
    expect(help.startsWith('Usage: docgen check [options]')).toBe(true);
    expect(help).not.toContain('Core (');
  });
});

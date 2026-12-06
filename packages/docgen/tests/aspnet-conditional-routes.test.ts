import { beforeAll, describe, expect, it } from 'vitest';
import { analyseAspNetSources, loadAspNetGrammar } from '../src/extract/endpoints/aspnet.js';
import { resolveDuplicates } from '../src/extract/endpoints/index.js';

// bitwarden's util/Server/Startup.cs maps `GET /alive` once in the first branch
// of an if / else if / else chain and again in its final else. Only one branch
// runs, yet the two registrations used to be reported as competing.

beforeAll(() => loadAspNetGrammar());

const duplicates = (files: Record<string, string>) => {
  const result = analyseAspNetSources(new Map(Object.entries(files)));
  const entries = result.entries.map((entry) => ({ ...entry, application: 'app', finalPathResolved: true }));
  return { entries, gaps: resolveDuplicates(entries).duplicateGaps };
};

const program = (body: string) => ({
  'Program.cs': ['var app = WebApplication.Create(args);', ...body.split('\n'), 'app.Run();'].join('\n'),
});

describe('ASP.NET minimal API registrations in exclusive if/else branches', () => {
  it('does not report the bitwarden Startup.Configure shape as a duplicate', () => {
    const { entries, gaps } = duplicates({
      'Startup.cs': `
public class Startup
{
    public void Configure(IApplicationBuilder app, IConfiguration configuration)
    {
        if (configuration.GetValue<bool?>("serveUnknown") ?? false)
        {
            app.UseRouting();
            app.UseEndpoints(endpoints =>
            {
                endpoints.MapGet("/alive",
                    async context => await context.Response.WriteAsync("up"));
            });
        }
        else if (configuration.GetValue<bool?>("webVault") ?? false)
        {
            if (!string.IsNullOrEmpty("x"))
            {
                app.UseEndpoints(endpoints => { endpoints.MapGet("/app-id.json", async context => { }); });
            }
        }
        else
        {
            app.UseRouting();
            app.UseEndpoints(endpoints =>
            {
                endpoints.MapGet("/alive",
                    async context => await context.Response.WriteAsync("up"));
            });
        }
    }
}
`,
    });
    const alive = entries.filter((entry) => entry.path === '/alive');
    expect(alive.map((entry) => entry.source.line)).toEqual([11, 27]);
    expect(alive.map((entry) => entry.exclusiveBranches?.map((key) => key.replace(/^.*@\d+/, '')))).toEqual([['#0'], ['#2']]);
    expect(gaps).toEqual([]);
  });

  it('follows registrar calls made in different branches, and braceless branches', () => {
    expect(
      duplicates({
        ...program(
          [
            'if (args.Length > 0) MapV1(app);',
            'else',
            '{',
            '    MapV2(app);',
            '}',
            'if (args.Length > 1) app.MapGet("/b", () => 1);',
            'else if (args.Length > 2) app.MapGet("/b", () => 2);',
            'else app.MapGet("/b", () => 3);',
          ].join('\n'),
        ),
        'Endpoints.cs': [
          'public static class Endpoints',
          '{',
          '    public static void MapV1(this IEndpointRouteBuilder routes) { routes.MapGet("/a", () => 1); }',
          '    public static void MapV2(this IEndpointRouteBuilder routes) { routes.MapGet("/a", () => 2); }',
          '}',
        ].join('\n'),
      }).gaps,
    ).toEqual([]);
  });

  it('keeps reporting registrations that can both run', () => {
    const cases = [
      // Same branch.
      'if (args.Length > 0)\n{\n    app.MapGet("/x", () => 1);\n    app.MapGet("/x", () => 2);\n}\nelse { }',
      // One unconditional, one conditional.
      'app.MapGet("/x", () => 1);\nif (args.Length > 0) { app.MapGet("/x", () => 2); } else { }',
      // Two separate ifs: both conditions can hold.
      'if (args.Length > 0) { app.MapGet("/x", () => 1); }\nif (args.Length > 1) { app.MapGet("/x", () => 2); }',
      // A loop can take each branch on a different iteration.
      'foreach (var arg in args)\n{\n    if (arg == "a") { app.MapGet("/x", () => 1); }\n    else { app.MapGet("/x", () => 2); }\n}',
    ];
    for (const body of cases) {
      const { gaps } = duplicates(program(body));
      expect(gaps.map((gap) => gap.kind), body).toEqual(['duplicate-endpoint']);
    }
  });

  it('reports the registrations that compete, not those excluded by a branch', () => {
    const { gaps } = duplicates(
      program(
        [
          'if (args.Length > 0)',
          '{',
          '    app.MapGet("/x", () => 1);',
          '    app.MapGet("/x", () => 2);',
          '}',
          'else',
          '{',
          '    app.MapGet("/x", () => 3);',
          '}',
        ].join('\n'),
      ),
    );
    expect(gaps).toHaveLength(1);
    expect(gaps[0]?.message).toContain('registered 2 times');
    expect(gaps[0]?.message).toContain('Program.cs:4, Program.cs:5');
  });
});

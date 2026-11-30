import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { extractSpringEndpoints } from '../src/extract/endpoints/spring.js';

const roots: string[] = [];
afterAll(async () => {
  await Promise.all(roots.map((root) => fs.rm(root, { recursive: true, force: true })));
});

async function repo(files: Record<string, string>): Promise<string> {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'docgen-spring-security-'));
  roots.push(root);
  for (const [name, contents] of Object.entries(files)) {
    await fs.mkdir(path.dirname(path.join(root, name)), { recursive: true });
    await fs.writeFile(path.join(root, name), contents);
  }
  return root;
}

const CONTROLLER =
  'package app;\nimport org.springframework.web.bind.annotation.*;\n@RestController\n@RequestMapping("/orders")\n' +
  'public class OrderController {\n  @GetMapping\n  public String list() { return ""; }\n}\n';

describe('Spring Security configuration', () => {
  // Access in a Spring Boot app is usually decided by URL pattern in a
  // SecurityFilterChain, not by controller annotations. Those rules are not
  // interpreted, so the guard column was silently empty on protected routes.
  it('reports access rules configured outside the controllers as a gap', async () => {
    const root = await repo({
      'src/main/java/app/OrderController.java': CONTROLLER,
      'src/main/java/app/SecurityConfig.java':
        'package app;\nimport org.springframework.context.annotation.Bean;\n' +
        'import org.springframework.security.config.annotation.web.builders.HttpSecurity;\n' +
        'import org.springframework.security.web.SecurityFilterChain;\n' +
        'public class SecurityConfig {\n  @Bean\n  SecurityFilterChain chain(HttpSecurity http) throws Exception {\n' +
        '    return http.authorizeHttpRequests(a -> a.requestMatchers("/orders/**").authenticated()).build();\n  }\n}\n',
    });
    const result = await extractSpringEndpoints({ root, exclude: [] });
    expect(result.entries.map((entry) => `${entry.method} ${entry.path}`)).toEqual(['GET /orders']);
    const gaps = result.gaps.filter((gap) => gap.kind === 'spring-security-config-not-read');
    expect(gaps).toHaveLength(1);
    // The first real use, not the import line that names the type.
    expect(gaps[0]?.source).toEqual({ file: 'src/main/java/app/SecurityConfig.java', line: 7 });
  });

  it('says nothing when there is no such configuration, or it is only mentioned in a comment', async () => {
    const root = await repo({
      'src/main/java/app/OrderController.java': CONTROLLER,
      'src/main/java/app/Notes.java': 'package app;\n// TODO: add a SecurityFilterChain with HttpSecurity rules\npublic class Notes {}\n',
    });
    const result = await extractSpringEndpoints({ root, exclude: [] });
    expect(result.gaps.filter((gap) => gap.kind === 'spring-security-config-not-read')).toEqual([]);
  });
});

/**
 * Globs for test code in the languages read heuristically.
 *
 * A test suite routinely declares throwaway applications: a Flask app with a
 * `/fake` route, a stub `@RestController`, an entity that exists only to
 * exercise a repository. Documenting those describes software nobody ships, so
 * the Python, JVM and Go readers leave test sources out.
 */
export const PYTHON_TEST_GLOBS: readonly string[] = Object.freeze([
  '**/tests/**',
  '**/test/**',
  '**/test_*.py',
  '**/*_test.py',
  '**/conftest.py',
]);

export const JVM_TEST_GLOBS: readonly string[] = Object.freeze([
  '**/src/test/**',
  '**/src/androidTest/**',
  '**/src/integrationTest/**',
  '**/*Test.java',
  '**/*Tests.java',
  '**/*IT.java',
  '**/*Test.kt',
  '**/*Tests.kt',
]);

/**
 * JavaScript and TypeScript test code, read by every JS route reader: Express,
 * Fastify, Koa and Hono. directus' `*.test.ts` files build throwaway Express
 * routers that were documented as three endpoints nobody ships.
 */
export const JS_TEST_SOURCE_GLOBS: readonly string[] = Object.freeze([
  '**/*.test.*',
  '**/*.spec.*',
  '**/__tests__/**',
  '**/__mocks__/**',
  '**/__fixtures__/**',
  '**/fixtures/**',
  '**/mocks/**',
  '**/test/**',
  '**/tests/**',
  '**/e2e/**',
  '**/cypress/**',
  '**/playwright/**',
  '**/*.d.ts',
]);

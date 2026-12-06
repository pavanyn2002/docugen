/**
 * What docgen knows about each Go router: the import paths that identify it,
 * the functions that build a router, the types a router value is declared
 * with, and how its registration calls are shaped.
 *
 * Only this table is framework-specific about *recognising* a router. What the
 * calls mean (prefixes, groups, middleware order) is in go-routes.ts.
 */

export type GoFramework = 'gin' | 'echo' | 'fiber' | 'chi' | 'net/http' | 'gorilla' | 'httprouter';

export interface GoFrameworkSpec {
  readonly id: GoFramework;
  /** Import paths; a path matches itself and anything below it (`/v5`). */
  readonly importPaths: readonly string[];
  /** Package functions returning a new root router. */
  readonly constructors: readonly string[];
  /** Types, in the framework's package, whose values are routers. */
  readonly routerTypes: readonly string[];
  /** Echo takes (path, handler, middleware...); the others (path, middleware..., handler). */
  readonly handlerFirst: boolean;
  /**
   * When `Use` takes effect. `ordered`: only for routes registered after it
   * (Gin, Fiber, chi). `root-free`: on the root router it applies to every
   * route whenever it was attached, as Echo's `e.Use` does; on a group it is
   * ordered. `free`: on every router, as gorilla/mux runs a router's
   * middleware when one of its routes matches.
   */
  readonly useOrder: 'ordered' | 'root-free' | 'free';
}

export const GO_FRAMEWORKS: readonly GoFrameworkSpec[] = Object.freeze([
  {
    id: 'gin',
    importPaths: ['github.com/gin-gonic/gin'],
    constructors: ['Default', 'New'],
    routerTypes: ['RouterGroup', 'Engine', 'IRouter', 'IRoutes'],
    handlerFirst: false,
    useOrder: 'ordered',
  },
  {
    id: 'echo',
    importPaths: ['github.com/labstack/echo'],
    constructors: ['New'],
    routerTypes: ['Echo', 'Group'],
    handlerFirst: true,
    useOrder: 'root-free',
  },
  {
    id: 'fiber',
    importPaths: ['github.com/gofiber/fiber'],
    constructors: ['New'],
    routerTypes: ['App', 'Router', 'Group'],
    handlerFirst: false,
    useOrder: 'ordered',
  },
  {
    id: 'chi',
    importPaths: ['github.com/go-chi/chi'],
    constructors: ['NewRouter', 'NewMux'],
    routerTypes: ['Router', 'Mux'],
    handlerFirst: false,
    useOrder: 'ordered',
  },
  {
    id: 'net/http',
    importPaths: ['net/http'],
    constructors: ['NewServeMux'],
    routerTypes: ['ServeMux'],
    handlerFirst: false,
    useOrder: 'ordered',
  },
  {
    id: 'gorilla',
    importPaths: ['github.com/gorilla/mux'],
    constructors: ['NewRouter'],
    routerTypes: ['Router'],
    handlerFirst: false,
    useOrder: 'free',
  },
  {
    id: 'httprouter',
    importPaths: ['github.com/julienschmidt/httprouter'],
    constructors: ['New'],
    routerTypes: ['Router'],
    handlerFirst: false,
    useOrder: 'ordered',
  },
] satisfies GoFrameworkSpec[]);

const BY_ID: ReadonlyMap<GoFramework, GoFrameworkSpec> = new Map(GO_FRAMEWORKS.map((spec) => [spec.id, spec]));

export function frameworkSpec(id: GoFramework): GoFrameworkSpec {
  return BY_ID.get(id) as GoFrameworkSpec;
}

/** The framework an import path belongs to, if any. */
export function frameworkOfImport(importPath: string): GoFramework | undefined {
  for (const spec of GO_FRAMEWORKS) {
    if (spec.importPaths.some((fragment) => importPath === fragment || importPath.startsWith(`${fragment}/`))) return spec.id;
  }
  return undefined;
}

/** Upper-case verbs (Gin, Echo, httprouter) and their title-case spelling (Fiber, chi). */
export const VERBS: ReadonlySet<string> = new Set(['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD', 'OPTIONS']);
export const TITLE_VERBS: ReadonlySet<string> = new Set(['Get', 'Post', 'Put', 'Patch', 'Delete', 'Head', 'Options']);
/** `Handle(path, h)` / `Handle(method, path, h)` and their relatives across the routers. */
export const HANDLE_NAMES: ReadonlySet<string> = new Set(['Handle', 'HandleFunc', 'Method', 'MethodFunc', 'Add', 'Handler', 'HandlerFunc']);

/**
 * Method names that register routes or structure a router, on any framework.
 * A call of one of these on a receiver docgen could not prove to be a router
 * is the completeness audit's concern (see go-audit.ts).
 */
export const REGISTRATION_NAMES: ReadonlySet<string> = new Set([
  ...VERBS,
  ...TITLE_VERBS,
  ...HANDLE_NAMES,
  'Any',
  'All',
  'Match',
  'Group',
  'Route',
  'Mount',
  'PathPrefix',
  'Path',
]);

/** Handler types: a function returning one of these builds a handler or wraps one. */
export const HANDLER_TYPES: ReadonlySet<string> = new Set([
  'http.Handler',
  'http.HandlerFunc',
  'gin.HandlerFunc',
  'echo.HandlerFunc',
  'echo.MiddlewareFunc',
  'fiber.Handler',
  'httprouter.Handle',
]);

/** Parameter types that make a function a request handler (for handler-body reading). */
export const CONTEXT_TYPES: ReadonlySet<string> = new Set([
  '*gin.Context',
  'echo.Context',
  '*fiber.Ctx',
  'fiber.Ctx',
  '*http.Request',
  'http.ResponseWriter',
]);

/** Types whose values are never routers: a call on one is not a registration and not a gap. */
export function isKnownNonRouterType(type: string): boolean {
  const base = type.replace(/^[*\s[\]]+/, '');
  return (
    CONTEXT_TYPES.has(type) ||
    /^(?:string|int\d*|uint\d*|bool|byte|rune|float\d+|error|any|interface\{\}|map\[.*|func\(.*)$/.test(base) ||
    /^(?:http\.(?:Request|ResponseWriter|Header|Client|Response|Cookie)|url\.(?:Values|URL)|context\.Context|sync\.Map|sql\.DB|gorm\.DB|redis\.Client|gin\.Context|echo\.Context|fiber\.Ctx|websocket\.Conn)$/.test(
      base,
    )
  );
}

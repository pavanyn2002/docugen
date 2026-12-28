"""Independent ground truth for a FastAPI project, from the Python AST.

Reads the repository's files as data (never imports or executes them) and
computes every (METHOD, full path) the app registers by following
APIRouter declarations, route decorators, add_api_route calls and the
include_router chain from the FastAPI app down.

Router subclasses that add guards in their constructor
(`super().__init__(dependencies=[Depends(get_current_user)])`) are found from
the syntax tree as well, following subclass chains, so nothing about the
target project is hard-coded.

`guards` of a route are the dependencies FastAPI runs for their effect
(`dependencies=[...]` on the app, router, include or decorator, as written) and
those handler parameters (`user=Depends(f)`, `Security(f)`, `Annotated[T,
Depends(f)]` or a module-level alias of one) whose callable is seen to answer
401 or 403: in its own body, in a repository function it calls, or in a
dependency of its own. A raise that an enclosing `except Exception` turns into
a value does not count. Every other parameter dependency is counted under
`parameter_dependencies` with the verdict, so the split can be checked by eye;
one whose definition is not found is `unclassified`.

usage: python3 -I fastapi_routes.py <repo> <package> <app-module> [source-root] > truth.json
  source-root: directory the package is imported from, when it is not the repository root (e.g. "backend")
"""
import ast
import json
import sys
from pathlib import Path

repo = Path(sys.argv[1])
package = sys.argv[2]           # e.g. "mealie"
app_module = sys.argv[3]        # e.g. "mealie.app"
checkout = repo
if len(sys.argv) > 4:
    repo = repo / sys.argv[4]

VERBS = {"get", "post", "put", "patch", "delete", "head", "options", "trace"}


def router_class_guards(repo: Path, package: str) -> dict[str, set[str]]:
    """Guards that APIRouter subclasses add in their constructor, inherited down the chain."""
    classes: dict[str, tuple[list[str], set[str]]] = {}
    for f in sorted((repo / package).rglob("*.py")):
        try:
            tree = ast.parse(f.read_text(encoding="utf-8"))
        except SyntaxError:
            continue
        for node in ast.walk(tree):
            if not isinstance(node, ast.ClassDef):
                continue
            bases = [ast.unparse(b).split(".")[-1] for b in node.bases]
            guards: set[str] = set()
            for inner in ast.walk(node):
                if (isinstance(inner, ast.Call) and isinstance(inner.func, ast.Attribute) and inner.func.attr == "__init__"
                        and isinstance(inner.func.value, ast.Call) and ast.unparse(inner.func.value.func) == "super"):
                    guards |= deps_list(inner)
            classes[node.name] = (bases, guards)

    def resolve(name: str, seen: tuple = ()) -> set[str] | None:
        if name == "APIRouter":
            return set()
        if name not in classes or name in seen:
            return None
        bases, guards = classes[name]
        for base in bases:
            inherited = resolve(base, seen + (name,))
            if inherited is not None:
                return guards | inherited
        return None

    out = {}
    for name in classes:
        resolved = resolve(name)
        if resolved is not None:
            out[name] = resolved
    return out


def deps_list(call):
    out = set()
    for kw in call.keywords:
        if kw.arg == "dependencies" and isinstance(kw.value, (ast.List, ast.Tuple)):
            for el in kw.value.elts:
                if isinstance(el, ast.Call) and ast.unparse(el.func) in ("Depends", "Security") and el.args:
                    out.add(ast.unparse(el.args[0]))
                else:
                    out.add(ast.unparse(el))
    return out


CLASS_GUARDS = router_class_guards(repo, package)


def module_file(mod: str) -> Path | None:
    p = repo / mod.replace(".", "/")
    for cand in (p.with_suffix(".py"), p / "__init__.py"):
        if cand.exists():
            return cand
    return None


def resolve_relative(current: str, is_pkg: bool, level: int, name: str | None) -> str:
    parts = current.split(".")
    base = parts if is_pkg else parts[:-1]
    if level > 1:
        base = base[: len(base) - (level - 1)]
    return ".".join(base + ([name] if name else []))


class Module:
    def __init__(self, mod: str):
        self.mod = mod
        self.file = module_file(mod)
        self.is_pkg = self.file is not None and self.file.name == "__init__.py"
        self.tree = ast.parse(self.file.read_text(encoding="utf-8")) if self.file else None
        self.imports: dict[str, tuple[str, str | None]] = {}  # local -> (module, attr or None)
        self.routers: dict[str, dict] = {}  # name -> {prefix, routes, includes}
        if self.tree is not None:
            self._read()

    def _read(self):
        for node in ast.walk(self.tree):
            if isinstance(node, ast.ImportFrom):
                src = resolve_relative(self.mod, self.is_pkg, node.level, node.module) if node.level else node.module
                for alias in node.names:
                    local = alias.asname or alias.name
                    # `from pkg import sub` may name a submodule or an attribute.
                    if module_file(f"{src}.{alias.name}"):
                        self.imports[local] = (f"{src}.{alias.name}", None)
                    else:
                        self.imports[local] = (src, alias.name)
            elif isinstance(node, ast.Import):
                for alias in node.names:
                    self.imports[alias.asname or alias.name.split(".")[0]] = (alias.name, None)

        # Router declarations at module level: NAME = SomethingRouter(prefix=...) or FastAPI(...)
        for node in self.tree.body:
            if isinstance(node, ast.Assign) and isinstance(node.value, ast.Call):
                callee = node.value.func
                cname = callee.id if isinstance(callee, ast.Name) else callee.attr if isinstance(callee, ast.Attribute) else ""
                if cname.endswith("Router") or cname == "FastAPI":
                    prefix = None
                    for kw in node.value.keywords:
                        if kw.arg == "prefix":
                            prefix = kw.value
                    for target in node.targets:
                        if isinstance(target, ast.Name):
                            self.routers[target.id] = {"prefix": prefix, "routes": [], "includes": [], "kind": cname,
                                                       "guards": set(CLASS_GUARDS.get(cname, set())) | deps_list(node.value)}

        self.definitions: dict[str, ast.AST] = {}  # module-level functions, classes and assigned values
        for node in self.tree.body:
            if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef, ast.ClassDef)):
                self.definitions[node.name] = node
            elif isinstance(node, ast.Assign):
                for target in node.targets:
                    if isinstance(target, ast.Name):
                        self.definitions[target.id] = node.value

        # Route decorators anywhere (functions and methods of class-based controllers).
        for node in ast.walk(self.tree):
            if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef)):
                for dec in node.decorator_list:
                    if not (isinstance(dec, ast.Call) and isinstance(dec.func, ast.Attribute)):
                        continue
                    owner = dec.func.value
                    if not (isinstance(owner, ast.Name) and owner.id in self.routers):
                        continue
                    verb = dec.func.attr
                    path = dec.args[0] if dec.args else None
                    for kw in dec.keywords:
                        if kw.arg == "path":
                            path = kw.value
                    if path is None:
                        continue
                    if verb in VERBS:
                        self.routers[owner.id]["routes"].append((verb.upper(), path, node.lineno, deps_list(dec), node))
                    elif verb == "api_route":
                        methods = ["GET"]
                        for kw in dec.keywords:
                            if kw.arg == "methods" and isinstance(kw.value, (ast.List, ast.Tuple)):
                                methods = [e.value.upper() for e in kw.value.elts if isinstance(e, ast.Constant)]
                        for m in methods:
                            self.routers[owner.id]["routes"].append((m, path, node.lineno, deps_list(dec), node))
            # router.include_router(child, prefix=...) / router.add_api_route(path, fn, methods=[...])
            if isinstance(node, ast.Call) and isinstance(node.func, ast.Attribute) and isinstance(node.func.value, ast.Name):
                owner = node.func.value.id
                if owner not in self.routers:
                    continue
                if node.func.attr == "include_router" and node.args:
                    prefix = None
                    for kw in node.keywords:
                        if kw.arg == "prefix":
                            prefix = kw.value
                    self.routers[owner]["includes"].append((node.args[0], prefix, deps_list(node)))
                elif node.func.attr == "add_api_route" and node.args:
                    methods = ["GET"]
                    for kw in node.keywords:
                        if kw.arg == "methods" and isinstance(kw.value, (ast.List, ast.Tuple)):
                            methods = [e.value.upper() for e in kw.value.elts if isinstance(e, ast.Constant)]
                    for m in methods:
                        self.routers[owner]["routes"].append((m, node.args[0], node.lineno, deps_list(node), self.definitions.get(ast.unparse(node.args[1])) if len(node.args) > 1 else None))


modules: dict[str, Module] = {}
unresolved_strings: list[str] = []


def module_constants(m: "Module") -> dict:
    consts = {}
    if m.tree is None:
        return consts
    for node in m.tree.body:
        if isinstance(node, ast.Assign) and len(node.targets) == 1 and isinstance(node.targets[0], ast.Name):
            consts[node.targets[0].id] = node.value
    return consts


def const_str(m: "Module", expr, depth=0):
    """Statically evaluate a string expression; None when it cannot be."""
    if depth > 10 or expr is None:
        return None
    if isinstance(expr, ast.Constant) and isinstance(expr.value, str):
        return expr.value
    if isinstance(expr, ast.JoinedStr):
        out = []
        for part in expr.values:
            if isinstance(part, ast.Constant):
                out.append(str(part.value))
            elif isinstance(part, ast.FormattedValue):
                v = const_str(m, part.value, depth + 1)
                if v is None:
                    return None
                out.append(v)
        return "".join(out)
    if isinstance(expr, ast.BinOp) and isinstance(expr.op, ast.Add):
        l, r = const_str(m, expr.left, depth + 1), const_str(m, expr.right, depth + 1)
        return None if l is None or r is None else l + r
    if isinstance(expr, ast.Name):
        consts = module_constants(m)
        if expr.id in consts:
            return const_str(m, consts[expr.id], depth + 1)
        if expr.id in m.imports:
            src, attr = m.imports[expr.id]
            if attr is not None:
                target = load(src)
                return const_str(target, ast.Name(id=attr), depth + 1)
    if isinstance(expr, ast.Attribute) and isinstance(expr.value, ast.Name) and expr.value.id in m.imports:
        src, attr = m.imports[expr.value.id]
        target = load(src if attr is None else f"{src}.{attr}")
        return const_str(target, ast.Name(id=expr.attr), depth + 1)
    return None


def string_or_note(m: "Module", expr, what: str) -> str:
    if expr is None:
        return ""
    v = const_str(m, expr)
    if v is None:
        unresolved_strings.append(f"{m.mod}: {what} = {ast.unparse(expr)}")
        return "{?}"
    return v


def load(mod: str) -> Module:
    if mod not in modules:
        modules[mod] = Module(mod)
    return modules[mod]


def resolve_router(m: Module, expr: ast.expr) -> tuple[Module, str] | None:
    """The (module, router name) an include_router argument refers to."""
    if isinstance(expr, ast.Name):
        if expr.id in m.routers:
            return m, expr.id
        if expr.id in m.imports:
            src, attr = m.imports[expr.id]
            if attr is None:
                return None
            target = load(src)
            if attr in target.routers:
                return target, attr
            # re-exported through a package
            if attr in target.imports:
                return resolve_router(target, ast.Name(id=attr))
        return None
    if isinstance(expr, ast.Attribute) and isinstance(expr.value, ast.Name):
        if expr.value.id in m.imports:
            src, attr = m.imports[expr.value.id]
            target_mod = src if attr is None else f"{src}.{attr}"
            target = load(target_mod)
            if expr.attr in target.routers:
                return target, expr.attr
            if expr.attr in target.imports:
                return resolve_router(target, ast.Name(id=expr.attr))
    return None


FUNCTIONS = (ast.FunctionDef, ast.AsyncFunctionDef)


def find_definition(m: Module, expr, depth=0):
    """(module, node) of the function, class or value a name refers to."""
    if depth > 10 or m.tree is None:
        return None
    if isinstance(expr, ast.Name):
        if expr.id in m.definitions:
            node = m.definitions[expr.id]
            return find_definition(m, node, depth + 1) if isinstance(node, (ast.Name, ast.Attribute)) else (m, node)
        if expr.id in m.imports:
            src, attr = m.imports[expr.id]
            return None if attr is None or not src else find_definition(load(src), ast.Name(id=attr), depth + 1)
        for node in m.tree.body:  # from .guards import *
            if isinstance(node, ast.ImportFrom) and node.names[0].name == "*":
                src = resolve_relative(m.mod, m.is_pkg, node.level, node.module) if node.level else node.module
                definition = find_definition(load(src), expr, depth + 1)
                if definition is not None:
                    return definition
    if isinstance(expr, ast.Attribute) and isinstance(expr.value, ast.Name) and expr.value.id in m.imports:
        src, attr = m.imports[expr.value.id]
        return find_definition(load(src if attr is None else f"{src}.{attr}"), ast.Name(id=expr.attr), depth + 1)
    return None


def depends_target(node):
    """The callable in `Depends(f)` / `Security(f)`; None for anything else."""
    if isinstance(node, ast.Call) and ast.unparse(node.func).split(".")[-1] in ("Depends", "Security"):
        return next((k.value for k in node.keywords if k.arg == "dependency"), node.args[0] if node.args else None)
    return None


def annotated_target(m: Module, annotation, depth=0):
    """(module, callable) from `Annotated[T, Depends(f)]`, written out or behind a name."""
    if annotation is None or depth > 10:
        return None
    if isinstance(annotation, ast.Subscript) and ast.unparse(annotation.value).split(".")[-1] == "Annotated":
        for item in getattr(annotation.slice, "elts", []):
            target = depends_target(item)
            if target is not None:
                return m, target
    if isinstance(annotation, (ast.Name, ast.Attribute)):
        definition = find_definition(m, annotation)
        if definition is not None and isinstance(definition[1], ast.Subscript):
            return annotated_target(definition[0], definition[1], depth + 1)
    return None


def parameter_dependencies(m: Module, fn):
    if not isinstance(fn, FUNCTIONS):
        return []
    a = fn.args
    positional = a.posonlyargs + a.args
    pairs = list(zip(positional, [None] * (len(positional) - len(a.defaults)) + a.defaults)) + list(zip(a.kwonlyargs, a.kw_defaults))
    out = []
    for arg, default in pairs:
        target = depends_target(default)
        hit = (m, target) if target is not None else annotated_target(m, arg.annotation)
        if hit is not None:
            out.append(hit)
    return out


def denies(m: Module, node, depth=0) -> bool:
    """Whether an expression builds an exception answering 401 or 403."""
    if isinstance(node, ast.Name) and depth < 5:
        definition = find_definition(m, node)
        return definition is not None and not isinstance(definition[1], FUNCTIONS + (ast.ClassDef,)) and denies(*definition, depth + 1)
    if not (isinstance(node, ast.Call) and ast.unparse(node.func).split(".")[-1] == "HTTPException"):
        return False
    status = next((k.value for k in node.keywords if k.arg == "status_code"), node.args[0] if node.args else None)
    text = "" if status is None else ast.unparse(status)
    return text in ("401", "403") or "HTTP_401_" in text or "HTTP_403_" in text


def swallows(handler: ast.ExceptHandler) -> bool:
    kinds = [None] if handler.type is None else getattr(handler.type, "elts", [handler.type])
    broad = any(k is None or ast.unparse(k).split(".")[-1] in ("Exception", "BaseException", "HTTPException") for k in kinds)
    return broad and not any(isinstance(n, ast.Raise) for n in ast.walk(handler))


def rejects(m: Module, fn, stack=()) -> bool:
    """Whether running the function can answer 401 or 403."""
    if not isinstance(fn, FUNCTIONS) or fn in stack or len(stack) > 12:
        return False
    for target_module, target in parameter_dependencies(m, fn):
        definition = find_definition(target_module, target)
        # Only when injected: a direct call passes its own arguments.
        if not stack and definition is not None and rejects_injected(*definition, (fn,)):
            return True

    def visit(node) -> bool:
        if isinstance(node, FUNCTIONS + (ast.Lambda, ast.ClassDef)):
            return False
        if isinstance(node, ast.Try) and any(swallows(h) for h in node.handlers):
            return any(visit(n) for h in node.handlers for n in h.body) or any(visit(n) for n in node.orelse + node.finalbody)
        if isinstance(node, ast.Raise) and node.exc is not None and denies(m, node.exc):
            return True
        if isinstance(node, ast.Call):
            definition = find_definition(m, node.func)
            if definition is not None and rejects(*definition, stack + (fn,)):
                return True
        return any(visit(child) for child in ast.iter_child_nodes(node))

    return any(visit(statement) for statement in fn.body)


def rejects_injected(m: Module, fn, seen=()) -> bool:
    if not isinstance(fn, FUNCTIONS) or fn in seen or len(seen) > 12:
        return False
    if rejects(m, fn):
        return True
    for target_module, target in parameter_dependencies(m, fn):
        definition = find_definition(target_module, target)
        if definition is not None and rejects_injected(*definition, seen + (fn,)):
            return True
    return False


parameter_counts: dict[str, dict] = {}


def parameter_guards(m: Module, fn) -> set[str]:
    guards = set()
    for target_module, target in parameter_dependencies(m, fn):
        name = ast.unparse(target)
        definition = find_definition(target_module, target)
        guard = definition is not None and rejects_injected(*definition)
        verdict = "guard" if guard else "unclassified" if definition is None else "no 401 or 403"
        entry = parameter_counts.setdefault(name, {"verdict": verdict, "operations": 0})
        entry["operations"] += 1
        if guard:
            guards.add(name)
    return guards


found: list[dict] = []
unresolved: list[str] = []


def walk(m: Module, name: str, prefix: str, stack: tuple, inherited=frozenset()):
    key = (m.mod, name)
    if key in stack:
        return
    r = m.routers[name]
    base = prefix + string_or_note(m, r["prefix"], f"{name} prefix")
    guards = set(inherited) | r["guards"]
    for method, path, line, route_guards, handler in r["routes"]:
        found.append({"method": method, "path": base + string_or_note(m, path, f"route path line {line}"),
                      "file": str(m.file.relative_to(checkout)), "line": line,
                      "guards": sorted(guards | route_guards | parameter_guards(m, handler))})
    for expr, inc_prefix_expr, inc_guards in r["includes"]:
        inc_prefix = string_or_note(m, inc_prefix_expr, f"include_router({ast.unparse(expr)}) prefix")
        target = resolve_router(m, expr)
        if target is None:
            unresolved.append(f"{m.mod}: include_router({ast.unparse(expr)})")
            continue
        walk(target[0], target[1], base + inc_prefix, stack + (key,), frozenset(guards | inc_guards))


root = load(app_module)
apps = [n for n, r in root.routers.items() if r["kind"] == "FastAPI"]
for app in apps:
    walk(root, app, "", ())

print(json.dumps({"apps": apps, "routes": found, "unresolved": unresolved,
                  "unresolved_strings": sorted(set(unresolved_strings)),
                  "parameter_dependencies": dict(sorted(parameter_counts.items())),
                  "modules_read": len(modules)}, indent=1))

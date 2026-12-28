"""Module edges of a Python repository, read with Python's own `ast`.

    python3 -I python_import_edges.py <repo> [import-root ...]

Prints {"modules": [...], "edges": [[from, to], ...]} with repo-relative files.
Never imports the target. `import-root`s are the repo-relative directories on
sys.path (default: the repository root); they are given by whoever runs the
check, from the project's packaging, and not discovered here.

Conventions, applied the way CPython resolves names:
- `import a.b`            -> a/b.py or a/b/__init__.py
- `from a.b import c`     -> the submodule a/b/c when it exists, else a.b itself
- relative imports        -> from the importing file's package
"""
import ast
import json
import os
import subprocess
import sys

repo = sys.argv[1]
roots = [r.strip("/") for r in sys.argv[2:]] or [""]
listed = subprocess.run(["git", "-C", repo, "ls-files", "-z", "*.py"], capture_output=True, check=True).stdout
files = sorted(f for f in listed.decode().split("\0") if f and os.path.isfile(os.path.join(repo, f)))
known = set(files)


def module_file(parts, root):
    base = "/".join(([root] if root else []) + list(parts))
    for candidate in (base + "/__init__.py" if base else "__init__.py", base + ".py"):
        if candidate in known:
            return candidate
    return None


def targets(parts, names, root):
    if not names:
        found = module_file(parts, root)
        return [found] if found else []
    out = []
    for name in names:
        found = (module_file([*parts, name], root) if name != "*" else None) or module_file(parts, root)
        if found:
            out.append(found)
    return out


edges = set()
skipped = []
for file in files:
    try:
        with open(os.path.join(repo, file), encoding="utf-8") as handle:
            tree = ast.parse(handle.read(), file)
    except (SyntaxError, ValueError):
        skipped.append(file)
        continue
    package = file.split("/")[:-1]
    for node in ast.walk(tree):
        found = []
        if isinstance(node, ast.Import):
            for alias in node.names:
                for root in roots:
                    hit = targets(alias.name.split("."), [], root)
                    if hit:
                        found += hit
                        break
        elif isinstance(node, ast.ImportFrom):
            names = [alias.name for alias in node.names]
            module = node.module.split(".") if node.module else []
            if node.level:
                keep = len(package) - (node.level - 1)
                if keep >= 0:
                    found = targets([*package[:keep], *module], names, "")
            else:
                for root in roots:
                    hit = targets(module, names, root)
                    if hit:
                        found = hit
                        break
        edges.update((file, target) for target in found if target != file)

print(json.dumps({"modules": files, "edges": sorted(edges), "skipped": skipped}))

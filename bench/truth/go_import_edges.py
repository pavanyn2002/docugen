"""Package edges of a Go repository, from `import` declarations and go.mod.

    python3 -I go_import_edges.py <repo>

Prints {"modules", "edges", "unresolved"}; a package is its repo-relative
directory (`.` for the root). Like `go list`, `_test.go` files and files marked
`//go:build ignore` are not part of a package; other build constraints are not
evaluated, so files for every platform count.
"""
import json
import os
import re
import subprocess
import sys

repo = sys.argv[1]
listed = subprocess.run(["git", "-C", repo, "ls-files", "-z", "*.go", "go.mod", "*/go.mod"], capture_output=True, check=True).stdout
files = sorted(f for f in listed.decode().split("\0") if f and os.path.isfile(os.path.join(repo, f)))


def read(file):
    with open(os.path.join(repo, file), encoding="utf-8", errors="replace") as handle:
        return handle.read()


modules = {}
for file in files:
    if os.path.basename(file) == "go.mod":
        for line in read(file).splitlines():
            words = line.split("//")[0].split()
            if len(words) == 2 and words[0] == "module":
                modules[os.path.dirname(file)] = words[1].strip('"')
                break


def owner(directory):
    while True:
        if directory in modules:
            return directory
        if not directory:
            return None
        directory = os.path.dirname(directory)


def tokens(text):
    """Go tokens that can appear before the first declaration; stops there."""
    pos = 0
    pattern = re.compile(r'\s+|//[^\n]*|/\*.*?\*/|"([^"\n]*)"|`([^`]*)`|(\w+)|(.)', re.S)
    while pos < len(text):
        match = pattern.match(text, pos)
        pos = match.end()
        if match.group(1) is not None or match.group(2) is not None:
            yield "string", match.group(1) or match.group(2)
        elif match.group(3):
            if match.group(3) in ("func", "type", "var", "const"):
                return
            yield "word", match.group(3)
        elif match.group(4):
            yield "op", match.group(4)


def imports(text):
    found, active, depth = [], False, 0
    for kind, value in tokens(text):
        if kind == "word" and value == "import" and depth == 0:
            active = True
        elif kind == "op" and value == "(":
            depth += 1
        elif kind == "op" and value == ")":
            depth, active = depth - 1, False
        elif kind == "string" and active:
            found.append(value)
            active = depth > 0
    return found


packages = {}
for file in files:
    if not file.endswith(".go") or file.endswith("_test.go"):
        continue
    text = read(file)
    before = re.split(r"^package\b", text, maxsplit=1, flags=re.M)[0]
    if any(line.strip() in ("//go:build ignore", "// +build ignore", "//+build ignore") for line in before.splitlines()):
        continue
    packages.setdefault(os.path.dirname(file), []).append((file, imports(text)))

edges, unresolved = set(), []
for directory, members in packages.items():
    for file, paths in members:
        for path in paths:
            hits = []
            for root, name in modules.items():
                if path == name or path.startswith(name + "/"):
                    target = "/".join(filter(None, [root, path[len(name) + 1 :]]))
                    if target in packages and owner(target) == root:
                        hits.append(target)
            if hits:
                target = next((h for h in hits if owner(h) == owner(directory)), hits[0])
                if target != directory:
                    edges.add((directory or ".", target or "."))
            elif owner(directory) is not None and (path + "/").startswith(modules[owner(directory)] + "/"):
                unresolved.append([file, path])
print(json.dumps({"modules": sorted(d or "." for d in packages), "edges": sorted(edges), "unresolved": unresolved}))

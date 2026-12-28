"""File edges of a Java repository, from its package and import declarations.

    python3 -I java_import_edges.py <repo>

Prints {"modules", "edges", "ambiguous", "wildcard"}: repo-relative files. A
type is found by file name (`a.b.C` is `C.java` in a file whose package is
`a.b`), which javac requires for public types. `ambiguous` holds imports whose
type exists in more than one source tree and none is in the importer's own;
`wildcard` holds `import a.b.*` of a package in the repository. Neither names
one file, so neither is an edge here.
"""
import json
import os
import re
import subprocess
import sys

repo = sys.argv[1]
listed = subprocess.run(["git", "-C", repo, "ls-files", "-z", "*.java"], capture_output=True, check=True).stdout
files = sorted(f for f in listed.decode().split("\0") if f and os.path.isfile(os.path.join(repo, f)))

TOKEN = re.compile(r'/\*.*?\*/|//[^\n]*|"""|"(?:\\.|[^"\\\n])*"|\'(?:\\.|[^\'\\\n])*\'', re.S)


def header(text):
    """Text without comments and strings, up to the first type declaration."""
    text = TOKEN.sub(" ", text)
    end = re.search(r"\b(?:class|interface|enum|record)\s+\w+|@interface\b", text)
    return text[: end.start()] if end else text


package = {}
imports = {}
for file in files:
    with open(os.path.join(repo, file), encoding="utf-8", errors="replace") as handle:
        head = header(handle.read())
    found = re.search(r"\bpackage\s+([\w.\s]+?)\s*;", head)
    package[file] = re.sub(r"\s", "", found.group(1)) if found else ""
    imports[file] = [
        (bool(static), re.sub(r"\s", "", name))
        for static, name in re.findall(r"\bimport\s+(static\s+)?([\w.\s]+?(?:\.\s*\*)?)\s*;", head)
    ]

types = {}
for file in files:
    name = os.path.basename(file)[: -len(".java")]
    types.setdefault((package[file] + "." if package[file] else "") + name, []).append(file)
packages = set(package.values())


def build_dir(file):
    """The Maven / Gradle project a file is in: everything before `src/`."""
    return file.split("/src/")[0] if "/src/" in file else ""


edges, ambiguous, wildcard = set(), [], []
for file in files:
    for _static, name in imports[file]:
        if name.endswith(".*") and name[:-2] not in types:
            if name[:-2] in packages:
                wildcard.append([file, name])
            continue
        parts = name.removesuffix(".*").split(".")
        for end in range(len(parts), 0, -1):
            candidates = [c for c in types.get(".".join(parts[:end]), []) if c != file]
            if not candidates:
                continue
            if len(candidates) > 1:
                candidates = [c for c in candidates if build_dir(c) == build_dir(file)] or candidates
            if len(candidates) == 1:
                edges.add((file, candidates[0]))
            else:
                ambiguous.append([file, name])
            break

print(json.dumps({"modules": files, "edges": sorted(edges), "ambiguous": ambiguous, "wildcard": wildcard}))

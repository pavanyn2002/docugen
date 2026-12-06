"""Ground truth for gRPC methods: every rpc a repository's own .proto files declare.

A text-level reading, written separately from docgen's tokenizer and parser:
comments and string literals are blanked, then `package`, `service <Name> {`
and `rpc <Method> (` are matched with brace depth tracking which service an
rpc belongs to. Each rpc is one method at `/<package>.<Service>/<Method>`;
copies of the same .proto in several services count once.

Files that are not the repository's own contract are skipped by the rule
docgen documents (release-notes/protocols.md):
  - directories docgen never reads (node_modules, dist, build, out, ...);
  - test fixtures (test/, tests/, testdata/, __tests__/, fixtures/);
  - vendored copies (vendor/, third_party/, external/, .buf/, ...);
  - Google's include files (package google.* in a directory named google)
    when the repository has protos of its own elsewhere.

usage: python3 -I proto_rpcs.py <repo-dir> [<sub-dir>] > truth.json
"""
import json
import os
import re
import sys

ALWAYS_SKIPPED = {
    "node_modules", ".git", "dist", "build", "out", ".next", ".nuxt", ".svelte-kit",
    ".turbo", ".cache", "coverage", "__snapshots__",
}
TEST_DIRS = {"test", "tests", "testdata", "__tests__", "fixtures"}
VENDORED = {
    "vendor", "vendored", "third_party", "third-party", "thirdparty", "node_modules",
    "bower_components", "external", "extern", ".buf",
}


def blank(text):
    """Replace comments and string literals with spaces, keeping line breaks."""
    out = []
    i, n = 0, len(text)
    while i < n:
        c = text[i]
        if text.startswith("//", i):
            j = text.find("\n", i)
            j = n if j == -1 else j
            out.append(" " * (j - i))
            i = j
        elif text.startswith("/*", i):
            j = text.find("*/", i + 2)
            j = n if j == -1 else j + 2
            out.append(re.sub(r"[^\n]", " ", text[i:j]))
            i = j
        elif c in "\"'":
            j = i + 1
            while j < n and text[j] != c and text[j] != "\n":
                j += 2 if text[j] == "\\" else 1
            j = min(j + 1, n)
            out.append(c + " " * max(0, j - i - 2) + (c if j - i >= 2 else ""))
            i = j
        else:
            out.append(c)
            i += 1
    return "".join(out)


TOKEN = re.compile(r"\bpackage\s+([\w.]+)\s*;|\bservice\s+(\w+)\s*\{|\brpc\s+(\w+)\s*\(|[{}]")


def read(path):
    with open(path, encoding="utf-8", errors="replace") as handle:
        code = blank(handle.read())
    package = ""
    services = []
    depth = 0
    service = None
    service_depth = 0
    for match in TOKEN.finditer(code):
        token = match.group(0)
        if match.group(1) is not None and depth == 0:
            package = match.group(1)
        elif match.group(2) is not None:
            depth += 1
            if service is None:
                service, service_depth = match.group(2), depth
                services.append((service, []))
        elif match.group(3) is not None:
            if service is not None and depth == service_depth:
                services[-1][1].append(match.group(3))
        elif token == "{":
            depth += 1
        elif token == "}":
            if service is not None and depth == service_depth:
                service = None
            depth = max(0, depth - 1)
    return package, services


def main():
    root = sys.argv[1]
    start = os.path.join(root, sys.argv[2]) if len(sys.argv) > 2 else root
    files = []
    for directory, subdirs, names in os.walk(start):
        subdirs[:] = sorted(d for d in subdirs if d not in ALWAYS_SKIPPED and d not in TEST_DIRS)
        for name in sorted(names):
            if name.endswith(".proto"):
                full = os.path.join(directory, name)
                files.append(os.path.relpath(full, root).replace(os.sep, "/"))
    parsed = []
    for relative in files:
        package, services = read(os.path.join(root, relative))
        segments = relative.split("/")[:-1]
        vendored = any(segment.lower() in VENDORED for segment in segments)
        google = package.startswith("google.") and "google" in segments
        parsed.append((relative, package, services, vendored, google))
    own_elsewhere = any(not vendored and not google for _, _, _, vendored, google in parsed)
    methods = set()
    for relative, package, services, vendored, google in parsed:
        if vendored or (own_elsewhere and google):
            continue
        prefix = f"{package}." if package else ""
        for service, rpcs in services:
            for rpc in rpcs:
                methods.add(f"/{prefix}{service}/{rpc}")
    print(json.dumps({"routes": [{"method": "RPC", "path": p} for p in sorted(methods)]}, indent=1))


main()

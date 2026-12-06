"""Ground truth from an OpenAPI document in YAML that a project generates from its running server.

usage: python3 -I openapi_yaml_operations.py <spec.yml> [base-path] > truth.json

The standard library has no YAML reader, so this reads only what it needs, the
`paths` mapping of a generated (block-style, consistently indented) document:
each path key one level under `paths:` and each HTTP verb key one level under
a path. A flow-style (`{...}`) or anchored paths section is rejected rather
than misread.
"""
import json
import re
import sys

VERBS = ("get", "put", "post", "delete", "options", "head", "patch", "trace")
KEY = re.compile(r"^( *)(?:\"([^\"]*)\"|'([^']*)'|([^\s#][^:#]*?))\s*:(?:\s|$)")


def operations(text):
    lines = text.splitlines()
    found = set()
    inside = False
    path_indent = None
    verb_indent = None
    path = None
    for raw in lines:
        if not raw.strip() or raw.lstrip().startswith("#"):
            continue
        if not inside:
            if re.match(r"^paths\s*:\s*$", raw):
                inside = True
            elif re.match(r"^paths\s*:", raw):
                raise SystemExit("paths is not a block mapping; refusing to guess")
            continue
        match = KEY.match(raw)
        indent = len(raw) - len(raw.lstrip(" "))
        if indent == 0:
            break
        if match is None:
            continue
        key = match.group(2) or match.group(3) or match.group(4)
        if path_indent is None:
            path_indent = indent
        if indent == path_indent:
            if not key.startswith("/"):
                raise SystemExit(f"unexpected key under paths: {key!r}")
            path = key
            verb_indent = None
        elif path is not None and indent > path_indent:
            if verb_indent is None:
                verb_indent = indent
            if indent == verb_indent and key.lower() in VERBS:
                found.add((key.upper(), path))
    return found


def main():
    text = open(sys.argv[1], encoding="utf-8").read()
    base = sys.argv[2] if len(sys.argv) > 2 else ""
    result = sorted((method, base + path) for method, path in operations(text))
    print(json.dumps({"operations": [{"method": m, "path": p} for m, p in result]}, indent=1))


main()

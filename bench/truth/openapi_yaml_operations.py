"""Ground truth from an OpenAPI document written in YAML.

usage: python3 -I openapi_yaml_operations.py <spec.yaml> [base-path] > truth.json

Python's standard library has no YAML parser and the bench never installs
packages, so this reads only what it needs: the block-style keys of the
top-level `paths:` mapping (paths at one indent, operations one level deeper).
Anything else in the paths block that it cannot read as such (flow style, an
anchor, a merge key) stops it with an error instead of a partial answer.
"""
import json
import re
import sys

VERBS = ("get", "put", "post", "delete", "options", "head", "patch", "trace")
KEY = re.compile(r"^( *)(?:'([^']*)'|\"([^\"]*)\"|([^\s'\"#][^:#]*?))\s*:(?:\s+(.*))?$")

spec_path = sys.argv[1]
base = sys.argv[2] if len(sys.argv) > 2 else ""
lines = open(spec_path, encoding="utf-8").read().splitlines()

operations = set()
in_paths = False
path_indent = None
operation_indent = None
current = None
for number, line in enumerate(lines, 1):
    if line.strip() == "" or line.lstrip().startswith("#"):
        continue
    indent = len(line) - len(line.lstrip(" "))
    if indent == 0:
        if in_paths:
            break
        in_paths = line.rstrip() == "paths:"
        continue
    if not in_paths:
        continue
    match = KEY.match(line)
    if path_indent is None:
        path_indent = indent
    if indent == path_indent:
        if match is None or match.group(5) not in (None, ""):
            sys.exit(f"{spec_path}:{number}: path key not in block style: {line.strip()}")
        current = match.group(2) or match.group(3) or match.group(4)
        operation_indent = None
        continue
    if indent < path_indent:
        sys.exit(f"{spec_path}:{number}: unexpected indentation in paths")
    if operation_indent is None:
        operation_indent = indent
    if indent == operation_indent and match is not None:
        key = (match.group(2) or match.group(3) or match.group(4)).strip()
        if key.startswith(("<<", "&", "*")):
            sys.exit(f"{spec_path}:{number}: anchors and merge keys are not read")
        if key in VERBS:
            operations.add((key.upper(), base + current))

if not operations:
    sys.exit(f"{spec_path}: no operations found under paths:")
print(json.dumps({"operations": [{"method": m, "path": p} for m, p in sorted(operations)]}, indent=1))

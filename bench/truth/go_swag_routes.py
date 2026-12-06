"""Ground truth from swag annotations: the `// @Router /path [method]` comment above each Go handler.

usage: python3 -I go_swag_routes.py <repo> [source-dir] [base-path] > truth.json

swag (github.com/swaggo/swag) builds an OpenAPI document from these comments. They sit
next to the handler functions, while the routes are registered elsewhere with a router's
own calls, so they are an independent record of what the project serves. The script only
reads `.go` files as text; it never builds, imports or runs the target. `_test.go` files
and `vendor/` are skipped. `base-path` is prepended to every path (swag's `@BasePath`).
"""
import json
import os
import re
import sys

root = sys.argv[1]
source = sys.argv[2] if len(sys.argv) > 2 else ""
base = sys.argv[3] if len(sys.argv) > 3 else ""
ROUTER = re.compile(r"^\s*//\s*@router\s+(\S+)\s+\[(\w+)\]", re.IGNORECASE)
VERBS = {"get", "put", "post", "delete", "options", "head", "patch"}

operations = set()
for directory, subdirs, files in os.walk(os.path.join(root, source)):
    subdirs[:] = sorted(d for d in subdirs if d not in ("vendor", ".git", "node_modules"))
    for name in sorted(files):
        if not name.endswith(".go") or name.endswith("_test.go"):
            continue
        with open(os.path.join(directory, name), encoding="utf-8", errors="replace") as handle:
            for line in handle:
                match = ROUTER.match(line)
                if match is not None and match.group(2).lower() in VERBS:
                    operations.add((match.group(2).upper(), base + match.group(1)))

print(json.dumps({"routes": [{"method": m, "path": p} for m, p in sorted(operations)]}, indent=1))

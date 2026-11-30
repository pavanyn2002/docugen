"""Ground truth from an OpenAPI document a project generates from its running server.

usage: python3 -I openapi_operations.py <spec.json> [base-path] > truth.json
"""
import json
import sys

spec = json.load(open(sys.argv[1], encoding="utf-8"))
base = sys.argv[2] if len(sys.argv) > 2 else ""
VERBS = ("get", "put", "post", "delete", "options", "head", "patch", "trace")
operations = sorted(
    {(method.upper(), base + path) for path, item in spec.get("paths", {}).items() for method in item if method in VERBS}
)
print(json.dumps({"operations": [{"method": m, "path": p} for m, p in operations]}, indent=1))

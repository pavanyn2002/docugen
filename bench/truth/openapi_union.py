"""Ground truth from several OpenAPI documents a project generates from its running server.

A versioned API often commits one document per version (dotnet/eShop:
Catalog.API.json and Catalog.API_v2.json, written at build time by
Microsoft.Extensions.ApiDescription.Server). The server serves every version
at once, so the truth is the union of their operations.

usage: python3 -I openapi_union.py <repo-dir> <base-path> <spec.json>... > truth.json
"""
import json
import os
import sys

root, base, specs = sys.argv[1], sys.argv[2], sys.argv[3:]
VERBS = ("get", "put", "post", "delete", "options", "head", "patch", "trace")
operations = set()
for relative in specs:
    with open(os.path.join(root, relative), encoding="utf-8") as handle:
        spec = json.load(handle)
    for path, item in spec.get("paths", {}).items():
        operations.update((method.upper(), base + path) for method in item if method in VERBS)
print(json.dumps({"operations": [{"method": m, "path": p} for m, p in sorted(operations)]}, indent=1))

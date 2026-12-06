"""Ground truth for HTTP routes transcoded from gRPC: the OpenAPI v2 documents
protoc-gen-openapiv2 generated from the .proto files and the project commits.

The generator is grpc-gateway's own tool, run from the project's build, so
the documents are independent of docgen. Every `*.swagger.json` under the
given directory is read and the union of its operations is the truth.

usage: python3 -I swagger_operations.py <repo-dir> <dir> > truth.json
"""
import json
import os
import sys

VERBS = ("get", "put", "post", "delete", "options", "head", "patch", "trace")
root, start = sys.argv[1], os.path.join(sys.argv[1], sys.argv[2])
operations = set()
for directory, subdirs, names in os.walk(start):
    subdirs.sort()
    for name in sorted(names):
        if not name.endswith(".swagger.json"):
            continue
        with open(os.path.join(directory, name), encoding="utf-8") as handle:
            spec = json.load(handle)
        for path, item in spec.get("paths", {}).items():
            operations.update((method.upper(), path) for method in item if method in VERBS)
print(json.dumps({"routes": [{"method": m, "path": p} for m, p in sorted(operations)]}, indent=1))

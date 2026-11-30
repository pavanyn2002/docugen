"""Ground truth for a SQLAlchemy project: every model table and its columns.

Reads the package's files as data with Python's own parser; nothing is
imported or executed. A model class names its table with `__tablename__` and
declares columns with `Column(...)` or `mapped_column(...)`, possibly in base
classes (mixins), which are followed by name. Alembic migrations are skipped:
they replay history, they do not declare the model.

usage: python3 -I sqlalchemy_columns.py <repo> <package> > truth.json
"""
import ast
import json
import re
import sys
from pathlib import Path

repo = Path(sys.argv[1])
package = repo / sys.argv[2]
classes: dict[str, dict] = {}
skipped: list[str] = []
for f in sorted(package.rglob("*.py")):
    if "alembic" in f.parts:
        continue
    try:
        tree = ast.parse(f.read_text(encoding="utf-8"))
    except SyntaxError:
        skipped.append(str(f.relative_to(repo)))
        continue
    for node in ast.walk(tree):
        if not isinstance(node, ast.ClassDef):
            continue
        columns, table = [], None
        for statement in node.body:
            target = statement.targets[0] if isinstance(statement, ast.Assign) else statement.target if isinstance(statement, ast.AnnAssign) else None
            if not isinstance(target, ast.Name) or statement.value is None:
                continue
            if target.id == "__tablename__" and isinstance(statement.value, ast.Constant):
                table = statement.value.value
            elif isinstance(statement.value, ast.Call) and re.search(r"(^|\.)(Column|mapped_column)$", ast.unparse(statement.value.func)):
                columns.append(target.id)
        classes[node.name] = {"table": table, "columns": columns, "bases": [ast.unparse(b).split(".")[-1] for b in node.bases]}


def all_columns(name: str, seen: tuple = ()) -> list[str]:
    entry = classes.get(name)
    if entry is None or name in seen:
        return []
    out = list(entry["columns"])
    for base in entry["bases"]:
        out += all_columns(base, seen + (name,))
    return out


tables = {entry["table"]: sorted(set(all_columns(name))) for name, entry in classes.items() if entry["table"]}
print(json.dumps({"tables": dict(sorted(tables.items())), "skipped": skipped}, indent=1))

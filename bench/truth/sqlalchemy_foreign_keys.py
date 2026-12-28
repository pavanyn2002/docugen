"""Ground truth for a SQLAlchemy project: every foreign key, its target, whether
its columns can be NULL, and whether a constraint makes them unique.

Reads the package's files as data with Python's own parser; nothing is imported
or executed. Covers `ForeignKey(...)` in `Column`/`mapped_column` on model
classes (mixins followed by name) and in Core `Table(...)`, plus
`ForeignKeyConstraint`. Nullability follows SQLAlchemy's own rules, in order:
`nullable=`, a primary key (never NULL), the `Mapped[...]` annotation, else
nullable. A name assigned from `Mapped` (`Tracked = Mapped`) counts as `Mapped`.
Alembic migrations are skipped: they replay history, not the model.

usage: python3 -I sqlalchemy_foreign_keys.py <repo> <package> > truth.json
"""
import ast
import json
import sys
from pathlib import Path

repo = Path(sys.argv[1])
package = repo / sys.argv[2]
# Every class of a name: a model and a request schema are often called the same.
classes: dict[str, list[dict]] = {}
core: list[dict] = []
mapped_names = {"Mapped"}
skipped: list[str] = []


def tail(node: ast.AST) -> str:
    return ast.unparse(node).split(".")[-1]


def calls(node: ast.AST, name: str) -> list[ast.Call]:
    return [n for n in ast.walk(node) if isinstance(n, ast.Call) and tail(n.func) == name]


def keyword(call: ast.Call, name: str):
    found = next((k.value for k in call.keywords if k.arg == name), None)
    return found.value if isinstance(found, ast.Constant) else None


def is_optional(annotation: ast.expr) -> bool:
    if isinstance(annotation, ast.Constant):
        if annotation.value is None:
            return True
        return is_optional(ast.parse(annotation.value, mode="eval").body) if isinstance(annotation.value, str) else False
    if isinstance(annotation, ast.BinOp):
        return is_optional(annotation.left) or is_optional(annotation.right)
    if isinstance(annotation, ast.Subscript):
        if tail(annotation.value) == "Optional":
            return True
        if tail(annotation.value) == "Union":
            return any(is_optional(e) for e in getattr(annotation.slice, "elts", []))
    return False


def column(attribute: str, call: ast.Call, annotation: ast.expr | None) -> dict:
    name = call.args[0].value if call.args and isinstance(call.args[0], ast.Constant) and isinstance(call.args[0].value, str) else attribute
    key = next(iter(calls(call, "ForeignKey")), None)
    target = key.args[0].value if key and key.args and isinstance(key.args[0], ast.Constant) else None
    return {
        "name": name, "target": target, "computed": bool(key) and target is None, "nullable": keyword(call, "nullable"),
        "primary": keyword(call, "primary_key") is True, "unique": keyword(call, "unique") is True, "annotation": annotation,
    }


def constraints(node: ast.AST) -> dict:
    def names(call: ast.Call) -> list[str]:
        return [a.value for a in call.args if isinstance(a, ast.Constant)]

    def listed(node: ast.AST) -> list[str]:
        return [e.value for e in getattr(node, "elts", []) if isinstance(e, ast.Constant)]

    return {
        "unique": [names(c) for c in calls(node, "UniqueConstraint")],
        "primary": [n for c in calls(node, "PrimaryKeyConstraint") for n in names(c)],
        "keys": [(listed(c.args[0]), listed(c.args[1])) for c in calls(node, "ForeignKeyConstraint") if len(c.args) > 1],
    }


NONE = {"unique": [], "primary": [], "keys": []}
for f in sorted(package.rglob("*.py")):
    if "alembic" in f.parts:
        continue
    try:
        tree = ast.parse(f.read_text(encoding="utf-8"))
    except SyntaxError:
        skipped.append(str(f.relative_to(repo)))
        continue
    for node in ast.walk(tree):
        if isinstance(node, ast.Assign) and isinstance(node.value, (ast.Name, ast.Attribute)) and tail(node.value) == "Mapped":
            mapped_names.update(t.id for t in node.targets if isinstance(t, ast.Name))
        if isinstance(node, ast.Call) and tail(node.func) == "Table" and node.args and isinstance(node.args[0], ast.Constant):
            columns = [column("", a, None) for a in node.args if isinstance(a, ast.Call) and tail(a.func) == "Column"]
            core.append({"table": node.args[0].value, "columns": columns, "constraints": constraints(node)})
        if not isinstance(node, ast.ClassDef):
            continue
        entry = {"table": None, "columns": [], "constraints": NONE, "bases": [tail(b) for b in node.bases]}
        for statement in node.body:
            target = statement.targets[0] if isinstance(statement, ast.Assign) else statement.target if isinstance(statement, ast.AnnAssign) else None
            if not isinstance(target, ast.Name) or statement.value is None:
                continue
            if target.id == "__tablename__" and isinstance(statement.value, ast.Constant):
                entry["table"] = statement.value.value
            elif target.id == "__table_args__":
                entry["constraints"] = constraints(statement.value)
            elif isinstance(statement.value, ast.Call) and tail(statement.value.func) in ("Column", "mapped_column"):
                entry["columns"].append(column(target.id, statement.value, getattr(statement, "annotation", None)))
        classes.setdefault(node.name, []).append(entry)


def all_columns(entry: dict, seen: tuple = ()) -> dict[str, dict]:
    out: dict[str, dict] = {}
    for name in reversed(entry["bases"]):
        for base in classes.get(name, []):
            if name not in seen and base["table"] is None:
                out.update(all_columns(base, seen + (name,)))
    out.update({c["name"]: c for c in entry["columns"]})
    return out


def nullable(c: dict, primary: list[str]) -> bool | None:
    if c["nullable"] is not None:
        return c["nullable"]
    if c["primary"] or c["name"] in primary:
        return False
    annotation = c["annotation"]
    if annotation is None:
        return True
    if isinstance(annotation, ast.Subscript) and tail(annotation.value) in mapped_names:
        return is_optional(annotation.slice)
    return None


keys, computed = [], []
models = [
    {"table": e["table"], "columns": list(all_columns(e).values()), "constraints": e["constraints"]}
    for entries in classes.values() for e in entries if e["table"]
]
for entry in models + core:
    by_name = {c["name"]: c for c in entry["columns"]}
    rules = entry["constraints"]
    primary = set(rules["primary"]) | {c["name"] for c in entry["columns"] if c["primary"]}
    unique_sets = [set(u) for u in rules["unique"] if u] + ([primary] if primary else []) + [{c["name"]} for c in entry["columns"] if c["unique"]]
    computed += [f"{entry['table']}.{c['name']}" for c in entry["columns"] if c["computed"]]
    found = [([c["name"]], [c["target"]]) for c in entry["columns"] if c["target"]] + rules["keys"]
    for columns, targets in found:
        states = [nullable(by_name[c], rules["primary"]) if c in by_name else None for c in columns]
        keys.append({
            "table": entry["table"], "columns": columns,
            "target": targets[0].split(".")[-2], "targetColumns": [t.split(".")[-1] for t in targets],
            "nullable": True if True in states else None if None in states else False,
            "unique": any(u <= set(columns) for u in unique_sets),
        })
keys.sort(key=lambda k: (k["table"], k["columns"], k["target"]))
print(json.dumps({"foreignKeys": keys, "computed": sorted(computed), "skipped": skipped}, indent=1))

"""Ground truth for an EF Core project: every table and its columns, from the
model snapshot that `dotnet ef migrations add` writes (`*ModelSnapshot.cs`).

The snapshot is the model as EF Core itself built it, written out as C#. It is
read here as text only; nothing is compiled, imported or executed. Each
`modelBuilder.Entity("Namespace.Type", b => { ... })` block declares one entity:

- `b.Property<T>("Name")` and `b.PrimitiveCollection<T>("Name")` are columns, renamed by `.HasColumnName("...")`;
- `b.ToTable("Table")` names its table (`ToTable((string)null)` and `ToView`
  mean it is not a table);
- `b.HasBaseType("Namespace.Base")` without a `ToTable` puts its columns in the
  base type's table (table-per-hierarchy).

Owned types (`b.OwnsOne(..., b1 => { ... })`) use another lambda parameter and
are left out, as are the relationship blocks that repeat an entity with no
properties. Shadow properties (a foreign key with no CLR property) are columns
in the snapshot, so they count as columns here.

usage: python3 -I efcore_snapshot_columns.py <repo> <path of the snapshot in the repo> > truth.json
"""
import json
import re
import sys
from pathlib import Path

repo = Path(sys.argv[1])
text = (repo / sys.argv[2]).read_text(encoding="utf-8-sig")

ENTITY = re.compile(r'modelBuilder\.Entity\(\s*"([^"]+)"\s*,\s*(\w+)\s*=>\s*\{')


def block_end(source: str, start: int) -> int:
    """Index just past the brace that closes the one before `start`, skipping strings and comments."""
    depth, i = 1, start
    while i < len(source) and depth > 0:
        c = source[i]
        if c == '"':
            verbatim = i > 0 and source[i - 1] == "@"
            i += 1
            while i < len(source):
                if verbatim and source[i] == '"' and source[i + 1 : i + 2] == '"':
                    i += 2
                    continue
                if not verbatim and source[i] == "\\":
                    i += 2
                    continue
                if source[i] == '"':
                    break
                i += 1
        elif source.startswith("//", i):
            i = source.find("\n", i)
            if i == -1:
                return len(source)
        elif c == "{":
            depth += 1
        elif c == "}":
            depth -= 1
        i += 1
    return i


def statements(body: str, param: str) -> list[str]:
    """Top-level statements of the lambda body that start with its parameter."""
    out, depth, current = [], 0, []
    for c in body:
        if c == "{":
            depth += 1
        elif c == "}":
            depth -= 1
        if depth == 0 and c == ";":
            statement = "".join(current).strip()
            if statement.startswith(param + "."):
                out.append(statement)
            current = []
        elif depth == 0:
            current.append(c)
    return out


entities: dict[str, dict] = {}
for match in ENTITY.finditer(text):
    name, param = match.group(1), match.group(2)
    end = block_end(text, match.end())
    entry = entities.setdefault(name, {"columns": [], "table": None, "notTable": False, "base": None})
    for statement in statements(text[match.end() : end - 1], param):
        prop = re.match(re.escape(param) + r'\.(?:Property|PrimitiveCollection)<[^>]*(?:<[^>]*>)?[^>]*>\(\s*"([^"]+)"\s*\)', statement)
        if prop:
            renamed = re.search(r'\.HasColumnName\(\s*"([^"]+)"\s*\)', statement)
            entry["columns"].append(renamed.group(1) if renamed else prop.group(1))
            continue
        table = re.match(re.escape(param) + r'\.ToTable\(\s*"([^"]+)"', statement)
        if table:
            entry["table"] = table.group(1)
        elif re.match(re.escape(param) + r"\.(ToTable\(\s*\(string\)\s*null|ToView\()", statement):
            entry["notTable"] = True
        base = re.match(re.escape(param) + r'\.HasBaseType\(\s*"([^"]+)"', statement)
        if base:
            entry["base"] = base.group(1)


def table_of(name: str, seen: tuple = ()) -> str | None:
    entry = entities.get(name)
    if entry is None or name in seen or entry["notTable"]:
        return None
    if entry["table"] is not None:
        return entry["table"]
    return table_of(entry["base"], seen + (name,)) if entry["base"] else None


tables: dict[str, set] = {}
for name, entry in entities.items():
    table = table_of(name)
    if table is not None:
        tables.setdefault(table, set()).update(entry["columns"])
print(json.dumps({"tables": {t: sorted(c) for t, c in sorted(tables.items())}}, indent=1))

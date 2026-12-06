"""Ground truth from a committed SQL schema: every CREATE TABLE and its columns.

Reads one DDL file as text; nothing is executed. Meant for projects that keep
a hand-written schema the database is created from (spring-petclinic-rest's
`db/postgres/schema.sql`, run by `spring.sql.init`), which is independent of
the ORM entities docgen reads.

Each `CREATE TABLE [IF NOT EXISTS] name ( ... );` is split on its top-level
commas; table constraints (PRIMARY KEY, UNIQUE, FOREIGN KEY, CONSTRAINT,
CHECK, INDEX, KEY) are skipped and the first word of every other item is a
column. Anything this cannot read stops the script with an error instead of
returning a partial answer.

usage: python3 -I sql_ddl_columns.py <repo> <schema file relative to repo> > truth.json
"""
import json
import re
import sys
from pathlib import Path

repo = Path(sys.argv[1])
text = (repo / sys.argv[2]).read_text(encoding="utf-8")
text = re.sub(r"--[^\n]*", "", text)
text = re.sub(r"/\*.*?\*/", "", text, flags=re.S)

CONSTRAINT = re.compile(r"^(primary\s+key|unique|foreign\s+key|constraint|check|index|key)\b", re.I)
tables: dict[str, list[str]] = {}
for match in re.finditer(r"create\s+table\s+(?:if\s+not\s+exists\s+)?[`\"]?([\w.]+)[`\"]?\s*\(", text, re.I):
    start = match.end()
    depth, index = 1, start
    while depth > 0:
        if index >= len(text):
            sys.exit(f"unterminated CREATE TABLE {match.group(1)}")
        depth += {"(": 1, ")": -1}.get(text[index], 0)
        index += 1
    body = text[start:index - 1]
    items, depth, current = [], 0, ""
    for char in body:
        depth += {"(": 1, ")": -1}.get(char, 0)
        if char == "," and depth == 0:
            items.append(current)
            current = ""
        else:
            current += char
    items.append(current)
    columns = []
    for item in (part.strip() for part in items):
        if item == "" or CONSTRAINT.match(item):
            continue
        name = re.match(r"[`\"]?(\w+)[`\"]?\s", item + " ")
        if name is None:
            sys.exit(f"cannot read column definition {item!r} in {match.group(1)}")
        columns.append(name.group(1).lower())
    tables[match.group(1).split(".")[-1].lower()] = columns

if not tables:
    sys.exit("no CREATE TABLE statement found")
json.dump({"tables": tables}, sys.stdout, indent=1, sort_keys=True)

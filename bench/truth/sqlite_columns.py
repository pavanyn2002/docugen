"""Ground truth from a committed SQLite database: every table and its columns.

Some projects commit the database their framework built from the code (for
example symfony/demo's data/database.sqlite, created by Doctrine's schema tool
from the entities). Its schema is an independent record of the tables the
mapping produces. The file is opened read-only through Python's sqlite3 module
(a `mode=ro` URI with `immutable=1`, so not even a journal is written); this
reads data and runs nothing from the repository. SQLite's own `sqlite_%`
tables are skipped.

usage: python3 -I sqlite_columns.py <repo> <path to .sqlite inside it> [table prefix to keep] > truth.json
"""
import json
import sqlite3
import sys
from pathlib import Path
from urllib.parse import quote

repo = Path(sys.argv[1])
database = (repo / sys.argv[2]).resolve()
prefix = sys.argv[3] if len(sys.argv) > 3 else ""
if not database.is_file() or repo.resolve() not in database.parents:
    sys.exit(f"not a file inside the repository: {sys.argv[2]}")

uri = "file:" + quote(database.as_posix()) + "?mode=ro&immutable=1"
connection = sqlite3.connect(uri, uri=True)
try:
    names = [
        row[0]
        for row in connection.execute(
            "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite\\_%' ESCAPE '\\' ORDER BY name"
        )
    ]
    tables = {}
    for name in names:
        if not name.startswith(prefix):
            continue
        columns = [row[1] for row in connection.execute("SELECT * FROM pragma_table_info(?)", (name,))]
        tables[name] = sorted(columns)
finally:
    connection.close()

json.dump({"tables": tables}, sys.stdout, indent=1, sort_keys=True)

"""Ground truth for a Rails project: tables and columns from annotate comments.

The annotate gem (annotate / annotaterb) writes a `# == Schema Information`
block at the top of each model, generated from the live database, and projects
like mastodon and chatwoot commit it. docgen reads db/schema.rb instead, so the
comments are an independent statement of the same schema. Files are read as
text; nothing is imported or executed.

A block looks like:

    # == Schema Information
    #
    # Table name: accounts
    #
    #  id          :bigint(8)        not null, primary key
    #  username    :string           default(""), not null
    #
    # Indexes
    #  ...

Only the column lines between the table name and the next section (or the end
of the comment) are read. A model file can hold several blocks (STI or
multiple tables); every one is read. Blocks of the same table in several files
are merged.

usage: python3 -I rails_annotate_columns.py <repo> [models dir, default app/models] > truth.json
"""
import json
import re
import sys
from pathlib import Path

repo = Path(sys.argv[1])
models = repo / (sys.argv[2] if len(sys.argv) > 2 else "app/models")
COLUMN = re.compile(r"^#\s+([A-Za-z_][\w]*)\s+:[a-z]")
TABLE = re.compile(r"^#\s*Table name:\s*([\w.]+)\s*$")
tables: dict[str, list[str]] = {}
for f in sorted(models.rglob("*.rb")):
    current = None
    for line in f.read_text(encoding="utf-8", errors="replace").splitlines():
        if not line.startswith("#"):
            current = None
            continue
        table = TABLE.match(line)
        if table:
            current = tables.setdefault(table.group(1), [])
            continue
        if current is None:
            continue
        if re.match(r"^#\s*(Indexes|Foreign Keys|Check Constraints|Triggers)\b", line) or line.startswith("# =="):
            current = None
            continue
        column = COLUMN.match(line)
        if column and column.group(1) not in current:
            current.append(column.group(1))

print(json.dumps({"tables": {name: columns for name, columns in sorted(tables.items()) if columns}}, indent=2))

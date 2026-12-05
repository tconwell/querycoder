---
name: querycoder
description: Generate a Query Coder config (fields, filters, joins) for the user's database from a live connection, schema code, or DDL, validate it, and launch the local query-builder UI. Use when the user wants a query builder, repeatable queries, or a Query Coder config for their database.
---

# Generate a Query Coder config and launch the UI

Follow the "Workflow: generate a config and launch the UI" section of `AGENTS.md` at the repo root. It is the source of truth. In short:

1. **Find the schema.** Use a live read-only connection the user already has (an MCP database tool, or `psql`/`sqlite3`/`mysql`/`sqlcmd`/`duckdb`/...) with the queries in `docs/introspection.md`. Otherwise use schema code (migrations, Prisma, ORM models, dbt), or DDL the user gives you. Never write credentials to disk.
2. **Agree on scope** and pick one base table. Ask if the user hasn't said which tables matter.
3. **Lay out joins.** The base table is join 0. Walk foreign keys outward (1, 2, 3, ...) with `LEFT JOIN ... ON ...`, and set `depends_on_join_num` to the joins referenced in each `ON`. Watch the grain: pre-aggregate or narrow one-to-many joins, or keep parent aggregates to `COUNT(DISTINCT ...)`, so sums don't count a parent once per child.
4. **Write fields** (`<TABLE>_<COLUMN>`, qualified `query_select`, matching `query_group_by`, real descriptions), plus aggregates (`requires_group_by: true`) and filters (`where_only: true`, `WHERE_<FIELD> <op> ?`, a `value_type` so values are checked and quoted, and `?1`, `?2` when a filter takes two values).
5. **Save** to `configs/<name>.json` following `examples/demo-shop.json`, with `"$schema": "../schema/config.schema.json"`.
6. **Validate** with `node bin/querycoder.js validate configs/<name>.json` until there are no errors.
7. **Smoke-test** with `node bin/querycoder.js build --config configs/<name>.json --spec '{"select":[...],"where":[...]}'`. If you have read-only access, run one or two results with a row limit, and check that `COUNT(*)` equals `COUNT(DISTINCT <base key>)` with every join included.
8. **Optionally save starter queries** to `configs/queries/<slug>.json` (`"config": "../<name>.json"`) for questions the user mentioned.
9. **Launch** with `node bin/querycoder.js serve --open --config <name>.json` using `run_in_background`, and give the user the URL.

Finish with a short summary: the config path, how many fields, filters and joins it has, any saved queries, the URL, and how to stop the server.

If `$ARGUMENTS` names a database, schema, or set of tables, use that as the scope.

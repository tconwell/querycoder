# Query Coder — agent guide

Query Coder turns a **config** (a list of fields, filters and the joins each one needs) into a drag-and-drop UI that writes SQL. Your job as an agent is usually:

> Generate a config for the user's database, validate it, and launch the UI.

Users then build queries in the UI, save the ones they want to repeat, and rebuild them later with the CLI. Query Coder never connects to a database. It only writes SQL text.

## Commands

Run these from the repo root. Node 20+ is required and there are no dependencies to install.

| Task | Command |
| --- | --- |
| Start the UI (long-running) | `node bin/querycoder.js serve --open [--config <file>]` |
| Validate configs and saved queries | `node bin/querycoder.js validate [files...]` (no args = everything in `configs/`) |
| List a config's fields and filters | `node bin/querycoder.js fields --json <config>` |
| Build SQL from a saved query | `node bin/querycoder.js build configs/queries/<name>.json` |
| Build SQL ad hoc | `node bin/querycoder.js build --config <config> --spec '{"select":["A","B"]}'` |
| Convert CSV ⇄ JSON | `node bin/querycoder.js convert in.csv out.json` |
| Run tests | `npm test` |

To work from another project instead of this repo, use `npx github:tconwell/querycoder <command> --configs <dir>`.

## Workflow: generate a config and launch the UI

### 1. Find the schema

Use the first source that's available, and tell the user which one you used.

1. **A live database the user can already reach.** Use a CLI that's already installed (`psql`, `sqlite3`, `mysql`, `sqlcmd`, `duckdb`, `snowsql`, `bq`) or a database MCP tool. Run only the read-only metadata queries in [docs/introspection.md](docs/introspection.md). Take connection details from the environment (for example `PGHOST`/`PGDATABASE` or an existing `DATABASE_URL`) or ask the user. **Never write credentials into a config, a query, or any file in this repo.**
2. **Schema in code.** Look for migrations, `schema.sql`, `schema.prisma`, Django, SQLAlchemy, ActiveRecord, TypeORM or Drizzle models, or dbt `schema.yml`. These often include descriptions you can reuse.
3. **DDL or a description from the user.**

### 2. Agree on scope

Ask which subject area matters ("orders and customers", "our billing tables") unless the user already said so. One config should have **one base table**, which is the main thing the user asks questions about. For a large database, write several focused configs instead of one huge one. As a guide, keep each config under about 40 tables and 400 fields.

### 3. Lay out the joins

- The base table gets `join_num_order: 0`, and its `join_statement` is just the table reference, such as `public.customers`.
- Walk foreign keys outward from the base table and give each table the next number (1, 2, 3, ...). Joins are emitted in ascending number order, so a join's number must be greater than the numbers of every table its `ON` clause references.
- Every other `join_statement` is a full clause: `LEFT JOIN public.orders\n\tON orders.customer_id = customers.customer_id`. Use `LEFT JOIN` so that selecting a child field doesn't drop parent rows.
- `depends_on_join_num` lists the join numbers referenced in the `ON` clause, such as `[1]`. Dependencies are resolved transitively. The base join is always included.
- Every field in the same table repeats the same `join_statement`, `join_num_order` and `depends_on_join_num`.
- If the same table is joined twice for different roles (such as `billing_address` and `shipping_address`), give each role its own table alias and its own join number.
- **Watch the grain.** The base table sets what one row is, such as one customer. A join to a table with several rows per base row (a customer's orders) repeats the base row once per match. That is right when the user picks a child field, but any `SUM`, `AVG` or `COUNT(*)` of a column above that join then counts it once per child row. For each one-to-many join, choose one of these:
  - Keep it when people ask questions at the child's grain. Count parents with `COUNT(DISTINCT <key>)`, and leave out `SUM`/`AVG` aggregates of parent columns.
  - Pre-aggregate it so it joins one row per base row: `LEFT JOIN (SELECT o.customer_id, COUNT(*) AS order_count, MAX(o.ordered_at) AS last_order_at FROM public.orders AS o GROUP BY o.customer_id) AS order_stats\n\tON order_stats.customer_id = customers.customer_id`.
  - Narrow it to one row in the `ON` clause (`AND addresses.is_primary`), or join a "latest" view instead.
  - Leave it for a separate config whose base table is the child.

### 4. Write fields

For every useful column:

| key | value |
| --- | --- |
| `select_as` | Unique `UPPER_SNAKE` name, usually `<TABLE>_<COLUMN>` or a clearer business name. It is the default column alias. |
| `description` | What the value means. Reuse column comments and docs, and note units or enums. |
| `query_select` | Qualified expression, such as `orders.status`. Write it in the database's dialect. |
| `query_group_by` | Usually the same as `query_select`. It's needed so the field works next to aggregates. |
| `schema_name`, `table_name` | Source table. Shown in the glossary. |

Then add a few **aggregates** (`requires_group_by: true`, with no `query_group_by`):
- `COUNT(DISTINCT <table>.<pk>)` for each table people count, such as `ORDER_COUNT`.
- `SUM`/`AVG` of numeric measures, and `MIN`/`MAX` of important dates.

Leave out columns nobody would query, such as internal hashes, blobs and soft-delete bookkeeping, unless the user wants them.

### 5. Write filters

A filter has `where_only: true` and a `where_clause`. Each `?` is replaced by whatever the user types. If the value is left blank, the `?` stays in the SQL as a bind parameter.

- Name filters `WHERE_<FIELD> <op> ?`, for example `WHERE_ORDER_STATUS = ?`.
- For key columns, provide `= ?`, plus `IN ( ? )` for codes and enums, `LIKE ?` for text, and `>= ?` / `< ?` for dates and numbers.
- Set `value_type` on every filter that takes a value: `text`, `number`, `date`, or `text_list` / `number_list` / `date_list` for `IN ( ? )`. Typed values are checked and quoted for the config's dialect, so people type `paid` or `2026-01-31` instead of `'paid'` or `DATE '2026-01-31'`, and a number filter refuses text. Leave it out only when the value is meant to be raw SQL, such as an expression.
- When a filter needs two different values, number the placeholders: `CAST(orders.ordered_at AS DATE) BETWEEN ?1 AND ?2`. The UI shows one input per number. A plain `?` gets one value, pasted in place of every `?`.
- Fixed filters without a value are fine too, such as `WHERE_ACTIVE_CUSTOMERS`.
- Wrap anything containing `OR` in parentheses, because filters are combined with `AND`.
- In the `description`, say what to enter, for example: "Only orders with this status: pending, paid, shipped or cancelled." For a filter without `value_type`, say how to quote it: "Value must be quoted, e.g. 'paid'".
- A filter needs the same join fields as the table it filters.

### 6. Save, validate, smoke-test

1. Write `configs/<name>.json`. Use [examples/demo-shop.json](examples/demo-shop.json) as the pattern. Start the file with `"$schema": "../schema/config.schema.json"` and set `name`, `description` and `dialect`. JSON is preferred. Use CSV only if the user wants to edit it in a spreadsheet (`convert` switches between them).
2. Run `node bin/querycoder.js validate configs/<name>.json`. Fix every error, and fix the warnings unless they're intended.
3. Build two or three realistic queries with `build --config ... --spec ...`. Include one that combines a field from the deepest join with an aggregate and a filter. If you have read-only database access, run them with a row limit (or `EXPLAIN`) to prove they execute. Fix any failing expressions. Then check the grain: select the base key with a field from every join and compare `COUNT(*)` with `COUNT(DISTINCT <base key>)` over that query. If they differ, find the join that repeats base rows and make sure no aggregate sums or averages a column above it.
4. Optionally, save starter queries for the questions the user mentioned as `configs/queries/<slug>.json`, with `"config": "../<name>.json"`. Use [examples/queries/](examples/queries/) as the pattern, and validate them too.

### 7. Launch

Start the server **in the background**, because it keeps running:

```sh
node bin/querycoder.js serve --open --config <name>.json
```

Give the user the URL it prints (default `http://localhost:4173`). In the UI they can click or drag fields, set aliases, toggle ORDER BY, add filter values, copy the SQL, and **Save query** to `configs/queries/`. Saved queries can be rebuilt any time with `build`. When you're done, tell the user how to stop the server: press Ctrl+C, or stop the background task.

## Safety rules

- Introspection is read-only. Never run DDL or DML, and never run user-data queries beyond small `LIMIT`ed smoke tests the user agreed to.
- No credentials, connection strings or tokens go in `configs/`, in queries, or in commits.
- Filter values are pasted into the SQL as typed, or quoted by `value_type` for convenience; neither is an injection defence. Query Coder writes SQL for people to review and run; it isn't a safe query layer for untrusted input. Code that runs generated SQL with untrusted values should leave the value blank and bind the `?` parameter.
- The server only listens on localhost. Don't add `--host 0.0.0.0` or put it behind a tunnel.

## Working on Query Coder itself

```
index.html            UI shell (also served by GitHub Pages)
src/core/             config parsing/validation and the query builder; browser + Node, no node: imports
src/ui/               browser UI (plain ES modules, no build step)
src/node/             local HTTP server and manifest builder
bin/querycoder.js     CLI
schema/               JSON Schemas for configs and saved queries
examples/             bundled configs + example saved queries (listed on GitHub Pages)
configs/              the user's own configs (created by agents; not bundled)
docs/                 config reference and per-database introspection queries
test/                 node:test suites
```

- No runtime dependencies, no build step, Node ≥ 20, ESM only.
- `src/core` must stay importable in the browser, so don't import `node:` modules there.
- After changing anything in `examples/`, regenerate the static manifest with `node bin/querycoder.js manifest > querycoder.manifest.json`. A test checks it.
- Generated SQL must stay byte-for-byte stable for existing configs, because users diff saved queries. If you change output, update the tests on purpose.
- Run `npm test` before you finish.

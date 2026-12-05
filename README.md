# Query Coder

Query Coder builds repeatable SQL queries from a config that describes your database. The config lists your fields, filters and joins.

An agent such as **Claude Code** or **Codex** writes the config from your schema. You then get a local drag-and-drop UI for building queries, and can save the ones you want to rerun. Query Coder never connects to your database; it only writes SQL for you to review and run.

**Try it:** https://tconwell.github.io/querycoder/ (bundled examples only)

## Use it with an agent

Requires Node.js 20 or newer, and nothing else: no npm packages and no build step.

```sh
git clone https://github.com/tconwell/querycoder.git
cd querycoder
claude        # or: codex
```

Then ask:

> Generate a Query Coder config for our Postgres database (orders, customers and products) and launch the UI.

> Build a Query Coder config from the Prisma schema in ../my-app and open it.

> Here's our DDL. Make a Query Coder config for the billing tables and save starter queries for monthly revenue and churned customers.

The agent follows [AGENTS.md](AGENTS.md). In Claude Code you can also run `/querycoder`. The agent will:

1. Read your schema, using one of these:
   - A database connection you already have, through read-only metadata queries
   - Migrations or ORM models
   - DDL you paste in
2. Write `configs/<name>.json` with fields, aggregates, filters and joins.
3. Validate it and test-build a few queries.
4. Start the UI at `http://localhost:4173`.

Credentials are never written to disk.

## Use it without an agent

```sh
npm start                     # serve the UI and open the browser
```

Choose a config from the **Config** menu, then click or drag fields and filters into the designer. The SQL updates as you go. You can also:
- Copy the SQL.
- Copy a link that restores the query.
- Click **Save query…** to write it to `configs/queries/`.

To use your own config, put a `.csv` or `.json` file in `configs/`, or open one from **Config file → Open a config file…** (that copy is kept in your browser only). Start from **Download blank template**, or from the examples in [examples/](examples/).

## CLI

```text
querycoder serve [--configs <dir>] [--port 4173] [--open] [--config <file>] [--read-only]
querycoder validate [files...] [--strict] [--json]
querycoder build <query.json>
querycoder build --config <file> [--select A,B] [--spec '<json>'] [--json]
querycoder fields <config> [--json]
querycoder convert <in.csv|json> <out.csv|json>
```

In this repo, run it as `node bin/querycoder.js ...`. From any other folder, run `npx github:tconwell/querycoder ...`, which reads configs from `./configs` unless you pass `--configs`.

Saved queries are plain JSON, so they diff cleanly, can be reviewed in pull requests, and rebuild the same SQL every time:

```sh
node bin/querycoder.js build examples/queries/revenue-by-category.json
```

## Configs

Each row (CSV) or object (JSON) is one field:

| Column | Meaning |
| --- | --- |
| `select_as` | Unique name and default alias |
| `description` | Tooltip and glossary text |
| `query_select` | SQL expression to select |
| `requires_group_by` | `1` for aggregates |
| `query_group_by` | What to group by when mixed with aggregates |
| `where_only` | `1` for filters |
| `where_clause` | Filter predicate. `?` is replaced by the user's value; `?1`, `?2` take separate values |
| `value_type` | Filters only: `text`, `number`, `date` or a `_list` of them. Checks and quotes typed values |
| `schema_name`, `table_name` | Shown in the glossary |
| `join_statement` | `FROM`/`JOIN` text for this join |
| `join_num_order` | Join number (0 = base table) |
| `depends_on_join_num` | Joins this one needs, e.g. `0,1` |

Only the joins that the chosen fields and filters need end up in the SQL. The full reference is in [docs/config-reference.md](docs/config-reference.md), and the per-database introspection queries agents use are in [docs/introspection.md](docs/introspection.md).

Bundled examples:
- [examples/information-schema.csv](examples/information-schema.csv): `INFORMATION_SCHEMA` helpers for PostgreSQL and T-SQL. They generate `SELECT` lists, `INSERT` templates, primary-key checks and more.
- [examples/demo-shop.json](examples/demo-shop.json): a four-table e-commerce schema. It's the pattern to copy for application databases.

## Upgrading from 1.x

- CSV configs from 1.x work unchanged. The bundled CSV moved to `examples/information-schema.csv`.
- The UI must now be served over HTTP (`npm start`, or the GitHub Pages site). Opening `index.html` directly from disk no longer works.
- Configs uploaded in the old UI are migrated automatically and show up as **Previously uploaded config**.
- Filters now bring in their own joins. In 1.x, using a filter on a joined table without selecting a field from that table produced SQL with the join missing.
- Filter values are applied whenever you type one. The separate "Replace ?" toggle is gone, and leaving the value blank keeps the `?` placeholder.

## Development

```sh
npm test                      # node:test, no dependencies
```

The layout and conventions are described in [AGENTS.md](AGENTS.md#working-on-query-coder-itself).

## License

[Apache-2.0](LICENSE)

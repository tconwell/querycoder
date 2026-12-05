# Config reference

A config is a list of **fields**. Each field is one of these:

- **Selectable**: a column, a computed expression, or an aggregate. It appears in the *Fields* list.
- **A filter** (`where_only = 1`): a `WHERE` predicate. It appears in the *Filters* list.

Every field says which **join** it needs. When a user picks fields and filters, Query Coder emits the base table, the joins those picks need, and those joins' dependencies, and nothing else.

Configs can be written as CSV, with one row per field and the columns below in any order, or as JSON, with the same keys in a `fields` array. JSON accepts real booleans, numbers and arrays, and gets editor validation from [`schema/config.schema.json`](../schema/config.schema.json).

```json
{
  "$schema": "../schema/config.schema.json",
  "name": "Sales",
  "description": "Customers, orders and products.",
  "dialect": "postgresql",
  "fields": [ { "select_as": "CUSTOMER_NAME", "...": "..." } ]
}
```

## Columns

| Column | Type | Used for |
| --- | --- | --- |
| `select_as` | text, **required, unique** | The name shown in the UI and used in saved queries. For selectable fields it is also the default column alias. |
| `description` | text | Tooltip and glossary text. For filters, explain how to write the value. |
| `query_select` | SQL | The expression placed in `SELECT`. Required unless `where_only`. |
| `requires_group_by` | 0/1 | `1` when `query_select` is an aggregate. When any selected or sorted field is an aggregate, a `GROUP BY` is added. |
| `query_group_by` | SQL | What to `GROUP BY` when this non-aggregate field is selected or sorted on alongside an aggregate. Normally the same as `query_select`. |
| `where_only` | 0/1 | `1` for filters. |
| `where_clause` | SQL | The filter predicate. Every `?` is replaced with the user's value; `?1`, `?2`, ... take separate values. If a value is blank, its placeholder stays as a bind parameter `?`. See [Filter values](#filter-values). |
| `value_type` | text | Filters only, optional: `text`, `number`, `date`, `text_list`, `number_list` or `date_list`. Checks the values people type and quotes them for the config's `dialect`. CSV configs can leave the column out. |
| `schema_name`, `table_name` | text | Shown in the glossary. They have no effect on the SQL. |
| `join_statement` | SQL | The `FROM` text for this field's join number. For join 0 it is a table reference; for the others, a full `JOIN ... ON ...`. |
| `join_num_order` | integer, **required** | Which join the field needs. `0` is the base table. Joins are emitted in ascending order. |
| `depends_on_join_num` | integers | Other joins that must be present, usually the ones referenced in this join's `ON` clause. Written `0,1` in CSV and `[0, 1]` in JSON. Resolved transitively. |

## How a query is assembled

```
SELECT
<query_select [AS alias]>, ...         -- in the order picked; AS is skipped when alias equals the column name
FROM
<join_statement for each needed join>  -- ascending join_num_order
WHERE
<where_clause> AND ...                 -- placeholders filled with the values given (see Filter values)
GROUP BY
<query_group_by>, ...                  -- only when an aggregate is selected or sorted on
ORDER BY
<query_select [DESC]>, ...;
```

If nothing is selected, every selectable field is included.

Aliases that are plain identifiers (letters, digits, `_`, `$`, not starting with a digit) are written as typed. Other aliases, such as `Company Name` or `2024 total`, are quoted, and so are common reserved words such as `order` or `user`. PostgreSQL is the exception for reserved words, because it accepts any keyword after `AS`. The config's `dialect` picks the quotes: backticks for MySQL, MariaDB, BigQuery and Databricks/Spark; brackets for T-SQL/SQL Server; double quotes otherwise. Quoting keeps the alias's case. An alias already wrapped in quotes, backticks or brackets is left alone.

## Filter values

A `where_clause` takes values in one of two styles:

- **`?`**: one value, pasted in place of every `?`. `(customers.full_name ILIKE ? OR customers.email ILIKE ?)` searches both columns for the same text.
- **`?1`, `?2`, ...**: one value per number, filled in order. `CAST(orders.ordered_at AS DATE) BETWEEN ?1 AND ?2` takes a start and an end date. The UI shows one input per number; a saved query writes them as `"values": ["2026-01-01", "2026-03-31"]`.

A placeholder left blank stays in the SQL as `?`, so code can bind it as a parameter. A clause can't mix the two styles, and numbers must run from `?1` without gaps.

Without `value_type`, a value is pasted exactly as typed, so text needs its own quotes (`'paid'`). With `value_type`, Query Coder checks the value and writes the literal:

| `value_type` | Type this | SQL |
| --- | --- | --- |
| `text` | `paid` or `O'Brien` | `'paid'`, `'O''Brien'` (`'O\'Brien'` for MySQL, MariaDB, BigQuery and Databricks/Spark) |
| `number` | `2000000000`, `-0.5`, `1e9` | as typed; anything else is an error |
| `date` | `2026-01-31` or `2026-01-31 14:30` | `'2026-01-31'` (`DATE '2026-01-31'` for Oracle) |
| `text_list`, `number_list`, `date_list` | `books, games` | `'books', 'games'`, for `IN ( ? )` |

A value that is already a SQL literal is used as typed: `'paid'`, `'books', 'games'`, `DATE '2026-01-31'`. Saved queries written before a filter gained `value_type` therefore build the same SQL. List items are split on commas, so a text item that contains a comma must be written as literals: `'Smith, J', 'Lee, K'`.

Typed values are quoted for convenience, not as a defence against SQL injection. Code that runs generated SQL with untrusted values should leave the value blank and bind the `?` parameter.

## Rules the validator enforces

The validator reports **errors** for:
- a missing or duplicate `select_as`
- a selectable field with no `query_select`, or a filter with no `where_clause`
- a missing or non-integer `join_num_order`
- a join number that is referenced but has no `join_statement` anywhere
- cycles in `depends_on_join_num`
- a join that depends on a higher-numbered join, which would be emitted after it
- invalid 0/1 or integer values
- an unknown `value_type`
- a `where_clause` that mixes `?` with numbered placeholders, or numbers them with gaps (`?1`, `?3`)

It reports **warnings** for:
- unknown columns or keys
- different `join_statement` text for the same join number
- a base join that starts with `JOIN`
- a non-base join with no `JOIN` keyword
- a non-aggregate field without a `query_group_by`
- a `value_type` on a field that isn't a filter, or on a filter with no placeholder

Run `node bin/querycoder.js validate <file>` to see them.

## Saved queries

A saved query is a JSON file, usually in `configs/queries/`, that records what was picked in the UI. Rebuild it with `querycoder build <file>`. See [`schema/query.schema.json`](../schema/query.schema.json).

```json
{
  "$schema": "../../schema/query.schema.json",
  "name": "Revenue by category",
  "config": "../demo-shop.json",
  "select": [
    { "field": "PRODUCT_CATEGORY", "as": "category", "orderBy": "asc" },
    { "field": "REVENUE", "as": "revenue" }
  ],
  "where": [
    "WHERE_PAID_OR_SHIPPED",
    { "filter": "WHERE_ORDER_DATE >= ?", "value": "DATE '2026-01-01'" }
  ]
}
```

- `config` is a path relative to the query file.
- A bare string in `select` or `where` means "use it as-is".
- On a `where` item, `value` fills `?` (or `?1`), and `values` fills `?1`, `?2`, ... in order.
- `orderBy` on a select item can be `true`, `"asc"` or `"desc"`. A top-level `orderBy` array adds sort fields that aren't selected.
- Unknown keys are errors, so a misspelled `"wher"` stops `validate` and `build` instead of quietly dropping the filters.

## Limitations

- There is one base table per config. If you have unrelated subject areas, write separate configs.
- Joins are emitted exactly as written. A join to a table with several rows per base row repeats the base row, so a `SUM` or `AVG` of a column above that join counts it once per match. Pre-aggregate such joins in a subquery, narrow them to one row in the `ON` clause, or count parents with `COUNT(DISTINCT ...)` (see "Watch the grain" in [AGENTS.md](../AGENTS.md)).
- Filters are always combined with `AND`. Put `OR` logic inside a single filter, in parentheses.
- `?` replacement is plain text substitution, including inside string literals in the clause. Avoid literal `?` characters in `where_clause`.
- The config doesn't add `LIMIT`/`TOP`, because the syntax differs by dialect.

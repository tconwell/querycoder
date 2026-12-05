# Schema introspection queries

These are read-only metadata queries for gathering what a config needs: tables, columns, types, comments, primary keys and foreign keys. Run them with whatever client the user already has. Each one returns a small result set, but you should still narrow it to the schemas in scope.

If no foreign keys are declared (common in warehouses and in Snowflake and BigQuery, where constraints aren't enforced), infer joins from naming such as `orders.customer_id → customers.id`, and **confirm the inferred joins with the user**.

## PostgreSQL (also Amazon Redshift, AlloyDB, Neon, Supabase)

```sql
-- Columns, types and comments
SELECT n.nspname AS table_schema,
       c.relname AS table_name,
       a.attname AS column_name,
       format_type(a.atttypid, a.atttypmod) AS data_type,
       NOT a.attnotnull AS is_nullable,
       col_description(c.oid, a.attnum) AS column_comment,
       obj_description(c.oid, 'pg_class') AS table_comment
FROM pg_class c
JOIN pg_namespace n ON n.oid = c.relnamespace
JOIN pg_attribute a ON a.attrelid = c.oid AND a.attnum > 0 AND NOT a.attisdropped
WHERE c.relkind IN ('r', 'p', 'v', 'm', 'f')
  AND n.nspname NOT IN ('pg_catalog', 'information_schema')
  AND n.nspname NOT LIKE 'pg_toast%'
ORDER BY 1, 2, a.attnum;

-- Primary and foreign keys, e.g. "FOREIGN KEY (customer_id) REFERENCES customers(customer_id)"
SELECT conrelid::regclass AS table_name,
       contype,
       pg_get_constraintdef(oid) AS definition
FROM pg_constraint
WHERE contype IN ('p', 'f')
  AND connamespace::regnamespace::text NOT IN ('pg_catalog', 'information_schema')
ORDER BY 1, 2;
```

Redshift doesn't support every catalog function. On Redshift, use `SVV_COLUMNS` and `information_schema.table_constraints` instead.

## SQL Server / Azure SQL (T-SQL)

```sql
-- Columns, types and MS_Description comments
SELECT s.name AS table_schema,
       o.name AS table_name,
       c.name AS column_name,
       TYPE_NAME(c.user_type_id) AS data_type,
       c.is_nullable,
       CAST(ep.value AS nvarchar(4000)) AS column_comment
FROM sys.objects o
JOIN sys.schemas s ON s.schema_id = o.schema_id
JOIN sys.columns c ON c.object_id = o.object_id
LEFT JOIN sys.extended_properties ep
  ON ep.class = 1 AND ep.major_id = c.object_id AND ep.minor_id = c.column_id AND ep.name = 'MS_Description'
WHERE o.type IN ('U', 'V') AND o.is_ms_shipped = 0
ORDER BY s.name, o.name, c.column_id;

-- Foreign keys
SELECT OBJECT_SCHEMA_NAME(fk.parent_object_id) AS table_schema,
       OBJECT_NAME(fk.parent_object_id) AS table_name,
       COL_NAME(fkc.parent_object_id, fkc.parent_column_id) AS column_name,
       OBJECT_SCHEMA_NAME(fk.referenced_object_id) AS referenced_schema,
       OBJECT_NAME(fk.referenced_object_id) AS referenced_table,
       COL_NAME(fkc.referenced_object_id, fkc.referenced_column_id) AS referenced_column
FROM sys.foreign_keys fk
JOIN sys.foreign_key_columns fkc ON fkc.constraint_object_id = fk.object_id
ORDER BY 1, 2;
```

To get primary keys, use the portable query at the end of this page.

## MySQL / MariaDB

```sql
SELECT TABLE_NAME, COLUMN_NAME, COLUMN_TYPE, IS_NULLABLE, COLUMN_KEY, COLUMN_COMMENT
FROM information_schema.COLUMNS
WHERE TABLE_SCHEMA = DATABASE()
ORDER BY TABLE_NAME, ORDINAL_POSITION;              -- COLUMN_KEY = 'PRI' marks primary keys

SELECT TABLE_NAME, COLUMN_NAME, REFERENCED_TABLE_NAME, REFERENCED_COLUMN_NAME
FROM information_schema.KEY_COLUMN_USAGE
WHERE TABLE_SCHEMA = DATABASE() AND REFERENCED_TABLE_NAME IS NOT NULL;

SELECT TABLE_NAME, TABLE_COMMENT
FROM information_schema.TABLES
WHERE TABLE_SCHEMA = DATABASE();
```

## SQLite

```sql
SELECT m.name AS table_name, p.cid, p.name AS column_name, p.type AS data_type, p."notnull", p.pk
FROM sqlite_schema m
JOIN pragma_table_info(m.name) p
WHERE m.type IN ('table', 'view') AND m.name NOT LIKE 'sqlite_%'
ORDER BY m.name, p.cid;

SELECT m.name AS table_name, f."from" AS column_name, f."table" AS referenced_table, f."to" AS referenced_column
FROM sqlite_schema m
JOIN pragma_foreign_key_list(m.name) f
WHERE m.type = 'table'
ORDER BY m.name;
```

SQLite versions older than 3.33 call the schema table `sqlite_master`. The simplest alternative is `sqlite3 path/to.db .schema`.

## DuckDB / MotherDuck

```sql
SELECT schema_name, table_name, column_name, data_type, is_nullable, comment
FROM duckdb_columns()
WHERE NOT internal
ORDER BY schema_name, table_name, column_index;

SELECT schema_name, table_name, constraint_type, constraint_text
FROM duckdb_constraints()
WHERE constraint_type IN ('PRIMARY KEY', 'FOREIGN KEY');
```

## Snowflake

```sql
SELECT table_schema, table_name, column_name, data_type, is_nullable, comment
FROM my_db.INFORMATION_SCHEMA.COLUMNS
WHERE table_schema <> 'INFORMATION_SCHEMA'
ORDER BY table_schema, table_name, ordinal_position;

SHOW PRIMARY KEYS IN DATABASE my_db;
SHOW IMPORTED KEYS IN DATABASE my_db;   -- foreign keys (declared, not enforced)
```

## BigQuery

```sql
SELECT table_name, column_name, data_type, description
FROM `my-project.my_dataset.INFORMATION_SCHEMA.COLUMN_FIELD_PATHS`
WHERE field_path = column_name            -- top-level columns only
ORDER BY table_name;

-- Declared (unenforced) keys. For FK targets, join KEY_COLUMN_USAGE to CONSTRAINT_COLUMN_USAGE on constraint_name.
SELECT * FROM `my-project.my_dataset.INFORMATION_SCHEMA.TABLE_CONSTRAINTS`;
SELECT * FROM `my-project.my_dataset.INFORMATION_SCHEMA.KEY_COLUMN_USAGE`;
SELECT * FROM `my-project.my_dataset.INFORMATION_SCHEMA.CONSTRAINT_COLUMN_USAGE`;
```

In BigQuery, `join_statement` table references need backticks, for example `` `my-project.my_dataset.orders` AS orders ``.

## Oracle

```sql
SELECT c.table_name, c.column_name, c.data_type, c.nullable, cc.comments
FROM all_tab_columns c
LEFT JOIN all_col_comments cc
  ON cc.owner = c.owner AND cc.table_name = c.table_name AND cc.column_name = c.column_name
WHERE c.owner = :schema
ORDER BY c.table_name, c.column_id;

SELECT a.table_name, a.column_name, pk.table_name AS referenced_table, b.column_name AS referenced_column
FROM all_cons_columns a
JOIN all_constraints c  ON c.owner = a.owner AND c.constraint_name = a.constraint_name
JOIN all_constraints pk ON pk.owner = c.r_owner AND pk.constraint_name = c.r_constraint_name
JOIN all_cons_columns b ON b.owner = pk.owner AND b.constraint_name = pk.constraint_name AND b.position = a.position
WHERE c.constraint_type = 'R' AND a.owner = :schema;
```

## Portable primary keys (PostgreSQL, SQL Server, MySQL, Snowflake, DuckDB)

```sql
SELECT kcu.table_schema, kcu.table_name, kcu.column_name
FROM information_schema.table_constraints tc
JOIN information_schema.key_column_usage kcu
  ON kcu.constraint_name = tc.constraint_name
 AND kcu.table_schema = tc.table_schema
 AND kcu.table_name = tc.table_name
WHERE tc.constraint_type = 'PRIMARY KEY'
ORDER BY 1, 2, kcu.ordinal_position;
```

## Dialect reminders for writing `query_select`

| | PostgreSQL | T-SQL | MySQL | SQLite | Snowflake / DuckDB | BigQuery |
| --- | --- | --- | --- | --- | --- | --- |
| Quote identifier | `"col"` | `[col]` | `` `col` `` | `"col"` | `"col"` | `` `col` `` |
| Concatenate | `a \|\| b` / `CONCAT` | `CONCAT` | `CONCAT` | `a \|\| b` | `a \|\| b` / `CONCAT` | `CONCAT` |
| Date from timestamp | `CAST(x AS DATE)` | `CAST(x AS DATE)` | `DATE(x)` | `DATE(x)` | `CAST(x AS DATE)` | `DATE(x)` |
| Month bucket | `DATE_TRUNC('month', x)` | `DATETRUNC(month, x)` | `DATE_FORMAT(x, '%Y-%m-01')` | `strftime('%Y-%m-01', x)` | `DATE_TRUNC('month', x)` | `DATE_TRUNC(x, MONTH)` |
| String aggregate | `STRING_AGG(x, ',')` | `STRING_AGG(x, ',')` | `GROUP_CONCAT(x)` | `GROUP_CONCAT(x)` | `LISTAGG(x, ',')` / `STRING_AGG` | `STRING_AGG(x, ',')` |

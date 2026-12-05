import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { loadConfig } from '../src/core/config.js';
import { buildQuery, compactSpec, QueryError, placeholderSlots } from '../src/core/query.js';

const read = (p) => readFileSync(new URL(`../${p}`, import.meta.url), 'utf8');
const shop = loadConfig(read('examples/demo-shop.json')).config;
const info = loadConfig(read('examples/information-schema.csv'), { filename: 'information-schema.csv' }).config;
const joinOf = (config, n) => config.fields.find((f) => f.join_num_order === n && f.join_statement).join_statement;

test('saved example query builds the expected SQL', () => {
  const spec = JSON.parse(read('examples/queries/revenue-by-category.json'));
  const { sql, joins } = buildQuery(shop, spec);
  assert.deepEqual(joins, [0, 1, 2, 3]);
  assert.equal(
    sql,
    [
      'SELECT',
      'products.category,',
      'SUM(order_items.quantity) AS units,',
      'SUM(order_items.quantity * order_items.unit_price) AS revenue',
      'FROM',
      'public.customers',
      'LEFT JOIN public.orders\n\tON orders.customer_id = customers.customer_id',
      'LEFT JOIN public.order_items\n\tON order_items.order_id = orders.order_id',
      'LEFT JOIN public.products\n\tON products.product_id = order_items.product_id',
      'WHERE',
      "(orders.status = 'paid' OR orders.status = 'shipped')",
      "AND orders.ordered_at >= DATE '2026-01-01'",
      'GROUP BY',
      'products.category',
      'ORDER BY',
      'products.category;',
    ].join('\n'),
  );
});

test('omits AS when the alias matches the column name', () => {
  const { sql } = buildQuery(info, { select: ['TABLE_NAME'] });
  assert.equal(sql, 'SELECT\ntables.TABLE_NAME\nFROM\nINFORMATION_SCHEMA.tables;');
});

test('custom alias adds AS', () => {
  const { sql } = buildQuery(info, { select: [{ field: 'TABLE_NAME', as: 'name' }] });
  assert.match(sql, /^SELECT\ntables\.TABLE_NAME AS name\n/);
});

test('aliases that are not plain identifiers are quoted in the config dialect', () => {
  const alias = (config, as, field = 'TABLE_NAME') => buildQuery(config, { select: [{ field, as }] }).sql.split('\n')[1];
  const withDialect = (dialect) => ({ ...info, dialect });

  // Plain identifiers stay as typed, in every dialect.
  assert.equal(alias(info, 'table_name_2'), 'tables.TABLE_NAME AS table_name_2');
  assert.equal(alias(withDialect('tsql'), 'Größe'), 'tables.TABLE_NAME AS Größe');

  // Spaces, punctuation and leading digits are quoted with the dialect's own quotes, case kept.
  assert.equal(alias(info, 'Table Name'), 'tables.TABLE_NAME AS "Table Name"');
  assert.equal(alias(shop, 'Customer Name', 'CUSTOMER_NAME'), 'customers.full_name AS "Customer Name"');
  assert.equal(alias(withDialect('mysql'), 'Table Name'), 'tables.TABLE_NAME AS `Table Name`');
  assert.equal(alias(withDialect('BigQuery'), '2024 total'), 'tables.TABLE_NAME AS `2024 total`');
  assert.equal(alias(withDialect('tsql'), 'Table Name'), 'tables.TABLE_NAME AS [Table Name]');
  assert.equal(alias(withDialect('SQL Server'), 'net-sales'), 'tables.TABLE_NAME AS [net-sales]');

  // Quote characters inside the alias are doubled.
  assert.equal(alias(info, 'say "hi"'), 'tables.TABLE_NAME AS "say ""hi"""');
  assert.equal(alias(withDialect('mysql'), 'a`b'), 'tables.TABLE_NAME AS `a``b`');
  assert.equal(alias(withDialect('tsql'), 'a]b'), 'tables.TABLE_NAME AS [a]]b]');

  // Reserved words are quoted, except in PostgreSQL, which accepts any keyword after AS.
  assert.equal(alias(info, 'order'), 'tables.TABLE_NAME AS "order"');
  assert.equal(alias(withDialect('snowflake'), 'USER'), 'tables.TABLE_NAME AS "USER"');
  assert.equal(alias(withDialect('tsql'), 'Key'), 'tables.TABLE_NAME AS [Key]');
  assert.equal(alias(shop, 'order', 'CUSTOMER_NAME'), 'customers.full_name AS order');

  // An alias the user already quoted is left alone.
  assert.equal(alias(info, '"Table Name"'), 'tables.TABLE_NAME AS "Table Name"');
  assert.equal(alias(withDialect('tsql'), '[Table Name]'), 'tables.TABLE_NAME AS [Table Name]');
});

// A one-filter config for exercising filter values.
const filterConfig = (where_clause, value_type = '', dialect = '') =>
  loadConfig(
    JSON.stringify({
      dialect,
      fields: [
        { select_as: 'ID', query_select: 't.id', query_group_by: 't.id', join_statement: 't', join_num_order: 0 },
        { select_as: 'F', where_only: true, where_clause, value_type, join_statement: 't', join_num_order: 0 },
      ],
    }),
  ).config;
const whereOf = (config, item) => buildQuery(config, { select: ['ID'], where: [{ filter: 'F', ...item }] }).sql.split('\nWHERE\n')[1].replace(/;$/, '');

test('a plain ? takes one value everywhere; numbered placeholders take one each', () => {
  const same = filterConfig('(t.a ILIKE ? OR t.b ILIKE ?)');
  assert.equal(whereOf(same, { value: "'%x%'" }), "(t.a ILIKE '%x%' OR t.b ILIKE '%x%')");
  assert.equal(whereOf(same, {}), '(t.a ILIKE ? OR t.b ILIKE ?)');

  const range = filterConfig('t.d BETWEEN ?1 AND ?2');
  assert.equal(whereOf(range, { values: ["'2026-01-01'", "'2026-03-31'"] }), "t.d BETWEEN '2026-01-01' AND '2026-03-31'");
  assert.equal(whereOf(range, { values: ['', "'2026-03-31'"] }), "t.d BETWEEN ? AND '2026-03-31'", 'blank stays a bind parameter');
  assert.equal(whereOf(range, { value: "'2026-01-01'" }), "t.d BETWEEN '2026-01-01' AND ?", 'value fills ?1');
  assert.equal(whereOf(filterConfig('t.a = ?1 OR t.b = ?1'), { values: ['5'] }), 't.a = 5 OR t.b = 5');
});

test('values are inserted literally, even with $ sequences', () => {
  assert.equal(whereOf(filterConfig('t.a = ?'), { value: "'a$&b$$c'" }), "t.a = 'a$&b$$c'");
});

test('value_type checks and quotes values for the dialect', () => {
  const text = filterConfig('t.a = ?', 'text');
  assert.equal(whereOf(text, { value: 'paid' }), "t.a = 'paid'");
  assert.equal(whereOf(text, { value: "O'Brien" }), "t.a = 'O''Brien'");
  assert.equal(whereOf(text, { value: "'paid'" }), "t.a = 'paid'", 'an existing literal is used as typed');
  assert.equal(whereOf(text, { value: "x' OR '1'='1" }), "t.a = 'x'' OR ''1''=''1'", 'not a single literal, so quoted whole');
  assert.equal(whereOf(filterConfig('t.a = ?', 'text', 'mysql'), { value: "O'Brien \\" }), "t.a = 'O\\'Brien \\\\'");

  const num = filterConfig('t.n >= ?', 'number');
  for (const v of ['42', '-0.5', '1e9', '.5']) assert.equal(whereOf(num, { value: v }), `t.n >= ${v}`);
  assert.throws(() => whereOf(num, { value: '10 OR 1=1' }), /Filter "F": expects a number, got "10 OR 1=1"/);

  const date = filterConfig('t.d >= ?', 'date');
  assert.equal(whereOf(date, { value: '2026-01-31' }), "t.d >= '2026-01-31'");
  assert.equal(whereOf(date, { value: '2026-01-31 14:30' }), "t.d >= '2026-01-31 14:30'");
  assert.equal(whereOf(date, { value: "DATE '2026-01-31'" }), "t.d >= DATE '2026-01-31'");
  assert.throws(() => whereOf(date, { value: '31/01/2026' }), /expects a date like 2026-01-31/);
  assert.throws(() => whereOf(date, { value: '2026-13-01' }), /expects a date/);
  const oracle = filterConfig('t.d >= ?', 'date', 'oracle');
  assert.equal(whereOf(oracle, { value: '2026-01-31' }), "t.d >= DATE '2026-01-31'");
  assert.equal(whereOf(oracle, { value: '2026-01-31T14:30' }), "t.d >= TIMESTAMP '2026-01-31 14:30'");

  const between = filterConfig('t.d BETWEEN ?1 AND ?2', 'date');
  assert.equal(whereOf(between, { values: ['2026-01-01', '2026-03-31'] }), "t.d BETWEEN '2026-01-01' AND '2026-03-31'");
  assert.throws(() => whereOf(between, { values: ['2026-01-01', 'soon'] }), /Filter "F": \?2 expects a date/);
});

test('list value types fill IN ( ? )', () => {
  const texts = filterConfig('t.a IN ( ? )', 'text_list');
  assert.equal(whereOf(texts, { value: 'books, games' }), "t.a IN ( 'books', 'games' )");
  assert.equal(whereOf(texts, { value: "'Smith, J', 'Lee, K'" }), "t.a IN ( 'Smith, J', 'Lee, K' )", 'literals are used as typed');
  const nums = filterConfig('t.n IN ( ? )', 'number_list');
  assert.equal(whereOf(nums, { value: '1, 2,3' }), 't.n IN ( 1, 2, 3 )');
  assert.throws(() => whereOf(nums, { value: '1, two' }), /expects a number, got "two"/);
  assert.throws(() => whereOf(nums, { value: ' , ' }), /one or more values/);
  const dates = filterConfig('t.d IN ( ? )', 'date_list');
  assert.equal(whereOf(dates, { value: '2026-01-01, 2026-02-01' }), "t.d IN ( '2026-01-01', '2026-02-01' )");
});

test('demo config filters take typed values, and the old quoted style still works', () => {
  const { sql } = buildQuery(shop, {
    select: ['ORDER_ID'],
    where: [
      { filter: 'WHERE_ORDER_STATUS = ?', value: 'paid' },
      { filter: 'WHERE_ORDER_DATE BETWEEN ?1 AND ?2', values: ['2026-01-01', '2026-03-31'] },
      { filter: 'WHERE_PRODUCT_CATEGORY IN ( ? )', value: "'books', 'games'" },
    ],
  });
  assert.match(sql, /orders\.status = 'paid'\nAND CAST\(orders\.ordered_at AS DATE\) BETWEEN '2026-01-01' AND '2026-03-31'\nAND products\.category IN \( 'books', 'games' \)/);
});

test('placeholderSlots lists the inputs a filter takes', () => {
  assert.deepEqual(placeholderSlots('t.a = 1'), []);
  assert.deepEqual(placeholderSlots('(t.a = ? OR t.b = ?)'), ['?']);
  assert.deepEqual(placeholderSlots('t.d BETWEEN ?2 AND ?1 OR t.e = ?1'), ['?1', '?2']);
});

test('aggregates add GROUP BY for the other selected fields (1.x behaviour)', () => {
  const { sql, joins } = buildQuery(info, { select: ['TABLE_SCHEMA', 'NUM_COLS'] });
  assert.deepEqual(joins, [0, 1]);
  assert.equal(
    sql,
    `SELECT\ntables.TABLE_SCHEMA,\nCOUNT(columns.COLUMN_NAME) AS NUM_COLS\nFROM\nINFORMATION_SCHEMA.tables\n${joinOf(info, 1)}\nGROUP BY\ntables.TABLE_SCHEMA;`,
  );
});

test('filters pull in their own joins (fixes 1.x missing-join bug)', () => {
  const { sql, joins } = buildQuery(info, { select: ['TABLE_NAME'], where: ['WHERE_COLUMN_NAME = ?'] });
  assert.deepEqual(joins, [0, 1]);
  assert.ok(sql.includes(joinOf(info, 1)));
  assert.ok(sql.endsWith('WHERE\ncolumns.COLUMN_NAME = ?;'), 'blank value keeps ? as a bind parameter');
});

test('join dependencies resolve transitively', () => {
  const { joins } = buildQuery(shop, { select: ['CUSTOMER_NAME'], where: [{ filter: 'WHERE_PRODUCT_CATEGORY IN ( ? )', value: "'books'" }] });
  assert.deepEqual(joins, [0, 1, 2, 3]);
});

test('values replace every ?', () => {
  const { sql } = buildQuery(info, {
    select: ['TABLE_NAME'],
    where: [
      { filter: 'WHERE_TABLE_SCHEMA IN ( ? )', value: "'a', 'b'" },
      { filter: 'WHERE_TABLE_NAME LIKE ?', value: "'%log%'" },
    ],
  });
  assert.ok(sql.endsWith("WHERE\ntables.TABLE_SCHEMA IN ( 'a', 'b' )\nAND tables.TABLE_NAME LIKE '%log%';"));
});

test('duplicate filters and order terms are emitted once', () => {
  const { sql } = buildQuery(info, {
    select: [{ field: 'TABLE_NAME', orderBy: true }],
    where: ["WHERE_TABLE_TYPE =  'VIEW'", "WHERE_TABLE_TYPE =  'VIEW'"],
    orderBy: ['TABLE_NAME'],
  });
  assert.equal(sql.match(/TABLE_TYPE/g).length, 1);
  assert.ok(sql.endsWith('ORDER BY\ntables.TABLE_NAME;'));
});

test('descending order and extra orderBy fields', () => {
  const { sql } = buildQuery(shop, { select: [{ field: 'ORDER_DATE', orderBy: 'desc' }], orderBy: [{ field: 'CUSTOMER_NAME' }] });
  assert.ok(sql.endsWith('ORDER BY\nCAST(orders.ordered_at AS DATE) DESC,\ncustomers.full_name;'));
});

test('sorting on an aggregate groups the query, and plain sort fields join GROUP BY', () => {
  const byCount = buildQuery(shop, { select: ['CUSTOMER_NAME'], orderBy: [{ field: 'ORDER_COUNT', dir: 'desc' }] }).sql;
  assert.ok(byCount.endsWith('GROUP BY\ncustomers.full_name\nORDER BY\nCOUNT(DISTINCT orders.order_id) DESC;'), byCount);
  const byName = buildQuery(shop, { select: ['ORDER_COUNT'], orderBy: ['CUSTOMER_NAME'] }).sql;
  assert.ok(byName.endsWith('GROUP BY\ncustomers.full_name\nORDER BY\ncustomers.full_name;'), byName);
  const plain = buildQuery(shop, { select: ['CUSTOMER_EMAIL'], orderBy: ['CUSTOMER_NAME'] }).sql;
  assert.doesNotMatch(plain, /GROUP BY/);
});

test('empty select includes every non-filter field', () => {
  const { sql } = buildQuery(shop, {});
  const selected = sql.split('\nFROM\n')[0].split(',\n').length;
  assert.equal(selected, shop.fields.filter((f) => !f.where_only).length);
  assert.match(sql, /GROUP BY/);
});

test('unknown or misplaced names throw QueryError with every problem', () => {
  assert.throws(
    () => buildQuery(shop, { select: ['NOPE', 'WHERE_PAID_OR_SHIPPED'], where: ['CUSTOMER_NAME', 'ALSO_NOPE'] }),
    (err) => {
      assert.ok(err instanceof QueryError);
      assert.equal(err.messages.length, 4);
      return true;
    },
  );
  assert.throws(() => buildQuery(shop, { select: [{ field: 'CUSTOMER_NAME', as: '  ' }] }), /non-empty alias/);
});

test('unknown keys and non-array lists are errors, so a typo cannot drop filters silently', () => {
  const messages = (spec) => {
    try {
      buildQuery(shop, spec);
    } catch (err) {
      assert.ok(err instanceof QueryError);
      return err.messages;
    }
    assert.fail('expected a QueryError');
  };
  assert.deepEqual(messages({ select: ['CUSTOMER_EMAIL'], wher: ['WHERE_PAID_OR_SHIPPED'] }), [
    'Unknown key "wher" in the query; expected $schema, name, description, config, select, where, orderBy.',
  ]);
  assert.deepEqual(messages({ select: [{ field: 'CUSTOMER_NAME', order: 'asc' }], where: [{ filter: 'WHERE_ORDER_STATUS = ?', valu: 'paid' }], orderBy: [{ field: 'CUSTOMER_NAME', direction: 'desc' }] }), [
    'Unknown key "order" in select item 1; expected field, as, orderBy.',
    'Unknown key "valu" in where item 1; expected filter, value, values.',
    'Unknown key "direction" in orderBy item 1; expected field, dir.',
  ]);
  assert.deepEqual(messages({ where: 'WHERE_PAID_OR_SHIPPED', select: [42] }), ['select item 1 must be a name or an object.', '"where" must be an array.']);
  const saved = { $schema: 'x', name: 'n', description: 'd', config: '../demo-shop.json', select: ['CUSTOMER_EMAIL'], where: [], orderBy: [] };
  assert.match(buildQuery(shop, saved).sql, /customers\.email/);
});

test('compactSpec produces the canonical saved form', () => {
  assert.deepEqual(
    compactSpec({
      select: [{ field: 'A', as: 'A' }, { field: 'B', as: 'b', orderBy: true }, 'C'],
      where: [{ filter: 'F', value: '' }, { filter: 'G', value: 3 }],
      orderBy: [{ field: 'A', dir: 'asc' }, { field: 'B', dir: 'desc' }],
    }),
    {
      select: ['A', { field: 'B', as: 'b', orderBy: 'asc' }, 'C'],
      where: ['F', { filter: 'G', value: '3' }],
      orderBy: ['A', { field: 'B', dir: 'desc' }],
    },
  );
  assert.deepEqual(compactSpec({}), {});
});

test('compactSpec writes several values as "values" and one as "value"', () => {
  assert.deepEqual(
    compactSpec({
      where: [
        { filter: 'A', values: ['x', 'y'] },
        { filter: 'B', values: ['x', ''] },
        { filter: 'C', values: ['', ''] },
        { filter: 'D', values: [, 'y'] }, // sparse: ?2 filled before ?1
      ],
    }),
    { where: [{ filter: 'A', values: ['x', 'y'] }, { filter: 'B', value: 'x' }, 'C', { filter: 'D', values: ['', 'y'] }] },
  );
});

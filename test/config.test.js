import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { loadConfig, serializeConfig, detectFormat, COLUMNS, BLANK_TEMPLATE_CSV } from '../src/core/config.js';

const read = (p) => readFileSync(new URL(`../${p}`, import.meta.url), 'utf8');
const errorsOf = (issues) => issues.filter((i) => i.level === 'error');

test('bundled examples load without errors', () => {
  for (const file of ['examples/information-schema.csv', 'examples/demo-shop.json']) {
    const { config, issues } = loadConfig(read(file), { filename: file });
    assert.deepEqual(errorsOf(issues), [], file);
    assert.ok(config.fields.length > 0);
  }
});

test('information schema config is normalized', () => {
  const { config } = loadConfig(read('examples/information-schema.csv'), { filename: 'information-schema.csv' });
  assert.equal(config.name, 'Information schema');
  assert.equal(config.fields.length, 100);
  const numCols = config.fields.find((f) => f.select_as === 'NUM_COLS');
  assert.equal(numCols.requires_group_by, true);
  assert.equal(numCols.join_num_order, 1);
  assert.deepEqual(numCols.depends_on_join_num, [0]);
  assert.ok(!numCols.join_statement.includes('\r'), 'CRLF normalized');
  const filter = config.fields.find((f) => f.select_as === 'WHERE_COLUMN_NAME = ?');
  assert.equal(filter.where_only, true);
  assert.deepEqual(filter.depends_on_join_num, [0]);
});

test('demo config carries JSON metadata', () => {
  const { config } = loadConfig(read('examples/demo-shop.json'));
  assert.equal(config.name, 'Demo shop');
  assert.equal(config.dialect, 'postgresql');
});

test('detectFormat uses extension, then content', () => {
  assert.equal(detectFormat('', 'a.json'), 'json');
  assert.equal(detectFormat('{', 'a.csv'), 'csv');
  assert.equal(detectFormat('  {"fields": []}'), 'json');
  assert.equal(detectFormat('select_as,description'), 'csv');
});

test('accepts a bare JSON array and string/number/boolean spellings', () => {
  const { config, issues } = loadConfig(
    JSON.stringify([
      { select_as: 'A', query_select: 't.a', query_group_by: 't.a', join_statement: 't', join_num_order: '0' },
      { select_as: 'B', query_select: 'COUNT(*)', requires_group_by: 'TRUE', join_statement: 't', join_num_order: 0, depends_on_join_num: '0' },
    ]),
  );
  assert.deepEqual(errorsOf(issues), []);
  assert.equal(config.fields[1].requires_group_by, true);
  assert.deepEqual(config.fields[1].depends_on_join_num, [0]);
});

test('reports structural errors', () => {
  const csv = [
    COLUMNS.join(','),
    'A,,t.a,0,t.a,,,,,t,0,',
    'A,,t.b,0,t.b,,,,,t,0,', // duplicate
    'F,,,,,1,,,,t,0,', // filter without where_clause
    'B,,t.b,maybe,t.b,,,,,t,0,', // bad boolean
    'C,,u.c,0,u.c,,,,,,5,', // join 5 has no statement
    ',,t.d,0,t.d,,,,,t,x,', // missing name, bad int
  ].join('\n');
  const { issues } = loadConfig(csv, { filename: 'bad.csv' });
  const messages = errorsOf(issues).map((i) => i.message).join('\n');
  assert.match(messages, /Duplicate select_as "A"/);
  assert.match(messages, /need a where_clause/);
  assert.match(messages, /requires_group_by: expected 0\/1/);
  assert.match(messages, /Join 5 is referenced/);
  assert.match(messages, /select_as is required/);
  assert.match(messages, /join_num_order: expected an integer/);
  const dup = errorsOf(issues).find((i) => i.message.startsWith('Duplicate'));
  assert.equal(dup.row, 3, 'row numbers match the spreadsheet line');
});

test('checks value_type and placeholder styles on filters', () => {
  const base = { join_statement: 't', join_num_order: 0 };
  const fields = [
    { select_as: 'A', query_select: 't.a', query_group_by: 't.a', value_type: 'text', ...base },
    { select_as: 'F1', where_only: true, where_clause: 't.a = ?', value_type: 'Text ', ...base },
    { select_as: 'F2', where_only: true, where_clause: 't.a = ?', value_type: 'string', ...base },
    { select_as: 'F3', where_only: true, where_clause: 't.a = 1', value_type: 'number', ...base },
    { select_as: 'F4', where_only: true, where_clause: 't.a BETWEEN ?1 AND ?', ...base },
    { select_as: 'F5', where_only: true, where_clause: 't.a BETWEEN ?1 AND ?3', ...base },
    { select_as: 'F6', where_only: true, where_clause: 't.a BETWEEN ?1 AND ?2', value_type: 'date_list', ...base },
  ];
  const { config, issues } = loadConfig(JSON.stringify({ fields }));
  const of = (name, level) => issues.filter((i) => i.field === name && i.level === level).map((i) => i.message).join('\n');
  assert.equal(config.fields[1].value_type, 'text', 'trimmed and lowercased');
  assert.equal(of('F1', 'error') + of('F1', 'warning'), '');
  assert.match(of('F2', 'error'), /value_type must be one of text, number, date/);
  assert.match(of('F3', 'warning'), /no \? placeholder/);
  assert.match(of('F4', 'error'), /mixes \? with numbered/);
  assert.match(of('F5', 'error'), /without gaps; found \?1, \?3/);
  assert.equal(of('F6', 'error'), '');
  assert.match(of('A', 'warning'), /only applies to filters/);
});

test('CSV configs may leave out value_type, and CSV output adds it only when used', () => {
  const old = COLUMNS.filter((c) => c !== 'value_type').join(',');
  const { config, issues } = loadConfig(`${old}\nA,,t.a,0,t.a,,,,,t,0,\n`, { filename: 'old.csv' });
  assert.deepEqual(issues, []);
  assert.equal(serializeConfig(config, 'csv').split('\r\n')[0], old);
  config.fields.push({ ...config.fields[0], select_as: 'F', where_only: true, where_clause: 't.a = ?', value_type: 'text' });
  assert.equal(serializeConfig(config, 'csv').split('\r\n')[0], COLUMNS.join(','));
});

test('detects join dependency cycles', () => {
  const fields = [
    { select_as: 'A', query_select: 'a.x', query_group_by: 'a.x', join_statement: 'a', join_num_order: 0 },
    { select_as: 'B', query_select: 'b.x', query_group_by: 'b.x', join_statement: 'JOIN b ON 1=1', join_num_order: 1, depends_on_join_num: [2] },
    { select_as: 'C', query_select: 'c.x', query_group_by: 'c.x', join_statement: 'JOIN c ON 1=1', join_num_order: 2, depends_on_join_num: [1] },
  ];
  const { issues } = loadConfig(JSON.stringify({ fields }));
  assert.ok(errorsOf(issues).some((i) => /cycle/.test(i.message)));
});

test('rejects a join that depends on a later join', () => {
  const fields = [
    { select_as: 'A', query_select: 'a.x', query_group_by: 'a.x', join_statement: 'a', join_num_order: 0 },
    { select_as: 'B', query_select: 'b.x', query_group_by: 'b.x', join_statement: 'LEFT JOIN b ON b.id = c.id', join_num_order: 1, depends_on_join_num: [2] },
    { select_as: 'B2', query_select: 'b.y', query_group_by: 'b.y', join_statement: 'LEFT JOIN b ON b.id = c.id', join_num_order: 1, depends_on_join_num: [2] },
    { select_as: 'C', query_select: 'c.x', query_group_by: 'c.x', join_statement: 'LEFT JOIN c ON c.id = a.id', join_num_order: 2, depends_on_join_num: [0] },
  ];
  const errors = errorsOf(loadConfig(JSON.stringify({ fields })).issues);
  assert.equal(errors.length, 1, 'reported once per join pair');
  assert.equal(errors[0].field, 'B');
  assert.match(errors[0].message, /Join 1 depends on join 2, which comes after it/);
});

test('warns about inconsistent join statements and unknown columns', () => {
  const csv = [
    COLUMNS.join(',') + ',extra',
    'A,,t.a,0,t.a,,,,,t,0,,',
    'B,,u.b,0,u.b,,,,,JOIN u ON u.id = t.id,1,0,',
    'C,,u.c,0,u.c,,,,,JOIN u ON u.id = t.other,1,0,',
  ].join('\n');
  const { issues } = loadConfig(csv);
  const warnings = issues.filter((i) => i.level === 'warning').map((i) => i.message).join('\n');
  assert.match(warnings, /Unknown column "extra"/);
  assert.match(warnings, /join_statement for join 1 differs/);
});

test('empty and unreadable configs', () => {
  assert.throws(() => loadConfig('', { filename: 'x.csv' }), /empty/);
  assert.throws(() => loadConfig('{nope', { filename: 'x.json' }), /Invalid JSON/);
  assert.throws(() => loadConfig('{"rows": []}'), /"fields" array/);
  assert.throws(() => loadConfig('a,b\n1,2'), /select_as/);
  const { issues } = loadConfig(BLANK_TEMPLATE_CSV, { filename: 'blank.csv' });
  assert.ok(errorsOf(issues).some((i) => /no fields/.test(i.message)));
});

test('CSV -> JSON -> CSV round-trips the information schema config', () => {
  const original = loadConfig(read('examples/information-schema.csv'), { filename: 'information-schema.csv' }).config;
  const json = serializeConfig(original, 'json');
  const viaJson = loadConfig(json).config;
  const csv = serializeConfig(viaJson, 'csv');
  const back = loadConfig(csv, { filename: 'x.csv' }).config;
  const strip = (c) => c.fields.map(({ _row, ...f }) => f);
  assert.deepEqual(strip(viaJson), strip(original));
  assert.deepEqual(strip(back), strip(original));
});

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, writeFile, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CLI = path.join(ROOT, 'bin', 'querycoder.js');

function run(args, opts = {}) {
  return new Promise((resolve) => {
    execFile(process.execPath, [CLI, ...args], { cwd: ROOT, ...opts }, (err, stdout, stderr) => {
      resolve({ code: err ? err.code : 0, stdout, stderr });
    });
  });
}

test('help and version', async () => {
  assert.match((await run(['--help'])).stdout, /Usage: querycoder/);
  const pkg = JSON.parse(await readFile(path.join(ROOT, 'package.json'), 'utf8'));
  assert.equal((await run(['--version'])).stdout.trim(), pkg.version);
  assert.equal((await run(['nope'])).code, 1);
});

test('validate passes for the bundled examples and saved queries', async () => {
  const r = await run(['validate', 'examples/information-schema.csv', 'examples/demo-shop.json', 'examples/queries/revenue-by-category.json', 'examples/queries/list-base-tables.json']);
  assert.equal(r.code, 0, r.stdout + r.stderr);
  assert.match(r.stdout, /0 error\(s\)/);
});

test('validate --json fails on a broken config', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'querycoder-cli-'));
  try {
    const bad = path.join(dir, 'bad.json');
    await writeFile(bad, JSON.stringify({ fields: [{ select_as: 'A', join_num_order: 0 }] }));
    const r = await run(['validate', '--json', bad]);
    assert.equal(r.code, 1);
    const out = JSON.parse(r.stdout);
    assert.equal(out.ok, false);
    assert.match(out.files[0].issues[0].message, /query_select is required/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('validate and build reject a saved query with a misspelled key', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'querycoder-cli-'));
  try {
    const file = path.join(dir, 'typo.json');
    const config = path.join(ROOT, 'examples', 'demo-shop.json');
    await writeFile(file, JSON.stringify({ config, select: ['CUSTOMER_EMAIL'], wher: [{ filter: 'WHERE_ORDER_STATUS = ?', value: 'paid' }] }));
    const v = await run(['validate', file]);
    assert.equal(v.code, 1);
    assert.match(v.stdout, /Unknown key "wher" in the query/);
    const b = await run(['build', file]);
    assert.equal(b.code, 1);
    assert.equal(b.stdout, '');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('validate with no arguments checks the configs folder', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'querycoder-cli-'));
  try {
    await writeFile(path.join(dir, 'shop.json'), await readFile(path.join(ROOT, 'examples/demo-shop.json')));
    const r = await run(['validate', '--configs', dir]);
    assert.equal(r.code, 0, r.stdout + r.stderr);
    assert.match(r.stdout, /1 file\(s\)/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('build prints SQL for a saved query', async () => {
  const r = await run(['build', 'examples/queries/list-base-tables.json']);
  assert.equal(r.code, 0, r.stderr);
  assert.match(r.stdout, /^SELECT\nCONCAT\(tables\.TABLE_SCHEMA, '\.', tables\.TABLE_NAME\) AS TABLE_NAME_SCHEMA_QUALIFIED,\nCOUNT\(columns\.COLUMN_NAME\) AS NUM_COLS\nFROM\nINFORMATION_SCHEMA\.tables\nLEFT JOIN/);
  assert.match(r.stdout, /WHERE\ntables\.TABLE_TYPE = {2}'BASE TABLE'\nAND tables\.TABLE_SCHEMA = 'public'\nGROUP BY\n/);
});

test('build with --config, --select and --spec', async () => {
  const r = await run(['build', '--config', 'examples/demo-shop.json', '--select', 'CUSTOMER_NAME,ORDER_COUNT', '--json']);
  assert.equal(r.code, 0, r.stderr);
  const out = JSON.parse(r.stdout);
  assert.deepEqual(out.joins, [0, 1]);
  assert.match(out.sql, /GROUP BY\ncustomers\.full_name;$/);

  const s = await run(['build', '--config', 'examples/demo-shop.json', '--spec', JSON.stringify({ select: ['CUSTOMER_EMAIL'], where: [{ filter: 'WHERE_ORDER_STATUS = ?', value: "'paid'" }] })]);
  assert.equal(s.code, 0, s.stderr);
  assert.match(s.stdout, /WHERE\norders\.status = 'paid';/);
});

test('build reports unknown fields', async () => {
  const r = await run(['build', '--config', 'examples/demo-shop.json', '--select', 'NOT_A_FIELD']);
  assert.equal(r.code, 1);
  assert.match(r.stderr, /Unknown field "NOT_A_FIELD"/);
});

test('fields --json lists fields and filters', async () => {
  const r = await run(['fields', '--json', 'examples/demo-shop.json']);
  const out = JSON.parse(r.stdout);
  assert.equal(out.name, 'Demo shop');
  const revenue = out.fields.find((f) => f.name === 'REVENUE');
  assert.equal(revenue.kind, 'aggregate');
  const status = out.fields.find((f) => f.name === 'WHERE_ORDER_STATUS = ?');
  assert.equal(status.kind, 'filter');
  assert.equal(status.takesValue, true);
  assert.deepEqual(status.placeholders, ['?']);
  assert.equal(status.valueType, 'text');
  const range = out.fields.find((f) => f.name === 'WHERE_ORDER_DATE BETWEEN ?1 AND ?2');
  assert.deepEqual(range.placeholders, ['?1', '?2']);
  assert.equal(revenue.placeholders, undefined);
});

test('convert CSV to JSON and back', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'querycoder-cli-'));
  try {
    const json = path.join(dir, 'info.json');
    const csv = path.join(dir, 'info.csv');
    assert.equal((await run(['convert', 'examples/information-schema.csv', json])).code, 0);
    assert.equal(JSON.parse(await readFile(json, 'utf8')).fields.length, 100);
    assert.equal((await run(['convert', json, csv])).code, 0);
    assert.equal((await run(['validate', csv])).code, 0);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('manifest command reproduces the committed static manifest', async () => {
  const r = await run(['manifest']);
  assert.equal(r.code, 0, r.stderr);
  assert.deepEqual(JSON.parse(r.stdout), JSON.parse(await readFile(path.join(ROOT, 'querycoder.manifest.json'), 'utf8')));
});

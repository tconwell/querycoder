import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtemp, writeFile, readFile, rm, copyFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createServer, slugify } from '../src/node/server.js';
import { buildManifest } from '../src/node/manifest.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
let dir;
let server;
let base;

before(async () => {
  dir = await mkdtemp(path.join(tmpdir(), 'querycoder-'));
  await copyFile(path.join(ROOT, 'examples/demo-shop.json'), path.join(dir, 'shop.json'));
  server = createServer({ root: ROOT, configsDir: dir });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${server.address().port}`;
});

after(async () => {
  await new Promise((r) => server.close(r));
  await rm(dir, { recursive: true, force: true });
});

function raw(pathname, { method = 'GET', headers = {}, body } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request(`${base}${pathname}`, { method, headers }, (res) => {
      let data = '';
      res.on('data', (c) => (data += c));
      res.on('end', () => resolve({ status: res.statusCode, body: data }));
    });
    req.on('error', reject);
    if (body) req.write(body);
    req.end();
  });
}

test('serves the app and the core modules', async () => {
  const page = await fetch(`${base}/`);
  assert.equal(page.status, 200);
  assert.match(await page.text(), /<title>Query Coder<\/title>/);
  assert.equal((await fetch(`${base}/src/ui/app.js`)).headers.get('content-type'), 'text/javascript; charset=utf-8');
  assert.equal((await fetch(`${base}/examples/information-schema.csv`)).status, 200);
});

test('does not serve files outside the public paths', async () => {
  const paths = [
    '/bin/querycoder.js', '/package.json', '/src/node/server.js', '/.git/config', '/configs/..%2Fpackage.json', '/configs/%2e%2e/%2e%2e/etc/passwd',
    // Encoded separators must not climb out of a public folder into the rest of the repo.
    '/src/core/..%2F..%2Fpackage.json', '/src/core/..%5C..%5Cpackage.json', '/src/core/..%2F..%2F.git%2Fconfig',
    '/src/ui/..%2Fnode%2Fserver.js', '/examples/..%2Fbin%2Fquerycoder.js', '/schema/..%2F.gitignore',
  ];
  for (const p of paths) {
    const res = await fetch(`${base}${p}`);
    assert.ok(res.status === 403 || res.status === 404, `${p} -> ${res.status}`);
  }
  assert.equal((await fetch(`${base}/src/core/%E0.js`)).status, 400, 'malformed escapes are a bad request, not a server error');
});

test('rejects requests for non-local Host headers (DNS rebinding)', async () => {
  const res = await raw('/', { headers: { Host: 'evil.example:80' } });
  assert.equal(res.status, 403);
});

test('manifest lists local configs before examples and reports writability', async () => {
  const m = await (await fetch(`${base}/querycoder.manifest.json`)).json();
  assert.equal(m.writable, true);
  assert.equal(m.configs[0].url, 'configs/shop.json');
  assert.equal(m.configs[0].source, 'local');
  assert.ok(m.configs.some((c) => c.url === 'examples/information-schema.csv'));
  assert.equal((await fetch(`${base}/configs/shop.json`)).status, 200);
});

test('saves a query relative to its config and refuses to overwrite silently', async () => {
  const post = (body, headers = {}) =>
    fetch(`${base}/api/queries`, { method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(body) });

  const body = { name: 'Top Customers!', config: 'configs/shop.json', spec: { select: ['CUSTOMER_NAME', { field: 'ORDER_COUNT', orderBy: 'desc' }] } };
  const res = await post(body);
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { url: 'configs/queries/top-customers.json' });

  const saved = JSON.parse(await readFile(path.join(dir, 'queries', 'top-customers.json'), 'utf8'));
  assert.equal(saved.config, '../shop.json');
  assert.deepEqual(saved.select, ['CUSTOMER_NAME', { field: 'ORDER_COUNT', orderBy: 'desc' }]);

  assert.equal((await post(body)).status, 409);
  assert.equal((await post({ ...body, overwrite: true })).status, 200);

  const m = await (await fetch(`${base}/querycoder.manifest.json`)).json();
  const q = m.queries.find((x) => x.url === 'configs/queries/top-customers.json');
  assert.equal(q.config, 'configs/shop.json');
});

test('example configs are referenced by relative path when saving', async () => {
  const res = await fetch(`${base}/api/queries`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ name: 'tables', config: 'examples/information-schema.csv', spec: {} }),
  });
  assert.equal(res.status, 200);
  const saved = JSON.parse(await readFile(path.join(dir, 'queries', 'tables.json'), 'utf8'));
  assert.equal(path.resolve(dir, 'queries', saved.config), path.join(ROOT, 'examples', 'information-schema.csv'));
});

test('save endpoint rejects cross-origin, non-JSON and escaping requests', async () => {
  const ok = JSON.stringify({ name: 'x', spec: {} });
  assert.equal((await raw('/api/queries', { method: 'POST', headers: { 'Content-Type': 'application/json', Origin: 'https://evil.example' }, body: ok })).status, 403);
  assert.equal((await raw('/api/queries', { method: 'POST', headers: { 'Content-Type': 'text/plain' }, body: ok })).status, 415);
  const escape = JSON.stringify({ name: 'x', config: 'configs/../../secret.json', spec: {} });
  assert.equal((await raw('/api/queries', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: escape })).status, 400);
  assert.equal((await raw('/api/queries', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' })).status, 400);
});

test('read-only servers refuse to save', async () => {
  const ro = createServer({ root: ROOT, configsDir: dir, readOnly: true });
  await new Promise((r) => ro.listen(0, '127.0.0.1', r));
  try {
    const url = `http://127.0.0.1:${ro.address().port}`;
    const res = await fetch(`${url}/api/queries`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{"name":"x"}' });
    assert.equal(res.status, 403);
    assert.equal((await (await fetch(`${url}/querycoder.manifest.json`)).json()).writable, false);
  } finally {
    await new Promise((r) => ro.close(r));
  }
});

test('slugify', () => {
  assert.equal(slugify('Revenue by Category (2026)'), 'revenue-by-category-2026');
  assert.equal(slugify('Café ünïcode'), 'cafe-unicode');
  assert.equal(slugify('///'), 'query');
});

test('committed static manifest matches the examples', async () => {
  const committed = JSON.parse(await readFile(path.join(ROOT, 'querycoder.manifest.json'), 'utf8'));
  assert.deepEqual(await buildManifest({ root: ROOT }), committed, 'run: node bin/querycoder.js manifest > querycoder.manifest.json');
});

test('a malformed config file is listed with its error instead of breaking the manifest', async () => {
  await writeFile(path.join(dir, 'broken.json'), '{ not json');
  const m = await buildManifest({ root: ROOT, configsDir: dir });
  const broken = m.configs.find((c) => c.url === 'configs/broken.json');
  assert.match(broken.loadError, /Invalid JSON/);
  await rm(path.join(dir, 'broken.json'));
});

// Local web server for the Query Coder UI. Node built-ins only.
//
//   GET  /                            index.html
//   GET  /src/**, /examples/**, /schema/**   app files
//   GET  /configs/**                  files from the user's configs directory
//   GET  /querycoder.manifest.json    generated list of configs and saved queries
//   POST /api/queries                 save a query spec to <configs>/queries/<slug>.json

import http from 'node:http';
import { createReadStream } from 'node:fs';
import { mkdir, stat, writeFile, access } from 'node:fs/promises';
import path from 'node:path';
import { buildManifest } from './manifest.js';
import { compactSpec } from '../core/query.js';

const TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.csv': 'text/csv; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
  '.md': 'text/markdown; charset=utf-8',
};

const PUBLIC_PREFIXES = ['/src/core/', '/src/ui/', '/examples/', '/schema/'];
const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]', '::1']);
const MAX_BODY = 1024 * 1024;

/**
 * @param {{ root: string, configsDir: string, readOnly?: boolean, log?: (msg: string) => void }} options
 */
export function createServer({ root, configsDir, readOnly = false, log = () => {} }) {
  root = path.resolve(root);
  configsDir = path.resolve(configsDir);

  return http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url ?? '/', 'http://localhost');
      let pathname;
      try {
        pathname = decodeURIComponent(url.pathname);
      } catch {
        return send(res, 400, 'Bad request');
      }

      if (!isLocalHost(req.headers.host)) return send(res, 403, 'Forbidden host');

      if (req.method === 'POST' && pathname === '/api/queries') {
        if (readOnly) return sendJson(res, 403, { error: 'Server is read-only.' });
        return await saveQuery(req, res, { root, configsDir, log });
      }
      if (req.method !== 'GET' && req.method !== 'HEAD') return send(res, 405, 'Method not allowed');

      if (pathname === '/querycoder.manifest.json') {
        return sendJson(res, 200, await buildManifest({ root, configsDir, writable: !readOnly }));
      }
      if (pathname === '/' || pathname === '/index.html') return await sendFile(req, res, root, 'index.html');
      if (pathname.startsWith('/configs/')) return await sendFile(req, res, configsDir, pathname.slice('/configs/'.length));
      // Each public prefix is confined to its own folder, so an encoded ../ (%2F, %5C) can't reach the rest of the repo.
      const prefix = PUBLIC_PREFIXES.find((p) => pathname.startsWith(p));
      if (prefix) return await sendFile(req, res, path.resolve(root, '.' + prefix), pathname.slice(prefix.length));
      return send(res, 404, 'Not found');
    } catch (err) {
      log(`error: ${err.stack || err}`);
      if (!res.headersSent) send(res, 500, 'Internal error');
      else res.end();
    }
  });
}

function isLocalHost(hostHeader) {
  if (!hostHeader) return false;
  const host = hostHeader.startsWith('[') ? hostHeader.slice(0, hostHeader.indexOf(']') + 1) : hostHeader.split(':')[0];
  return LOCAL_HOSTS.has(host.toLowerCase());
}

/** Resolve `rel` under `base`, refusing anything that escapes it. */
function safeJoin(base, rel) {
  const full = path.resolve(base, rel);
  if (full !== base && !full.startsWith(base + path.sep)) return null;
  return full;
}

async function sendFile(req, res, base, rel) {
  const full = safeJoin(base, rel);
  if (!full) return send(res, 403, 'Forbidden');
  let info;
  try {
    info = await stat(full);
  } catch {
    return send(res, 404, 'Not found');
  }
  if (!info.isFile()) return send(res, 404, 'Not found');
  res.writeHead(200, {
    'Content-Type': TYPES[path.extname(full).toLowerCase()] ?? 'application/octet-stream',
    'Content-Length': info.size,
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
  });
  if (req.method === 'HEAD') return res.end();
  createReadStream(full).pipe(res);
}

function send(res, status, text) {
  res.writeHead(status, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(text);
}

function sendJson(res, status, body) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(body, null, 2));
}

async function readJsonBody(req) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > MAX_BODY) throw Object.assign(new Error('Body too large'), { status: 413 });
    chunks.push(chunk);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    throw Object.assign(new Error('Body must be JSON'), { status: 400 });
  }
}

export function slugify(name) {
  return (
    String(name)
      .normalize('NFKD')
      .replace(/[̀-ͯ]/g, '')
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 80) || 'query'
  );
}

async function saveQuery(req, res, { root, configsDir, log }) {
  // Browsers send Origin on cross-site POSTs; only accept our own origin.
  const origin = req.headers.origin;
  if (origin) {
    let ok = false;
    try {
      ok = new URL(origin).host === req.headers.host;
    } catch {}
    if (!ok) return sendJson(res, 403, { error: 'Cross-origin request refused.' });
  }
  if (!String(req.headers['content-type'] ?? '').startsWith('application/json')) {
    return sendJson(res, 415, { error: 'Content-Type must be application/json.' });
  }

  let body;
  try {
    body = await readJsonBody(req);
  } catch (err) {
    return sendJson(res, err.status ?? 400, { error: err.message });
  }

  const name = typeof body.name === 'string' ? body.name.trim() : '';
  if (!name) return sendJson(res, 400, { error: 'name is required.' });

  const queriesDir = path.join(configsDir, 'queries');
  const file = `${slugify(name)}.json`;
  const full = path.join(queriesDir, file);

  const doc = { $schema: 'https://raw.githubusercontent.com/tconwell/querycoder/main/schema/query.schema.json', name };
  if (typeof body.description === 'string' && body.description.trim()) doc.description = body.description.trim();

  // body.config is the UI's URL for the config (configs/x.json or examples/x.csv); store it relative to the query file.
  if (typeof body.config === 'string' && body.config) {
    let target = null;
    if (body.config.startsWith('configs/')) target = safeJoin(configsDir, body.config.slice('configs/'.length));
    else if (body.config.startsWith('examples/')) target = safeJoin(path.join(root, 'examples'), body.config.slice('examples/'.length));
    if (!target) return sendJson(res, 400, { error: 'Only configs served by this server can be referenced. Save uploaded configs into the configs folder first.' });
    doc.config = path.relative(queriesDir, target).split(path.sep).join('/');
  }
  Object.assign(doc, compactSpec(body.spec ?? {}));

  if (!body.overwrite) {
    try {
      await access(full);
      return sendJson(res, 409, { error: `queries/${file} already exists.`, file: `configs/queries/${file}` });
    } catch {}
  }
  await mkdir(queriesDir, { recursive: true });
  await writeFile(full, JSON.stringify(doc, null, 2) + '\n', 'utf8');
  log(`saved ${path.relative(process.cwd(), full)}`);
  return sendJson(res, 200, { url: `configs/queries/${file}` });
}

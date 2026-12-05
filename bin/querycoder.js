#!/usr/bin/env node
// Query Coder CLI. Node >= 20, no dependencies.

import { parseArgs } from 'node:util';
import { readFile, writeFile, readdir, stat } from 'node:fs/promises';
import { spawn } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadConfig, serializeConfig, detectFormat } from '../src/core/config.js';
import { buildQuery, QueryError, placeholderSlots } from '../src/core/query.js';
import { createServer } from '../src/node/server.js';
import { buildManifest } from '../src/node/manifest.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DEFAULT_PORT = 4173;

const HELP = `Query Coder - configurable SQL query builder

Usage: querycoder <command> [options]

Commands:
  serve                     Start the UI on http://localhost:${DEFAULT_PORT}
      --configs <dir>       Folder of configs (default: ./configs or $QUERYCODER_CONFIGS)
      --port <n>            Port (default: ${DEFAULT_PORT}; tries the next 10 if busy)
      --open                Open the browser
      --config <file>       Config to select when the page opens
      --read-only           Disable saving queries from the UI

  validate [files...]       Check configs and saved queries. With no files, checks
                            everything in the configs folder. Exit code 1 on errors.
      --strict              Treat warnings as errors
      --json                Machine-readable output

  build <query.json>        Print the SQL for a saved query
  build --config <file> [--select A,B] [--spec '<json>']
      --json                Print {"sql", "joins"} instead of plain SQL

  fields <config>           List the fields and filters in a config
      --json                Machine-readable output

  convert <in> <out>        Convert a config between .csv and .json

  manifest                  Print the examples-only manifest used by the static
                            GitHub Pages build (querycoder.manifest.json)

  help, --help              Show this help
  version, --version        Show the version
`;

async function main(argv) {
  const [command, ...rest] = argv;
  switch (command) {
    case 'serve':
      return serve(rest);
    case 'validate':
      return validate(rest);
    case 'build':
      return build(rest);
    case 'fields':
      return fields(rest);
    case 'convert':
      return convert(rest);
    case 'manifest':
      return console.log(JSON.stringify(await buildManifest({ root: ROOT }), null, 2));
    case 'version':
    case '--version':
    case '-v':
      return console.log(JSON.parse(await readFile(path.join(ROOT, 'package.json'), 'utf8')).version);
    case undefined:
    case 'help':
    case '--help':
    case '-h':
      return console.log(HELP);
    default:
      fail(`Unknown command "${command}".\n\n${HELP}`);
  }
}

function fail(message, code = 1) {
  console.error(message);
  process.exit(code);
}

function defaultConfigsDir(flag) {
  return path.resolve(flag ?? process.env.QUERYCODER_CONFIGS ?? 'configs');
}

async function exists(p) {
  try {
    await stat(p);
    return true;
  } catch {
    return false;
  }
}

async function readConfigFile(file) {
  const text = await readFile(file, 'utf8');
  return loadConfig(text, { filename: path.basename(file) });
}

function formatIssue(file, i) {
  const where = i.row ? `${file}:${i.row}` : file;
  const name = i.field ? ` [${i.field}]` : '';
  return `${where}  ${i.level}${name}  ${i.message}`;
}

// ---------------------------------------------------------------- serve

async function serve(args) {
  const { values } = parseArgs({
    args,
    options: {
      configs: { type: 'string' },
      port: { type: 'string' },
      host: { type: 'string', default: '127.0.0.1' },
      open: { type: 'boolean', default: false },
      config: { type: 'string' },
      'read-only': { type: 'boolean', default: false },
    },
  });
  const configsDir = defaultConfigsDir(values.configs);
  const host = values.host;
  if (!['127.0.0.1', 'localhost', '::1'].includes(host)) {
    fail('Query Coder only listens on localhost (127.0.0.1, ::1). The UI can write files into your configs folder.');
  }

  const server = createServer({
    root: ROOT,
    configsDir,
    readOnly: values['read-only'],
    log: (m) => console.log(m),
  });

  const start = Number(values.port ?? process.env.PORT ?? DEFAULT_PORT);
  if (!Number.isInteger(start) || start < 0 || start > 65535) fail(`Invalid port "${values.port}".`);
  const port = await listen(server, host, start, values.port ? 0 : 10);

  let query = '';
  if (values.config) {
    // Accept a path relative to the configs folder ("shop.json") or to the cwd ("configs/shop.json", "examples/demo-shop.json").
    const inside = (dir, file) => {
      const rel = path.relative(dir, file);
      return rel && !rel.startsWith('..') && !path.isAbsolute(rel) ? rel.split(path.sep).join('/') : null;
    };
    for (const full of [path.resolve(configsDir, values.config), path.resolve(values.config)]) {
      if (!(await exists(full))) continue;
      const local = inside(configsDir, full);
      const example = inside(path.join(ROOT, 'examples'), full);
      if (local) query = `?config=${encodeURIComponent(`configs/${local}`)}`;
      else if (example) query = `?config=${encodeURIComponent(`examples/${example}`)}`;
      if (query) break;
    }
    if (!query) console.warn(`--config ${values.config} was not found in ${configsDir} or the examples folder; ignoring.`);
  }
  const url = `http://${host === '::1' ? '[::1]' : 'localhost'}:${port}/${query}`;

  const hasConfigs = await exists(configsDir);
  console.log(`Query Coder running at ${url}`);
  console.log(hasConfigs ? `Configs: ${configsDir}` : `No configs folder at ${configsDir}; showing bundled examples only.`);
  console.log('Press Ctrl+C to stop.');
  if (values.open) openBrowser(url);

  const stop = () => server.close(() => process.exit(0));
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
}

function listen(server, host, port, retries) {
  return new Promise((resolve, reject) => {
    const attempt = (p, left) => {
      const onError = (err) => {
        server.off('listening', onListening);
        if (err.code === 'EADDRINUSE' && left > 0) attempt(p + 1, left - 1);
        else reject(err.code === 'EADDRINUSE' ? new Error(`Port ${p} is in use. Pass --port to choose another.`) : err);
      };
      const onListening = () => {
        server.off('error', onError);
        resolve(server.address().port);
      };
      server.once('error', onError);
      server.once('listening', onListening);
      server.listen(p, host);
    };
    attempt(port, retries);
  });
}

function openBrowser(url) {
  const [cmd, args] =
    process.platform === 'win32'
      ? ['cmd', ['/c', 'start', '""', url]]
      : process.platform === 'darwin'
        ? ['open', [url]]
        : ['xdg-open', [url]];
  try {
    spawn(cmd, args, { stdio: 'ignore', detached: true, windowsVerbatimArguments: process.platform === 'win32' }).unref();
  } catch {
    console.log(`Open ${url} in your browser.`);
  }
}

// ---------------------------------------------------------------- validate

async function validate(args) {
  const { values, positionals } = parseArgs({
    args,
    allowPositionals: true,
    options: {
      configs: { type: 'string' },
      strict: { type: 'boolean', default: false },
      json: { type: 'boolean', default: false },
    },
  });

  let files = positionals;
  if (files.length === 0) {
    const dir = defaultConfigsDir(values.configs);
    if (!(await exists(dir))) fail(`No files given and no configs folder at ${dir}.`);
    files = [
      ...(await listDir(dir, /\.(csv|json)$/i)),
      ...(await listDir(path.join(dir, 'queries'), /\.json$/i)),
    ];
    if (files.length === 0) fail(`No configs found in ${dir}.`);
  }

  const results = [];
  for (const file of files) results.push({ file, issues: await validateFile(file) });

  const errors = results.reduce((n, r) => n + r.issues.filter((i) => i.level === 'error').length, 0);
  const warnings = results.reduce((n, r) => n + r.issues.filter((i) => i.level === 'warning').length, 0);
  const ok = errors === 0 && (!values.strict || warnings === 0);

  if (values.json) {
    console.log(JSON.stringify({ ok, errors, warnings, files: results }, null, 2));
  } else {
    for (const r of results) {
      if (r.issues.length === 0) console.log(`ok  ${r.file}`);
      for (const i of r.issues) console.log(formatIssue(r.file, i));
    }
    console.log(`\n${files.length} file(s), ${errors} error(s), ${warnings} warning(s)`);
  }
  if (!ok) process.exitCode = 1;
}

async function listDir(dir, pattern) {
  try {
    return (await readdir(dir, { withFileTypes: true }))
      .filter((e) => e.isFile() && pattern.test(e.name))
      .map((e) => path.join(dir, e.name))
      .sort();
  } catch {
    return [];
  }
}

function isQuerySpec(text, file) {
  if (detectFormat(text, file) !== 'json') return false;
  try {
    const data = JSON.parse(text);
    return data && typeof data === 'object' && !Array.isArray(data) && !('fields' in data);
  } catch {
    return false;
  }
}

async function validateFile(file) {
  let text;
  try {
    text = await readFile(file, 'utf8');
  } catch (err) {
    return [{ level: 'error', message: `Cannot read file: ${err.message}` }];
  }
  if (isQuerySpec(text, file)) {
    try {
      const { sql } = await buildFromSpecFile(file);
      return sql ? [] : [{ level: 'error', message: 'Query produced no SQL.' }];
    } catch (err) {
      const messages = err instanceof QueryError ? err.messages : [err.message];
      return messages.map((message) => ({ level: 'error', message }));
    }
  }
  try {
    return loadConfig(text, { filename: path.basename(file) }).issues;
  } catch (err) {
    return [{ level: 'error', message: err.message }];
  }
}

// ---------------------------------------------------------------- build

async function buildFromSpecFile(file, configOverride) {
  const spec = JSON.parse(await readFile(file, 'utf8'));
  const configPath = configOverride
    ? path.resolve(configOverride)
    : typeof spec.config === 'string'
      ? path.resolve(path.dirname(file), spec.config)
      : null;
  if (!configPath) throw new Error(`${file} has no "config"; pass --config.`);
  const { config, issues } = await readConfigFile(configPath);
  const errs = issues.filter((i) => i.level === 'error');
  if (errs.length) throw new QueryError(errs.map((i) => formatIssue(configPath, i)));
  return buildQuery(config, spec);
}

async function build(args) {
  const { values, positionals } = parseArgs({
    args,
    allowPositionals: true,
    options: {
      config: { type: 'string' },
      select: { type: 'string' },
      spec: { type: 'string' },
      json: { type: 'boolean', default: false },
    },
  });

  let result;
  try {
    if (positionals[0]) {
      result = await buildFromSpecFile(positionals[0], values.config);
    } else {
      if (!values.config) fail('Pass a saved query file, or --config with --select/--spec.');
      const spec = values.spec ? JSON.parse(values.spec) : {};
      if (values.select) spec.select = values.select.split(',').map((s) => s.trim()).filter(Boolean);
      const { config, issues } = await readConfigFile(values.config);
      const errs = issues.filter((i) => i.level === 'error');
      if (errs.length) throw new QueryError(errs.map((i) => formatIssue(values.config, i)));
      result = buildQuery(config, spec);
    }
  } catch (err) {
    fail(err instanceof QueryError ? err.messages.join('\n') : err.message);
  }
  console.log(values.json ? JSON.stringify(result, null, 2) : result.sql);
}

// ---------------------------------------------------------------- fields

async function fields(args) {
  const { values, positionals } = parseArgs({
    args,
    allowPositionals: true,
    options: { json: { type: 'boolean', default: false } },
  });
  if (!positionals[0]) fail('Usage: querycoder fields <config>');
  const { config } = await readConfigFile(positionals[0]);
  const rows = config.fields.map((f) => ({
    name: f.select_as,
    kind: f.where_only ? 'filter' : f.requires_group_by ? 'aggregate' : 'field',
    join: f.join_num_order,
    takesValue: f.where_only ? f.where_clause.includes('?') : undefined,
    placeholders: f.where_only ? placeholderSlots(f.where_clause) : undefined,
    valueType: f.where_only && f.value_type ? f.value_type : undefined,
    description: f.description,
  }));
  if (values.json) return console.log(JSON.stringify({ name: config.name, dialect: config.dialect, fields: rows }, null, 2));
  console.log(`${config.name}${config.dialect ? ` (${config.dialect})` : ''}: ${rows.length} entries\n`);
  for (const r of rows) console.log(`${r.kind.padEnd(9)} ${r.name}${r.description ? `  -  ${r.description}` : ''}`);
}

// ---------------------------------------------------------------- convert

async function convert(args) {
  const { positionals } = parseArgs({ args, allowPositionals: true, options: {} });
  const [input, output] = positionals;
  if (!input || !output) fail('Usage: querycoder convert <in.csv|in.json> <out.csv|out.json>');
  const format = /\.json$/i.test(output) ? 'json' : /\.csv$/i.test(output) ? 'csv' : null;
  if (!format) fail('Output file must end in .csv or .json');
  const { config, issues } = await readConfigFile(input);
  for (const i of issues) console.error(formatIssue(input, i));
  await writeFile(output, serializeConfig(config, format), 'utf8');
  console.log(`Wrote ${output} (${config.fields.length} fields)`);
}

main(process.argv.slice(2)).catch((err) => fail(err.stack || String(err)));
